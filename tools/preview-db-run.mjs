/**
 * 미리보기 내장 DB(.pglite)에 대고 스크립트를 실행한다 (2026-12-17).
 *
 * 개발 서버(2_개발서버실행.bat · 별도 PostgreSQL)를 없애면서, 데이터 도구가 모두
 * **화면이 보고 있는 데이터베이스**(1_미리보기실행.bat 의 `.pglite`)를 다루도록 모았다.
 * (예전에는 .env 의 DATABASE_URL = PostgreSQL 5432 를 봐서, 도구를 돌려도 화면은 그대로였다)
 *
 * 사용법
 *   node tools/preview-db-run.mjs scripts/demo-data.ts clean
 *
 * 미리보기 서버가 켜져 있으면 멈춘다. PGlite 는 한 데이터 폴더를 두 프로그램이 동시에 열면
 * 데이터가 깨질 수 있다. (tools/mo-reissue.mjs 와 같은 안전장치)
 */
import 'dotenv/config';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { readLock } from './process-guard.mjs';

const require = createRequire(import.meta.url);
const DATA_DIR = path.resolve(process.cwd(), '.pglite');
const APP_PORT = Number(process.env.PORT ?? 3025);
const [script, ...args] = process.argv.slice(2);

function localScript(relPath, specifier) {
  const direct = path.resolve(process.cwd(), 'node_modules', relPath);
  if (fs.existsSync(direct)) return direct;
  return require.resolve(specifier);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((e) => (e ? reject(e) : resolve(port)));
    });
  });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function portInUse(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    socket.setTimeout(700);
    socket.on('connect', () => { socket.destroy(); resolve(true); });
    socket.on('timeout', () => { socket.destroy(); resolve(false); });
    socket.on('error', () => resolve(false));
  });
}

if (!script) {
  console.error('사용법: node tools/preview-db-run.mjs <스크립트.ts> [인자...]');
  process.exit(1);
}
if (!fs.existsSync(DATA_DIR)) {
  console.error('[중단] 미리보기 데이터베이스(.pglite)가 아직 없습니다. 1_미리보기실행.bat 을 먼저 한 번 실행해 주세요.');
  process.exit(1);
}
const lock = readLock();
const lockAlive = lock ? isAlive(lock.pid) : false;
if (lockAlive || (await portInUse(APP_PORT))) {
  console.error('');
  console.error('[중단] 미리보기 서버가 실행 중입니다.');
  console.error('       미리보기 데이터베이스는 한 번에 한 프로그램만 열 수 있습니다.');
  console.error('       3_서버종료.bat 으로 서버를 끈 뒤 다시 실행해 주세요.');
  console.error('');
  process.exit(1);
}

let socketServer;
let database;
try {
  console.log('[대상] 미리보기 내장 데이터베이스 (.pglite) — 화면에 보이는 데이터입니다.');
  const port = await freePort();
  database = await PGlite.create({ dataDir: DATA_DIR });
  socketServer = new PGLiteSocketServer({ db: database, port, host: '127.0.0.1', maxConnections: 10 });
  await socketServer.start();
  const databaseUrl = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;
  process.exitCode = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [localScript('tsx/dist/cli.mjs', 'tsx/dist/cli.mjs'), script, ...args], {
      stdio: 'inherit',
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        DIRECT_DATABASE_URL: databaseUrl,
        PGLITE: '1',
        PGLITE_PORT: String(port),
        DB_POOL_MAX: '1',
        ALLOW_INMEMORY_FALLBACK: 'true',
      },
    });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? 1));
  });
} catch (e) {
  console.error(`[실패] ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  await socketServer?.stop().catch(() => undefined);
  await database?.close().catch(() => undefined);
}
