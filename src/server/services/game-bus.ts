import { EventEmitter } from 'node:events';
import Redis from 'ioredis';
import { env } from '@/lib/env';
import { logger } from '@/lib/logger';
import { quietRedisWhenUnavailable, redisRetryStrategy, subscribeWhenReady } from '@/server/redis-quiet';
import {
  buildStudioState,
  primeStudioStateCache,
  studioSnapshotGeneration,
  type GameStudioState,
} from '@/server/services/game-state';

/**
 * 게임 오버레이 실시간 버스.
 *
 * 후원 알림 버스(overlay-bus.ts)와 채널을 분리한다.
 *  - 후원 알림은 "한 건씩 순차 재생"하는 이벤트 스트림이고,
 *    게임은 "지금 화면 상태"를 통째로 덮어쓰는 스냅샷이다. 성격이 다르다.
 *  - 채널을 나눠 두면 게임 쪽 변경이 후원 알림 경로에 영향을 주지 않는다.
 *    (후원 송출은 서비스의 본류이므로 어떤 경우에도 건드리지 않는다)
 *
 * 버스에는 **내부 상태(정답 포함)** 를 그대로 싣는다.
 * 방송 화면·참여 페이지로 나갈 때 각 라우트가 공개용으로 잘라낸다.
 */

const CHANNEL = 'tornado:overlay:game';

const globalForGameBus = globalThis as unknown as {
  gameEmitter?: EventEmitter;
  gamePub?: Redis;
  gameSub?: Redis;
  gamePendingPublish?: Map<string, ReturnType<typeof setTimeout>>;
  gameLastUpdatedAt?: Map<string, number>;
};

/**
 * [OV-2] 크리에이터별로 지금까지 본 가장 늦은 상태 시각(updatedAt, ms).
 * Redis 로 넘어온 상태가 순서가 뒤바뀌어 도착하면(RESULT 다음에 OPEN) 옛 상태를 버리는 데 쓴다.
 * 같은 시각은 통과시킨다 — 참여자 수 갱신은 회차 행을 고치지 않아 updatedAt 이 그대로다.
 */
const lastUpdatedAt = globalForGameBus.gameLastUpdatedAt ?? new Map<string, number>();
globalForGameBus.gameLastUpdatedAt = lastUpdatedAt;
const LAST_UPDATED_MAX = 5000;

function stateTime(state: GameStudioState): number {
  const t = Date.parse(state.updatedAt);
  return Number.isFinite(t) ? t : 0;
}

/** 이 상태가 이미 본 것보다 오래됐으면 false. 새로우면 기록하고 true. */
function acceptNewer(state: GameStudioState): boolean {
  const t = stateTime(state);
  const seen = lastUpdatedAt.get(state.creatorId);
  if (seen !== undefined && t < seen) return false;
  if (seen === undefined && lastUpdatedAt.size >= LAST_UPDATED_MAX) {
    const oldest = lastUpdatedAt.keys().next().value;
    if (oldest !== undefined) lastUpdatedAt.delete(oldest);
  }
  lastUpdatedAt.set(state.creatorId, Math.max(t, seen ?? 0));
  return true;
}

/**
 * Redis 로 받은 게임 상태 처리. 다른 인스턴스가 보낸 메시지를 흉내 내는 테스트에서도 쓴다.
 *
 * [OV-2] 받은 상태를 짧은 스냅샷 캐시에 먼저 심는다. 심지 않으면 이 인스턴스의 SSE 연결이
 * 2초 폴링에서 캐시에 남은 옛 상태(OPEN)를 읽어, 버스로 막 받은 RESULT 를 최대 2초간 덮어쓴다.
 * 이미 본 것보다 오래된 상태는 캐시도 화면도 건드리지 않고 버린다.
 */
export function handleGameBusMessage(raw: string): void {
  try {
    const state = JSON.parse(raw) as GameStudioState;
    if (!state?.creatorId) return;
    if (!acceptNewer(state)) return;
    primeStudioStateCache(state.creatorId, state.roundId ? state : null);
    emitter.emit(state.creatorId, state);
  } catch {
    /* ignore */
  }
}

const emitter =
  globalForGameBus.gameEmitter ??
  (() => {
    const e = new EventEmitter();
    // 크리에이터 1명에 오버레이·스튜디오·팝아웃 창이 동시에 붙는다.
    e.setMaxListeners(0);
    return e;
  })();
globalForGameBus.gameEmitter = emitter;

