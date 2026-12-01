import { prisma } from '@/server/db';
import { kv } from '@/server/redis';
import { env } from '@/lib/env';
import { logger } from '@/lib/logger';
import { decrypt, encrypt, generateToken, safeEqual, tokenHash } from '@/lib/crypto';
import { newId } from '@/lib/id';
import { kstDateKey } from '@/lib/datetime';
import type { FacebookActiveLive, FacebookAdapter, FacebookPage } from '@/server/adapters/facebook';
import type { FacebookMode } from './facebook-settings';

/**
 * 페이스북 페이지 연결 공용 처리 (2026-12-01).
 *
 * 유튜브 연결(services/youtube-connection.ts)과 같은 원칙을 처음부터 적용한다.
 *  - OAuth state 는 1회성이다(서명 + 세션 일치 + 미사용 확인 후 소비).
 *  - 토큰은 암호화해 보관하고 화면·로그에 남기지 않는다.
 *  - 연결 해제는 페이스북 쪽 권한 회수 + 우리 토큰 폐기를 함께 한다.
 */

// ---------------------------------------------------------------------------
// OAuth state (1회성 · 만료 있음)
// ---------------------------------------------------------------------------

const OAUTH_STATE_TTL_SEC = 600;

function stateKey(creatorId: string, nonce: string) {
  return `fb:oauth:${creatorId}:${nonce}`;
}

export async function createFacebookOAuthState(creatorId: string): Promise<string> {
  const nonce = generateToken(16);
  await kv.set(stateKey(creatorId, nonce), '1', OAUTH_STATE_TTL_SEC);
  const payload = `${creatorId}.${nonce}`;
  return `${payload}.${tokenHash(`fb:${payload}`)}`;
}

export type FacebookOAuthStateResult =
  | { ok: true; creatorId: string }
  | { ok: false; reason: 'MALFORMED' | 'SIGNATURE' | 'MISMATCH' | 'USED_OR_EXPIRED' };

/** state 를 검증하고 **소비**한다. 유튜브 state 와 서명 접두사가 달라 서로 바꿔 쓸 수 없다. */
export async function consumeFacebookOAuthState(state: string, sessionCreatorId: string): Promise<FacebookOAuthStateResult> {
  const parts = (state ?? '').split('.');
  if (parts.length !== 3) return { ok: false, reason: 'MALFORMED' };
  const [creatorId, nonce, signature] = parts;
  if (!creatorId || !nonce || !signature) return { ok: false, reason: 'MALFORMED' };
  if (!safeEqual(tokenHash(`fb:${creatorId}.${nonce}`), signature)) return { ok: false, reason: 'SIGNATURE' };
  if (creatorId !== sessionCreatorId) return { ok: false, reason: 'MISMATCH' };

  const key = stateKey(creatorId, nonce);
  const exists = await kv.get(key).catch(() => null);
  if (!exists) return { ok: false, reason: 'USED_OR_EXPIRED' };
  await kv.del(key).catch(() => undefined);
  return { ok: true, creatorId };
}

/** 댓글 등록에 꼭 필요한 권한이 모두 허용됐는지. */
export function hasRequiredFacebookScopes(scopes: string[] | null | undefined): boolean {
  const granted = new Set((scopes ?? []).map((s) => s.trim()).filter(Boolean));
  return env.facebook.requiredScopes.every((s) => granted.has(s));
}

// ---------------------------------------------------------------------------
// 페이지 고르기 (관리하는 페이지가 여러 개일 때)
// ---------------------------------------------------------------------------

const PICK_TTL_SEC = 600;

interface PendingPick {
  provider: FacebookMode;
  userAccessToken: string;
  scopes: string[];
  pages: FacebookPage[];
}

function pickKey(creatorId: string, nonce: string) {
  return `fb:pick:${creatorId}:${nonce}`;
}

/** 로그인은 끝났지만 페이지를 아직 고르지 않은 상태를 잠깐 보관한다. 토큰이 들어 있으므로 통째로 암호화한다. */
export async function savePendingFacebookPick(creatorId: string, pending: PendingPick): Promise<string> {
  const nonce = generateToken(16);
  await kv.set(pickKey(creatorId, nonce), encrypt(JSON.stringify(pending)), PICK_TTL_SEC);
  return nonce;
}

