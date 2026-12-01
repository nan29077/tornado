/**
 * 페이스북 연동 설정 · 어댑터 선택 (2026-12-01).
 *
 * - 앱 ID·앱 시크릿은 최고관리자 화면에서 넣으면 system_setting 에 저장한다(시크릿은 암호화, 화면엔 앞뒤 4자리만).
 *   화면 값이 없으면 서버 환경변수(FACEBOOK_APP_ID / FACEBOOK_APP_SECRET)를 쓴다.
 * - 어떤 어댑터를 쓸지는 여기 한 곳에서만 정한다(mock / graph / off).
 *   FACEBOOK_PROVIDER=auto(기본)면 "키가 있고 + 관리자가 실연동을 켰을 때"만 graph 로 간다.
 *   → Meta 승인 뒤 관리자 화면에서 키를 넣고 스위치만 켜면 실연동으로 바뀐다.
 */
import { prisma } from '@/server/db';
import { decrypt, encrypt, maskSecret } from '@/lib/crypto';
import { env, isProd } from '@/lib/env';
import { logger } from '@/lib/logger';
import { mockFacebookAdapter, type FacebookAdapter } from '@/server/adapters/facebook';
import { createGraphFacebookAdapter } from '@/server/adapters/facebook/graph';

export const FB_SETTING_KEY = 'facebook.app';

export interface FacebookAppSettings {
  appId: string | null;
  appSecretEnc: string | null;
  appSecretMasked: string | null;
  /** 실연동 사용 스위치. 키가 있어도 이 값이 켜져야 graph 로 간다(auto 일 때). */
  liveEnabled: boolean;
  /** 전체 송출 스위치. 끄면 연결은 유지되고 댓글 등록만 건너뛴다. */
  sendingEnabled: boolean;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  lastTestMessage: string | null;
  updatedAt: string | null;
}

export const DEFAULT_FB_SETTINGS: FacebookAppSettings = {
  appId: null,
  appSecretEnc: null,
  appSecretMasked: null,
  liveEnabled: false,
  sendingEnabled: true,
  lastTestAt: null,
  lastTestOk: null,
  lastTestMessage: null,
  updatedAt: null,
};

export function normalizeFacebookSettings(raw: unknown): FacebookAppSettings {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const s = (k: string) => (typeof o[k] === 'string' && o[k] ? (o[k] as string) : null);
  return {
    appId: s('appId'),
    appSecretEnc: s('appSecretEnc'),
    appSecretMasked: s('appSecretMasked'),
    liveEnabled: o.liveEnabled === true,
    sendingEnabled: o.sendingEnabled !== false,
    lastTestAt: s('lastTestAt'),
    lastTestOk: typeof o.lastTestOk === 'boolean' ? o.lastTestOk : null,
    lastTestMessage: s('lastTestMessage'),
    updatedAt: s('updatedAt'),
  };
}

export async function getFacebookSettings(): Promise<FacebookAppSettings> {
  const row = await prisma.systemSetting.findUnique({ where: { key: FB_SETTING_KEY } }).catch(() => null);
  return normalizeFacebookSettings(row?.value);
}

export async function updateFacebookSettings(patch: Partial<FacebookAppSettings>, adminUserId?: string): Promise<FacebookAppSettings> {
  const next = normalizeFacebookSettings({ ...(await getFacebookSettings()), ...patch });
  const value = { ...next, updatedAt: new Date().toISOString() };
  await prisma.systemSetting.upsert({
    where: { key: FB_SETTING_KEY },
    create: { key: FB_SETTING_KEY, value, memo: '페이스북 앱 ID·시크릿(암호화)·송출 설정', updatedBy: adminUserId ?? null },
    update: { value, updatedBy: adminUserId ?? null },
  });
  return next;
}

/** 앱 ID 는 숫자 문자열이다(보통 15~17자리). */
export function isPlausibleFacebookAppId(v: string): boolean {
  return /^\d{8,20}$/.test(v);
}

