import { createHmac } from 'node:crypto';
import type { AdapterInfo, ProviderResult } from '../types';
import type { FacebookActiveLive, FacebookAdapter, FacebookPage, FacebookUserToken } from './index';

/**
 * 페이스북 실연동 어댑터 (Meta Graph API).
 *
 * 앱 ID·앱 시크릿만 있으면 동작하도록 미리 작성해 둔 구현이다(2026-12-01).
 * Meta 앱 검수 승인 전에는 실제 호출로 검증할 수 없었으므로, 승인 후 첫 연결에서 아래 세 가지를
 * 반드시 실측한다. 응답 모양이 다르면 이 파일만 고치면 된다(서비스·화면은 어댑터 인터페이스만 본다).
 *  1) /me/accounts 가 페이지 목록과 페이지 토큰을 돌려주는지
 *  2) /{page-id}/live_videos?broadcast_status=["LIVE"] 로 진행 중 방송이 잡히는지
 *  3) /{video-id}/comments POST 로 페이지 이름의 댓글이 라이브 방송에 보이는지
 *
 * 보안
 *  - 모든 호출에 appsecret_proof 를 붙인다(토큰이 유출돼도 앱 시크릿 없이는 못 쓴다).
 *  - 토큰·시크릿은 오류 메시지와 raw 에 남기지 않는다.
 */

