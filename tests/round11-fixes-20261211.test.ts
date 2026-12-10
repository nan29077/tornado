import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { prisma } from '@/server/db';
import { newId } from '@/lib/id';
import { resetDb, seedBasics, type Fixture } from './helpers';
import { isOpenCreator } from '@/server/services/creator-open';
import { DEFAULT_VOTE_CONFIG, normalizeVoteConfig, saveVoteConfig } from '@/server/services/engagement/config';
import { grantTickets } from '@/server/services/vote/wallet';
import { castVote } from '@/server/services/vote/cast';
import { postCheer } from '@/server/services/vote/fan';
import { getRanking } from '@/server/services/vote/ranking';
import { createRound } from '@/server/services/vote/rounds';
import { contributeSupport, createSupport } from '@/server/services/vote/support';
import { quoteBundle, subscribeTalk } from '@/server/services/talk/talk';
import { bookSession } from '@/server/services/talk/sessions';
import { donateToVideo } from '@/server/services/shop/video-donation';
import { setFollow } from '@/server/services/shop/follow';
import { createGame, joinByCode, startRound, type GameInput } from '@/server/services/games';
import { attributeFanByCreatorCode } from '@/server/services/creator-fans';
import { settlementDateFor } from '@/lib/business-day';
import { loadHolidaysAround } from '@/server/services/settlement-schedule';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

/**
 * 2026-12-11 11차 전체 점검 수정 회귀 테스트
 *  - P2-1 관리자 > 회원 관리에서 **계정**을 정지 · 탈퇴 처리한 크리에이터가 팬투표 · 팬챗 구독 · 1:1 예약 ·
 *         영상 후원 · 구독 · 응원 · 서포트 · 방송 게임 참여를 계속 받고 팬투표 순위에 남던 문제
 *  - P3   크리에이터가 차단한 회원이 응원 댓글을 계속 남길 수 있던 문제
 *  - P3   2027년 설 · 추석 · 대체공휴일 미등록 (정산일 계산)
 */

const DAY = 86_400_000;
let fx: Fixture;

async function member(name = '팬') {
  const u = await prisma.user.create({ data: { id: newId(), email: `m-${newId()}@test.kr`, name, role: 'DONOR' } });
  return { id: u.id, name: u.name };
}

async function tickets(userId: string, amount = 1000) {
  await prisma.$transaction((tx) => grantTickets(tx, { userId, bucket: 'BONUS', amount, source: 'ADMIN', ledgerType: 'ADMIN_GRANT' }));
}

async function secondCreator(name = '둘째') {
  const u = await prisma.user.create({ data: { id: newId(), email: `c-${newId()}@test.kr`, name, role: 'CREATOR' } });
  const c = await prisma.creatorProfile.create({ data: { id: newId(), userId: u.id, code: `TOR-${newId().slice(-4)}`, displayName: name, status: 'APPROVED' } });
  return { id: c.id, userId: u.id, code: c.code };
}

/** 관리자 > 회원 관리의 [정지] · [탈퇴] 와 같은 결과: 계정 상태만 내려간다 (채널 심사 상태는 승인 그대로) */
async function suspendAccount(userId: string, status: 'SUSPENDED' | 'WITHDRAWN' = 'SUSPENDED') {
  await prisma.user.update({ where: { id: userId }, data: { status } });
}

beforeEach(async () => {
  await resetDb();
  fx = await seedBasics();
});

