import { randomInt } from 'node:crypto';
import { Prisma } from '@/generated/prisma/client';
import { prisma, withAdvisoryLock } from '@/server/db';
import { isOpenCreator } from '@/server/services/creator-open';
import { logger } from '@/lib/logger';
import { broadcastDonorName } from '@/lib/donor-name';
import { newId } from '@/lib/id';
import { randomCodeString, sha256 } from '@/lib/crypto';
import {
  MAX_ITEMS,
  MAX_ITEM_LEN,
  MAX_NICKNAME_LEN,
  MAX_TITLE_LEN,
  defaultConfig,
  isGameType,
  needsNickname,
  normalizeConfig,
  normalizeKeyword,
  usesChoices,
  usesDonationTotal,
  usesEntries,
  usesFreeEntry,
  usesItems,
  validateGameInput,
  type EntryMode,
} from '@/lib/game-catalog';
import { filterContent, type BannedWordRule } from '@/server/services/content-filter';
import {
  computeEntryResult,
  computeLadder,
  computeRoulette,
  winnersOf,
  type WinnerSeed,
} from '@/server/services/game-result';
import { publishGameState, publishGameStateThrottled } from '@/server/services/game-bus';
import {
  REFUND_EXCLUDED_STATUSES,
  UNDO_WINDOW_SEC,
  buildStudioState,
  findActiveRound,
  primeStudioStateCache,
  refundedParticipantIds,
  sumDonationsSince,
} from '@/server/services/game-state';

/**
 * 방송 게임 서비스.
 *
 * 원칙
 *  - 결과는 **항상 서버가 확정한다.** 클라이언트가 보낸 당첨자를 그대로 받지 않는다.
 *    (실시간 추첨은 조작 시비가 반드시 따라오므로 결과·참여자·시각을 모두 남긴다)
 *  - 추첨에는 CSPRNG(node:crypto randomInt)를 쓴다. Math.random 을 쓰지 않는다.
 *  - 보상은 무형 보상의 "이름"만 기록한다. 금전·크레딧·포인트·쿠폰을 발행하지 않으며
 *    결제·정산 원장과 어떤 방식으로도 연결하지 않는다.
 *  - 한 크리에이터가 방송 화면에 띄워 둘 수 있는 회차는 동시에 하나뿐이다.
 */

const JOIN_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 혼동 문자 제외

export class GameError extends Error {}

function fail(message: string): never {
  throw new GameError(message);
}

function cleanItems(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((x) => String(x ?? '').trim().slice(0, MAX_ITEM_LEN))
    .filter(Boolean)
    .slice(0, MAX_ITEMS);
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.map((x) => String(x ?? '')).filter(Boolean) : [];
}

/**
 * 회차 단위 자문 잠금 (GM-F).
 *
 * 참여(링크·후원)는 **공유 잠금**, 결과 발표는 **배타 잠금**을 잡는다. 참여끼리는 서로 막지 않고,
 * 발표는 진행 중인 참여가 모두 끝난 뒤에 상태를 바꾸고 참여자를 읽는다. 발표가 잠금을 쥔 동안
 * 들어온 참여는 잠금이 풀린 뒤 상태(RESULT)를 다시 보고 거절된다.
 * 예전에는 발표가 참여자를 읽은 뒤 상태를 바꿔, 그 사이 들어온 참여는 "참여 완료" 응답을
 * 받고도 추첨에서 빠졌다.
 */
function roundLockKey(roundId: string) {
  return `game-round:${roundId}`;
}

async function lockRoundShared(tx: Prisma.TransactionClient, roundId: string) {
  await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock_shared(hashtext($1))', roundLockKey(roundId));
}

// ---------------------------------------------------------------- 게임 CRUD

export interface GameInput {
  type: string;
  title: string;
  items: string[];
  config: Record<string, unknown>;
  entryMode: string;
  donationMinAmount: number;
  autoCloseSec: number;
}

function normalizeEntryMode(type: string, value: string): EntryMode {
  // 후원 목표 게이지는 참여 개념이 없고, 항목형 게임도 시청자가 참여하지 않는다.
  if (!usesEntries(type)) return 'LINK';
  // 선택지·키워드·숫자를 입력해야 하는 게임은 후원만으로 참여시킬 수 없다.
  // 무엇을 골랐는지 알 수 없기 때문이다. 이름만으로 참여하는 순위 추첨에서만 허용한다.
  if (usesChoices(type) || usesFreeEntry(type)) return 'LINK';
  return value === 'DONATION' || value === 'BOTH' ? value : 'LINK';
}

export async function listGames(creatorId: string) {
  const games = await prisma.game.findMany({
    where: { creatorId, archivedAt: null },
    orderBy: { createdAt: 'desc' },
    include: {
      rounds: {
        orderBy: { openedAt: 'desc' },
        take: 1,
        select: { id: true, status: true, seq: true, openedAt: true },
      },
    },
  });

  return games.map((g) => ({
    id: g.id,
    type: g.type,
    title: g.title,
    items: asStringArray(g.items),
    config: asRecord(g.config),
    entryMode: g.entryMode,
    donationMinAmount: Number(g.donationMinAmount),
    autoCloseSec: g.autoCloseSec,
    createdAt: g.createdAt.toISOString(),
    lastRound: g.rounds[0]
      ? { id: g.rounds[0].id, status: g.rounds[0].status, seq: g.rounds[0].seq }
      : null,
  }));
}

