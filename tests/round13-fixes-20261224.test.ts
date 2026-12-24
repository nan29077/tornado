import { beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { prisma } from '@/server/db';
import { newId } from '@/lib/id';
import { mockMoAdapter } from '@/server/adapters/mo';
import { handleMoInbound } from '@/server/services/donation-flow';
import { getOrCreateRoom } from '@/server/services/talk/talk';
import { setFollow } from '@/server/services/shop/follow';
import { moPayload, resetDb, seedBasics, type Fixture } from './helpers';

/**
 * 2026-12-24 13차 점검 — 수정 회귀 테스트.
 *
 * 이번 점검은 실제 PostgreSQL 16 + Redis 를 띄운 프로덕션 빌드에서 돌렸다. 내장 DB(PGlite)·Redis 없는
 * 미리보기에서는 보이지 않던, **운영 구성에서만 드러나는** 문제를 고쳤다.
 * (Redis 구독·첫 연결 대기는 tests/redis-quiet.test.ts 에 있다)
 */

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

describe('13차 P1-2 DB 연결 풀은 프로세스당 하나', () => {
  it('프로덕션에서도 Prisma 클라이언트를 전역에 보관한다', () => {
    const src = read('src/server/db.ts');
    // 프로덕션 빌드는 번들 조각마다 이 모듈을 따로 불러 풀이 조각 수만큼 생겼다(실측 3벌 → 최대 30 연결).
    expect(src).toContain('globalForPrisma.prisma ?? createClient()');
    expect(src).toMatch(/^globalForPrisma\.prisma = prisma;$/m);
    expect(src).not.toMatch(/NODE_ENV !== 'production'\) globalForPrisma\.prisma/);
  });

  it('같은 프로세스에서 모듈을 다시 불러도 같은 클라이언트를 쓴다', async () => {
    const { vi } = await import('vitest');
    const first = (await import('@/server/db')).prisma;
    vi.resetModules();
    const second = (await import('@/server/db')).prisma;
    expect(second).toBe(first);
  });
});

/**
 * P1-3 "없으면 만든다" 의 동시성.
 *
 * Prisma 는 `upsert({ update: {} })` 를 SELECT → INSERT 두 단계로 실행한다(값이 있는 update 만 ON CONFLICT 를 쓴다).
 * 실제 PostgreSQL 에서 같은 키로 8건을 동시에 보내면 대부분이 유니크 충돌로 실패했다(실측 62/80).
 * 테스트 DB(PGlite)는 연결이 하나라 동시 실행이 직렬화되어 이 문제를 **재현하지 못한다.**
 * 그래서 동작 검증과 함께, 같은 형태가 운영 경로에 다시 들어오지 않게 소스도 확인한다.
 */
describe('13차 P1-3 없으면 만드는 경로는 한 문장으로 넣는다', () => {
  let fx: Fixture;

  beforeEach(async () => {
    await resetDb();
    fx = await seedBasics({ paymentMode: 'DIRECT_TRIGGER' });
  });

  it('처음 문자를 보내는 번호의 문자가 겹쳐도 후원자 프로필은 하나만 생기고 실패하지 않는다', async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        handleMoInbound(mockMoAdapter.parse(moPayload({ to: fx.moNumber, messageId: `MO-R13-NEW-${i}` }))),
      ),
    );
    expect(results).toHaveLength(6);
    expect(await prisma.donorProfile.count()).toBe(1);
    expect(await prisma.mtOutboundMessage.count({ where: { templateCode: 'REGISTER_GUIDE' } })).toBe(1);
  });

  it('팬챗방을 동시에 처음 열어도 방은 하나이고 모두 같은 방을 받는다', async () => {
    const rooms = await Promise.all(Array.from({ length: 6 }, () => getOrCreateRoom(fx.creatorId)));
    expect(new Set(rooms.map((r) => r.id)).size).toBe(1);
    expect(await prisma.talkRoom.count({ where: { creatorId: fx.creatorId } })).toBe(1);
  });

  it('구독을 연달아 눌러도 한 건만 남고 실패하지 않는다', async () => {
    const userId = newId();
    await prisma.user.create({ data: { id: userId, email: `r13-${userId}@test.kr`, role: 'DONOR', name: '구독자' } });
    await Promise.all(Array.from({ length: 6 }, () => setFollow(userId, fx.creatorId, true)));
    expect(await prisma.memberFollow.count({ where: { userId, creatorId: fx.creatorId } })).toBe(1);
  });

  it('운영 경로에 빈 update 의 upsert 를 두지 않는다', () => {
    // 시드·더미 데이터는 한 번에 한 프로세스만 돌리므로 제외한다. 트랜잭션 안에서 새 ID 로만 쓰는 한 곳도 제외.
    const ALLOWED = new Set([
      'src/server/services/demo-data/seed.ts',
      'src/server/services/donor-preview-seed.ts',
      'src/server/services/shop/catalog.ts',
    ]);
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = path.posix.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== 'generated') walk(rel);
        } else if (/\.tsx?$/.test(entry.name) && !ALLOWED.has(rel) && /update:\s*\{\s*\}/.test(read(rel))) {
          offenders.push(rel);
        }
      }
    };
    walk('src');
    expect(offenders).toEqual([]);
  });
});