describe('[P2-1] 계정이 정지된 크리에이터는 새 거래를 받지 않는다', () => {
  it('판정 기준: 채널 승인 + 계정 활동 중일 때만 열려 있다', () => {
    expect(isOpenCreator({ status: 'APPROVED', user: { status: 'ACTIVE' } })).toBe(true);
    expect(isOpenCreator({ status: 'APPROVED', user: { status: 'SUSPENDED' } })).toBe(false);
    expect(isOpenCreator({ status: 'APPROVED', user: { status: 'WITHDRAWN' } })).toBe(false);
    expect(isOpenCreator({ status: 'SUSPENDED', user: { status: 'ACTIVE' } })).toBe(false);
    expect(isOpenCreator(null)).toBe(false);
  });

  it('팬투표 · 응원 댓글: 정지 전에는 되고, 계정 정지 뒤에는 팬투표권을 쓰지 않고 거절된다', async () => {
    const u = await member();
    await tickets(u.id);
    expect((await castVote(u, { creatorId: fx.creatorId, votes: 3 })).ok).toBe(true);
    expect((await postCheer(u.id, { creatorId: fx.creatorId, body: '항상 응원해요' })).ok).toBe(true);
    const before = await prisma.voteTicketLot.aggregate({ where: { userId: u.id }, _sum: { remaining: true } });

    await suspendAccount(fx.creatorUserId);
    const vote = await castVote(u, { creatorId: fx.creatorId, votes: 3 });
    expect(vote.ok).toBe(false);
    expect(vote.message).toContain('팬투표할 수 없는 크리에이터');
    expect((await postCheer(u.id, { creatorId: fx.creatorId, body: '정지 뒤 응원' })).ok).toBe(false);
    const after = await prisma.voteTicketLot.aggregate({ where: { userId: u.id }, _sum: { remaining: true } });
    expect(after._sum.remaining).toBe(before._sum.remaining);

    // 계정을 되살리면 다시 받는다 (채널 심사 상태를 건드리지 않았으므로 추가 조치가 필요 없다)
    await prisma.user.update({ where: { id: fx.creatorUserId }, data: { status: 'ACTIVE' } });
    expect((await castVote(u, { creatorId: fx.creatorId, votes: 1 })).ok).toBe(true);
  });

  it('팬투표 순위 · 이벤트 순위에서 빠지고, 새 이벤트 후보로도 넣을 수 없다', async () => {
    const c2 = await secondCreator();
    const u = await member();
    await tickets(u.id);
    await castVote(u, { creatorId: fx.creatorId, votes: 5 });
    await castVote(u, { creatorId: c2.id, votes: 2 });
    const roundId = await createRound({ kind: 'EVENT', title: '11차 이벤트', startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + DAY), creatorIds: [fx.creatorId, c2.id] }, 'admin');
    expect((await getRanking('week')).rows.map((r) => r.creatorId)).toEqual([fx.creatorId, c2.id]);

    await suspendAccount(fx.creatorUserId);
    const week = await getRanking('week');
    expect(week.rows.map((r) => r.creatorId)).toEqual([c2.id]);
    expect(week.total).toBe(1);
    expect((await getRanking('live')).rows.some((r) => r.creatorId === fx.creatorId)).toBe(false);
    const { roundRanking } = await import('@/server/services/vote/ranking');
    expect((await roundRanking(roundId)).map((r) => r.creatorId)).toEqual([c2.id]);
    await expect(
      createRound({ kind: 'EVENT', title: '정지 후보', startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + DAY), creatorIds: [fx.creatorId, c2.id] }, 'admin'),
    ).rejects.toThrow('승인되지 않았거나');
  });

  it('팬챗 구독 · 묶음 구독 · 1:1 예약 · 영상(카드) 후원 · 구독(팔로우)이 결제 행을 만들지 않고 거절된다', async () => {
    const c2 = await secondCreator();
    await prisma.talkRoom.create({ data: { id: newId(), creatorId: fx.creatorId, open: true } });
    await prisma.talkRoom.create({ data: { id: newId(), creatorId: c2.id, open: true } });
    const u = await member();
    await suspendAccount(fx.creatorUserId, 'WITHDRAWN');

    const sub = await subscribeTalk(u, fx.creatorId, 'CARD');
    expect(sub.ok).toBe(false);
    expect(sub.message).toContain('구독할 수 없는 크리에이터');
    // 묶음 구독 견적도 성립하지 않는다
    expect((await quoteBundle(u.id, [fx.creatorId, c2.id])).ok).toBe(false);

    const session = await bookSession(u, fx.creatorId, new Date(Date.now() + 3 * DAY).toISOString(), 'CARD', '');
    expect(session.ok).toBe(false);

    const donation = await donateToVideo(u, { creatorId: fx.creatorId, videoRef: 'CARD', videoTitle: '카드', amount: 3000n, message: '', nickname: '팬', kind: 'CARD' });
    expect(donation.ok).toBe(false);
    expect(donation.message).toContain('후원할 수 없는 크리에이터');

    await expect(setFollow(u.id, fx.creatorId, true)).rejects.toThrow('구독할 수 없는 크리에이터');
    await attributeFanByCreatorCode(u.id, fx.creatorCode);

    expect(await prisma.shopPayment.count()).toBe(0);
    expect(await prisma.talkSubscription.count()).toBe(0);
    expect(await prisma.talkSession.count()).toBe(0);
    expect(await prisma.memberFollow.count()).toBe(0);
    expect(await prisma.creatorFanAccount.count({ where: { creatorId: fx.creatorId } })).toBe(0);

    // 정상 크리에이터는 그대로 구독된다
    expect((await subscribeTalk(u, c2.id, 'CARD')).ok).toBe(true);
    await setFollow(u.id, c2.id, true);
    expect(await prisma.memberFollow.count()).toBe(1);
  });

  it('서포트: 진행 중이던 서포트도 정지 뒤에는 팬투표권을 받지 않고, 새 서포트도 열 수 없다', async () => {
    const id = await createSupport({ creatorId: fx.creatorId, title: '생일 광고', rewardType: 'NEWSPAPER', goalTickets: 100, startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + DAY) }, 'admin');
    const u = await member();
    await tickets(u.id);
    expect((await contributeSupport(u.id, id, 20)).ok).toBe(true);

    // 채널 심사 정지 · 계정 정지 두 경우 모두 막힌다
    await prisma.creatorProfile.update({ where: { id: fx.creatorId }, data: { status: 'SUSPENDED' } });
    expect((await contributeSupport(u.id, id, 20)).ok).toBe(false);
    await prisma.creatorProfile.update({ where: { id: fx.creatorId }, data: { status: 'APPROVED' } });
    await suspendAccount(fx.creatorUserId);
    const r = await contributeSupport(u.id, id, 20);
    expect(r.ok).toBe(false);
    expect(r.message).toContain('참여할 수 없는 서포트');
    expect((await prisma.voteSupport.findUniqueOrThrow({ where: { id } })).raisedTickets).toBe(20);
    await expect(
      createSupport({ creatorId: fx.creatorId, title: '정지 뒤', rewardType: 'NEWSPAPER', goalTickets: 100, startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + DAY) }, 'admin'),
    ).rejects.toThrow('승인된 크리에이터만');
  });

  it('방송 게임: 열어 둔 회차가 남아 있어도 정지 뒤에는 참여를 받지 않는다', async () => {
    const input: GameInput = { type: 'QUIZ', title: '퀴즈', items: [], config: { question: '정답은?', choices: ['가', '나', '다'], answerIndex: 1, prize: '' }, entryMode: 'LINK', donationMinAmount: 0, autoCloseSec: 0 };
    const roundId = await startRound(fx.creatorId, await createGame(fx.creatorId, input));
    const { joinCode } = await prisma.gameRound.findUniqueOrThrow({ where: { id: roundId } });
    const join = (n: number) => joinByCode(joinCode, { name: `참가${n}`, entry: '1', deviceKey: `device-${n}-${newId()}`, clientFingerprint: `v4:10.0.0.${n}`, donorId: null });
    expect((await join(1)).ok).toBe(true);

    await suspendAccount(fx.creatorUserId);
    await expect(join(2)).rejects.toThrow('지금은 참여를 받지 않습니다.');
    expect(await prisma.gameParticipant.count({ where: { roundId } })).toBe(1);
  });

  it('공개 화면 조회 조건이 한 기준(OPEN_CREATOR_WHERE)을 쓴다 — 채널 승인만 보는 조회가 다시 생기지 않게', () => {
    const files = [
      'src/app/vote/page.tsx',
      'src/app/vote/creator/[code]/page.tsx',
      'src/app/talk/page.tsx',
      'src/app/my/following/page.tsx',
      'src/app/my/wishlist/page.tsx',
      'src/app/actions/creator-lookup.ts',
      'src/app/actions/web-donation.ts',
      'src/app/actions/web-donation-pin.ts',
      'src/server/services/video-hub.ts',
      'src/server/services/vote/anniversary.ts',
      'src/server/services/shop/video-products.ts',
    ];
    for (const f of files) {
      const src = fs.readFileSync(path.resolve(process.cwd(), f), 'utf8');
      expect(src, `${f}: OPEN_CREATOR_WHERE 를 써야 합니다`).toContain('OPEN_CREATOR_WHERE');
      expect(src, `${f}: 채널 승인만 보는 크리에이터 조회가 남아 있습니다`).not.toMatch(/creatorProfile\s*\.\s*find\w+\(\{\s*where:\s*\{[^}]*status:\s*'APPROVED'\s*\}/);
    }
    // 순위 SQL 은 계정 상태까지 함께 건다
    const ranking = fs.readFileSync(path.resolve(process.cwd(), 'src/server/services/vote/ranking.ts'), 'utf8');
    const approvedJoins = ranking.match(/c\.status = 'APPROVED'/g)?.length ?? 0;
    const activeJoins = ranking.match(/u\.status = 'ACTIVE'/g)?.length ?? 0;
    expect(approvedJoins).toBeGreaterThan(0);
    expect(activeJoins).toBe(approvedJoins);
  });
});

