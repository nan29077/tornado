import { EventEmitter } from 'node:events';
import Redis from 'ioredis';
import { env } from '@/lib/env';
import { logger } from '@/lib/logger';
import { quietRedisWhenUnavailable, redisRetryStrategy, subscribeWhenReady } from '@/server/redis-quiet';
import { closeStaleOverlayConnections } from '@/server/services/overlay-connections';
import { primeOverlayTokenHash } from '@/server/services/overlay-token-check';

/**
 * 오버레이 실시간 이벤트 버스 (SSE 백엔드).
 *
 * - 단일 인스턴스: 인메모리 EventEmitter
 * - 다중 인스턴스(AWS ECS/EKS 등): Redis Pub/Sub 로 브로드캐스트
 *
 * 결제 성공 이벤트만 이 버스에 올린다. 결제 실패 건은 절대 올리지 않는다.
 */

/**
 * 표시 설정은 페이로드에 함께 실어 보낸다.
 * OBS 브라우저 소스와 스튜디오 미리보기는 한 번 열면 방송이 끝날 때까지 그대로 떠 있으므로,
 * 페이지를 열 때 읽은 값만 쓰면 테마·위치를 바꿔 저장해도 새로 고침하기 전까지 반영되지 않는다.
 * 이벤트마다 현재 설정을 실어 보내면 브라우저 소스를 다시 로드하지 않아도 즉시 적용된다.
 */
export interface OverlayEventPayload {
  eventId: string;
  creatorId: string;
  donationId: string | null;
  donorName: string;
  amount: string;
  message: string;
  sticker: string;
  /// 금액 구간에서 고른 파티클 효과 (NONE | HEART | STAR | FIREWORK | CONFETTI | COIN)
  effect: string;
  /// 후원자명 + 메시지 배너를 띄울지 여부
  banner: boolean;
  /// 적용된 금액 구간 이름. 구간을 쓰지 않으면 빈 문자열.
  tierLabel: string;
  tts: {
    enabled: boolean;
    text: string;
    voice: string;
    speed: number;
    pitch: number;
    volume: number;
  } | null;
  /// 음성 합성 위치. browser = 오버레이 브라우저(Web Speech API), server = 서버 합성 mp3
  ttsMode: 'browser' | 'server';
  /// 효과음 재생 여부와 음량(0~100). 오버레이가 Web Audio 로 직접 합성한다.
  soundEnabled: boolean;
  soundVolume: number;
  durationMs: number;
  /// 알림 배너 테마 (TORNADO | MINIMAL | NEON)
  theme: string;
  /// 알림 배너 표시 위치 (TOP_LEFT ... BOTTOM_RIGHT)
  position: string;
  /// 메시지 최대 표시 글자 수
  maxMessageLen: number;
  /// 감사 텍스트 등장 애니메이션 (AUTO | SLIDE_UP | SLIDE_DOWN | BOUNCE | TYPEWRITER | FADE_ZOOM | SHAKE)
  /// AUTO 면 오버레이가 아래 effectLevel 에 맞춰 자동으로 고른다.
  textAnim: string;
  /// 연출 단계 1~5 (2026-11-12 부터 5단계). 금액과 연속 후원 상승으로 정해진다.
  /// 파티클 수·색, 캐릭터 등장 여부와 크기, 화면 테두리 빛나기, 회오리 연출이 이 값으로 갈린다.
  effectLevel: number;
  /// 연속 후원 상승 전 단계. effectLevel 과 다르면 연속 후원으로 단계가 오른 것이다.
  baseLevel?: number;
  /// 서버가 후원자 식별값으로 센 연속 후원 횟수(이번 건 포함). 값이 있으면 오버레이는
  /// 표시 이름으로 세지 않고 이 값을 쓴다. 후원자를 구분하는 정보는 싣지 않는다.
  comboCount?: number;
  /// 가벼운 효과 모드. 저사양 방송 PC 를 위해 파티클과 화면 전체 연출을 줄인다.
  lightEffects?: boolean;
  /// 배치 미세 조정(캔버스 대비 백분율 이동 + 크기 배율 %). 이벤트마다 실어 보내므로
  /// 스튜디오에서 저장하면 브라우저 소스를 다시 로드하지 않아도 다음 알림부터 적용된다.
  offsetX: number;
  offsetY: number;
  scalePct: number;
  /// 오버레이 표시 스위치. false 면 방송 화면(브라우저 소스)에서는 재생하지 않는다.
  enabled: boolean;
  occurredAt: string;
  isTest: boolean;
  /**
   * 스튜디오 미리보기에만 보내는 알림(OV-6). 방송용(OBS) 연결에는 전달하지 않는다.
   * 금액 구간 [미리보기]가 경고 없이 실제 방송에 나가던 문제를 막는다.
   */
  previewOnly?: boolean;
  /**
   * [OV-B] 익명 표시 여부(후원자 익명 선택 또는 크리에이터의 익명 처리 설정).
   * 익명 후원은 표시명이 모두 '익명의 후원자'라 이름으로 콤보를 세면 서로 다른 후원자가 하나의 콤보로
   * 합쳐진다. 오버레이는 이 값이 true 면 콤보를 잇지 않는다. 후원자를 구분하는 정보는 싣지 않는다.
   */
  anonymous?: boolean;
}

