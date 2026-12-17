/**
 * 미리보기 내장 DB(.pglite) 초기화 (2026-12-17).
 *
 * 지우지 않고 `.pglite.backup-날짜시각` 으로 이름만 바꿔 둔다(잘못 눌러도 되돌릴 수 있게).
 * 다음에 1_미리보기실행.bat 을 실행하면 빈 DB 를 새로 만들고 마이그레이션 · 시드를 넣는다.
 * 되돌리려면 서버를 끈 뒤 새로 생긴 .pglite 를 지우고 백업 폴더 이름을 .pglite 로 바꾸면 된다.
 */
import 'dotenv/config';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { readLock } from './process-guard.mjs';

const DATA_DIR = path.resolve(process.cwd(), '.pglite');
const APP_PORT = Number(process.env.PORT ?? 3025);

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

if (!fs.existsSync(DATA_DIR)) {
  console.log('[안내] 미리보기 데이터베이스(.pglite)가 없습니다. 1_미리보기실행.bat 을 실행하면 새로 만듭니다.');
  process.exit(0);
}
const lock = readLock();
if ((lock && isAlive(lock.pid)) || (await portInUse(APP_PORT))) {
  console.error('[중단] 미리보기 서버가 실행 중입니다. 3_서버종료.bat 으로 끈 뒤 다시 실행해 주세요.');
  process.exit(1);
}
const d = new Date();
const p = (n) => String(n).padStart(2, '0');
const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
const backup = path.resolve(process.cwd(), `.pglite.backup-${stamp}`);
try {
  fs.renameSync(DATA_DIR, backup);
} catch (e) {
  console.error(`[실패] .pglite 폴더를 옮기지 못했습니다: ${e instanceof Error ? e.message : String(e)}`);
  console.error('       탐색기 등에서 .pglite 폴더를 열어 두었다면 닫고 다시 시도해 주세요.');
  process.exit(1);
}
console.log(`[완료] 기존 데이터를 ${path.basename(backup)} 폴더로 옮겼습니다.`);
console.log('       1_미리보기실행.bat 을 실행하면 빈 데이터베이스를 새로 만들고 시드 데이터를 넣습니다.');
