/**
 * 실제 PostgreSQL 로 자동 테스트를 돌린다 (13차 점검, 2026-12-24).
 *
 *   TEST_PG_URL=postgresql://사용자:비밀번호@127.0.0.1:5432/postgres npm run test:pg
 *   TEST_PG_URL=... npm run test:pg -- tests/shop-commerce.test.ts
 *
 * 왜 필요한가
 * -----------
 * `npm test` 는 메모리 내장 DB(PGlite)를 **연결 1개**로 쓴다. 그러면 테스트의 Promise.all 이 직렬로 실행되어
 * 동시 요청에서만 나는 결함이 보이지 않는다. 13차 점검에서 실제 PostgreSQL + 연결 8개로 돌리자
 * "처음 문자를 보내는 번호의 문자가 겹치면 유니크 충돌" 이 바로 드러났다(내장 DB 에서는 계속 통과하던 테스트).
 * 운영 DB 는 PostgreSQL 이므로 배포 전에는 이 실행기로 한 번 더 확인한다.
 *
 * 안전장치
 * --------
 *  - 넘겨받은 서버에 `tornado_test_<난수>` DB 를 **새로 만들어** 거기서만 돌리고, 끝나면 지운다.
 *    기존 DB(개발·미리보기·운영)의 표는 건드리지 않는다. tests/setup.ts 도 이 이름이 아니면 거부한다.
 *  - 로컬 주소가 아니면 --allow-remote 없이는 중단한다.
 *  - Redis 는 쓰지 않는다(테스트 설정이 인메모리로 고정한다).
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import pg from 'pg';

const require = createRequire(import.meta.url);

function localScript(relPath, specifier) {
  const direct = path.resolve(process.cwd(), 'node_modules', relPath);
  if (fs.existsSync(direct)) return direct;
  return require.resolve(specifier);
}

function run(script, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: 'inherit', shell: false, env });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

const rawArgs = process.argv.slice(2);
const allowRemote = rawArgs.includes('--allow-remote');
const args = rawArgs.filter((a) => a !== '--allow-remote');

const adminUrl = (process.env.TEST_PG_URL ?? '').trim();
if (!adminUrl) {
  console.error('[중단] TEST_PG_URL 이 필요합니다. 예) TEST_PG_URL=postgresql://postgres:비밀번호@127.0.0.1:5432/postgres npm run test:pg');
  console.error('       이 서버에 일회용 DB(tornado_test_…)를 만들어 테스트하고 끝나면 지웁니다. DB 를 만들 권한이 있는 계정이어야 합니다.');
  process.exit(1);
}

let parsed;
try {
  parsed = new URL(adminUrl);
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) throw new Error('protocol');
} catch {
  console.error('[중단] TEST_PG_URL 형식이 올바르지 않습니다.');
  process.exit(1);
}
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
if (!LOCAL_HOSTS.has(parsed.hostname) && !allowRemote) {
  console.error(`[중단] 로컬이 아닌 서버(${parsed.hostname})입니다. 의도한 것이라면 --allow-remote 를 붙여 다시 실행하세요.`);
  process.exit(1);
}

const dbName = `tornado_test_${crypto.randomBytes(5).toString('hex')}`;
const testUrl = new URL(adminUrl);
testUrl.pathname = `/${dbName}`;
testUrl.search = '';
const databaseUrl = testUrl.toString();

const admin = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 5000 });
let created = false;
try {
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  created = true;
  console.log(`[1/3] 일회용 DB 생성: ${dbName} (${parsed.hostname})`);

  const env = {
    ...process.env,
    DATABASE_URL: databaseUrl,
    DIRECT_DATABASE_URL: databaseUrl,
    TEST_PG: '1',
    TEST_PG_DATABASE_URL: databaseUrl,
    TEST_PG_POOL: process.env.TEST_PG_POOL || '8',
    PGLITE: '',
    PGLITE_PORT: '',
    ALLOW_INMEMORY_FALLBACK: 'true',
    // npm test(tools/test.mjs)와 같은 고정값 — 로컬 .env 의 개발 편의 스위치가 결과를 바꾸지 않게 한다
    ALLOW_DEV_LOGIN_ON_TUNNEL: 'false',
    TRUST_CF_HEADER: 'false',
    TRUST_REAL_IP_HEADER: 'false',
    DEMO_DATA: 'false',
    OFFERWALL_MOCK_ALLOW: '',
    SHOP_PAYMENT_PROVIDER: 'mock',
  };

  console.log('[2/3] 마이그레이션 적용');
  const migrated = await run(localScript('prisma/build/index.js', 'prisma/build/index.js'), ['migrate', 'deploy'], env);
  if (migrated !== 0) {
    process.exitCode = migrated;
  } else {
    console.log(`[3/3] 테스트 실행 (연결 ${env.TEST_PG_POOL}개)`);
    process.exitCode = await run(localScript('vitest/vitest.mjs', 'vitest/vitest.mjs'), ['run', ...args], env);
  }
} catch (error) {
  console.error(`[테스트 준비 실패] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  if (created) {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch((e) => {
      console.error(`[주의] 일회용 DB(${dbName})를 지우지 못했습니다: ${e?.message ?? e}`);
    });
  }
  await admin.end().catch(() => undefined);
}
