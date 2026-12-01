import type { AdapterInfo, ProviderResult } from '../types';
import type { YouTubeActiveBroadcast, YouTubeAdapter, YouTubeChannel, YouTubeTokens } from './index';

/**
 * 유튜브 실연동 어댑터 (Google OAuth 2.0 + YouTube Data API v3). 2026-12-01
 *
 * 토네이도가 **대표로** Google Cloud 프로젝트 하나를 만들고 OAuth 동의화면 검증·할당량 증설을 받는다.
 * 크리에이터는 키를 넣지 않고 [구글 계정으로 채널 연결]만 누른다. 관리자 화면에 OAuth 클라이언트 ID·시크릿을
 * 넣고 실연동을 켜면 이 어댑터가 쓰인다.
 *
 * 승인 전에는 실제 호출로 검증할 수 없었으므로 첫 연결에서 아래를 실측한다. 응답 모양이 다르면 이 파일만 고친다.
 *  1) 연결 시 refresh token 이 내려오는지 (access_type=offline + prompt=consent)
 *  2) liveBroadcasts.list(broadcastStatus=active) 로 진행 중 방송과 liveChatId 가 잡히는지
 *  3) liveChat/messages.insert 가 채널 이름으로 채팅에 보이는지 · 실제 소모 units
 *
 * 토큰·시크릿은 오류 메시지와 raw 에 남기지 않는다.
 */

export const YOUTUBE_SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';

export interface GoogleYouTubeConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** 채팅 1건 등록 비용(units). 기록용 */
  insertQuotaCost: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const API = 'https://www.googleapis.com/youtube/v3';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';

interface GoogleApiError {
  error?:
    | string
    | { code?: number; message?: string; status?: string; errors?: Array<{ reason?: string; message?: string }> };
  error_description?: string;
}

/**
 * Google 오류를 어댑터 결과 코드로 바꾼다.
 *  - OAuth 토큰 오류: error 가 문자열(invalid_grant 등) → 그대로
 *  - API 오류: errors[0].reason(quotaExceeded, liveChatEnded …) → quotaExceeded 만 quota_exceeded 로 맞춘다
 *    (재시도 판정 isRetryableYouTubeFailure 가 쓰는 이름)
 */
export function googleErrorCode(status: number, body: GoogleApiError | null): string {
  if (body && typeof body.error === 'string') return body.error;
  const reason = body && typeof body.error === 'object' ? body.error.errors?.[0]?.reason : undefined;
  if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded') return 'quota_exceeded';
  if (reason) return reason;
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status >= 500) return 'backendError';
  return `http_${status}`;
}

function errorMessage(body: GoogleApiError | null, fallback: string): string {
  if (!body) return fallback;
  if (typeof body.error === 'string') return String(body.error_description ?? body.error).slice(0, 300);
  return String(body.error?.message ?? fallback).slice(0, 300);
}

