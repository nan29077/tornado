import type Redis from 'ioredis';
import { env } from '@/lib/env';
import { logger } from '@/lib/logger';

/**
 * Redis 가 없는 환경에서 **로그를 조용히** 만든다.
 *
 * 왜 필요한가
 * -----------
 * 로컬 미리보기에는 Redis 가 없다. 그런데 `.env` 에 REDIS_URL 이 있으면 앱은 계속
 * 붙으려 하고, 붙지 못할 때마다 경고를 찍는다. 실제 로그가 이랬다.
 *
 * ```
 * warn  redis error            connect ECONNREFUSED 127.0.0.1:6379   ← 수십 줄
 * warn  overlay pub error      connect ECONNREFUSED 127.0.0.1:6379
 * warn  game sub error         connect ECONNREFUSED 127.0.0.1:6379
 * warn  게임 상태 Redis 전파 실패   Connection is closed.
 * warn  오버레이 이벤트 Redis 전파 실패. 다른 인스턴스의 오버레이는 이 알림을 받지 못한다.
 * ```
 *
 * **기능은 멀쩡하다.** 두 버스 모두 같은 프로세스 안에서 먼저 전달하고(emitter),
 * Redis 는 여러 대로 띄웠을 때만 쓰는 추가 경로다. 서버 한 대인 로컬에서는 없어도 된다.
 * 그런데 로그만 보면 **오버레이가 고장 난 것처럼 읽힌다.** 실제로 미리보기가 안 나오는
 * 문제를 쫓을 때 이 줄들이 계속 시선을 끌었다.
 *
 * 그래서 재접속을 포기한 시점에 **한 번만** 사람이 읽을 문장으로 알리고, 그 뒤로는
 * 조용히 인메모리 경로만 쓴다.
 */
export function quietRedisWhenUnavailable(
  client: Redis,
  label: string,
  onGiveUp: () => void,
): void {
  /**
   * **운영에서는 조용해지면 안 된다.**
   *
   * 조용히 포기하는 것은 "Redis 가 없어도 되는 환경" 에서만 옳다. 여러 대로 띄운 운영에서
   * Redis 가 끊기면 다른 인스턴스의 오버레이가 알림을 못 받으므로, 그 사실은 시끄럽게
   * 남아야 하고 클라이언트도 계속 살려 둬야 한다(붙으면 다시 쓴다).
   * 인메모리 폴백을 허용한 환경(로컬·테스트)에서만 조용해진다.
   */
  if (!env.allowInMemoryFallback) {
    client.on('error', (e: Error) => logger.warn(`redis error (${label})`, { message: e.message }));
    return;
  }

  let announced = false;

  const giveUp = () => {
    if (announced) return;
    announced = true;
    logger.info(
      `Redis 없이 동작합니다 (${label}). 서버가 한 대일 때는 문제가 없습니다 — ` +
        '실시간 전달은 이 프로세스 안에서 그대로 이뤄집니다. ' +
        '여러 대로 띄울 때만 Redis 가 필요합니다.',
    );
    onGiveUp();
    try {
      client.disconnect();
    } catch {
      /* 이미 끊긴 상태 */
    }
  };

  // 붙지 못한 채 재시도 한도를 다 쓰면 ioredis 가 'end' 를 낸다.
  client.on('end', giveUp);
  client.on('error', () => {
    // 개별 오류는 찍지 않는다. 같은 문장이 수십 줄 쌓이기만 한다.
    if (client.status === 'end') giveUp();
  });
}

/**
 * ioredis 재접속 정책 (2026-10-01).
 *
 * - 인메모리 폴백을 허용한 환경(로컬·테스트): 5번 시도 후 포기한다. Redis 가 아예 없는
 *   로컬에서 수천 번 재시도하며 로그와 EPIPE 를 쏟아내지 않게 하기 위함이다.
 * - 운영(폴백 없음): **포기하지 않는다.** 예전에는 운영도 5번 뒤 `null` 을 돌려
 *   ElastiCache 장애조치(수십 초) 한 번에 클라이언트가 영구히 닫혔고, 프로세스를
 *   재시작할 때까지 한도 검사·잠금·오버레이 전파가 모두 실패했다.
 *   최대 10초 간격으로 계속 재접속한다. 붙으면 구독도 ioredis 가 자동으로 복구한다.
 */
export function redisRetryStrategy(times: number): number | null {
  if (env.allowInMemoryFallback) return times > 5 ? null : Math.min(times * 300, 2000);
  return Math.min(times * 500, 10_000);
}

/**
 * 연결이 맺어진 **뒤에** 구독한다 (13차 점검, 2026-12-24).
 *
 * 버스용 클라이언트는 오프라인 큐를 끄고 쓴다(`enableOfflineQueue: false`). 그 상태에서
 * `new Redis()` 직후에 `subscribe` 를 부르면 아직 붙기 전이라 ioredis 가 곧바로
 * "Stream isn't writeable" 로 거절한다. 구독에 성공한 적이 없으니 자동 재구독 대상도 아니다.
 * 즉 **Redis 가 멀쩡히 떠 있어도 구독이 영영 걸리지 않았다.** 서버가 한 대일 때는 같은
 * 프로세스 안에서 전달하므로 티가 나지 않지만, 여러 대로 띄운 운영에서는 다른 인스턴스가
 * 처리한 후원 알림·게임 상태·오버레이 토큰 재발급이 이 인스턴스의 방송 화면에 도착하지 않는다.
 *
 * 'ready' 는 다시 붙을 때마다 나므로 재접속 뒤에도 구독이 유지된다(같은 채널을 다시 구독해도 무해하다).
 */
export function subscribeWhenReady(sub: Redis, channels: string[], label: string): void {
  const subscribe = () => {
    sub.subscribe(...channels).catch((e: Error) => logger.warn(`${label} subscribe 실패`, { message: e.message }));
  };
  sub.on('ready', subscribe);
  if (sub.status === 'ready') subscribe();
}

/**
 * 첫 연결이 끝날 때까지 잠깐 기다린다 (13차 점검, 2026-12-24).
 *
 * 인메모리 폴백을 허용한 환경은 "Redis 가 없으면 바로 폴백" 하려고 오프라인 큐를 끈다.
 * 그런데 Redis 가 **떠 있어도** 프로세스가 뜨자마자 보낸 첫 명령은 연결 전이라 실패하고,
 * 저장소가 그대로 인메모리로 강등된다. 강등되면 속도 제한이 보수적으로 전부 차단하므로
 * 시드의 샘플 후원이 통째로 빠졌다(Redis 를 띄운 개발·E2E 환경).
 *
 * 처음 붙는 중일 때만 기다린다. Redis 가 없으면 연결 거절이 바로 오므로 지연은 없다.
 * 이미 붙었다 끊긴 상태(reconnecting 등)는 기다리지 않는다 — 예전처럼 즉시 폴백한다.
 */
export function waitForFirstConnect(client: Redis, timeoutMs = 1500): Promise<void> {
  const status = client.status;
  if (status !== 'connecting' && status !== 'connect' && status !== 'wait') return Promise.resolve();
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const done = () => {
      if (timer) clearTimeout(timer);
      client.off('ready', done);
      client.off('error', done);
      client.off('close', done);
      client.off('end', done);
      resolve();
    };
    timer = setTimeout(done, timeoutMs);
    client.on('ready', done);
    client.on('error', done);
    client.on('close', done);
    client.on('end', done);
  });
}