/** 앱 시크릿은 32자리 16진수다. 형식이 바뀔 수 있어 조금 넉넉히 본다. */
export function isPlausibleFacebookAppSecret(v: string): boolean {
  return /^[0-9a-fA-F]{24,64}$/.test(v);
}

export async function saveFacebookAppKeys(input: { appId: string; appSecret: string }, adminUserId?: string): Promise<FacebookAppSettings> {
  return updateFacebookSettings(
    {
      appId: input.appId.trim(),
      appSecretEnc: encrypt(input.appSecret.trim()),
      appSecretMasked: maskSecret(input.appSecret.trim()),
      // 키가 바뀌면 이전 확인 결과는 의미가 없다. 실연동 스위치도 내려 새 키를 확인한 뒤 다시 켜게 한다.
      liveEnabled: false,
      lastTestAt: null,
      lastTestOk: null,
      lastTestMessage: null,
    },
    adminUserId,
  );
}

export async function clearFacebookAppKeys(adminUserId?: string): Promise<FacebookAppSettings> {
  return updateFacebookSettings(
    { appId: null, appSecretEnc: null, appSecretMasked: null, liveEnabled: false, lastTestAt: null, lastTestOk: null, lastTestMessage: null },
    adminUserId,
  );
}

export type FacebookKeySource = 'admin' | 'env' | 'none';

export interface FacebookCredentials {
  appId: string | null;
  appSecret: string | null;
  source: FacebookKeySource;
  appSecretMasked: string | null;
}

/** 쓸 키: 관리자 화면 > 환경변수. 시크릿 원문은 서버 안에서만 쓴다. */
export function resolveFacebookCredentials(settings: FacebookAppSettings): FacebookCredentials {
  if (settings.appId && settings.appSecretEnc) {
    try {
      const secret = decrypt(settings.appSecretEnc);
      if (secret) return { appId: settings.appId, appSecret: secret, source: 'admin', appSecretMasked: settings.appSecretMasked ?? maskSecret(secret) };
    } catch (e) {
      logger.error('facebook: 저장된 앱 시크릿을 복호화하지 못했습니다', { error: (e as Error).message });
    }
  }
  const envId = env.facebook.appId.trim();
  const envSecret = env.facebook.appSecret.trim();
  if (envId && envSecret) return { appId: envId, appSecret: envSecret, source: 'env', appSecretMasked: maskSecret(envSecret) };
  return { appId: null, appSecret: null, source: 'none', appSecretMasked: null };
}

export function facebookRedirectUri(): string {
  return env.facebook.redirectUri.trim() || `${env.baseUrl.replace(/\/+$/, '')}/api/facebook/oauth/callback`;
}

export type FacebookMode = 'off' | 'mock' | 'graph';

export interface FacebookRuntime {
  mode: FacebookMode;
  /** off 이거나 graph 인데 키가 없으면 null */
  adapter: FacebookAdapter | null;
  /** 지금 바로 연결·전송이 가능한 상태인가 */
  ready: boolean;
  sendingEnabled: boolean;
  keySource: FacebookKeySource;
  settings: FacebookAppSettings;
  /** 왜 이 모드인지(관리자 화면 안내용) */
  reason: string;
}

/**
 * 모드 결정 규칙. 테스트하기 쉽게 순수 함수로 둔다.
 *  - off / mock / graph 를 명시하면 그대로.
 *  - auto: 키 있음 + 실연동 켬(환경변수 키는 켠 것으로 본다) → graph, 아니면 운영 off · 그 외 mock.
 */