export async function createGame(creatorId: string, input: GameInput) {
  const type = input.type;
  if (!isGameType(type)) fail('알 수 없는 게임 종류입니다.');

  const title = input.title.trim().slice(0, MAX_TITLE_LEN);
  const items = usesItems(type) ? cleanItems(input.items) : [];
  const config = normalizeConfig(type, { ...defaultConfig(type), ...input.config });

  const error = validateGameInput(type, title, items, config);
  if (error) fail(error);

  const count = await prisma.game.count({ where: { creatorId, archivedAt: null } });
  if (count >= 50) fail('게임은 최대 50개까지 만들 수 있습니다. 쓰지 않는 게임을 정리해 주세요.');

  const game = await prisma.game.create({
    data: {
      id: newId(),
      creatorId,
      type,
      title,
      items,
      config: config as object,
      entryMode: normalizeEntryMode(type, input.entryMode),
      donationMinAmount: BigInt(Math.max(0, Math.round(input.donationMinAmount || 0))),
      autoCloseSec: Math.min(600, Math.max(0, Math.round(input.autoCloseSec || 0))),
    },
  });
  return game.id;
}

export async function updateGame(creatorId: string, gameId: string, input: GameInput) {
  const game = await requireGame(creatorId, gameId);

  // 진행 중에는 설정을 바꿀 수 없다. 판을 벌여 둔 상태에서 정답이나 항목이 바뀌면
  // 결과를 신뢰할 수 없게 된다. (셀러브릭스와 같은 규칙)
  // GM-A: 결과가 떠 있는 동안(RESULT)도 막는다. 예전에는 발표 뒤 정답·항목을 바꾸고
  // [발표 취소] → 재발표로 다른 정답을 적용할 수 있었고, 룰렛은 바뀐 항목과 결과가 어긋나 보였다.
  const active = await prisma.gameRound.findFirst({
    where: { gameId, status: { in: ['OPEN', 'CLOSED', 'RESULT'] } },
    select: { id: true },
  });
  if (active) fail('진행 중에는 설정을 바꿀 수 없습니다. 게임을 화면에서 내린 뒤 수정해 주세요.');

  const title = input.title.trim().slice(0, MAX_TITLE_LEN);
  const items = usesItems(game.type) ? cleanItems(input.items) : [];
  const config = normalizeConfig(game.type, { ...defaultConfig(game.type), ...input.config });

  const error = validateGameInput(game.type, title, items, config);
  if (error) fail(error);

  await prisma.game.update({
    where: { id: gameId },
    data: {
      title,
      items,
      config: config as object,
      entryMode: normalizeEntryMode(game.type, input.entryMode),
      donationMinAmount: BigInt(Math.max(0, Math.round(input.donationMinAmount || 0))),
      autoCloseSec: Math.min(600, Math.max(0, Math.round(input.autoCloseSec || 0))),
    },
  });
}

export async function deleteGame(creatorId: string, gameId: string) {
  await requireGame(creatorId, gameId);
  // 진행 이력(회차·참여자·당첨자)은 남긴다. 목록에서만 감춘다.
  await prisma.game.update({ where: { id: gameId }, data: { archivedAt: new Date() } });
  const active = await findActiveRound(creatorId);
  if (active?.gameId === gameId) await endRound(creatorId, active.id);
}

async function requireGame(creatorId: string, gameId: string) {
  const game = await prisma.game.findUnique({ where: { id: gameId } });
  if (!game || game.creatorId !== creatorId || game.archivedAt) fail('게임을 찾을 수 없습니다.');
  return game;
}

async function requireRound(creatorId: string, roundId: string) {
  const round = await prisma.gameRound.findUnique({ where: { id: roundId }, include: { game: true } });
  if (!round || round.creatorId !== creatorId) fail('회차를 찾을 수 없습니다.');
  return round;
}

// ------------------------------------------------------------- 회차 진행

async function nextJoinCode(): Promise<string> {
  for (let i = 0; i < 8; i++) {
    const code = randomCodeString(JOIN_CODE_ALPHABET, 6);
    const exists = await prisma.gameRound.findUnique({ where: { joinCode: code }, select: { id: true } });
    if (!exists) return code;
  }
  // 확률적으로 도달할 수 없는 경로. 그래도 조용히 중복 코드를 쓰지는 않는다.
  fail('참여 코드를 만들지 못했습니다. 잠시 후 다시 시도해 주세요.');
}

/**
 * 게임을 방송 화면에 띄운다.
 * 이미 다른 게임이 떠 있으면 그 회차를 먼저 내린다(화면에는 하나만 뜬다).
 */
export async function startRound(creatorId: string, gameId: string) {
  const overlay = await prisma.overlaySetting.findUnique({
    where: { creatorId },
    select: { gameEnabled: true },
  });
  if (!overlay?.gameEnabled) fail('게임 오버레이 사용을 먼저 켜 주세요.');

  const game = await requireGame(creatorId, gameId);

  const now = new Date();
  const closesAt =
    usesEntries(game.type) && game.autoCloseSec > 0
      ? new Date(now.getTime() + game.autoCloseSec * 1000)
      : null;
  const joinCode = await nextJoinCode();

  /**
   * "화면에 뜬 회차는 하나"를 보장한다.
   *
   * 트랜잭션만으로는 부족하다
   * -------------------------
   * 예전 주석은 "updateMany 라 동시에 들어와도 한쪽만 실제로 바꾼다" 였지만, 그것은
   * **이미 있던 행**에만 해당한다. 기본 격리 수준(READ COMMITTED)에서 updateMany 는
   * 상대 트랜잭션이 아직 커밋하지 않은 **새 회차**를 보지 못한다. 그래서 스튜디오 창과
   * 팝아웃 컨트롤에서 서로 다른 게임을 거의 동시에 시작하면 둘 다 통과해 OPEN 회차가
   * 두 개 만들어졌다. 하나는 화면에 보이지 않은 채 참여 코드로 참여를 계속 받는다.
   * 같은 게임을 동시에 시작하면 (gameId, seq) 유니크 위반으로 500 이 났다.
   *
   * 크리에이터 단위 자문 잠금으로 아예 줄을 세운다. 정산 요청에서 쓰는 것과 같은 방식이고,
   * 잠금 범위가 크리에이터 한 명이라 다른 크리에이터의 시작은 막지 않는다.
   */
  const round = await prisma.$transaction(async (tx) =>
    withAdvisoryLock(tx, `game:round:${creatorId}`, async () => {
      // 활성 회차를 먼저 모두 내린다.
      await tx.gameRound.updateMany({
        where: { creatorId, status: { in: ['OPEN', 'CLOSED', 'RESULT'] } },
        data: { status: 'ENDED', endedAt: now },
      });

      const last = await tx.gameRound.findFirst({
        where: { gameId },
        orderBy: { seq: 'desc' },
        select: { seq: true },
      });

      return tx.gameRound.create({
        data: {
          id: newId(),
          gameId,
          creatorId,
          seq: (last?.seq ?? 0) + 1,
          status: 'OPEN',
          joinCode,
          openedAt: now,
          closesAt,
        },
      });
    }),
  );

  await publish(creatorId);
  return round.id;
}