describe('[P3] 크리에이터가 차단한 회원의 응원 댓글', () => {
  beforeEach(async () => {
    await saveVoteConfig(normalizeVoteConfig({ ...DEFAULT_VOTE_CONFIG, cheerDailyLimit: 20 }));
  });

  it('팬챗 차단 회원은 그 크리에이터에게만 응원 댓글을 남길 수 없다', async () => {
    const c2 = await secondCreator();
    const u = await member();
    await prisma.talkBlock.create({ data: { id: newId(), creatorId: fx.creatorId, userId: u.id, reason: '도배' } });
    const r = await postCheer(u.id, { creatorId: fx.creatorId, body: '차단 뒤 응원' });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('응원 댓글을 남길 수 없어요');
    expect((await postCheer(u.id, { creatorId: c2.id, body: '다른 크리에이터 응원' })).ok).toBe(true);
  });

  it('후원 차단(후원자 프로필 기준) 회원도 막힌다', async () => {
    const u = await member();
    const donor = await prisma.donorProfile.create({ data: { id: newId(), userId: u.id, phoneHash: `h-${newId()}`, phoneEnc: 'enc', phoneMasked: '010-****-0000' } });
    expect((await postCheer(u.id, { creatorId: fx.creatorId, body: '차단 전 응원' })).ok).toBe(true);
    await prisma.blockedDonor.create({ data: { id: newId(), creatorId: fx.creatorId, donorId: donor.id, reason: '비방' } });
    expect((await postCheer(u.id, { creatorId: fx.creatorId, body: '차단 뒤 응원' })).ok).toBe(false);
  });
});

