import { EventEmitter } from 'node:events';
import type Redis from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import { quietRedisWhenUnavailable, subscribeWhenReady, waitForFirstConnect } from '@/server/redis-quiet';

/**
 * Redis 가 없는 로컬에서 로그가 조용해야 한다.
 *
 * 실제 로그가 이랬다.
 * ```
 * warn  redis error          connect ECONNREFUSED 127.0.0.1:6379   ← 수십 줄
 * warn  overlay pub error    connect ECONNREFUSED 127.0.0.1:6379
 * warn  게임 상태 Redis 전파 실패  Connection is closed.
 * ```
 * 기능은 멀쩡했다(두 버스 모두 같은 프로세스 안에서 먼저 전달한다). 그런데 로그만 보면
 * 오버레이가 고장 난 것처럼 읽혀, 진짜 문제를 쫓는 동안 계속 시선을 끌었다.
 */

/** ioredis 흉내 — on/status/disconnect 만 있으면 된다. */
function fakeRedis(): Redis & { fire: (ev: string, arg?: unknown) => void; status: string } {
  const e = new EventEmitter();
  const client = {
    status: 'connecting',
    on(ev: string, fn: (...a: unknown[]) => void) {
      e.on(ev, fn);
      return client;
    },
    disconnect: vi.fn(),
    fire(ev: string, arg?: unknown) {
      e.emit(ev, arg);
    },
  };
  return client as unknown as Redis & { fire: (ev: string, arg?: unknown) => void; status: string };
}

describe('Redis 가 없을 때', () => {
  it('재접속을 포기하면 클라이언트를 놓고 조용해진다', () => {
    const client = fakeRedis();
    const giveUp = vi.fn();
    quietRedisWhenUnavailable(client, '게임 상태 발행', giveUp);

    // 연결 오류가 여러 번 나도 그것만으로는 포기하지 않는다(잠깐 끊긴 것일 수 있다).
    client.fire('error', new Error('connect ECONNREFUSED 127.0.0.1:6379'));
    client.fire('error', new Error('connect ECONNREFUSED 127.0.0.1:6379'));
    expect(giveUp).not.toHaveBeenCalled();

    // 재시도 한도를 다 쓰면 ioredis 가 'end' 를 낸다. 그때 한 번만 정리한다.
    client.fire('end');
    expect(giveUp).toHaveBeenCalledTimes(1);

    // 여러 번 나도 한 번만 알린다(같은 문장이 쌓이지 않게).
    client.fire('end');
    client.fire('end');
    expect(giveUp).toHaveBeenCalledTimes(1);
  });

  it('연결이 이미 끝난 뒤의 오류에서도 정리한다', () => {
    const client = fakeRedis();
    const giveUp = vi.fn();
    quietRedisWhenUnavailable(client, '후원 알림 발행', giveUp);

    client.status = 'end';
    client.fire('error', new Error('Connection is closed.'));
    expect(giveUp).toHaveBeenCalledTimes(1);
  });
});

/**
 * (13차 점검, 2026-12-24) Redis 가 **떠 있을 때** 생기던 두 가지.
 *
 * 1) 버스 구독: 오프라인 큐를 끈 클라이언트에 연결 전 subscribe 를 걸어 바로 거절됐다.
 *    한 번도 성공하지 못한 구독이라 자동 재구독도 되지 않아, 여러 대로 띄우면 다른 인스턴스의
 *    후원 알림·게임 상태가 이 인스턴스의 방송 화면에 도착하지 않았다.
 * 2) 저장소: 프로세스가 뜨자마자 보낸 첫 명령이 연결 전이라 실패해 인메모리로 강등됐고,
 *    강등 상태의 속도 제한이 시드의 샘플 후원을 전부 막았다.
 */