/** 항목형 게임(룰렛·사다리)을 돌린다. 결과는 이 시점에 서버가 확정한다. */
export async function spinRound(creatorId: string, roundId: string, selectedIndex?: number) {
  const round = await requireRound(creatorId, roundId);
  if (!usesItems(round.game.type)) fail('돌릴 수 있는 게임이 아닙니다.');
  if (round.status !== 'OPEN') fail('이미 결과가 나온 회차입니다.');

  const items = asStringArray(round.game.items);
  const config = asRecord(round.game.config);
  if (items.length < 2) fail('항목이 2개 이상 필요합니다.');

  /**
   * 고른 번호는 항목 범위 안이어야 한다.
   * 범위를 벗어난 값이 그대로 저장되면 화면이 없는 줄을 따라 그리려다 아무것도 그리지 않는다.
   */
  if (selectedIndex !== undefined && (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= items.length)) {
    fail('고른 번호가 올바르지 않습니다.');
  }

  const result =
    round.game.type === 'ROULETTE'
      ? computeRoulette(items)
      : computeLadder(items, asStringArray(config.destinations), selectedIndex);

  /**
   * 결과 발표(revealRound)와 **같은 방식으로** 상태를 조건부 선점한 뒤에만 결과를 쓴다.
   *
   * 예전에는 위에서 status 를 읽어 검사하고 무조건 update 했다. 그러면 팝아웃 컨트롤과
   * 메인 창에서 동시에 [돌리기]를 누르거나 Enter 를 연타했을 때 두 요청이 각각 다른 추첨
   * 결과를 계산해 나중 것이 이기고, 당첨자 기록(gameWinner)이 **두 벌** 쌓여 진행 이력에
   * 당첨자가 중복으로 보였다. 추첨은 조작 시비가 붙기 쉬운 기능이라 한 번만 확정돼야 한다.
   */
  const claimed = await prisma.gameRound.updateMany({
    where: { id: roundId, status: 'OPEN' },
    // 돌리기도 발표 횟수를 센다(GM-2). 예전에는 룰렛·사다리 재추첨이 기록 없이 반복됐다.
    data: {
      status: 'RESULT', result: result as object, closedAt: new Date(), revealedAt: new Date(),
      revealCount: { increment: 1 },
    },
  });
  if (claimed.count === 0) fail('이미 결과가 나온 회차입니다. 화면을 새로 고쳐 주세요.');
  if (round.revealCount > 0) {
    logger.warn('게임 결과 다시 돌리기', { creatorId, roundId, attempt: round.revealCount + 1 });
  }

  await prisma.$transaction([
    // 선점에 성공한 요청만 여기 오지만, 재발표 경로와 같은 규칙으로 남은 기록을 먼저 지운다.
    prisma.gameWinner.deleteMany({ where: { roundId } }),
    ...winnerRows(round, winnersOf(round.game.type, result, config)),
  ]);

  await publish(creatorId);
  return result;
}

/** 참여를 마감한다. 이후 참여 요청은 거절된다. */
export async function closeRound(creatorId: string, roundId: string) {
  const round = await requireRound(creatorId, roundId);
  if (round.status !== 'OPEN') fail('참여 중인 회차가 아닙니다.');
  // 상태 조건부 갱신(GM-3): 그사이 발표·종료된 회차를 덮어쓰지 않는다.
  const changed = await prisma.gameRound.updateMany({
    where: { id: roundId, status: 'OPEN' },
    data: { status: 'CLOSED', closedAt: new Date(), closesAt: null },
  });
  if (changed.count === 0) fail('회차 상태가 이미 바뀌었습니다. 화면을 새로 고쳐 주세요.');
  await publish(creatorId);
}

/** 마감을 되돌린다. 방송 중 실수로 눌렀을 때 쓰는 실행취소 경로다. */
export async function reopenRound(creatorId: string, roundId: string) {
  const round = await requireRound(creatorId, roundId);
  if (round.status !== 'CLOSED') fail('마감 상태가 아닙니다.');

  // 자동 마감을 쓰는 게임이면 타이머를 다시 건다.
  // 예전에는 마감할 때 지운 closesAt 을 되돌리지 않아, 마감을 취소하면 그 회차는
  // 남은 시간 표시도 자동 마감도 없이 계속 열려 있었다.
  const closesAt =
    usesEntries(round.game.type) && round.game.autoCloseSec > 0
      ? new Date(Date.now() + round.game.autoCloseSec * 1000)
      : null;

  const changed = await prisma.gameRound.updateMany({
    where: { id: roundId, status: 'CLOSED' },
    data: { status: 'OPEN', closedAt: null, closesAt },
  });
  if (changed.count === 0) fail('회차 상태가 이미 바뀌었습니다. 화면을 새로 고쳐 주세요.');
  await publish(creatorId);
}

/**
 * 결과를 발표한다.
 * 참여형은 참여자 중에서, 후원 목표는 달성 여부로 확정한다.
 */
