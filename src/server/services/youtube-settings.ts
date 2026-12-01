/**
 * 유튜브 라이브 채팅 연동 설정 · 어댑터 선택 (2026-12-01).
 *
 * 토네이도가 대표로 Google Cloud 프로젝트를 만들고 OAuth 동의화면 검증·할당량 증설을 받는다.
 * - OAuth 클라이언트 ID·시크릿은 최고관리자 화면에서 넣으면 system_setting 에 저장한다(시크릿은 암호화).
 *   화면 값이 없으면 서버 환경변수(GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET)를 쓴다.
 * - 하루 할당량·채팅 1건 비용도 관리자 화면에서 바꿀 수 있다(증설 승인 뒤 숫자만 고치면 된다).
 * - 어댑터 선택은 여기 한 곳에서만 한다(mock / google / off). 페이스북과 같은 규칙이다.
 *   YOUTUBE_PROVIDER=auto(기본)면 "키가 있고 + 관리자가 실연동을 켰을 때"만 google 로 간다.
 */
import { prisma } from '@/server/db';
import { decrypt, encrypt, maskSecret } from '@/lib/crypto';
import { env, isProd } from '@/lib/env';
import { logger } from '@/lib/logger';
import { mockYouTubeAdapter, type YouTubeAdapter } from '@/server/adapters/youtube';
import { createGoogleYouTubeAdapter } from '@/server/adapters/youtube/google';

export const YT_OAUTH_SETTING_KEY = 'youtube.oauth';

export interface YouTubeOAuthSettings {
  clientId: string | null;
  clientSecretEnc: string | null;
  clientSecretMasked: string | null;
  /** 실연동 사용 스위치. 키가 있어도 이 값이 켜져야 google 로 간다(auto 일 때). */
  liveEnabled: boolean;
  /** 하루 할당량(units). null 이면 환경변수 YOUTUBE_DAILY_QUOTA */
  dailyQuota: number | null;
  /** 채팅 1건 등록 비용(units). null 이면 환경변수 YOUTUBE_INSERT_QUOTA_COST */
  insertQuotaCost: number | null;
  updatedAt: string | null;
}

export const DEFAULT_YT_OAUTH_SETTINGS: YouTubeOAuthSettings = {
  clientId: null,
  clientSecretEnc: null,
  clientSecretMasked: null,
  liveEnabled: false,
  dailyQuota: null,
  insertQuotaCost: null,
  updatedAt: null,
};

function posInt(v: unknown, max: number): number | null {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isInteger(n) && n > 0 && n <= max ? n : null;
}

export function normalizeYouTubeOAuthSettings(raw: unknown): YouTubeOAuthSettings {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const s = (k: string) => (typeof o[k] === 'string' && o[k] ? (o[k] as string) : null);
  return {
    clientId: s('clientId'),
    clientSecretEnc: s('clientSecretEnc'),
    clientSecretMasked: s('clientSecretMasked'),
    liveEnabled: o.liveEnabled === true,
    dailyQuota: posInt(o.dailyQuota, 100_000_000),
    insertQuotaCost: posInt(o.insertQuotaCost, 10_000),
    updatedAt: s('updatedAt'),
  };
}

// 할당량 판정은 후원·조회마다 일어난다. 설정 읽기를 짧게 캐시해 DB 왕복을 줄인다.
let cache: { at: number; value: YouTubeOAuthSettings } | null = null;
const CACHE_MS = 5_000;

export function invalidateYouTubeSettingsCache() {
  cache = null;
}

export async function getYouTubeOAuthSettings(): Promise<YouTubeOAuthSettings> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const row = await prisma.systemSetting.findUnique({ where: { key: YT_OAUTH_SETTING_KEY } }).catch(() => null);
  const value = normalizeYouTubeOAuthSettings(row?.value);
  cache = { at: Date.now(), value };
  return value;
}

export async function updateYouTubeOAuthSettings(patch: Partial<YouTubeOAuthSettings>, adminUserId?: string): Promise<YouTubeOAuthSettings> {
  invalidateYouTubeSettingsCache();
  const next = normalizeYouTubeOAuthSettings({ ...(await getYouTubeOAuthSettings()), ...patch });
  const value = { ...next, updatedAt: new Date().toISOString() };
  await prisma.systemSetting.upsert({
    where: { key: YT_OAUTH_SETTING_KEY },
    create: { key: YT_OAUTH_SETTING_KEY, value, memo: '유튜브 OAuth 클라이언트(시크릿 암호화)·실연동·할당량 설정', updatedBy: adminUserId ?? null },
    update: { value, updatedBy: adminUserId ?? null },
  });
  invalidateYouTubeSettingsCache();
  return next;
}

/** OAuth 클라이언트 ID 형식: 숫자-영문.apps.googleusercontent.com */
export function isPlausibleGoogleClientId(v: string): boolean {
  return /^[0-9]{6,}-[a-z0-9]+\.apps\.googleusercontent\.com$/i.test(v);
}

/** 클라이언트 시크릿: 보통 GOCSPX- 로 시작. 형식이 바뀔 수 있어 넉넉히 본다. */
export function isPlausibleGoogleClientSecret(v: string): boolean {
  return /^[A-Za-z0-9_-]{16,80}$/.test(v);
}

export async function saveYouTubeOAuthClient(input: { clientId: string; clientSecret: string }, adminUserId?: string) {
  return updateYouTubeOAuthSettings(
    {
      clientId: input.clientId.trim(),
      clientSecretEnc: encrypt(input.clientSecret.trim()),
      clientSecretMasked: maskSecret(input.clientSecret.trim()),
      // 키가 바뀌면 실연동 스위치를 내린다. 확인 후 다시 켠다.
      liveEnabled: false,
    },
    adminUserId,
  );
}