async function loadPendingPick(creatorId: string, nonce: string): Promise<PendingPick | null> {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(nonce)) return null;
  const raw = await kv.get(pickKey(creatorId, nonce)).catch(() => null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(decrypt(String(raw))) as PendingPick;
    if (!parsed || !Array.isArray(parsed.pages)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 화면에 보여 줄 페이지 목록(토큰 제외). */
export async function listPendingFacebookPages(
  creatorId: string,
  nonce: string,
): Promise<Array<{ pageId: string; name: string; pictureUrl: string | null }> | null> {
  const pending = await loadPendingPick(creatorId, nonce);
  if (!pending) return null;
  return pending.pages.map((p) => ({ pageId: p.pageId, name: p.name, pictureUrl: p.pictureUrl ?? null }));
}

/** 고른 페이지로 연결을 확정하고 보관분을 지운다. */
export async function completePendingFacebookPick(
  creatorId: string,
  nonce: string,
  pageId: string,
): Promise<{ ok: true; pageName: string } | { ok: false; reason: 'EXPIRED' | 'PAGE_NOT_FOUND' }> {
  const pending = await loadPendingPick(creatorId, nonce);
  if (!pending) return { ok: false, reason: 'EXPIRED' };
  const page = pending.pages.find((p) => p.pageId === pageId);
  if (!page) return { ok: false, reason: 'PAGE_NOT_FOUND' };
  await saveFacebookConnection({ creatorId, provider: pending.provider, page, userAccessToken: pending.userAccessToken, scopes: pending.scopes });
  await kv.del(pickKey(creatorId, nonce)).catch(() => undefined);
  return { ok: true, pageName: page.name };
}

// ---------------------------------------------------------------------------
// 연결 저장 · 해제
// ---------------------------------------------------------------------------

export async function saveFacebookConnection(input: {
  creatorId: string;
  provider: FacebookMode;
  page: FacebookPage;
  userAccessToken: string;
  scopes: string[];
}) {
  const data = {
    provider: input.provider,
    pageId: input.page.pageId,
    pageName: input.page.name,
    pageThumb: input.page.pictureUrl ?? null,
    pageTokenEnc: encrypt(input.page.pageAccessToken),
    userTokenEnc: input.userAccessToken ? encrypt(input.userAccessToken) : '',
    scope: input.scopes.join(' '),
    status: 'CONNECTED' as const,
    lastError: null,
    lastCheckedAt: new Date(),
  };
  // 페이지가 바뀌면 이전 페이지의 방송 캐시는 쓸 수 없다.
  await invalidateFacebookLiveCache(input.creatorId);
  return prisma.facebookConnection.upsert({
    where: { creatorId: input.creatorId },
    // 송출 스위치(chatEnabled)는 재연결해도 크리에이터가 정해 둔 값을 유지한다.
    create: { id: newId(), creatorId: input.creatorId, ...data },
    update: data,
  });
}

/**
 * 연결 해제. 페이스북 쪽 앱 권한을 회수하고 토큰 암호문을 지운다.
 * 회수 호출이 실패해도 우리 토큰 폐기는 반드시 진행한다.
 */
export async function revokeFacebookConnection(input: {
  connectionId: string;
  creatorId: string;
  userTokenEnc: string;
  adapter: FacebookAdapter | null;
  reason: string;
}): Promise<{ providerRevoked: boolean }> {
  let providerRevoked = false;
  if (input.adapter && input.userTokenEnc) {
    try {
      const res = await input.adapter.revoke(decrypt(input.userTokenEnc));
      providerRevoked = Boolean(res.ok);
      if (!res.ok) logger.warn('페이스북 권한 회수 실패(로컬 토큰은 폐기함)', { code: res.code ?? null });
    } catch (e) {
      logger.warn('페이스북 권한 회수 호출 실패(로컬 토큰은 폐기함)', { message: (e as Error)?.message });
    }
  }
  await prisma.facebookConnection.update({
    where: { id: input.connectionId },
    data: { status: 'REVOKED', pageTokenEnc: '', userTokenEnc: '', lastError: input.reason, lastCheckedAt: new Date() },
  });
  await invalidateFacebookLiveCache(input.creatorId);
  return { providerRevoked };
}

/**
 * 페이스북이 "이 토큰은 더 못 쓴다"고 확정한 오류인가.
 * 190 = 토큰 만료·회수, 102 = 세션 만료. 이 경우 사람이 다시 연결해야 한다.
 */
export function isFacebookTokenInvalid(code: string | null | undefined): boolean {
  const c = String(code ?? '');
  return c === '190' || c === '102';
}

/** 권한 부족(10 · 200번대). 재시도해도 같은 결과라 사람이 고쳐야 한다. */
export function isFacebookPermissionError(code: string | null | undefined): boolean {
  const n = Number(code);
  return n === 10 || (n >= 200 && n <= 299);
}

/** 토큰이 회수된 것으로 확정됐을 때 연결을 재연결 필요 상태로 올린다. */
export async function markFacebookConnectionRevoked(connectionId: string, creatorId: string, message?: string) {
  await prisma.facebookConnection
    .update({
      where: { id: connectionId },
      data: { status: 'REVOKED', lastError: message ?? '페이스북이 연결 권한을 만료·회수했습니다.', lastCheckedAt: new Date() },
    })
    .catch(() => undefined);
  await invalidateFacebookLiveCache(creatorId);
}

// ---------------------------------------------------------------------------
// 진행 중 라이브 방송
// ---------------------------------------------------------------------------

export type FacebookLiveResult =
  | { ok: true; live: FacebookActiveLive }
  | { ok: false; reason: 'NO_ACTIVE_LIVE' | 'LIVE_LOOKUP_FAILED' | 'TOKEN_REVOKED' | 'PERMISSION_DENIED'; message?: string };

interface CachedLive {
  liveVideoId: string;
  videoId: string | null;
  title: string;
  status: string;
  startedAt: string | null;
}

function liveCacheKey(creatorId: string) {
  return `fb:live:${creatorId}`;
}

export async function invalidateFacebookLiveCache(creatorId: string) {
  await kv.del(liveCacheKey(creatorId)).catch(() => undefined);
}

/**
 * 진행 중인 페이지 라이브 방송을 찾는다. 짧은 TTL 동안 결과를 재사용한다.
 * (후원 1건마다 조회하면 그 왕복 시간이 그대로 후원 처리 지연이 된다)
 */
export async function resolveActiveFacebookLive(
  conn: { id: string; creatorId: string; pageId: string },
  pageAccessToken: string,
  adapter: FacebookAdapter,
): Promise<FacebookLiveResult> {
  const key = liveCacheKey(conn.creatorId);
  if (env.facebook.liveCacheSec > 0) {
    const raw = await kv.get(key).catch(() => null);
    if (raw) {
      try {
        const c = JSON.parse(String(raw)) as CachedLive;
        return {
          ok: true,
          live: { liveVideoId: c.liveVideoId, videoId: c.videoId, title: c.title, status: c.status, startedAt: c.startedAt ? new Date(c.startedAt) : undefined },
        };
      } catch {
        await kv.del(key).catch(() => undefined);
      }
    }
  }

  const res = await adapter.findActiveLive(conn.pageId, pageAccessToken);
  if (!res.ok) {
    if (isFacebookTokenInvalid(res.code)) {
      await markFacebookConnectionRevoked(conn.id, conn.creatorId, res.message);
      return { ok: false, reason: 'TOKEN_REVOKED', message: res.message };
    }
    await prisma.facebookConnection
      .update({ where: { id: conn.id }, data: { lastError: res.message ?? '라이브 방송 조회 실패', lastCheckedAt: new Date() } })
      .catch(() => undefined);
    logger.warn('페이스북 라이브 방송 조회 실패', { creatorId: conn.creatorId, code: res.code ?? null });
    if (isFacebookPermissionError(res.code)) return { ok: false, reason: 'PERMISSION_DENIED', message: res.message };
    return { ok: false, reason: 'LIVE_LOOKUP_FAILED', message: res.message };
  }

  const data = res.data;
  if (!data) {
    await kv.del(key).catch(() => undefined);
    // 끝난 방송이 "진행 중"으로 남지 않게 종료 시각을 남긴다.
    await prisma.facebookLiveVideo
      .updateMany({ where: { creatorId: conn.creatorId, endedAt: null }, data: { endedAt: new Date(), status: 'ENDED' } })
      .catch(() => undefined);
    return { ok: false, reason: 'NO_ACTIVE_LIVE' };
  }

  if (env.facebook.liveCacheSec > 0) {
    const payload: CachedLive = {
      liveVideoId: data.liveVideoId,
      videoId: data.videoId,
      title: data.title,
      status: data.status,
      startedAt: data.startedAt ? data.startedAt.toISOString() : null,
    };
    await kv.set(key, JSON.stringify(payload), env.facebook.liveCacheSec).catch(() => undefined);
  }
  return { ok: true, live: data };
}

export async function upsertFacebookLiveRow(creatorId: string, data: FacebookActiveLive) {
  // 다른 방송이 "진행 중"으로 남아 있으면 닫는다(방송을 끊었다 다시 켠 경우).
  await prisma.facebookLiveVideo
    .updateMany({
      where: { creatorId, endedAt: null, NOT: { liveVideoId: data.liveVideoId } },
      data: { endedAt: new Date(), status: 'ENDED' },
    })
    .catch(() => undefined);
  return prisma.facebookLiveVideo.upsert({
    where: { creatorId_liveVideoId: { creatorId, liveVideoId: data.liveVideoId } },
    create: {
      id: newId(),
      creatorId,
      liveVideoId: data.liveVideoId,
      videoId: data.videoId,
      title: data.title || null,
      status: data.status,
      startedAt: data.startedAt ?? null,
    },
    update: { videoId: data.videoId, title: data.title || null, status: data.status, detectedAt: new Date(), endedAt: null },
  });
}

// ---------------------------------------------------------------------------
// 전송 상한
// ---------------------------------------------------------------------------

const DAY_TTL_SEC = 60 * 60 * 30;
const MINUTE_TTL_SEC = 120;

export interface FacebookRateTicket {
  keys: Array<{ key: string; ttl: number }>;
}

/**
 * 전송 1건을 선점한다. 상한을 넘으면 올린 카운터를 되돌리고 null 을 돌려준다.
 * 상한이 모두 0(없음)이면 카운터만 올린다(오늘 전송 건수 표시에 쓴다).
 * 카운터 저장소 장애 시에는 보내지 않는다(전송은 결제와 분리돼 있어 막아도 결제는 그대로다).
 */
export async function reserveFacebookSend(creatorId: string, now = new Date()): Promise<FacebookRateTicket | null> {
  const day = kstDateKey(now);
  const minute = Math.floor(now.getTime() / 60_000);
  const buckets: Array<{ key: string; ttl: number; limit: number }> = [
    { key: `fb:sent:${day}`, ttl: DAY_TTL_SEC, limit: env.facebook.dailyLimit },
    { key: `fb:sent:creator:${creatorId}:${day}`, ttl: DAY_TTL_SEC, limit: env.facebook.creatorDailyLimit },
    { key: `fb:sent:creator:${creatorId}:m:${minute}`, ttl: MINUTE_TTL_SEC, limit: env.facebook.creatorPerMinuteLimit },
  ];
  const applied: Array<{ key: string; ttl: number }> = [];
  try {
    for (const b of buckets) {
      const after = await kv.incrBy(b.key, 1, b.ttl);
      applied.push({ key: b.key, ttl: b.ttl });
      if (b.limit > 0 && after > b.limit) {
        for (const done of applied) await kv.incrBy(done.key, -1, done.ttl).catch(() => 0);
        return null;
      }
    }
    return { keys: applied };
  } catch (e) {
    for (const done of applied) await kv.incrBy(done.key, -1, done.ttl).catch(() => 0);
    logger.warn('페이스북 전송 카운터 실패로 전송 보류', { message: (e as Error)?.message });
    return null;
  }
}

/** 보내지 못했으면 선점을 되돌린다. */
export async function releaseFacebookSend(ticket: FacebookRateTicket | null): Promise<void> {
  if (!ticket) return;
  for (const k of ticket.keys) await kv.incrBy(k.key, -1, k.ttl).catch(() => 0);
}

export async function getFacebookSendUsage(creatorId?: string): Promise<{ today: number; creatorToday: number | null; unavailable: boolean }> {
  const day = kstDateKey();
  try {
    const total = Number((await kv.get(`fb:sent:${day}`)) ?? 0);
    const mine = creatorId ? Number((await kv.get(`fb:sent:creator:${creatorId}:${day}`)) ?? 0) : null;
    return { today: Number.isFinite(total) ? Math.max(0, total) : 0, creatorToday: mine == null ? null : Number.isFinite(mine) ? Math.max(0, mine) : 0, unavailable: false };
  } catch {
    return { today: 0, creatorToday: creatorId ? 0 : null, unavailable: true };
  }
}