export async function revealRound(creatorId: string, roundId: string) {
  const round = await requireRound(creatorId, roundId);
  if (round.status === 'RESULT') fail('이미 결과를 발표했습니다.');
  if (round.status === 'ENDED') fail('이미 끝난 회차입니다.');

  const type = round.game.type;
  const config = asRecord(round.game.config);
  if (!usesDonationTotal(type) && !usesEntries(type)) fail('결과를 발표할 수 있는 게임이 아닙니다.');

  /**
   * 회차 배타 잠금 안에서 **상태를 먼저 선점하고**, 그다음 참여자를 읽는다 (GM-F).
   *
   * 예전에는 참여자를 읽고 계산한 뒤 상태를 바꿨다. 그 사이 들어온 참여는 "참여 완료" 를 받고도
   * 추첨에서 빠졌다. 지금은 참여 쪽이 같은 키의 공유 잠금을 잡으므로, 진행 중인 참여가 모두
   * 끝난 뒤에 선점하고, 선점 뒤에 오는 참여는 상태(RESULT)를 보고 거절된다.
   *
   * 선점은 여전히 조건부다. [결과 발표]를 빠르게 두 번 누르면 한쪽만 통과한다. 참여자가 없어
   * 실패하면 트랜잭션이 되돌아가 상태도 원래대로 남는다.
   */
  const result = await prisma.$transaction(async (tx) =>
    withAdvisoryLock(tx, roundLockKey(roundId), async () => {
      const now = new Date();
      const claimed = await tx.gameRound.updateMany({
        where: { id: roundId, status: { in: ['OPEN', 'CLOSED'] } },
        data: {
          status: 'RESULT',
          revealedAt: now,
          closedAt: round.closedAt ?? now,
          closesAt: null,
          revealCount: { increment: 1 },
        },
      });
      if (claimed.count === 0) fail('이미 결과가 발표되었습니다. 화면을 새로 고쳐 주세요.');

      let computed: Record<string, unknown>;
      if (usesDonationTotal(type)) {
        const target = Number(config.target ?? 0);
        const current = await sumDonationsSince(creatorId, round.openedAt, tx);
        computed = { target, current, achieved: current >= target, reward: String(config.reward ?? '') };
      } else {
        const rows = await tx.gameParticipant.findMany({
          where: { roundId },
          orderBy: { createdAt: 'asc' },
          select: { id: true, displayName: true, entry: true, donorId: true, createdAt: true },
        });
        // GM-C: 환불됐거나 환불 요청 중인 후원으로 자동 참여한 사람은 추첨에서 뺀다.
        const refunded = await refundedParticipantIds(roundId, tx);
        const participants = rows.filter((p) => !refunded.has(p.id));
        if (participants.length === 0 && type !== 'VOTE') {
          fail('아직 참여자가 없습니다. 참여자가 들어온 뒤에 발표해 주세요.');
        }
        computed = computeEntryResult(type, config, participants);
      }

      await tx.gameRound.update({ where: { id: roundId }, data: { result: computed as object } });
      await tx.gameWinner.deleteMany({ where: { roundId } });
      const seeds = winnersOf(type, computed, config);
      if (seeds.length > 0) await tx.gameWinner.createMany({ data: winnerData(round, seeds) });
      return computed;
    }),
  );

  // 재발표는 조작 시비의 핵심이므로 반드시 흔적을 남긴다.
  if (round.revealCount > 0) {
    logger.warn('게임 결과 재발표', { creatorId, roundId, attempt: round.revealCount + 1 });
  }

  await publish(creatorId);
  return result;
}

/**
 * 결과 발표를 되돌린다.
 * 방송 중 [결과 발표]에 확인창을 두면 타이밍을 놓치므로, 대신 짧은 실행취소를 제공한다.
 */
export async function undoReveal(creatorId: string, roundId: string) {
  const round = await requireRound(creatorId, roundId);
  if (round.status !== 'RESULT') fail('발표된 결과가 없습니다.');

  /**
   * 실행취소는 **발표 직후 잠깐만** 열어 둔다.
   *
   * 무제한으로 열어 두면 "발표 → 취소 → 재발표"를 원하는 결과가 나올 때까지 반복할 수 있고,
   * 그건 추첨이 아니다. 잘못 눌렀을 때 되돌리는 용도로만 남긴다.
   */
  const revealedAt = round.revealedAt?.getTime() ?? 0;
  if (!revealedAt || Date.now() - revealedAt > UNDO_WINDOW_SEC * 1000) {
    fail(`결과 발표 후 ${UNDO_WINDOW_SEC}초가 지나 되돌릴 수 없습니다. 새 회차를 시작해 주세요.`);
  }
  /**
   * 발표 취소는 **회차당 한 번**만 허용한다(GM-2).
   * 예전에는 재발표 때마다 취소 가능 시간이 새로 시작돼, 원하는 결과가 나올 때까지
   * "발표 → 취소 → 재발표" 를 무한히 반복할 수 있었다(실측 5회 연속 성공).
   */
  if (round.revealCount > 1) {
    fail('발표 취소는 회차당 한 번만 할 수 있습니다. 결과를 바꾸려면 새 회차를 시작해 주세요.');
  }
  /**
   * GM-A 이중 방어: 회차를 연 뒤 게임 설정(정답·항목)이 바뀌었으면 되돌리지 않는다.
   * 수정 자체는 updateGame 에서 막지만, 막기 전에 바뀐 설정이나 다른 경로의 수정으로
   * "발표 → 설정 변경 → 취소 → 재발표" 가 되는 길을 남기지 않는다.
   */
  if (round.game.updatedAt.getTime() > round.openedAt.getTime()) {
    fail('회차를 연 뒤 게임 설정이 바뀌어 발표를 취소할 수 없습니다. 새 회차를 시작해 주세요.');
  }

  const backTo = usesItems(round.game.type) || usesDonationTotal(round.game.type) ? 'OPEN' : 'CLOSED';
  await prisma.$transaction(async (tx) => {
    // 상태 조건부(GM-3): 그사이 종료된 회차를 되살리지 않는다.
    const changed = await tx.gameRound.updateMany({
      // GM-E: 발표 횟수 조건도 같은 문장에 넣는다. 위의 확인은 읽은 값이라, 동시에 들어온
      // 오래된 취소 요청이 "취소 → 재발표" 뒤의 결과를 한 번 더 되돌릴 수 있었다.
      where: { id: roundId, status: 'RESULT', revealCount: { lte: 1 } },
      // Json 컬럼을 SQL NULL 로 되돌리려면 Prisma.DbNull 을 써야 한다(null 은 JSON null 이 된다).
      // revealCount 는 되돌리지 않는다. 몇 번 발표했는지가 기록으로 남아야 한다.
      data: { status: backTo, result: Prisma.DbNull, revealedAt: null },
    });
    if (changed.count === 0) fail('회차 상태가 이미 바뀌었습니다. 화면을 새로 고쳐 주세요.');
    await tx.gameWinner.deleteMany({ where: { roundId } });
  });
  logger.warn('게임 결과 발표 취소', { creatorId, roundId, revealCount: round.revealCount });
  await publish(creatorId);
}