export function decideFacebookMode(input: {
  provider: string;
  hasKeys: boolean;
  keySource: FacebookKeySource;
  liveEnabled: boolean;
  isProd: boolean;
}): { mode: FacebookMode; reason: string } {
  const p = (input.provider || 'auto').trim().toLowerCase();
  if (p === 'off') return { mode: 'off', reason: 'FACEBOOK_PROVIDER=off 로 꺼 두었습니다.' };
  if (p === 'mock') return { mode: 'mock', reason: 'FACEBOOK_PROVIDER=mock 으로 고정했습니다.' };
  if (p === 'graph') return { mode: 'graph', reason: 'FACEBOOK_PROVIDER=graph 로 고정했습니다.' };
  if (input.hasKeys && (input.liveEnabled || input.keySource === 'env')) {
    return { mode: 'graph', reason: '앱 키가 등록되어 있고 실연동을 켰습니다.' };
  }
  if (input.isProd) {
    return { mode: 'off', reason: input.hasKeys ? '앱 키는 있지만 실연동 스위치가 꺼져 있습니다.' : '앱 키가 없어 운영 환경에서는 꺼 둡니다.' };
  }
  return { mode: 'mock', reason: input.hasKeys ? '앱 키는 있지만 실연동 스위치가 꺼져 있어 모의 연동으로 동작합니다.' : '앱 키가 없어 모의 연동으로 동작합니다.' };
}

export async function resolveFacebookRuntime(): Promise<FacebookRuntime> {
  const settings = await getFacebookSettings();
  const cred = resolveFacebookCredentials(settings);
  const hasKeys = Boolean(cred.appId && cred.appSecret);
  const { mode, reason } = decideFacebookMode({
    provider: env.facebook.provider,
    hasKeys,
    keySource: cred.source,
    liveEnabled: settings.liveEnabled,
    isProd,
  });

  const base = { sendingEnabled: settings.sendingEnabled, keySource: cred.source, settings, reason };
  if (mode === 'off') return { mode, adapter: null, ready: false, ...base };
  if (mode === 'mock') return { mode, adapter: mockFacebookAdapter, ready: true, ...base };
  if (!hasKeys) return { mode, adapter: null, ready: false, ...base, reason: `${reason} 그런데 앱 ID·앱 시크릿이 없습니다.` };
  return {
    mode,
    adapter: createGraphFacebookAdapter({
      appId: cred.appId as string,
      appSecret: cred.appSecret as string,
      redirectUri: facebookRedirectUri(),
      graphVersion: env.facebook.graphVersion,
      scopes: env.facebook.scopes,
    }),
    ready: true,
    ...base,
  };
}

/**
 * 앱 키 확인. 앱 액세스 토큰(appId|appSecret)으로 앱 정보를 한 번 읽는다.
 * 사용자 로그인 없이 "키가 맞는지"만 확인할 수 있다.
 */
export async function testFacebookAppKeys(adminUserId?: string, fetchImpl: typeof fetch = fetch): Promise<{ ok: boolean; message: string }> {
  const settings = await getFacebookSettings();
  const cred = resolveFacebookCredentials(settings);
  let result: { ok: boolean; message: string };
  if (!cred.appId || !cred.appSecret) {
    result = { ok: false, message: '등록된 앱 ID·앱 시크릿이 없습니다.' };
  } else {
    const version = /^v\d+\.\d+$/.test(env.facebook.graphVersion) ? env.facebook.graphVersion : 'v25.0';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8_000);
    try {
      const q = new URLSearchParams({ fields: 'id,name', access_token: `${cred.appId}|${cred.appSecret}` });
      const res = await fetchImpl(`https://graph.facebook.com/${version}/${encodeURIComponent(cred.appId)}?${q.toString()}`, {
        signal: ctrl.signal,
        cache: 'no-store',
      });
      const json = (await res.json().catch(() => null)) as { id?: string; name?: string; error?: { message?: string } } | null;
      if (res.ok && json?.id) result = { ok: true, message: `앱을 확인했습니다: ${json.name ?? json.id}` };
      else result = { ok: false, message: json?.error?.message ? `페이스북 응답: ${String(json.error.message).slice(0, 200)}` : `확인 실패 (HTTP ${res.status})` };
    } catch (e) {
      result = {
        ok: false,
        message: (e as Error)?.name === 'AbortError' ? '페이스북 응답 시간이 초과되었습니다.' : '페이스북에 연결하지 못했습니다. 서버의 외부 접속을 확인해 주세요.',
      };
    } finally {
      clearTimeout(timer);
    }
  }
  await updateFacebookSettings({ lastTestAt: new Date().toISOString(), lastTestOk: result.ok, lastTestMessage: result.message }, adminUserId);
  return result;
}