const CHANNEL = 'tornado:overlay';
/**
 * [OV-1] 오버레이 토큰 재발급 알림 채널.
 * 재발급한 인스턴스만 자기 연결을 끊으면, 다른 인스턴스에 붙은 유출 OBS 는 계속 후원 알림을 받는다.
 * 후원 알림과 같은 Redis 연결을 쓰되 채널을 나눠 후원 알림 처리에 섞이지 않게 한다.
 */
const REVOKE_CHANNEL = 'tornado:overlay:revoke';

/** 재발급 알림 본문. 토큰 원문은 싣지 않는다(해시만). */
interface OverlayRevokeMessage {
  creatorId: string;
  tokenHash: string | null;
}

const globalForBus = globalThis as unknown as {
  overlayEmitter?: EventEmitter;
  overlayPub?: Redis;
  overlaySub?: Redis;
  overlayRecentLocalEventIds?: Set<string>;
  overlayTtsGrants?: Map<string, OverlayTtsGrant>;
};

/**
 * 서버 TTS 합성 허가.
 *
 * 오버레이가 서버 합성 mp3 를 받아 갈 때, 예전에는 읽을 문장을 쿼리로 직접 보냈다.
 * 그러면 오버레이 토큰(OBS 브라우저 소스 URL 에 늘 노출되는 값)을 아는 사람이
 * 아무 문장이나 무제한으로 유료 합성시킬 수 있고, 후원 메시지에 적용한 금칙어도
 * 이 경로에서는 아무 의미가 없었다.
 *
 * 그래서 "무엇을 읽어도 되는지" 를 서버가 정한다.
 * 실제로 발행된 이벤트의 문장만 기억해 두고, 합성 요청은 eventId 로만 받는다.
 */
export interface OverlayTtsGrant {
  creatorId: string;
  text: string;
  voice: string;
  speed: number;
  pitch: number;
  volume: number;
  expiresAt: number;
}

/**
 * 이벤트가 화면에 뜨고 재생될 때까지 필요한 시간.
 * 2026-10-01: 5분 → 30분(OV-12). 후원이 몰리면 대기열 뒤쪽 알림이 5분 넘게 기다렸다가 재생되는데,
 * 그때 허가가 만료돼 합성이 거절되고 OBS 가 무음이 됐다.
 */
const TTS_GRANT_TTL_MS = 30 * 60 * 1000;
const TTS_GRANT_MAX = 500;

const ttsGrants = globalForBus.overlayTtsGrants ?? new Map<string, OverlayTtsGrant>();
globalForBus.overlayTtsGrants = ttsGrants;

/**
 * 발행된 이벤트의 TTS 문장을 기억한다.
 * 발행한 인스턴스와 Redis 로 이벤트를 넘겨받은 인스턴스 양쪽에서 부른다.
 * 어느 인스턴스로 합성 요청이 들어와도 답할 수 있어야 하기 때문이다.
 */
function rememberTtsGrant(payload: OverlayEventPayload) {
  const tts = payload.tts;
  if (!tts?.enabled || !tts.text) return;

  const now = Date.now();
  for (const [id, grant] of ttsGrants) {
    if (grant.expiresAt <= now) ttsGrants.delete(id);
  }
  while (ttsGrants.size >= TTS_GRANT_MAX) {
    const oldest = ttsGrants.keys().next().value;
    if (!oldest) break;
    ttsGrants.delete(oldest);
  }

  ttsGrants.set(payload.eventId, {
    creatorId: payload.creatorId,
    text: tts.text,
    voice: tts.voice,
    speed: tts.speed,
    pitch: tts.pitch,
    volume: tts.volume,
    expiresAt: now + TTS_GRANT_TTL_MS,
  });
}