/**
 * 사다리 경로 다시 그리기.
 *
 * 결과는 [돌리기] 시점에 이미 확정되어 있다. 여기서는 **어느 줄을 굵게 따라갈지만** 바꾼다.
 * 사다리 배치도 당첨 결과도 건드리지 않으므로 조작 여지가 없다.
 * (예전에는 첫 클릭에 결과가 확정되면서 번호 버튼이 사라져, 한 회차에 한 줄만 볼 수 있었다)
 */
export async function traceLadder(creatorId: string, roundId: string, selectedIndex: number) {
  const round = await requireRound(creatorId, roundId);
  if (round.game.type !== 'LADDER') fail('사다리타기 게임이 아닙니다.');
  if (round.status !== 'RESULT') fail('아직 결과가 나오지 않았습니다.');

  const result = asRecord(round.result);
  const starts = asStringArray(result.starts);
  if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= starts.length) {
    fail('없는 번호입니다.');
  }

  await prisma.gameRound.update({
    where: { id: roundId },
    data: { result: { ...result, activeIndex: selectedIndex } as object },
  });
  await publish(creatorId);
}

/** 방송 화면에서 내린다. */
export async function endRound(creatorId: string, roundId: string) {
  const round = await requireRound(creatorId, roundId);
  if (round.status === 'ENDED') return;
  await prisma.gameRound.updateMany({
    where: { id: roundId, status: { not: 'ENDED' } },
    data: { status: 'ENDED', endedAt: new Date(), closesAt: null },
  });
  await publish(creatorId);
}

/** 보상 전달 완료 체크 */
export async function setWinnerFulfilled(creatorId: string, winnerId: string, done: boolean) {
  const winner = await prisma.gameWinner.findUnique({ where: { id: winnerId }, select: { creatorId: true } });
  if (!winner || winner.creatorId !== creatorId) fail('당첨 기록을 찾을 수 없습니다.');
  await prisma.gameWinner.update({
    where: { id: winnerId },
    data: { fulfilledAt: done ? new Date() : null },
  });
}

/**
 * 자동 마감 시각이 지났으면 마감한다.
 * 별도 스케줄러 없이, 상태를 읽는 쪽(SSE 하트비트)에서 확인한다.
 */
export async function autoCloseIfDue(creatorId: string): Promise<boolean> {
  const round = await prisma.gameRound.findFirst({
    where: { creatorId, status: 'OPEN', closesAt: { not: null, lte: new Date() } },
    select: { id: true },
  });
  if (!round) return false;
  /**
   * 조건부 갱신으로 **한 번만** 마감한다.
   *
   * 마감 시각이 지나는 순간 그 크리에이터에 붙어 있는 모든 SSE 연결이 같은 틱에서
   * 이 함수를 부른다. 무조건 update 하면 연결 수만큼 갱신과 상태 발행이 반복된다.
   */
  const closed = await prisma.gameRound.updateMany({
    where: { id: round.id, status: 'OPEN' },
    data: { status: 'CLOSED', closedAt: new Date(), closesAt: null },
  });
  if (closed.count === 0) return false;
  await publish(creatorId);
  return true;
}

/** 당첨자 기록 행 */
function winnerData(round: { id: string; gameId: string; creatorId: string }, seeds: WinnerSeed[]) {
  return seeds.map((s) => ({
    id: newId(),
    roundId: round.id,
    gameId: round.gameId,
    creatorId: round.creatorId,
    rank: s.rank,
    displayName: s.name,
    prize: s.prize,
    donorId: s.donorId,
  }));
}

/** 당첨자 기록을 만드는 트랜잭션 조각. 결과와 같은 트랜잭션에서 저장한다. */
function winnerRows(round: { id: string; gameId: string; creatorId: string }, seeds: WinnerSeed[]) {
  if (seeds.length === 0) return [];
  return [prisma.gameWinner.createMany({ data: winnerData(round, seeds) })];
}

// --------------------------------------------------------------- 참여 처리

export interface JoinInput {
  /** 표시명. 투표처럼 익명 게임에서는 비어 있어도 된다 */
  name: string;
  /** 선택지 index · 숫자 · 키워드 */
  entry: string;
  /**
   * 브라우저가 보관하는 참여자 식별값. 같은 브라우저의 중복 제출을 막는다.
   * **이 값만으로는 부족하다.** 클라이언트가 만든 값이라 지우거나 바꾸면 그만이다.
   */
  deviceKey: string;
  /**
   * 서버가 아는 발신자 지문(IP + User-Agent). 클라이언트가 조작할 수 없다.
   * 이 값으로 **회차당 참여 횟수 상한**을 건다.
   */
  clientFingerprint?: string | null;
  /** 로그인한 후원자라면 후원자 ID */
  donorId?: string | null;
}

export interface JoinResult {
  ok: true;
  participantCount: number;
}

