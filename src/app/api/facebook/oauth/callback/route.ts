import { logger } from '@/lib/logger';
import { requireCreator } from '@/server/auth';
import { resolveFacebookRuntime } from '@/server/services/facebook-settings';
import {
  consumeFacebookOAuthState,
  hasRequiredFacebookScopes,
  saveFacebookConnection,
  savePendingFacebookPick,
} from '@/server/services/facebook-connection';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 페이스북 로그인 콜백 (2026-12-01).
 *
 * 보안 (유튜브 콜백과 같은 기준)
 *  - state 는 1회성이다. 서명 + 세션의 크리에이터 일치 + 미사용 여부를 모두 확인하고 소비한다(CSRF 방지).
 *  - 심사 대기·정지 채널이 이 API 로 우회하지 못하게 requireCreator() 를 쓴다.
 *  - 토큰은 암호화해 보관하며 로그·주소에 남기지 않는다.
 *
 * 흐름
 *  - 관리하는 페이지가 1개면 바로 연결한다.
 *  - 여러 개면 잠깐 보관하고 스튜디오에서 페이지를 고르게 한다(?pick=…).
 */
const STUDIO_PATH = '/studio/youtube/facebook';

export async function GET(req: Request) {
  const url = new URL(req.url);
  const back = (query: string) => Response.redirect(new URL(`${STUDIO_PATH}?${query}`, url.origin), 302);

  const error = url.searchParams.get('error');
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state') ?? '';

  if (error) return back('facebook=denied');
  if (!code) return back('facebook=invalid');

  let sessionCreatorId: string;
  try {
    const creator = await requireCreator();
    sessionCreatorId = creator.creatorId;
  } catch {
    return Response.redirect(new URL(`/login?next=${encodeURIComponent(STUDIO_PATH)}`, url.origin), 302);
  }

  const stateResult = await consumeFacebookOAuthState(state, sessionCreatorId);
  if (!stateResult.ok) {
    return back(stateResult.reason === 'USED_OR_EXPIRED' ? 'facebook=state_expired' : 'facebook=state_mismatch');
  }
  const creatorId = stateResult.creatorId;

  try {
    const fb = await resolveFacebookRuntime();
    if (fb.mode === 'off' || !fb.adapter) return back('facebook=unavailable');
    // 모의 동의 화면의 code 가 실연동 환경에서 통과하지 못하게 한다.
    if (fb.mode !== 'mock' && code.startsWith('mock-code')) return back('facebook=invalid');

    const exchanged = await fb.adapter.exchangeCode(code);
    if (!exchanged.ok || !exchanged.data) return back('facebook=token_failed');
    const token = exchanged.data;

    // 동의 화면에서 댓글 권한을 빼면 연결은 되지만 전송이 전건 실패한다. 연결 시점에 알려 준다.
    if (!hasRequiredFacebookScopes(token.scopes)) return back('facebook=scope_missing');

    const pagesRes = await fb.adapter.listPages(token.userAccessToken);
    if (!pagesRes.ok || !pagesRes.data) return back('facebook=pages_failed');
    const pages = pagesRes.data;
    if (pages.length === 0) return back('facebook=no_pages');

    if (pages.length === 1) {
      await saveFacebookConnection({
        creatorId,
        provider: fb.mode,
        page: pages[0],
        userAccessToken: token.userAccessToken,
        scopes: token.scopes,
      });
      return back('facebook=connected');
    }

    const nonce = await savePendingFacebookPick(creatorId, {
      provider: fb.mode,
      userAccessToken: token.userAccessToken,
      scopes: token.scopes,
      pages: pages.slice(0, 50),
    });
    return back(`pick=${encodeURIComponent(nonce)}`);
  } catch (e) {
    logger.warn('페이스북 연결 실패', { creatorId, message: (e as Error).message });
    return back('facebook=error');
  }
}