/**
 * 합성해도 되는 문장을 돌려준다. 모르는 이벤트거나 만료됐으면 null.
 * 재생 재시도를 위해 한 번 쓰고 지우지는 않는다 (TTL 과 호출 빈도 제한으로 충분하다).
 */
export function findOverlayTtsGrant(eventId: string, creatorId: string): OverlayTtsGrant | null {
  const grant = ttsGrants.get(eventId);
  if (!grant) return null;
  if (grant.creatorId !== creatorId) return null;
  if (grant.expiresAt <= Date.now()) {
    ttsGrants.delete(eventId);
    return null;
  }
  return grant;
}

const emitter =
  globalForBus.overlayEmitter ??
  (() => {
    const e = new EventEmitter();
    e.setMaxListeners(0);
    return e;
  })();
globalForBus.overlayEmitter = emitter;

/**
 * 이 프로세스가 직접 발행한 이벤트 ID 기록.
 * Redis Pub/Sub 로 자기 자신에게 되돌아온 메시지를 중복 재생하지 않기 위해 사용한다.
 * Redis 구독 핸들러는 최초 모듈 인스턴스의 클로저에 남으므로, 개발 서버(HMR)에서 모듈이
 * 다시 로드돼도 같은 집합을 보도록 globalThis 에 보관한다.
 */
const recentLocalEventIds = globalForBus.overlayRecentLocalEventIds ?? new Set<string>();
globalForBus.overlayRecentLocalEventIds = recentLocalEventIds;
const RECENT_LOCAL_MAX = 1000;

function ensureRedis() {
  if (!env.redisUrl) return;
  if (globalForBus.overlayPub && globalForBus.overlaySub) return;
  try {
    // redis.ts 와 동일한 안전 설정:
    //  - enableOfflineQueue: false  → 연결 끊김 중 쌓인 명령을 flush 할 때 EPIPE 가 프로세스 예외로 터지는 것을 방지
    //  - retryStrategy: 로컬은 5회 제한(EPIPE 폭주 방지), 운영은 무제한 재접속 (redisRetryStrategy)
    const retryStrategy = redisRetryStrategy;
    const pub = new Redis(env.redisUrl, { maxRetriesPerRequest: 2, enableOfflineQueue: false, retryStrategy });
    const sub = new Redis(env.redisUrl, { maxRetriesPerRequest: 2, enableOfflineQueue: false, retryStrategy });
    quietRedisWhenUnavailable(pub, '후원 알림 발행', () => {
      globalForBus.overlayPub = undefined;
    });
    quietRedisWhenUnavailable(sub, '후원 알림 구독', () => {
      globalForBus.overlaySub = undefined;
    });
    // 연결된 뒤에 구독한다. 오프라인 큐를 끈 채 연결 전에 구독하면 바로 거절되어 구독이 영영 걸리지 않는다 (13차 점검)
    subscribeWhenReady(sub, [CHANNEL, REVOKE_CHANNEL], 'overlay');
    sub.on('message', (ch: string, raw: string) => handleOverlayBusMessage(ch, raw));
    globalForBus.overlayPub = pub;
    globalForBus.overlaySub = sub;
  } catch (e) {
    logger.warn('Overlay Redis 연결 실패. 인메모리 버스만 사용합니다.', { message: (e as Error).message });
  }
}

/**
 * Redis 로 받은 메시지 처리. 다른 인스턴스가 보낸 메시지를 흉내 내는 테스트에서도 쓴다.
 */
export function handleOverlayBusMessage(channel: string, raw: string): void {
  try {
    if (channel === REVOKE_CHANNEL) {
      const msg = JSON.parse(raw) as OverlayRevokeMessage;
      if (!msg?.creatorId) return;
      applyOverlayRevoke(msg.creatorId, msg.tokenHash ?? null);
      return;
    }
    const payload = JSON.parse(raw) as OverlayEventPayload;
    // 이 프로세스에서 이미 로컬로 전달한 이벤트가 Redis 를 거쳐 되돌아온 경우 중복 재생을 막는다.
    if (recentLocalEventIds.has(payload.eventId)) return;
    // 이 인스턴스로 합성 요청이 들어올 수 있으므로 재생 여부와 무관하게 문장은 기억해 둔다.
    rememberTtsGrant(payload);
    emitter.emit(payload.creatorId, payload);
  } catch {
    /* ignore */
  }
}