/**
 * 같은 네트워크(IP)에서 한 회차에 허용하는 참여 수.
 *
 * 1로 두면 회사·학교·이동통신망 NAT 뒤의 시청자들이 서로를 막는다.
 * 너무 크면 조작을 막지 못한다. 가족·사무실 정도는 통과하고 대량 투입은 막는 값으로 잡는다.
 *
 * 2026-10-01(GM-1): 지문에서 User-Agent 를 뺐다. UA 는 요청하는 쪽이 마음대로 바꿀 수 있어
 * 스크립트로 UA 만 바꾸면 같은 IP 에서 무제한 참여가 됐다(실측 25/25). 지문을 IP 만으로 바꾸면서
 * NAT 뒤 정상 시청자(같은 IP)를 고려해 상한을 5 → 15 로 올렸다.
 */
const MAX_JOIN_PER_NETWORK = Math.max(1, Number(process.env.GAME_JOIN_MAX_PER_NETWORK) || 15);

// 결과 발표를 되돌릴 수 있는 시간(UNDO_WINDOW_SEC)은 game-state.ts 에 있다. 화면도 같은 값을 쓴다(GM-J).

/**
 * 시청자 참여.
 * 참여 코드는 공개값이므로 인증이 없다. 남용은 회차 단위 유니크 키와 속도 제한으로 막는다.
 */
export async function joinByCode(joinCode: string, input: JoinInput): Promise<JoinResult> {
  const round = await prisma.gameRound.findUnique({
    where: { joinCode: joinCode.toUpperCase() },
    include: { game: true },
  });
  if (!round) fail('참여 코드를 찾을 수 없습니다.');
  if (round.status !== 'OPEN') fail('지금은 참여를 받지 않습니다.');
  // [11차 P3] 게임을 띄워 둔 채 정지된 채널은 스튜디오에 들어갈 수 없어 회차가 열린 채 남는다 → 참여를 더 받지 않는다
  const host = await prisma.creatorProfile.findUnique({ where: { id: round.creatorId }, select: { status: true, user: { select: { status: true } } } });
  if (!isOpenCreator(host)) fail('지금은 참여를 받지 않습니다.');

  const game = round.game;
  const type = game.type;
  if (!usesEntries(type)) fail('시청자가 참여하는 게임이 아닙니다.');
  if (game.entryMode === 'DONATION') fail('이 게임은 후원하신 분만 자동으로 참여됩니다.');

  // 자동 마감 시각이 지났다면 이 요청부터 거절한다.
  if (round.closesAt && round.closesAt.getTime() <= Date.now()) {
    await autoCloseIfDue(round.creatorId).catch(() => undefined);
    fail('참여가 마감되었습니다.');
  }

  const config = asRecord(game.config);
  const entry = normalizeEntry(type, config, input.entry);
  const displayName = await safeDisplayName(round.creatorId, type, input.name);

  /**
   * 중복 참여 차단은 **두 겹**이다.
   *
   *  1) `entryKey` 유니크 — 로그인 후원자는 계정 기준(기기를 바꿔도 1회),
   *     비로그인은 브라우저 기준. 같은 브라우저의 재제출을 막는다.
   *  2) `netHash` 상한 — 서버가 아는 IP + User-Agent 지문으로 **회차당 N회**까지만 허용한다.
   *
   * 왜 지문을 유니크 키로 쓰지 않는가: 이동통신망 NAT 뒤에서는 서로 다른 시청자 수백 명이
   * 같은 IP 를 쓴다. 지문을 유니크로 걸면 그 사람들이 서로를 막아 정상 참여가 불가능해진다.
   * 반대로 브라우저 값만 쓰면 localStorage 를 지우거나 curl 로 얼마든지 표를 늘릴 수 있다.
   * "브라우저 단위 유니크 + 네트워크 단위 상한" 이 두 실패를 모두 피한다.
   */
  const netHash = input.clientFingerprint ? sha256(input.clientFingerprint) : null;
  const entryKey = input.donorId ? `donor:${input.donorId}` : `dev:${sha256(input.deviceKey)}`;

  try {
    /**
     * 상한 확인과 참여 기록을 **한 트랜잭션 + 네트워크 단위 잠금** 안에서 처리한다(GM-1).
     * 예전에는 "센 다음 넣기" 라 동시에 몰아 보내면 상한을 넘겨 들어갔다.
     * 회차 상태도 잠금 안에서 다시 확인한다. 발표·마감과 겹친 참여가 결과 뒤에 끼어들지 않게 한다.
     */
    await prisma.$transaction(async (tx) => {
      // GM-F: 발표와 겹치지 않게 회차 공유 잠금을 먼저 잡는다(참여끼리는 서로 막지 않는다).
      await lockRoundShared(tx, round.id);
      return withAdvisoryLock(tx, `game-join:${round.id}:${netHash ?? 'none'}`, async () => {
        const live = await tx.gameRound.findUnique({ where: { id: round.id }, select: { status: true } });
        if (!live || live.status !== 'OPEN') fail('지금은 참여를 받지 않습니다.');
        if (netHash) {
          const fromSameNetwork = await tx.gameParticipant.count({
            where: { roundId: round.id, netHash },
          });
          if (fromSameNetwork >= MAX_JOIN_PER_NETWORK) {
            fail('같은 네트워크에서 참여할 수 있는 횟수를 넘었습니다.');
          }
        }
        await tx.gameParticipant.create({
          data: {
            id: newId(),
            roundId: round.id,
            gameId: game.id,
            creatorId: round.creatorId,
            donorId: input.donorId ?? null,
            displayName,
            entry,
            source: 'LINK',
            entryKey,
            netHash,
          },
        });
      });
    });
  } catch (e) {
    if (e instanceof GameError) throw e;
    // 유니크 위반 = 이미 참여함. 입력을 바꾸는 것은 허용하지 않는다(선착순 게임의 공정성).
    const message = (e as Error).message ?? '';
    if (message.includes('Unique') || message.includes('unique')) fail('이미 참여하셨습니다.');
    throw e;
  }

  const participantCount = await prisma.gameParticipant.count({ where: { roundId: round.id } });
  // GM-D: 특정 회차가 아니라 그 크리에이터의 지금 상태를 다시 만들어 보낸다.
  publishGameStateThrottled(round.creatorId);

  /**
   * 정답 여부는 **응답에 담지 않는다.**
   *
   * 담으면 참여 API 자체가 정답 오라클이 된다. 4지선다 퀴즈는 세 번이면 정답이 확정되고,
   * 키워드는 후보를 무제한으로 찔러 볼 수 있다. 정답은 크리에이터가 발표할 때 공개된다.
   */
  return { ok: true, participantCount };
}