export async function clearYouTubeOAuthClient(adminUserId?: string) {
  return updateYouTubeOAuthSettings({ clientId: null, clientSecretEnc: null, clientSecretMasked: null, liveEnabled: false }, adminUserId);
}

export type YouTubeKeySource = 'admin' | 'env' | 'none';

export function resolveYouTubeOAuthCredentials(settings: YouTubeOAuthSettings): {
  clientId: string | null;
  clientSecret: string | null;
  source: YouTubeKeySource;
  clientSecretMasked: string | null;
} {
  if (settings.clientId && settings.clientSecretEnc) {
    try {
      const secret = decrypt(settings.clientSecretEnc);
      if (secret) return { clientId: settings.clientId, clientSecret: secret, source: 'admin', clientSecretMasked: settings.clientSecretMasked ?? maskSecret(secret) };
    } catch (e) {
      logger.error('youtube: 저장된 OAuth 시크릿을 복호화하지 못했습니다', { error: (e as Error).message });
    }
  }
  const id = env.youtube.clientId.trim();
  const secret = env.youtube.clientSecret.trim();
  if (id && secret) return { clientId: id, clientSecret: secret, source: 'env', clientSecretMasked: maskSecret(secret) };
  return { clientId: null, clientSecret: null, source: 'none', clientSecretMasked: null };
}

export function youtubeRedirectUri(): string {
  return env.youtube.redirectUri.trim() || `${env.baseUrl.replace(/\/+$/, '')}/api/youtube/oauth/callback`;
}

/** 실제로 적용되는 할당량 값(관리자 화면 > 환경변수). */
export async function getYouTubeQuotaConfig(): Promise<{ dailyQuota: number; insertQuotaCost: number; source: 'admin' | 'env' }> {
  const s = await getYouTubeOAuthSettings().catch(() => DEFAULT_YT_OAUTH_SETTINGS);
  return {
    dailyQuota: s.dailyQuota ?? env.youtube.dailyQuota,
    insertQuotaCost: s.insertQuotaCost ?? env.youtube.insertQuotaCost,
    source: s.dailyQuota != null || s.insertQuotaCost != null ? 'admin' : 'env',
  };
}

export type YouTubeMode = 'off' | 'mock' | 'google';

export function decideYouTubeMode(input: {
  provider: string;
  hasKeys: boolean;
  keySource: YouTubeKeySource;
  liveEnabled: boolean;
  isProd: boolean;
}): { mode: YouTubeMode; reason: string } {
  const p = (input.provider || 'auto').trim().toLowerCase();
  if (p === 'off') return { mode: 'off', reason: 'YOUTUBE_PROVIDER=off 로 꺼 두었습니다.' };
  if (p === 'mock') return { mode: 'mock', reason: 'YOUTUBE_PROVIDER=mock 으로 고정했습니다.' };
  if (p === 'google') return { mode: 'google', reason: 'YOUTUBE_PROVIDER=google 로 고정했습니다.' };
  if (input.hasKeys && (input.liveEnabled || input.keySource === 'env')) {
    return { mode: 'google', reason: 'OAuth 클라이언트가 등록되어 있고 실연동을 켰습니다.' };
  }
  if (input.isProd) {
    return { mode: 'off', reason: input.hasKeys ? 'OAuth 클라이언트는 있지만 실연동 스위치가 꺼져 있습니다.' : 'OAuth 클라이언트가 없어 운영 환경에서는 꺼 둡니다.' };
  }
  return { mode: 'mock', reason: input.hasKeys ? 'OAuth 클라이언트는 있지만 실연동 스위치가 꺼져 있어 모의 연동으로 동작합니다.' : 'OAuth 클라이언트가 없어 모의 연동으로 동작합니다.' };
}

export interface YouTubeRuntime {
  mode: YouTubeMode;
  adapter: YouTubeAdapter | null;
  ready: boolean;
  keySource: YouTubeKeySource;
  settings: YouTubeOAuthSettings;
  reason: string;
}

export async function resolveYouTubeRuntime(): Promise<YouTubeRuntime> {
  const settings = await getYouTubeOAuthSettings();
  const cred = resolveYouTubeOAuthCredentials(settings);
  const hasKeys = Boolean(cred.clientId && cred.clientSecret);
  const { mode, reason } = decideYouTubeMode({ provider: env.youtube.provider, hasKeys, keySource: cred.source, liveEnabled: settings.liveEnabled, isProd });
  const base = { keySource: cred.source, settings, reason };
  if (mode === 'off') return { mode, adapter: null, ready: false, ...base };
  if (mode === 'mock') return { mode, adapter: mockYouTubeAdapter, ready: true, ...base };
  if (!hasKeys) return { mode, adapter: null, ready: false, ...base, reason: `${reason} 그런데 OAuth 클라이언트 ID·시크릿이 없습니다.` };
  const quota = await getYouTubeQuotaConfig();
  return {
    mode,
    adapter: createGoogleYouTubeAdapter({
      clientId: cred.clientId as string,
      clientSecret: cred.clientSecret as string,
      redirectUri: youtubeRedirectUri(),
      insertQuotaCost: quota.insertQuotaCost,
    }),
    ready: true,
    ...base,
  };
}

/**
 * 지금 쓸 어댑터. 연동이 꺼져 있거나 키가 없으면 예외를 던진다(예전 getYouTubeAdapter() 와 같은 동작).
 */
export async function resolveYouTubeAdapter(): Promise<YouTubeAdapter> {
  const rt = await resolveYouTubeRuntime();
  if (!rt.adapter) throw new Error(`유튜브 연동을 사용할 수 없습니다. (${rt.reason})`);
  return rt.adapter;
}
