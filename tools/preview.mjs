/**
 * 간편 미리보기 실행기.
 *
 * 하나의 Node 프로세스에서
 *   1) 내장 데이터베이스(PGlite) 를 PostgreSQL 통신 규약으로 기동
 *   2) 처음이면 마이그레이션 + 시드
 *   3) Next.js 개발 서버 실행
 * 을 순서대로 수행한다.
 *
 * 셸(cmd/PowerShell/bash)의 따옴표 처리 차이에 영향을 받지 않도록
 * 모든 단계를 이 스크립트 안에서 직접 실행한다.
 */
import 'dotenv/config';

// .env 에 NODE_ENV 가 들어 있으면 빌드/실행 모드가 뒤섞여 React 오류가 난다.
// Next.js 가 스스로 결정하도록 여기서 제거한다.
delete process.env.NODE_ENV;
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { patchPgliteQueryQueue } from './pglite-queue-fix.mjs';
import { isServerReady } from './server-health.mjs';
import { acquireLock, freePort, guardOrphan, killTree, releaseLock } from './process-guard.mjs';

const DB_PORT = Number(process.env.PGLITE_PORT ?? 5433);
const APP_PORT = Number(process.env.PORT ?? 3025);
const DATA_DIR = path.resolve(process.cwd(), '.pglite');
const DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${DB_PORT}/postgres`;

const require = createRequire(import.meta.url);
/**
 * 기본은 프로덕션 빌드 방식(production).
 * Next 16 의 개발 서버(Turbopack)는 환경에 따라 내부 오류로 중단되는 사례가 있어
 * 미리보기 기본값으로 쓰지 않는다. 코드 수정을 즉시 반영하려면 PREVIEW_MODE=dev.
 */
const MODE = (process.env.PREVIEW_MODE ?? 'production').toLowerCase();
let socketServer = null;
let child = null;
let shuttingDown = false;

function log(msg) {
  console.log(msg);
}

async function portInUse(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    socket.setTimeout(700);
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.on('error', () => resolve(false));
  });
}

/** 자식 프로세스를 실행하고 종료 코드를 기다린다. */
function run(command, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    // 셸을 거치지 않는다. Windows 의 "C:\\Program Files\\nodejs\\node.exe" 처럼
    // 경로에 공백이 있으면 셸이 명령을 잘라먹기 때문이다.
    const proc = spawn(command, args, {
      stdio: 'inherit',
      shell: false,
      env: { ...process.env, ...extraEnv },
    });
    proc.on('error', reject);
    proc.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`실행 실패 (코드 ${code})`));
    });
  });
}

/** 로컬 node_modules 안의 실행 스크립트 경로를 얻는다.
 *  패키지의 exports 제한을 우회하기 위해 실제 파일 경로를 우선 사용한다. */
function localScript(relPath, specifier) {
  const direct = path.resolve(process.cwd(), 'node_modules', relPath);
  if (fs.existsSync(direct)) return direct;
  return require.resolve(specifier);
}

/** 서버가 응답할 때까지 기다렸다가 기본 브라우저로 연다. */
async function openBrowserWhenReady(url) {
  if (process.env.PREVIEW_OPEN === '0') return;
  for (let i = 0; i < 180; i += 1) {
    if (shuttingDown) return;
    if (await portInUse(APP_PORT) && await isServerReady(url)) {
      try {
        if (process.platform === 'win32') {
          spawn('cmd', ['/c', 'start', '""', url], { stdio: 'ignore', detached: true, windowsHide: true }).unref();
        } else if (process.platform === 'darwin') {
          spawn('open', [url], { stdio: 'ignore', detached: true }).unref();
        } else {
          spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).unref();
        }
      } catch {
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** 소스가 마지막 빌드보다 새로우면 다시 빌드해야 한다. */
function needsBuild() {
  const buildId = path.join(process.cwd(), '.next', 'BUILD_ID');
  if (!fs.existsSync(buildId)) return true;
  const builtAt = fs.statSync(buildId).mtimeMs;

  const watch = ['src', 'prisma', 'public', 'package.json', 'next.config.ts', 'postcss.config.mjs'];
  let newest = 0;
  const visit = (target) => {
    if (!fs.existsSync(target)) return;
    const st = fs.statSync(target);
    if (st.isDirectory()) {
      if (path.basename(target) === 'generated') return;
      for (const e of fs.readdirSync(target)) visit(path.join(target, e));
    } else if (st.mtimeMs > newest) {
      newest = st.mtimeMs;
    }
  };
  for (const w of watch) visit(path.resolve(process.cwd(), w));
  return newest > builtAt;
}

/**
 * 수정즉시반영(dev) 모드에서 서버를 켜 둔 채 새 마이그레이션이 들어오면(코드를 받아 오거나 새 기능이 추가되면)
 * 그 자리에서 적용하고 Prisma 클라이언트도 다시 만든다. (2026-11-17)
 * 예전에는 서버를 다시 켜기 전까지 새 표가 없어 새 메뉴가 전부 오류로 보였다.
 */
function migrationNames() {
  const dir = path.resolve(process.cwd(), 'prisma', 'migrations');
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'migration.sql')))
      .map((e) => e.name)
      .sort()
      .join('|');
  } catch {
    return '';
  }
}

function schemaStamp() {
  try {
    return String(fs.statSync(path.resolve(process.cwd(), 'prisma', 'schema.prisma')).mtimeMs);
  } catch {
    return '';
  }
}

const schemaPath = path.resolve('prisma/schema.prisma');
const stampPath = path.resolve('src/generated/.schema-stamp');

function clientMatchesSchema() {
  return fs.existsSync(path.resolve('src/generated/prisma/client.ts')) &&
    fs.existsSync(stampPath) && fs.readFileSync(stampPath).equals(fs.readFileSync(schemaPath));
}

async function generateClient(previewEnv) {
  const schema = fs.readFileSync(schemaPath);
  const prismaCli = localScript('prisma/build/index.js', 'prisma/build/index.js');
  await run(process.execPath, [prismaCli, 'generate'], previewEnv);
  // 실패했거나 생성 도중 파일이 다시 바뀌면 다음 실행에서도 최신으로 간주하지 않는다.
  fs.writeFileSync(stampPath, schema);
}

function watchMigrations(previewEnv) {
  const prismaCli = localScript('prisma/build/index.js', 'prisma/build/index.js');
  let lastMigrations = migrationNames();
  let lastSchema = schemaStamp();
  let busy = false;
  const timer = setInterval(async () => {
    if (busy || shuttingDown) return;
    const m = migrationNames();
    const s = schemaStamp();
    if (m === lastMigrations && s === lastSchema) return;
    busy = true;
    try {
      // 파일이 복사되는 도중일 수 있어 잠깐 기다린 뒤 다시 확인한다.
      await new Promise((r) => setTimeout(r, 3000));
      const m2 = migrationNames();
      const s2 = schemaStamp();
      if (s2 !== lastSchema) {
        log('[자동 반영] 스키마가 바뀌어 Prisma 클라이언트를 다시 만듭니다.');
        await generateClient(previewEnv);
        lastSchema = s2;
      }
      if (m2 !== lastMigrations) {
        log('[자동 반영] 새 데이터베이스 마이그레이션을 적용합니다.');
        await run(process.execPath, [prismaCli, 'migrate', 'deploy'], previewEnv);
        lastMigrations = m2;
      }
    } catch (e) {
      console.error(`[자동 반영] 변경 사항을 적용하지 못했습니다. ${e.message} (다시 시도합니다)`);
    } finally {
      busy = false;
    }
  }, 5000);
  timer.unref?.();
}

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  // 자식(Next 서버)이 워커를 띄웠을 수 있으므로 트리째 종료한다.
  // 이렇게 하지 않으면 창을 닫아도 서버만 남아 포트를 계속 점유한다.
  if (child?.pid) {
    killTree(child.pid);
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
  if (socketServer) {
    try {
      await socketServer.stop();
    } catch {
      /* ignore */
    }
  }
  process.exit(code);
}

/**
 * Ctrl+C / 창 닫힘(SIGHUP) / 종료 요청 모두에서 서버를 함께 내린다.
 * 신호 처리기를 등록하면 기본 종료 동작이 사라지므로 반드시 직접 종료까지 수행한다.
 */
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  try {
    process.on(sig, () => {
      void shutdown(0);
    });
  } catch {
    /* 지원하지 않는 신호는 무시 */
  }
}

/** 어떤 경로로 끝나든 자식 서버가 남지 않게 하는 마지막 안전장치 */
process.on('exit', () => {
  if (child?.pid) killTree(child.pid);
  releaseLock();
});

async function main() {
  // 이미 실행 중인 미리보기가 있으면 건드리지 않는다.
  // (화면 빌드 중에는 포트가 아직 열리지 않아, 포트만 보고 판단하면 빌드 중인 실행을 죽이게 된다)
  const lock = acquireLock('preview');
  if (!lock.ok) {
    const since = lock.startedAt ? new Date(lock.startedAt).toLocaleTimeString('ko-KR') : '알 수 없음';
    console.error('[안내] 토네이도 미리보기가 이미 실행 중입니다.');
    console.error(`       실행 중인 창: PID ${lock.pid} (시작 ${since})`);
    console.error('       화면 빌드 중이면 1~3분 걸립니다. 먼저 실행된 창을 확인해 주세요.');
    console.error('       그 창을 닫았는데도 이 메시지가 보이면 3_서버종료.bat 을 실행한 뒤 다시 시도하세요.');
    process.exit(0);
  }

  // 이전 실행이 창만 닫히고 서버는 남아 있는 경우가 있다.
  // 옛 빌드가 계속 보이는 것을 막기 위해, 남은 서버를 정리하고 새로 시작한다.
  for (const [port, label] of [
    [APP_PORT, `앱 포트 ${APP_PORT}`],
    [DB_PORT, `내장 데이터베이스 포트 ${DB_PORT}`],
  ]) {
    const res = await freePort(port, { label, log });
    if (!res.ok) {
      const who = (res.blockedBy ?? []).map((p) => `${p.name}(PID ${p.pid})`).join(', ');
      console.error(`[중단] ${label} 를 정리하지 못했습니다.`);
      if (who) console.error(`       다른 프로그램이 사용 중입니다: ${who}`);
      console.error('       해당 프로그램을 종료한 뒤 다시 실행해 주세요.');
      process.exit(1);
    }
  }

  const firstRun = !fs.existsSync(DATA_DIR);
  log(`[1/3] 내장 데이터베이스 기동 (${firstRun ? '새로 생성' : '기존 데이터 사용'})`);

  const db = await PGlite.create({ dataDir: DATA_DIR });
  socketServer = new PGLiteSocketServer({
    db,
    port: DB_PORT,
    host: '127.0.0.1',
    // Next 빌드/페이지 수집 워커가 동시에 연결하더라도 새 요청을 거부하지 않게 한다.
    // 실제 앱의 연결 풀은 아래 previewEnv에서 2개로 제한한다.
    maxConnections: 100,
  });
  // 여러 연결의 확장 질의 메시지가 섞여 DB 오류가 나던 문제 보정 (8차 점검)
  patchPgliteQueryQueue(socketServer, db);
  await socketServer.start();
  log(`      준비 완료 (127.0.0.1:${DB_PORT})`);

  const previewEnv = {
    DATABASE_URL,
    // Prisma CLI는 직결 URL을 우선한다. .env의 외부 DB로 마이그레이션이 나가지 않게 한다.
    DIRECT_DATABASE_URL: DATABASE_URL,
    DB_POOL_MAX: '2',
    DB_CONNECT_TIMEOUT_MS: '10000',
    ALLOW_INMEMORY_FALLBACK: 'true',
    /**
     * "내 컴퓨터에서 도는 미리보기" 표시.
     *
     * 미리보기는 개발 서버가 아니라 프로덕션 빌드로 뜬다(위 MODE 설명 참고).
     * next.config.ts 가 NODE_ENV 만 보고 판단하면, 터널 주소로 접속했을 때 필요한
     * 서버 액션 출처 예외가 정작 여기서 꺼진다. 그러면 [테스트 후원 보내기] 같은 동작이
     * 아무 문구 없이 거부된다. **빌드와 실행 양쪽**에 이 표시를 넣어야 한다.
     */
    TORNADO_LOCAL_PREVIEW: '1',
    /**
     * 미리보기는 내 컴퓨터에서 도는 실행이므로 APP_ENV 를 비워 두었다면 local 로 정한다.
     * .env.example 의 APP_ENV 기본값은 비어 있다(복사해 운영에 쓰다 local 로 남는 사고 방지, SEC-1).
     * 비운 채 프로덕션 빌드로 뜨면 prod 로 판정되어 운영 점검에 걸려 기동되지 않는다.
     * 명시적으로 넣은 값은 그대로 존중한다.
     */
    APP_ENV: (process.env.APP_ENV ?? '').trim() || 'local',
  };

  /**
   * Redis 가 실제로 떠 있는지 확인한다 (7차 점검 P1-1, 2026-11-19).
   *
   * .env 에 REDIS_URL 이 들어 있는데 Redis 가 꺼져 있으면 앱은 "Redis 장애" 로 판단해
   * 속도 제한을 보수적으로 차단한다. 그러면 미리보기에서 **모든 후원이 "일시적으로 지연"으로 거절**된다.
   * 미리보기는 내 컴퓨터 한 대에서 도는 실행이라 인메모리로 충분하므로, 연결되지 않으면 주소를 비워서 띄운다.
   */
  const redisUrl = (process.env.REDIS_URL ?? '').trim();
  if (redisUrl) {
    let host = '127.0.0.1';
    let port = 6379;
    try {
      const u = new URL(redisUrl);
      host = u.hostname || host;
      port = Number(u.port) || port;
    } catch {
      // 형식이 이상하면 기본 주소로 확인한다
    }
    const up = await new Promise((resolve) => {
      const socket = net.connect({ port, host });
      socket.setTimeout(800);
      socket.on('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.on('timeout', () => {
        socket.destroy();
        resolve(false);
      });
      socket.on('error', () => resolve(false));
    });
    if (!up) {
      log(`      Redis(${host}:${port}) 가 꺼져 있어 이번 미리보기는 내장 메모리 저장소로 실행합니다.`);
      previewEnv.REDIS_URL = '';
    }
  }
  Object.assign(process.env, previewEnv);

  /*
   * Prisma 클라이언트가 없으면 먼저 만든다 (2026-12-17 12차).
   * 배치 파일(1_미리보기실행.bat)은 미리 만들어 주지만, 새로 받은 폴더에서 `npm run preview` 를
   * 바로 실행하면 시드 단계에서 "Cannot find module ../src/generated/prisma/client" 로 멈췄다.
   */
  if (!clientMatchesSchema()) {
    log('[준비] 현재 스키마에 맞는 Prisma 클라이언트를 만듭니다.');
    await generateClient(previewEnv);
  }

  log('[2/3] 스키마 및 시드 데이터 확인');
  await run(process.execPath, [path.join('tools', 'pglite-init.mjs')], previewEnv);

  // npx/셸을 거치지 않고 next 실행 파일을 직접 호출한다 (Windows 따옴표 문제 회피)
  const nextBin = localScript('next/dist/bin/next', 'next/dist/bin/next');

  if (MODE === 'dev') {
    log(`[3/3] 개발 서버 시작 (http://localhost:${APP_PORT})`);
    child = spawn(process.execPath, [nextBin, 'dev', '-p', String(APP_PORT)], {
      stdio: 'inherit',
      env: { ...process.env, ...previewEnv, NODE_ENV: 'development' },
    });
    watchMigrations(previewEnv);
  } else {
    if (needsBuild()) {
      log('[3/4] 화면 빌드 (처음에는 1~3분 걸립니다)');
      await run(process.execPath, [nextBin, 'build'], { ...previewEnv, NODE_ENV: 'production' });
    } else {
      const builtAt = new Date(fs.statSync(path.join(process.cwd(), '.next', 'BUILD_ID')).mtimeMs);
      log(`[3/4] 이전 빌드 결과를 재사용합니다 (빌드 시각 ${builtAt.toLocaleString('ko-KR')})`);
    }
    /**
     * 프로덕션 빌드로 뜨므로 **코드를 고쳐도 화면에 바로 반영되지 않는다.**
     * 고친 뒤에는 이 창을 닫고 다시 실행해야 한다(그때 자동으로 다시 빌드한다).
     * 이걸 모르면 "고쳤는데 그대로다" 로 한참을 헤맨다.
     */
    log('      코드를 고쳤다면 이 창을 닫고 다시 실행해야 반영됩니다.');
    log('      (고칠 때마다 즉시 반영하려면 도구_수정즉시반영.bat 을 쓰세요)');
    log(`[4/4] 서버 시작 (http://localhost:${APP_PORT})`);
    child = spawn(process.execPath, [nextBin, 'start', '-p', String(APP_PORT)], {
      stdio: 'inherit',
      env: { ...process.env, ...previewEnv, NODE_ENV: 'production' },
    });
  }

  // 창을 닫거나(X) 강제 종료되어도 서버가 고아로 남지 않게 감시자를 붙인다.
  guardOrphan(child.pid);

  openBrowserWhenReady(`http://localhost:${APP_PORT}`);

  child.on('error', async (e) => {
    console.error(`[오류] 개발 서버를 시작하지 못했습니다: ${e.message}`);
    await shutdown(1);
  });
  child.on('exit', async (code) => {
    await shutdown(code ?? 0);
  });
}

main().catch(async (e) => {
  console.error('');
  console.error(`[오류] 미리보기 실행에 실패했습니다: ${e?.message ?? e}`);
  if (e?.stack) console.error(e.stack);
  await shutdown(1);
});