/**
 * 크리에이터에게 적용되는 금칙어.
 *
 * donation-flow 의 같은 함수를 쓰지 않는다.
 * donation-flow -> broadcast-dispatch -> games 로 이어지는 순환 참조가 생겨
 * 모듈 초기화 순서에 따라 함수가 undefined 가 될 수 있기 때문이다.
 */
async function loadCreatorBannedWords(creatorId: string): Promise<BannedWordRule[]> {
  const rows = await prisma.bannedWord.findMany({
    where: { active: true, OR: [{ scope: 'GLOBAL' }, { creatorId }] },
    select: { word: true, action: true },
  });
  return rows.map((r) => ({ word: r.word, action: r.action }));
}

/** 참여 입력값을 타입별로 검증·정규화한다. */
function normalizeEntry(type: string, config: Record<string, unknown>, raw: string): string | null {
  const value = (raw ?? '').trim();

  if (usesChoices(type)) {
    const choices = asStringArray(config.choices);
    const idx = Number(value);
    if (!Number.isInteger(idx) || idx < 0 || idx >= choices.length) fail('선택지를 골라 주세요.');
    return String(idx);
  }

  if (type === 'KEYWORD') {
    if (!value) fail('키워드를 입력해 주세요.');
    // 대소문자·공백 차이로 정답이 갈리지 않게 정규화해 저장한다.
    // 저장·집계·판정·발표가 모두 같은 함수를 쓴다(lib/game-catalog.ts).
    return normalizeKeyword(value);
  }

  if (type === 'NUMBER_GUESS') {
    const num = Number(value.replace(/[,\s]/g, ''));
    if (!Number.isFinite(num)) fail('숫자를 입력해 주세요.');
    const min = Number(config.min);
    const max = Number(config.max);
    if (num < min || num > max) fail(`${min} ~ ${max} 사이의 숫자를 입력해 주세요.`);
    return String(Math.round(num));
  }

  return null; // RANKING 은 이름만 받는다
}


/**
 * 방송에 띄울 표시명을 만든다.
 * 시청자가 닉네임에 전화번호·주소를 넣는 일이 반드시 생기므로,
 * 후원 메시지와 같은 필터를 그대로 통과시킨다.
 */
async function safeDisplayName(creatorId: string, type: string, raw: string): Promise<string> {
  if (!needsNickname(type)) return '익명';
  const input = (raw ?? '').trim();
  if (!input) fail('닉네임을 입력해 주세요.');

  const banned = await loadCreatorBannedWords(creatorId).catch(() => []);
  const filtered = filterContent(input, { bannedWords: banned, maxLength: MAX_NICKNAME_LEN });
  if (filtered.action === 'BLOCK') fail('사용할 수 없는 닉네임입니다. 다른 이름으로 참여해 주세요.');

  const clean = filtered.clean.trim().slice(0, MAX_NICKNAME_LEN);
  if (!clean) fail('사용할 수 없는 닉네임입니다. 다른 이름으로 참여해 주세요.');
  return clean;
}

/**
 * 후원 자동 참여.
 *
 * 후원 송출(dispatchBroadcast) 뒤에 호출한다.
 * **어떤 경우에도 예외를 밖으로 던지지 않는다.** 게임은 부가 기능이고 후원 송출이 본류다.
 */