export function createGoogleYouTubeAdapter(config: GoogleYouTubeConfig): YouTubeAdapter {
  const doFetch = config.fetchImpl ?? fetch;
  const timeoutMs = config.timeoutMs ?? 8_000;

  async function request<T>(
    url: string,
    init: { method: 'GET' | 'POST'; token?: string; form?: Record<string, string>; json?: unknown },
    fallback: string,
  ): Promise<{ ok: true; json: T } | { ok: false; result: ProviderResult<never> }> {
    const started = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {};
      let body: string | undefined;
      if (init.token) headers.authorization = `Bearer ${init.token}`;
      if (init.form) {
        headers['content-type'] = 'application/x-www-form-urlencoded';
        body = new URLSearchParams(init.form).toString();
      } else if (init.json !== undefined) {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(init.json);
      }
      const res = await doFetch(url, { method: init.method, headers, body, signal: ctrl.signal, cache: 'no-store' });
      const text = await res.text();
      let json: unknown = null;
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = null;
      }
      if (!res.ok || (json && typeof json === 'object' && 'error' in (json as object))) {
        const b = json as GoogleApiError | null;
        return {
          ok: false,
          result: { ok: false, code: googleErrorCode(res.status, b), message: errorMessage(b, fallback), latencyMs: Date.now() - started },
        };
      }
      return { ok: true, json: (json ?? {}) as T };
    } catch (e) {
      const aborted = (e as Error)?.name === 'AbortError';
      return {
        ok: false,
        result: {
          ok: false,
          code: aborted ? 'timeout' : 'network_error',
          message: aborted ? '유튜브 응답 시간이 초과되었습니다.' : fallback,
          latencyMs: Date.now() - started,
        },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  const tokensOf = (j: { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string }): YouTubeTokens => ({
    accessToken: String(j.access_token ?? ''),
    // 갱신 응답에는 refresh token 이 없는 것이 정상이다. 빈 값이면 호출부가 기존 값을 유지한다.
    refreshToken: j.refresh_token ? String(j.refresh_token) : '',
    scope: String(j.scope ?? ''),
    expiresAt: new Date(Date.now() + Math.max(60, Number(j.expires_in ?? 3600)) * 1000),
  });

  const info = (): AdapterInfo => ({
    provider: 'google',
    mode: 'live',
    missingCredentials: [
      ...(config.clientId ? [] : ['GOOGLE_OAUTH_CLIENT_ID']),
      ...(config.clientSecret ? [] : ['GOOGLE_OAUTH_CLIENT_SECRET']),
      ...(config.redirectUri ? [] : ['GOOGLE_OAUTH_REDIRECT_URI']),
    ],
  });

  return {
    info,

    getAuthUrl(state) {
      const q = new URLSearchParams({
        client_id: config.clientId,
        redirect_uri: config.redirectUri,
        response_type: 'code',
        scope: YOUTUBE_SCOPE,
        // refresh token 을 받으려면 offline + 매번 동의 화면이 필요하다(재연결 때도 새 refresh token 을 받는다).
        access_type: 'offline',
        prompt: 'consent',
        include_granted_scopes: 'true',
        state,
      });
      return `${AUTH_URL}?${q.toString()}`;
    },

    async exchangeCode(code): Promise<ProviderResult<YouTubeTokens>> {
      const r = await request<{ access_token?: string; refresh_token?: string; expires_in?: number; scope?: string }>(
        TOKEN_URL,
        {
          method: 'POST',
          form: {
            code,
            client_id: config.clientId,
            client_secret: config.clientSecret,
            redirect_uri: config.redirectUri,
            grant_type: 'authorization_code',
          },
        },
        '구글 로그인 토큰 발급에 실패했습니다.',
      );
      if (!r.ok) return r.result;
      if (!r.json.access_token) return { ok: false, code: 'no_token', message: '구글이 토큰을 돌려주지 않았습니다.' };
      return { ok: true, data: tokensOf(r.json) };
    },

    async refresh(refreshToken): Promise<ProviderResult<YouTubeTokens>> {
      const r = await request<{ access_token?: string; refresh_token?: string; expires_in?: number; scope?: string }>(
        TOKEN_URL,
        {
          method: 'POST',
          form: {
            refresh_token: refreshToken,
            client_id: config.clientId,
            client_secret: config.clientSecret,
            grant_type: 'refresh_token',
          },
        },
        '구글 토큰 갱신에 실패했습니다.',
      );
      if (!r.ok) return r.result;
      if (!r.json.access_token) return { ok: false, code: 'no_token', message: '구글이 토큰을 돌려주지 않았습니다.' };
      return { ok: true, data: tokensOf(r.json) };
    },

    async getChannel(accessToken): Promise<ProviderResult<YouTubeChannel>> {
      const r = await request<{ items?: Array<{ id?: string; snippet?: { title?: string; thumbnails?: { default?: { url?: string } } } }> }>(
        `${API}/channels?part=snippet&mine=true`,
        { method: 'GET', token: accessToken },
        '채널 정보 조회에 실패했습니다.',
      );
      if (!r.ok) return r.result;
      const ch = r.json.items?.[0];
      if (!ch?.id) return { ok: false, code: 'no_channel', message: '이 구글 계정에 유튜브 채널이 없습니다.' };
      return {
        ok: true,
        data: { channelId: String(ch.id), title: String(ch.snippet?.title ?? ch.id), thumbnailUrl: ch.snippet?.thumbnails?.default?.url },
      };
    },

    async findActiveBroadcast(accessToken): Promise<ProviderResult<YouTubeActiveBroadcast | null>> {
      const r = await request<{
        items?: Array<{
          id?: string;
          snippet?: { title?: string; liveChatId?: string; actualStartTime?: string };
          status?: { lifeCycleStatus?: string };
        }>;
      }>(
        `${API}/liveBroadcasts?part=snippet,status&broadcastStatus=active&broadcastType=all&maxResults=5`,
        { method: 'GET', token: accessToken },
        '라이브 방송 조회에 실패했습니다.',
      );
      if (!r.ok) return r.result;
      const items = r.json.items ?? [];
      // 채팅방이 있는 방송을 먼저 고른다. 없으면 첫 방송을 돌려주되 채팅 꺼짐으로 표시한다.
      const live = items.find((b) => b.id && b.snippet?.liveChatId) ?? items.find((b) => b.id);
      if (!live?.id) return { ok: true, data: null };
      const started = live.snippet?.actualStartTime ? new Date(live.snippet.actualStartTime) : undefined;
      const liveChatId = live.snippet?.liveChatId ? String(live.snippet.liveChatId) : null;
      return {
        ok: true,
        data: {
          broadcastId: String(live.id),
          liveChatId,
          title: String(live.snippet?.title ?? ''),
          lifeCycleStatus: String(live.status?.lifeCycleStatus ?? 'live'),
          chatEnabled: Boolean(liveChatId),
          startedAt: started && !Number.isNaN(started.getTime()) ? started : undefined,
        },
      };
    },

    async insertChatMessage(accessToken, liveChatId, text) {
      const r = await request<{ id?: string }>(
        `${API}/liveChat/messages?part=snippet`,
        {
          method: 'POST',
          token: accessToken,
          json: { snippet: { liveChatId, type: 'textMessageEvent', textMessageDetails: { messageText: text } } },
        },
        '채팅 등록에 실패했습니다.',
      );
      if (!r.ok) return r.result;
      if (!r.json.id) return { ok: false, code: 'no_message_id', message: '유튜브가 메시지 ID 를 돌려주지 않았습니다.' };
      return { ok: true, data: { messageId: String(r.json.id), quotaUnits: config.insertQuotaCost } };
    },

    async revoke(refreshToken) {
      if (!refreshToken) return { ok: true, data: { revokedAt: new Date() } };
      const r = await request<Record<string, never>>(
        REVOKE_URL,
        { method: 'POST', form: { token: refreshToken } },
        '구글 권한 회수에 실패했습니다.',
      );
      if (!r.ok) return r.result;
      return { ok: true, data: { revokedAt: new Date() } };
    },
  };
}