describe('[P3] 2027년 공휴일 (설 · 추석 · 대체공휴일)', () => {
  it('2027년도 월력요항 기준 공휴일이 모두 등록돼 있다', async () => {
    const rows = await prisma.publicHoliday.findMany({ where: { date: { gte: '2027-01-01', lte: '2027-12-31' }, active: true }, select: { date: true } });
    const dates = new Set(rows.map((r) => r.date));
    for (const d of [
      '2027-01-01', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09', '2027-03-01', '2027-05-01', '2027-05-03', '2027-05-05', '2027-05-13',
      '2027-06-06', '2027-07-17', '2027-07-19', '2027-08-15', '2027-08-16', '2027-09-14', '2027-09-15', '2027-09-16', '2027-10-03', '2027-10-04',
      '2027-10-09', '2027-10-11', '2027-12-25', '2027-12-27',
    ]) {
      expect(dates.has(d), `${d} 공휴일이 없습니다`).toBe(true);
    }
    const labor = await prisma.publicHoliday.findUniqueOrThrow({ where: { date: '2027-05-01' } });
    expect(labor).toMatchObject({ name: '노동절', kind: 'STATUTORY' });
  });

  it('설 연휴 직전 후원의 정산일이 연휴(2/6~2/9)를 건너뛴다', async () => {
    const holidays = await loadHolidaysAround('2027-01-25', '2027-02-20');
    // 2/1(월) 후원 → 2,3,4,5(4일) → 6~9 연휴 → 10(수) 이 5일째
    expect(settlementDateFor('2027-02-01', holidays)).toBe('2027-02-10');
    // 12/24(목) 후원 → 12/25 성탄절 · 주말 · 1/1 신정을 건너뛴다: 28,29,30,31 + 1/4
    const yearEnd = await loadHolidaysAround('2026-12-20', '2027-01-10');
    expect(settlementDateFor('2026-12-24', yearEnd)).toBe('2027-01-04');
  });
});