/** 연결 전에는 ioredis 처럼 명령을 거절하는 흉내 클라이언트 */
function connectingRedis() {
  const e = new EventEmitter();
  const client = {
    status: 'connecting',
    subscribe: vi.fn(() =>
      client.status === 'ready'
        ? Promise.resolve(1)
        : Promise.reject(new Error("Stream isn't writeable and enableOfflineQueue options is false")),
    ),
    on(ev: string, fn: (...a: unknown[]) => void) {
      e.on(ev, fn);
      return client;
    },
    off(ev: string, fn: (...a: unknown[]) => void) {
      e.off(ev, fn);
      return client;
    },
    listeners: (ev: string) => e.listenerCount(ev),
    fire(ev: string, arg?: unknown) {
      e.emit(ev, arg);
    },
  };
  return client;
}

describe('Redis 가 떠 있을 때 (13차 점검)', () => {
  it('구독은 연결된 뒤에 건다 — 연결 전에 걸어 거절당하지 않는다', () => {
    const sub = connectingRedis();
    subscribeWhenReady(sub as unknown as Redis, ['tornado:overlay', 'tornado:overlay:revoke'], 'overlay');
    expect(sub.subscribe).not.toHaveBeenCalled();

    sub.status = 'ready';
    sub.fire('ready');
    expect(sub.subscribe).toHaveBeenCalledTimes(1);
    expect(sub.subscribe).toHaveBeenCalledWith('tornado:overlay', 'tornado:overlay:revoke');
  });

  it('다시 붙을 때마다 구독을 다시 건다', () => {
    const sub = connectingRedis();
    subscribeWhenReady(sub as unknown as Redis, ['tornado:overlay:game'], 'game');
    sub.status = 'ready';
    sub.fire('ready');
    sub.fire('ready');
    expect(sub.subscribe).toHaveBeenCalledTimes(2);
  });

  it('이미 연결된 클라이언트는 바로 구독한다', () => {
    const sub = connectingRedis();
    sub.status = 'ready';
    subscribeWhenReady(sub as unknown as Redis, ['tornado:overlay:game'], 'game');
    expect(sub.subscribe).toHaveBeenCalledTimes(1);
  });

  it('두 버스 모두 연결 전 구독을 쓰지 않는다', async () => {
    const fs = await import('node:fs');
    for (const file of ['src/server/services/overlay-bus.ts', 'src/server/services/game-bus.ts']) {
      const src = fs.readFileSync(file, 'utf8');
      expect(src, file).toContain('subscribeWhenReady(sub,');
      expect(src, file).not.toMatch(/sub\.subscribe\(/);
    }
  });

  it('첫 연결이 끝날 때까지 기다렸다가 명령을 보낸다', async () => {
    const client = connectingRedis();
    let resolved = false;
    const waiting = waitForFirstConnect(client as unknown as Redis, 5000).then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);

    client.status = 'ready';
    client.fire('ready');
    await waiting;
    expect(resolved).toBe(true);
    // 기다리려고 붙인 리스너는 남기지 않는다
    expect(client.listeners('ready') + client.listeners('error') + client.listeners('close') + client.listeners('end')).toBe(0);
  });

  it('Redis 가 없으면(연결 거절) 기다리지 않고 바로 폴백으로 넘어간다', async () => {
    const client = connectingRedis();
    const waiting = waitForFirstConnect(client as unknown as Redis, 5000);
    client.fire('error', new Error('connect ECONNREFUSED 127.0.0.1:6379'));
    await expect(waiting).resolves.toBeUndefined();
  });

  it('이미 붙어 있거나 끊겨 재접속 중이면 기다리지 않는다', async () => {
    for (const status of ['ready', 'reconnecting', 'end', 'close']) {
      const client = connectingRedis();
      client.status = status;
      await waitForFirstConnect(client as unknown as Redis, 5000);
      expect(client.listeners('ready'), status).toBe(0);
    }
  });

  it('붙지도 거절되지도 않으면 제한 시간 뒤에 넘어간다', async () => {
    vi.useFakeTimers();
    try {
      const client = connectingRedis();
      let resolved = false;
      void waitForFirstConnect(client as unknown as Redis, 1500).then(() => {
        resolved = true;
      });
      await vi.advanceTimersByTimeAsync(1499);
      expect(resolved).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(resolved).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