function ensureRedis() {
  if (!env.redisUrl) return;
  if (globalForGameBus.gamePub && globalForGameBus.gameSub) return;
  try {
    const retryStrategy = redisRetryStrategy;
    const pub = new Redis(env.redisUrl, { maxRetriesPerRequest: 2, enableOfflineQueue: false, retryStrategy });
    const sub = new Redis(env.redisUrl, { maxRetriesPerRequest: 2, enableOfflineQueue: false, retryStrategy });
    quietRedisWhenUnavailable(pub, '게임 상태 발행', () => {
      globalForGameBus.gamePub = undefined;
    });
    quietRedisWhenUnavailable(sub, '게임 상태 구독', () => {
      globalForGameBus.gameSub = undefined;
    });
    // 연결된 뒤에 구독한다 (13차 점검 — overlay-bus 와 같은 이유)
    subscribeWhenReady(sub, [CHANNEL], 'game');
    sub.on('message', (_ch: string, raw: string) => handleGameBusMessage(raw));
    globalForGameBus.gamePub = pub;
    globalForGameBus.gameSub = sub;
  } catch (e) {
    logger.warn('게임 Redis 연결 실패. 인메모리 버스만 사용합니다.', { message: (e as Error).message });
  }
}

ensureRedis();

/**
 * 상태를 즉시 발행한다.
 * 상태 전이(시작·마감·발표)처럼 지연되면 안 되는 변화에 쓴다.
 */
export function publishGameState(state: GameStudioState) {
  // [OV-2] 이 인스턴스가 낸 상태도 시각을 기록한다. Redis 로 늦게 도착한 옛 상태를 거르는 기준이 된다.
  acceptNewer(state);
  emitter.emit(state.creatorId, state);
  globalForGameBus.gamePub?.publish(CHANNEL, JSON.stringify(state)).catch((e: Error) => {
    logger.warn('게임 상태 Redis 전파 실패', { creatorId: state.creatorId, message: e.message });
  });
}

const pending = globalForGameBus.gamePendingPublish ?? new Map<string, ReturnType<typeof setTimeout>>();
globalForGameBus.gamePendingPublish = pending;

/** 참여 폭주 시 초당 발행 횟수 상한 (밀리초) */
const THROTTLE_MS = 700;

/**
 * 참여자 유입처럼 초당 수백 번 일어날 수 있는 변화를 묶어서 발행한다.
 *
 * 시청자 5,000명이 20초 안에 참여하면 참여 1건마다 발행할 경우 초당 250회 브로드캐스트가 된다.
 * 화면에 보이는 것은 "참여자 수"와 "막대 길이"뿐이라 0.7초에 한 번이면 충분하다.
 */
export function publishGameStateThrottled(
  creatorId: string,
  /**
   * 기본값은 **그 크리에이터의 지금 화면 상태**다 (GM-D).
   * 예전에는 참여가 들어온 회차를 고정해 다시 만들었다. 0.7초 사이에 그 회차가 끝났거나
   * 발표됐으면, 끝난 회차가 화면에 잠깐 다시 뜨거나 OPEN 상태가 RESULT 를 덮어썼다.
   */
  build: () => Promise<GameStudioState | null> = () => buildStudioState(creatorId),
) {
  if (pending.has(creatorId)) return;
  const timer = setTimeout(() => {
    pending.delete(creatorId);
    // GM-D: 만드는 사이에 더 새로운 상태(발표·종료 등 즉시 발행)가 심어졌으면 이 결과는 버린다.
    const generation = studioSnapshotGeneration(creatorId);
    build()
      .then((state) => {
        if (generation !== studioSnapshotGeneration(creatorId)) return;
        if (state) {
          // 참여자 수처럼 자주 바뀌는 값도 캐시에 심어 둔다. 심지 않으면 각 SSE 연결이
          // 2초 폴링에서 캐시에 남은 이전 숫자를 읽어 참여자 수가 뒤로 갔다 앞으로 간다.
          primeStudioStateCache(state.creatorId, state);
          publishGameState(state);
        }
      })
      .catch((e: Error) => logger.warn('게임 상태 발행 실패', { creatorId, message: e.message }));
  }, THROTTLE_MS);
  // 프로세스 종료를 막지 않는다.
  timer.unref?.();
  pending.set(creatorId, timer);
}

export function subscribeGame(creatorId: string, handler: (s: GameStudioState) => void): () => void {
  emitter.on(creatorId, handler);
  return () => emitter.off(creatorId, handler);
}