export interface GraphFacebookConfig {
  appId: string;
  appSecret: string;
  redirectUri: string;
  /** 예: v25.0 */
  graphVersion: string;
  scopes: string[];
  /** 테스트에서 fetch 를 바꿔 끼울 수 있게 한다 */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface GraphErrorBody {
  error?: { message?: string; type?: string; code?: number; error_subcode?: number; fbtrace_id?: string };
}

const DEFAULT_TIMEOUT_MS = 8_000;

function normalizeVersion(v: string): string {
  const t = (v || '').trim();
  if (/^v\d+\.\d+$/.test(t)) return t;
  if (/^\d+\.\d+$/.test(t)) return `v${t}`;
  return 'v25.0';
}

export function graphAppSecretProof(accessToken: string, appSecret: string): string {
  return createHmac('sha256', appSecret).update(accessToken).digest('hex');
}

/** Graph 오류를 어댑터 공통 결과로 바꾼다. code 는 Graph 숫자 코드를 문자열로 둔다(예: '190'). */
function failureOf<T>(status: number, body: GraphErrorBody | null, fallback: string): ProviderResult<T> {
  const err = body?.error;
  const code = err?.code != null ? String(err.code) : status >= 500 ? 'server_error' : `http_${status}`;
  return {
    ok: false,
    code,
    message: err?.message ? String(err.message).slice(0, 300) : fallback,
    raw: err ? { type: err.type ?? null, code: err.code ?? null, subcode: err.error_subcode ?? null, trace: err.fbtrace_id ?? null } : undefined,
  };
}

export function createGraphFacebookAdapter(config: GraphFacebookConfig): FacebookAdapter {
  const version = normalizeVersion(config.graphVersion);
  const base = `https://graph.facebook.com/${version}`;
  const doFetch = config.fetchImpl ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function call<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    params: Record<string, string>,
    opts: { token?: string; fallback: string },
  ): Promise<{ ok: true; json: T } | { ok: false; result: ProviderResult<never> }> {
    const started = Date.now();
    const q = new URLSearchParams(params);
    if (opts.token) {
      q.set('access_token', opts.token);
      q.set('appsecret_proof', graphAppSecretProof(opts.token, config.appSecret));
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const url = method === 'POST' ? `${base}${path}` : `${base}${path}?${q.toString()}`;
      const res = await doFetch(url, {
        method,
        signal: ctrl.signal,
        ...(method === 'POST'
          ? { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: q.toString() }
          : {}),
        cache: 'no-store',
      });
      const json = (await res.json().catch(() => null)) as (T & GraphErrorBody) | null;
      if (!res.ok || !json || (json as GraphErrorBody).error) {
        const failed = failureOf<never>(res.status, json as GraphErrorBody | null, opts.fallback);
        failed.latencyMs = Date.now() - started;
        return { ok: false, result: failed };
      }
      return { ok: true, json };
    } catch (e) {
      const aborted = (e as Error)?.name === 'AbortError';
      return {
        ok: false,
        result: {
          ok: false,
          code: aborted ? 'timeout' : 'network_error',
          message: aborted ? '페이스북 응답 시간이 초과되었습니다.' : opts.fallback,
          latencyMs: Date.now() - started,
        },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  const info = (): AdapterInfo => ({
    provider: 'graph',
    mode: 'live',
    missingCredentials: [
      ...(config.appId ? [] : ['FACEBOOK_APP_ID']),
      ...(config.appSecret ? [] : ['FACEBOOK_APP_SECRET']),
      ...(config.redirectUri ? [] : ['FACEBOOK_OAUTH_REDIRECT_URI']),
    ],
  });

  return {
    info,

    getAuthUrl(state) {
      const q = new URLSearchParams({
        client_id: config.appId,
        redirect_uri: config.redirectUri,
        state,
        response_type: 'code',
        scope: config.scopes.join(','),
      });
      return `https://www.facebook.com/${version}/dialog/oauth?${q.toString()}`;
    },

    async exchangeCode(code): Promise<ProviderResult<FacebookUserToken>> {
      // 1) code → 단기 사용자 토큰
      const short = await call<{ access_token?: string; expires_in?: number }>(
        'GET',
        '/oauth/access_token',
        { client_id: config.appId, client_secret: config.appSecret, redirect_uri: config.redirectUri, code },
        { fallback: '페이스북 로그인 토큰 발급에 실패했습니다.' },
      );
      if (!short.ok) return short.result;
      const shortToken = short.json.access_token;
      if (!shortToken) return { ok: false, code: 'no_token', message: '페이스북이 토큰을 돌려주지 않았습니다.' };

      // 2) 단기 → 장기 사용자 토큰. 장기 토큰으로 받은 페이지 토큰이 오래 유지된다.
      //    교환에 실패해도 단기 토큰으로 계속 진행한다(연결은 되지만 더 일찍 재연결이 필요할 수 있다).
      let userToken = shortToken;
      let expiresIn: number | null = typeof short.json.expires_in === 'number' ? short.json.expires_in : null;
      const long = await call<{ access_token?: string; expires_in?: number }>(
        'GET',
        '/oauth/access_token',
        { grant_type: 'fb_exchange_token', client_id: config.appId, client_secret: config.appSecret, fb_exchange_token: shortToken },
        { fallback: '장기 토큰 교환에 실패했습니다.' },
      );
      if (long.ok && long.json.access_token) {
        userToken = long.json.access_token;
        expiresIn = typeof long.json.expires_in === 'number' ? long.json.expires_in : null;
      }

      // 3) 실제로 허용된 권한. 동의 화면에서 일부를 빼면 연결은 돼도 댓글 등록이 전건 실패한다.
      const perms = await call<{ data?: Array<{ permission?: string; status?: string }> }>(
        'GET',
        '/me/permissions',
        {},
        { token: userToken, fallback: '허용된 권한 조회에 실패했습니다.' },
      );
      if (!perms.ok) return perms.result;
      const scopes = (perms.json.data ?? [])
        .filter((p) => p.status === 'granted' && p.permission)
        .map((p) => String(p.permission));

      return {
        ok: true,
        data: { userAccessToken: userToken, scopes, expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000) : null },
      };
    },

    async listPages(userAccessToken): Promise<ProviderResult<FacebookPage[]>> {
      const res = await call<{
        data?: Array<{ id?: string; name?: string; access_token?: string; tasks?: string[]; picture?: { data?: { url?: string } } }>;
      }>(
        'GET',
        '/me/accounts',
        { fields: 'id,name,access_token,tasks,picture{url}', limit: '100' },
        { token: userAccessToken, fallback: '관리하는 페이지 목록 조회에 실패했습니다.' },
      );
      if (!res.ok) return res.result;
      const pages: FacebookPage[] = [];
      for (const p of res.json.data ?? []) {
        if (!p.id || !p.access_token) continue;
        pages.push({
          pageId: String(p.id),
          name: p.name ? String(p.name) : String(p.id),
          pictureUrl: p.picture?.data?.url ? String(p.picture.data.url) : undefined,
          pageAccessToken: String(p.access_token),
          tasks: Array.isArray(p.tasks) ? p.tasks.map(String) : [],
        });
      }
      return { ok: true, data: pages };
    },

    async findActiveLive(pageId, pageAccessToken): Promise<ProviderResult<FacebookActiveLive | null>> {
      const res = await call<{
        data?: Array<{ id?: string; title?: string; status?: string; creation_time?: string; video?: { id?: string } }>;
      }>(
        'GET',
        `/${encodeURIComponent(pageId)}/live_videos`,
        { broadcast_status: '["LIVE"]', fields: 'id,title,status,creation_time,video{id}', limit: '5' },
        { token: pageAccessToken, fallback: '라이브 방송 조회에 실패했습니다.' },
      );
      if (!res.ok) return res.result;
      const live = (res.json.data ?? []).find((v) => v.id && (!v.status || String(v.status).toUpperCase() === 'LIVE'));
      if (!live?.id) return { ok: true, data: null };
      const started = live.creation_time ? new Date(live.creation_time) : undefined;
      return {
        ok: true,
        data: {
          liveVideoId: String(live.id),
          videoId: live.video?.id ? String(live.video.id) : null,
          title: live.title ? String(live.title) : '',
          status: String(live.status ?? 'LIVE').toUpperCase(),
          startedAt: started && !Number.isNaN(started.getTime()) ? started : undefined,
        },
      };
    },

    async postLiveComment(target, pageAccessToken, text) {
      const objectId = target.videoId ?? target.liveVideoId;
      const res = await call<{ id?: string }>(
        'POST',
        `/${encodeURIComponent(objectId)}/comments`,
        { message: text },
        { token: pageAccessToken, fallback: '댓글 등록에 실패했습니다.' },
      );
      if (!res.ok) return res.result;
      if (!res.json.id) return { ok: false, code: 'no_comment_id', message: '페이스북이 댓글 ID 를 돌려주지 않았습니다.' };
      return { ok: true, data: { commentId: String(res.json.id) } };
    },

    async revoke(userAccessToken) {
      const res = await call<{ success?: boolean }>(
        'DELETE',
        '/me/permissions',
        {},
        { token: userAccessToken, fallback: '페이스북 앱 권한 회수에 실패했습니다.' },
      );
      if (!res.ok) return res.result;
      return { ok: true, data: { revokedAt: new Date() } };
    },
  };
}