/** 이 프로세스의 연결 중 현재 토큰과 다른 것을 끊고, 토큰 재확인 캐시도 새 값으로 바꾼다. */
function applyOverlayRevoke(creatorId: string, tokenHash: string | null): number {
  primeOverlayTokenHash(creatorId, tokenHash);
  return closeStaleOverlayConnections(creatorId, tokenHash);
}

ensureRedis();

/**
 * [OV-1] 오버레이 토큰 재발급을 모든 인스턴스에 알린다.
 *
 * - 이 프로세스: 즉시 끊는다(Redis 가 없어도 단일 인스턴스는 이것으로 충분하다).
 * - 다른 인스턴스: Redis 로 알려 각자 끊게 한다. 자기 자신에게 되돌아온 알림은 이미 끊은 뒤라
 *   아무 일도 일어나지 않는다(현재 해시와 같은 연결만 남아 있다).
 * - Redis 전파가 실패해도 각 스트림이 하트비트마다 토큰을 다시 확인하므로 20초 안에 끊긴다.
 *
 * @returns 이 프로세스에서 끊은 연결 수
 */
export function revokeOverlayToken(creatorId: string, currentTokenHash: string): number {
  const closed = applyOverlayRevoke(creatorId, currentTokenHash);
  const message: OverlayRevokeMessage = { creatorId, tokenHash: currentTokenHash };
  globalForBus.overlayPub?.publish(REVOKE_CHANNEL, JSON.stringify(message)).catch((e: Error) => {
    logger.warn('오버레이 토큰 재발급 Redis 전파 실패. 다른 인스턴스는 하트비트 재확인으로 끊는다.', {
      creatorId,
      redisStatus: globalForBus.overlayPub?.status ?? 'none',
      message: e.message,
    });
  });
  return closed;
}


export function publishOverlayEvent(payload: OverlayEventPayload) {
  // 항상 로컬 구독자(같은 프로세스의 SSE 연결)에게 즉시 전달한다.
  // 기존에는 REDIS_URL 이 설정돼 있으면 Redis 로만 발행했는데, Redis 서버가 내려가 있으면
  // publish 실패가 조용히 무시되어 오버레이가 아무 이벤트도 받지 못했다.
  // 로컬 전달을 기본으로 하고, Redis 는 다중 인스턴스 브로드캐스트 용도로만 추가 발행한다.
  recentLocalEventIds.add(payload.eventId);
  if (recentLocalEventIds.size > RECENT_LOCAL_MAX) {
    const oldest = recentLocalEventIds.values().next().value;
    if (oldest) recentLocalEventIds.delete(oldest);
  }
  rememberTtsGrant(payload);
  emitter.emit(payload.creatorId, payload);

  // 다른 인스턴스로의 전파 실패는 조용히 넘기면 안 된다.
  // OBS 쪽 SSE 연결은 끊기지 않고 살아 있으므로 재연결도, 누락분 재전송도 일어나지 않는다.
  // 그러면 그 후원 알림은 그 화면에 영영 뜨지 않는데 결제·정산은 정상이라 아무도 눈치채지 못한다.
  // 최소한 흔적은 남겨서 사후에 추적할 수 있게 한다.
  //
  // 다만 심각도는 나눈다.
  // Redis 가 아예 연결되지 않은 상태(로컬 개발처럼 Redis 를 안 띄운 경우)는
  // 이미 'redis error' 로 따로 찍히고 있고, 단일 인스턴스에서는 인메모리 전달만으로 충분하다.
  // 이 경우까지 error 로 남기면 후원 한 건마다 빨간 줄이 쌓여 진짜 오류가 묻힌다.
  // 연결은 살아 있는데 발행만 실패한 경우가 진짜 위험한 상황이다.
  globalForBus.overlayPub?.publish(CHANNEL, JSON.stringify(payload)).catch((e: Error) => {
    const connected = globalForBus.overlayPub?.status === 'ready';
    const log = connected ? logger.error : logger.warn;
    log('오버레이 이벤트 Redis 전파 실패. 다른 인스턴스의 오버레이는 이 알림을 받지 못한다.', {
      eventId: payload.eventId,
      creatorId: payload.creatorId,
      donationId: payload.donationId,
      redisStatus: globalForBus.overlayPub?.status ?? 'none',
      message: e.message,
    });
  });
}

export function subscribeOverlay(creatorId: string, handler: (p: OverlayEventPayload) => void): () => void {
  emitter.on(creatorId, handler);
  return () => emitter.off(creatorId, handler);
}