export async function joinFromDonation(donationId: string): Promise<void> {
  try {
    const donation = await prisma.donation.findUnique({
      where: { id: donationId },
      select: {
        id: true,
        creatorId: true,
        donorId: true,
        amount: true,
        displayName: true,
        anonymous: true,
        isTest: true,
        paidAt: true,
        creator: { select: { overlaySetting: { select: { anonymize: true } } } },
      },
    });
    if (!donation || donation.isTest || !donation.paidAt) return;

    /**
     * 방송에 나가는 이름은 오버레이·유튜브와 **같은 규칙**으로 정한다 (2026-10-01).
     * 예전에는 표시명을 그대로 써서, 익명으로 후원한 사람의 닉네임이 게임 참여자 목록과
     * 당첨자 발표로 방송에 노출됐다.
     */
    const publicName =
      donation.creator?.overlaySetting?.anonymize || donation.anonymous
        ? '익명의 후원자'
        : broadcastDonorName(donation.displayName);

    const round = await prisma.gameRound.findFirst({
      where: {
        creatorId: donation.creatorId,
        status: 'OPEN',
        // 처리 시각이 아니라 실제 결제 시각이 이 회차의 참여 구간 안에 있어야 한다.
        openedAt: { lte: donation.paidAt },
        OR: [{ closesAt: null }, { closesAt: { gte: donation.paidAt } }],
      },
      orderBy: { openedAt: 'desc' },
      include: { game: true },
    });
    if (!round) return;

    const game = round.game;
    if (!usesEntries(game.type)) return;
    if (game.entryMode !== 'DONATION' && game.entryMode !== 'BOTH') return;
    if (donation.amount < game.donationMinAmount) return;

    // 값을 직접 입력해야 하는 게임(키워드·숫자·선택지)은 후원만으로 참여시킬 수 없다.
    // 무엇을 골랐는지 알 수 없기 때문이다. 이름만으로 참여하는 게임에서만 동작한다.
    if (usesChoices(game.type) || usesFreeEntry(game.type)) return;

    /**
     * 후원 자동 참여도 **회차당 1표**로 맞춘다.
     *
     * 예전에는 후원자 계정이 없는 건에 `donation:{id}` 를 써서, 같은 사람이 세 번 후원하면
     * 표가 세 장이 됐다. 로그인 후원자는 한 장이었으니 같은 규칙이 사람에 따라 다르게
     * 적용된 셈이다. 후원자 프로필이 없으면 표시명 기준으로라도 한 사람은 한 표로 묶는다.
     * (금액 가중 추첨이 필요하면 게임 설정으로 따로 열어야 할 기능이지, 우연히 생기면 안 된다)
     */
    const entryKey = donation.donorId
      ? `donor:${donation.donorId}`
      : `dname:${sha256(`${round.id}:${donation.displayName}`)}`;

    /**
     * GM-F: 회차 공유 잠금 안에서 상태를 다시 확인한 뒤에만 참여시킨다.
     * 위에서 찾은 회차가 그사이 마감·발표됐으면 결과 뒤에 참여가 끼어들지 않게 한다.
     * GM-C: 그사이 환불(요청)된 후원이면 참여시키지 않는다.
     */
    const paidAt = donation.paidAt;
    const joined = await prisma.$transaction(async (tx) => {
      await lockRoundShared(tx, round.id);
      const live = await tx.gameRound.findUnique({ where: { id: round.id }, select: { status: true, closesAt: true } });
      if (!live || live.status !== 'OPEN') return false;
      if (live.closesAt && live.closesAt.getTime() < paidAt.getTime()) return false;
      const fresh = await tx.donation.findUnique({ where: { id: donation.id }, select: { status: true, refundedAt: true } });
      if (!fresh || fresh.refundedAt || (REFUND_EXCLUDED_STATUSES as readonly string[]).includes(fresh.status)) return false;

      await tx.gameParticipant.create({
        data: {
          id: newId(),
          roundId: round.id,
          gameId: game.id,
          creatorId: donation.creatorId,
          donorId: donation.donorId,
          donationId: donation.id,
          displayName: publicName.slice(0, MAX_NICKNAME_LEN),
          entry: null,
          source: 'DONATION',
          entryKey,
          amount: donation.amount,
        },
      });
      return true;
    });
    if (!joined) return;

    publishGameStateThrottled(donation.creatorId);
  } catch (e) {
    const message = (e as Error).message ?? '';
    // 이미 참여한 후원자의 추가 후원은 정상 흐름이다. 로그를 남기지 않는다.
    if (message.includes('Unique') || message.includes('unique')) return;
    logger.warn('후원 자동 참여 실패 (후원 처리에는 영향 없음)', { donationId, message });
  }
}

/**
 * 후원 목표 게이지 갱신.
 * 후원이 들어올 때마다 게이지를 다시 그려야 하므로 상태를 다시 발행한다.
 */
export async function refreshDonationGauge(creatorId: string): Promise<void> {
  try {
    const round = await prisma.gameRound.findFirst({
      where: { creatorId, status: 'OPEN' },
      include: { game: true },
    });
    if (!round || !usesDonationTotal(round.game.type)) return;
    publishGameStateThrottled(creatorId);
  } catch {
    /* 게임은 부가 기능이다. 실패해도 후원 처리에 영향을 주지 않는다 */
  }
}

/**
 * 바뀐 상태를 모든 화면에 알린다.
 *
 * 버스로 미는 것만으로는 부족하다. 각 SSE 연결은 2초마다 스스로 상태를 다시 읽는데,
 * 그때 **짧은 캐시에 남아 있던 이전 상태**를 읽어 내보내면 방금 바뀐 화면이 되돌아간다.
 * 그래서 방금 만든 정확한 값을 캐시에 먼저 심고 나서 발행한다. (자세한 설명은
 * game-state.ts 의 primeStudioStateCache 주석에 있다)
 */
async function publish(creatorId: string) {
  const state = await buildStudioState(creatorId);
  if (state) {
    primeStudioStateCache(creatorId, state);
    publishGameState(state);
    return;
  }
  // 회차가 사라진 경우도 "없음"으로 심어 둔다. 지우기만 하면 다음 폴링이 DB 를 다시 읽는다.
  primeStudioStateCache(creatorId, null);
  // 화면에 띄운 회차가 사라졌다는 사실도 알려야 오버레이가 화면을 비운다.
  publishGameState({
    creatorId,
    gameId: '',
    roundId: '',
    type: '',
    title: '',
    status: 'ENDED',
    items: [],
    destinations: [],
    choices: [],
    topic: '',
    question: '',
    counts: null,
    participantCount: 0,
    participantNames: [],
    correctCount: null,
    goal: null,
    range: null,
    prize: '',
    joinUrl: null,
    joinCode: null,
    closesAt: null,
    result: null,
    winners: [],
    updatedAt: new Date().toISOString(),
    secret: {},
    recentParticipants: [],
    autoCloseSec: 0,
    entryMode: 'LINK',
  });
}

/** 지난 회차 이력 (스튜디오 [진행 이력] 탭) */
export async function listRoundHistory(creatorId: string, limit = 20) {
  const rounds = await prisma.gameRound.findMany({
    where: { creatorId, status: { in: ['RESULT', 'ENDED'] } },
    orderBy: { openedAt: 'desc' },
    take: limit,
    include: {
      game: { select: { title: true, type: true } },
      winners: { orderBy: { rank: 'asc' }, select: { id: true, rank: true, displayName: true, prize: true, fulfilledAt: true } },
      _count: { select: { participants: true } },
    },
  });

  return rounds.map((r) => ({
    id: r.id,
    seq: r.seq,
    title: r.game.title,
    type: r.game.type,
    openedAt: r.openedAt.toISOString(),
    revealedAt: r.revealedAt ? r.revealedAt.toISOString() : null,
    participantCount: r._count.participants,
    winners: r.winners.map((w) => ({
      id: w.id,
      rank: w.rank,
      name: w.displayName,
      prize: w.prize,
      fulfilled: Boolean(w.fulfilledAt),
    })),
  }));
}
