/**
 * 페이스북 페이지 연결 · 라이브 댓글 송출 (2026-12-01)
 *
 * 지키려는 것
 *  - 페이지를 연결하지 않은 크리에이터의 후원 처리는 예전과 **완전히 같다**(기록도 만들지 않는다).
 *  - 페이스북 실패가 결제·오버레이·유튜브에 영향을 주지 않는다.
 *  - 모의 연결의 토큰이 실연동에서 쓰이지 않는다.
 *  - 재시도가 다른 방송에 지난 후원을 올리지 않는다.
 *  - 실연동 어댑터가 문서대로 요청을 만든다(승인 전이라 가짜 fetch 로 확인).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '@/server/db';
import { resetDb, seedBasics, seedRegisteredDonor, moPayload } from './helpers';
import { mockMoAdapter } from '@/server/adapters/mo';
import { handleMoInbound } from '@/server/services/donation-flow';
import { resetMockYouTube } from '@/server/adapters/youtube';
import {
  mockFacebookAdapter,
  mockFacebookState,
  resetMockFacebook,
  setMockFacebookFailure,
  setMockFacebookLive,
} from '@/server/adapters/facebook';
import { createGraphFacebookAdapter, graphAppSecretProof } from '@/server/adapters/facebook/graph';
import {
  completePendingFacebookPick,
  consumeFacebookOAuthState,
  createFacebookOAuthState,
  hasRequiredFacebookScopes,
  invalidateFacebookLiveCache,
  listPendingFacebookPages,
  reserveFacebookSend,
  revokeFacebookConnection,
  saveFacebookConnection,
  savePendingFacebookPick,
} from '@/server/services/facebook-connection';
import { retryFailedFacebookDeliveries, sendFacebook, sendFacebookTestComment, isRetryableFacebookFailure } from '@/server/services/facebook-dispatch';
import {
  decideFacebookMode,
  getFacebookSettings,
  resolveFacebookRuntime,
  saveFacebookAppKeys,
  updateFacebookSettings,
} from '@/server/services/facebook-settings';
import { createYouTubeOAuthState } from '@/server/services/youtube-connection';
import { env } from '@/lib/env';
import { newId } from '@/lib/id';

let creatorId: string;
let moNumber: string;

async function connectMockPage(id = creatorId) {
  const pages = await mockFacebookAdapter.listPages('mock-user-token:mock-code');
  return saveFacebookConnection({
    creatorId: id,
    provider: 'mock',
    page: pages.data![0],
    userAccessToken: 'mock-user-token:mock-code',
    scopes: ['pages_show_list', 'pages_read_engagement', 'pages_manage_engagement'],
  });
}

let seq = 0;
/** 결제까지 끝난 후원 1건(송출 포함)을 만든다. 속도 제한에 걸리지 않게 후원자를 매번 새로 만든다. */
async function paidDonation(message = '페이스북 테스트') {
  seq += 1;
  const phone = `0105555${String(1000 + (seq % 9000)).padStart(4, '0')}`;
  await seedRegisteredDonor(phone);
  const res = await handleMoInbound(mockMoAdapter.parse(moPayload({ to: moNumber, from: phone, text: message })));
  expect(res.result).toBe('ROUTED');
  return res.donationId as string;
}

beforeEach(async () => {
  await resetDb();
  resetMockYouTube();
  resetMockFacebook();
  const fx = await seedBasics({ paymentMode: 'DIRECT_TRIGGER' });
  creatorId = fx.creatorId;
  moNumber = fx.moNumber;
  await prisma.systemSetting.deleteMany({ where: { key: 'facebook.app' } });
  await invalidateFacebookLiveCache(creatorId);
});

describe('모드 결정', () => {
  it('auto: 키가 없으면 운영은 off · 그 외는 mock', () => {
    expect(decideFacebookMode({ provider: 'auto', hasKeys: false, keySource: 'none', liveEnabled: false, isProd: true }).mode).toBe('off');
    expect(decideFacebookMode({ provider: 'auto', hasKeys: false, keySource: 'none', liveEnabled: false, isProd: false }).mode).toBe('mock');
  });
  it('auto: 키가 있어도 실연동 스위치가 꺼져 있으면 graph 로 가지 않는다', () => {
    expect(decideFacebookMode({ provider: 'auto', hasKeys: true, keySource: 'admin', liveEnabled: false, isProd: false }).mode).toBe('mock');
    expect(decideFacebookMode({ provider: 'auto', hasKeys: true, keySource: 'admin', liveEnabled: false, isProd: true }).mode).toBe('off');
    expect(decideFacebookMode({ provider: 'auto', hasKeys: true, keySource: 'admin', liveEnabled: true, isProd: true }).mode).toBe('graph');
  });
  it('명시한 값은 그대로 따른다', () => {
    expect(decideFacebookMode({ provider: 'off', hasKeys: true, keySource: 'admin', liveEnabled: true, isProd: false }).mode).toBe('off');
    expect(decideFacebookMode({ provider: 'mock', hasKeys: true, keySource: 'admin', liveEnabled: true, isProd: false }).mode).toBe('mock');
    expect(decideFacebookMode({ provider: 'graph', hasKeys: false, keySource: 'none', liveEnabled: false, isProd: false }).mode).toBe('graph');
  });
  it('테스트 환경 기본은 mock 이고, 키 저장 + 실연동 켬이면 graph 가 된다', async () => {
    expect((await resolveFacebookRuntime()).mode).toBe('mock');
    await saveFacebookAppKeys({ appId: '123456789012345', appSecret: 'a'.repeat(32) });
    // 키를 저장한 것만으로는 바뀌지 않는다
    expect((await resolveFacebookRuntime()).mode).toBe('mock');
    await updateFacebookSettings({ liveEnabled: true });
    const rt = await resolveFacebookRuntime();
    expect(rt.mode).toBe('graph');
    expect(rt.ready).toBe(true);
    expect(rt.adapter?.info().mode).toBe('live');
  });
  it('앱 시크릿은 암호화해 저장하고 마스킹 값만 남긴다', async () => {
    const secret = 'abcdef0123456789abcdef0123456789';
    await saveFacebookAppKeys({ appId: '123456789012345', appSecret: secret });
    const row = await prisma.systemSetting.findUnique({ where: { key: 'facebook.app' } });
    expect(JSON.stringify(row?.value)).not.toContain(secret);
    const s = await getFacebookSettings();
    expect(s.appSecretMasked).toBe(`abcd${'*'.repeat(24)}6789`);
    // 새 키를 넣으면 실연동 스위치는 내려간다(확인 후 다시 켠다)
    expect(s.liveEnabled).toBe(false);
  });
});

describe('OAuth state · 페이지 고르기', () => {
  it('state 는 한 번만 통과하고 다른 크리에이터 세션에서는 거절된다', async () => {
    const state = await createFacebookOAuthState(creatorId);
    expect((await consumeFacebookOAuthState(state, 'other-creator')).ok).toBe(false);
    expect((await consumeFacebookOAuthState(state, creatorId)).ok).toBe(true);
    const again = await consumeFacebookOAuthState(state, creatorId);
    expect(again).toEqual({ ok: false, reason: 'USED_OR_EXPIRED' });
  });
  it('유튜브 state 를 페이스북 콜백에 쓸 수 없다', async () => {
    const yt = await createYouTubeOAuthState(creatorId);
    expect(await consumeFacebookOAuthState(yt, creatorId)).toEqual({ ok: false, reason: 'SIGNATURE' });
  });
  it('필수 권한이 빠지면 연결 전에 알 수 있다', () => {
    expect(hasRequiredFacebookScopes(['pages_show_list', 'pages_manage_engagement'])).toBe(true);
    expect(hasRequiredFacebookScopes(['pages_show_list'])).toBe(false);
    expect(hasRequiredFacebookScopes(null)).toBe(false);
  });
  it('여러 페이지: 목록에는 토큰이 없고, 고른 페이지로만 연결되며 다른 크리에이터는 쓸 수 없다', async () => {
    const pages = (await mockFacebookAdapter.listPages('mock-user-token:mock-code-multi')).data!;
    expect(pages).toHaveLength(2);
    const nonce = await savePendingFacebookPick(creatorId, { provider: 'mock', userAccessToken: 'u', scopes: ['pages_manage_engagement'], pages });
    const listed = await listPendingFacebookPages(creatorId, nonce);
    expect(listed).toHaveLength(2);
    expect(JSON.stringify(listed)).not.toContain('mock-page-token');
    expect(await listPendingFacebookPages('other-creator', nonce)).toBeNull();
    expect(await completePendingFacebookPick(creatorId, nonce, 'NOPE')).toEqual({ ok: false, reason: 'PAGE_NOT_FOUND' });
    const done = await completePendingFacebookPick(creatorId, nonce, pages[1].pageId);
    expect(done.ok).toBe(true);
    const conn = await prisma.facebookConnection.findUnique({ where: { creatorId } });
    expect(conn?.pageId).toBe(pages[1].pageId);
    // 토큰은 평문으로 저장하지 않는다
    expect(conn?.pageTokenEnc).not.toContain('mock-page-token');
    // 보관분은 한 번 쓰면 사라진다
    expect(await completePendingFacebookPick(creatorId, nonce, pages[0].pageId)).toEqual({ ok: false, reason: 'EXPIRED' });
  });
});

describe('후원 송출', () => {
  it('페이지를 연결하지 않은 크리에이터: 기록을 만들지 않고 후원은 예전처럼 송출완료가 된다', async () => {
    const id = await paidDonation();
    const d = await prisma.donation.findUnique({ where: { id } });
    expect(d?.status).toBe('BROADCASTED');
    expect(d?.statusReason).toBeNull();
    expect(await prisma.facebookCommentDelivery.count()).toBe(0);
    expect(mockFacebookState().comments).toHaveLength(0);
  });

  it('페이지 연결 + 방송 중: 페이지 댓글로 올라가고 유튜브와 같은 문구를 쓴다', async () => {
    await connectMockPage();
    const id = await paidDonation('오늘 방송 최고');
    const d = await prisma.donation.findUnique({ where: { id } });
    expect(d?.status).toBe('BROADCASTED');
    const delivery = await prisma.facebookCommentDelivery.findUnique({ where: { donationId: id } });
    expect(delivery?.status).toBe('SENT');
    expect(delivery?.providerCommentId).toMatch(/^MOCKFBCMT-/);
    expect(delivery?.attempts).toBe(1);
    const comments = mockFacebookState().comments;
    expect(comments).toHaveLength(1);
    expect(comments[0].text).toContain('[도네이도 후원');
    expect(comments[0].text).toContain('오늘 방송 최고');
    // 댓글 대상은 영상 ID
    expect(comments[0].target).toBe('MOCK-FBVIDEO-0001');
  });

  it('익명 · 금액 숨김 · 메시지 숨김 설정을 오버레이·유튜브와 똑같이 지킨다', async () => {
    await connectMockPage();
    await prisma.overlaySetting.upsert({
      where: { creatorId },
      create: { id: newId(), creatorId, tokenHash: `fb-test-${newId()}`, tokenMasked: 'fb-t****', anonymize: true, showAmount: false, showMessage: false },
      update: { anonymize: true, showAmount: false, showMessage: false },
    });
    await paidDonation('비밀 메시지');
    const text = mockFacebookState().comments[0].text;
    expect(text).toContain('익명의 후원자');
    expect(text).not.toContain('비밀 메시지');
    expect(text).not.toMatch(/\d+원/);
  });

  it('방송 중이 아니면 건너뛰고 후원은 송출완료다', async () => {
    await connectMockPage();
    setMockFacebookLive(false);
    const id = await paidDonation();
    const delivery = await prisma.facebookCommentDelivery.findUnique({ where: { donationId: id } });
    expect(delivery?.status).toBe('SKIPPED');
    expect(delivery?.errorCode).toBe('NO_ACTIVE_LIVE');
    expect((await prisma.donation.findUnique({ where: { id } }))?.status).toBe('BROADCASTED');
  });

  it('크리에이터 스위치 · 관리자 전체 스위치를 끄면 건너뛴다', async () => {
    const conn = await connectMockPage();
    await prisma.facebookConnection.update({ where: { id: conn.id }, data: { chatEnabled: false } });
    const a = await paidDonation();
    expect((await prisma.facebookCommentDelivery.findUnique({ where: { donationId: a } }))?.errorCode).toBe('CHAT_OFF');

    await prisma.facebookConnection.update({ where: { id: conn.id }, data: { chatEnabled: true } });
    await updateFacebookSettings({ sendingEnabled: false });
    const b = await paidDonation();
    expect((await prisma.facebookCommentDelivery.findUnique({ where: { donationId: b } }))?.errorCode).toBe('SENDING_DISABLED');
    expect(mockFacebookState().comments).toHaveLength(0);
  });

  it('댓글 등록 실패: 결제·오버레이·유튜브는 그대로이고 후원만 부분 실패로 남는다', async () => {
    await connectMockPage();
    setMockFacebookFailure({ post: true });
    const id = await paidDonation();
    const d = await prisma.donation.findUnique({ where: { id } });
    expect(d?.status).toBe('PARTIAL_DELIVERY_FAILED');
    expect(d?.statusReason).toContain('facebook=false');
    expect(d?.statusReason).toContain('youtube=true');
    expect(d?.overlayStatus).toBe('SENT');
    expect(d?.paidAt).not.toBeNull();
    const delivery = await prisma.facebookCommentDelivery.findUnique({ where: { donationId: id } });
    expect(delivery?.status).toBe('FAILED');
    expect(delivery?.errorCode).toBe('SEND_FAILED');
    // 정산 원장은 정상적으로 쌓인다
    expect(await prisma.settlementLedger.count({ where: { donationId: id } })).toBeGreaterThan(0);
  });

  it('토큰이 회수되면 연결을 재연결 필요로 올리고 그 뒤 후원은 건너뛴다', async () => {
    const conn = await connectMockPage();
    setMockFacebookFailure({ tokenInvalid: true });
    const a = await paidDonation();
    expect((await prisma.facebookCommentDelivery.findUnique({ where: { donationId: a } }))?.errorCode).toBe('TOKEN_REVOKED');
    expect((await prisma.facebookConnection.findUnique({ where: { id: conn.id } }))?.status).toBe('REVOKED');
    expect((await prisma.donation.findUnique({ where: { id: a } }))?.status).toBe('BROADCASTED');
    setMockFacebookFailure({ tokenInvalid: false });
    const b = await paidDonation();
    expect((await prisma.facebookCommentDelivery.findUnique({ where: { donationId: b } }))?.status).toBe('SKIPPED');
    expect(mockFacebookState().comments).toHaveLength(0);
  });

  it('모의 연결은 실연동으로 바뀐 뒤 쓰이지 않는다(다시 연결해야 한다)', async () => {
    await connectMockPage();
    await saveFacebookAppKeys({ appId: '123456789012345', appSecret: 'b'.repeat(32) });
    await updateFacebookSettings({ liveEnabled: true });
    const id = await paidDonation();
    const delivery = await prisma.facebookCommentDelivery.findUnique({ where: { donationId: id } });
    expect(delivery?.status).toBe('SKIPPED');
    expect(delivery?.errorCode).toBe('RECONNECT_REQUIRED');
    expect(mockFacebookState().comments).toHaveLength(0);
  });

  it('연결 해제하면 토큰을 지우고 이후 후원에는 기록을 만들지 않는다', async () => {
    const conn = await connectMockPage();
    await revokeFacebookConnection({ connectionId: conn.id, creatorId, userTokenEnc: conn.userTokenEnc, adapter: mockFacebookAdapter, reason: '테스트' });
    const after = await prisma.facebookConnection.findUnique({ where: { id: conn.id } });
    expect(after?.status).toBe('REVOKED');
    expect(after?.pageTokenEnc).toBe('');
    expect(after?.userTokenEnc).toBe('');
    await paidDonation();
    expect(await prisma.facebookCommentDelivery.count()).toBe(0);
  });

  it('분당 상한을 넘으면 선점이 거절되고 카운터가 되돌려진다', async () => {
    const limit = env.facebook.creatorPerMinuteLimit;
    expect(limit).toBeGreaterThan(0);
    const now = new Date();
    const c = `rate-${Date.now()}`;
    for (let i = 0; i < limit; i += 1) expect(await reserveFacebookSend(c, now)).not.toBeNull();
    expect(await reserveFacebookSend(c, now)).toBeNull();
    // 거절된 시도가 카운터를 올린 채로 두지 않는다 → 다음 분에는 다시 가능
    expect(await reserveFacebookSend(c, new Date(now.getTime() + 61_000))).not.toBeNull();
  });
});

describe('재시도', () => {
  it('일시적 실패만 다시 보내고, 같은 후원이 두 번 올라가지 않는다', async () => {
    await connectMockPage();
    setMockFacebookFailure({ post: true });
    const id = await paidDonation();
    setMockFacebookFailure({ post: false });
    // 3분이 지나지 않았으면 대상이 아니다
    expect(await retryFailedFacebookDeliveries()).toBe(0);
    const later = new Date(Date.now() + 4 * 60_000);
    expect(await retryFailedFacebookDeliveries(later)).toBe(1);
    expect(mockFacebookState().comments).toHaveLength(1);
    expect((await prisma.facebookCommentDelivery.findUnique({ where: { donationId: id } }))?.status).toBe('SENT');
    // 다시 돌려도 또 올라가지 않는다
    expect(await retryFailedFacebookDeliveries(later)).toBe(0);
    expect(mockFacebookState().comments).toHaveLength(1);
  });

  it('그 사이 방송이 바뀌었으면 지난 후원을 새 방송에 올리지 않는다', async () => {
    await connectMockPage();
    setMockFacebookFailure({ post: true });
    const id = await paidDonation();
    setMockFacebookFailure({ post: false });
    mockFacebookState().liveVideoId = 'MOCK-FBLIVE-0002';
    mockFacebookState().videoId = 'MOCK-FBVIDEO-0002';
    await invalidateFacebookLiveCache(creatorId);
    expect(await retryFailedFacebookDeliveries(new Date(Date.now() + 4 * 60_000))).toBe(0);
    expect(mockFacebookState().comments).toHaveLength(0);
    const delivery = await prisma.facebookCommentDelivery.findUnique({ where: { donationId: id } });
    expect(delivery?.status).toBe('SKIPPED');
    expect(delivery?.errorCode).toBe('LIVE_CHANGED');
  });

  it('권한·설정 문제는 재시도 대상이 아니다', () => {
    expect(isRetryableFacebookFailure('SEND_FAILED')).toBe(true);
    expect(isRetryableFacebookFailure('RATE_LIMITED')).toBe(true);
    expect(isRetryableFacebookFailure('LIVE_LOOKUP_FAILED')).toBe(true);
    expect(isRetryableFacebookFailure('PERMISSION_DENIED')).toBe(false);
    expect(isRetryableFacebookFailure('190')).toBe(false);
    expect(isRetryableFacebookFailure('200')).toBe(false);
    expect(isRetryableFacebookFailure('100')).toBe(false);
  });

  it('sendFacebook 을 직접 두 번 불러도 전송 기록은 후원당 1건이다', async () => {
    await connectMockPage();
    const id = await paidDonation();
    await sendFacebook(id);
    expect(await prisma.facebookCommentDelivery.count({ where: { donationId: id } })).toBe(1);
  });
});

describe('테스트 메시지', () => {
  it('미연결이면 안내하고, 연결 + 방송 중이면 모의 댓글을 올린다', async () => {
    expect((await sendFacebookTestComment(creatorId)).ok).toBe(false);
    await connectMockPage();
    const ok = await sendFacebookTestComment(creatorId);
    expect(ok.ok).toBe(true);
    expect(mockFacebookState().comments[0].text).toContain('연결 테스트');
    // 테스트 메시지는 후원 전송 기록을 만들지 않는다
    expect(await prisma.facebookCommentDelivery.count()).toBe(0);
    setMockFacebookLive(false);
    const off = await sendFacebookTestComment(creatorId);
    expect(off.ok).toBe(false);
    expect(off.message).toContain('진행 중인 페이지 라이브 방송이 없습니다');
  });
});

describe('실연동 어댑터 (가짜 fetch)', () => {
  const calls: Array<{ url: string; method: string; body: string }> = [];
  const respond = new Map<string, unknown>();
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET', body: String(init?.body ?? '') });
    const key = [...respond.keys()].find((k) => url.includes(k));
    const payload = key ? respond.get(key) : { error: { message: 'unexpected', code: 1 } };
    const isError = Boolean((payload as { error?: unknown })?.error);
    return new Response(JSON.stringify(payload), { status: isError ? 400 : 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const adapter = createGraphFacebookAdapter({
    appId: '1234567890',
    appSecret: 'secret-xyz',
    redirectUri: 'https://example.test/api/facebook/oauth/callback',
    graphVersion: 'v25.0',
    scopes: ['pages_show_list', 'pages_manage_engagement'],
    fetchImpl: fakeFetch,
  });

  beforeEach(() => {
    calls.length = 0;
    respond.clear();
  });

  it('로그인 주소에 앱 ID · 리디렉션 주소 · state · 권한이 들어가고 시크릿은 없다', () => {
    const url = new URL(adapter.getAuthUrl('STATE-1'));
    expect(url.origin + url.pathname).toBe('https://www.facebook.com/v25.0/dialog/oauth');
    expect(url.searchParams.get('client_id')).toBe('1234567890');
    expect(url.searchParams.get('redirect_uri')).toBe('https://example.test/api/facebook/oauth/callback');
    expect(url.searchParams.get('state')).toBe('STATE-1');
    expect(url.searchParams.get('scope')).toBe('pages_show_list,pages_manage_engagement');
    expect(url.toString()).not.toContain('secret-xyz');
  });

  it('code → 장기 토큰 → 허용 권한 순서로 받는다', async () => {
    respond.set('fb_exchange_token', { access_token: 'LONG', expires_in: 5000 });
    respond.set('/oauth/access_token', { access_token: 'SHORT', expires_in: 100 });
    respond.set('/me/permissions', { data: [{ permission: 'pages_manage_engagement', status: 'granted' }, { permission: 'email', status: 'declined' }] });
    const r = await adapter.exchangeCode('CODE');
    expect(r.ok).toBe(true);
    expect(r.data?.userAccessToken).toBe('LONG');
    expect(r.data?.scopes).toEqual(['pages_manage_engagement']);
    const perm = calls.find((c) => c.url.includes('/me/permissions'))!;
    expect(perm.url).toContain(`appsecret_proof=${graphAppSecretProof('LONG', 'secret-xyz')}`);
  });

  it('페이지 목록 · 진행 중 방송 · 댓글 등록 요청 모양', async () => {
    respond.set('/me/accounts', { data: [{ id: 'P1', name: '내 페이지', access_token: 'PT1', tasks: ['MODERATE'] }, { id: 'P2' }] });
    const pages = await adapter.listPages('LONG');
    expect(pages.data).toEqual([{ pageId: 'P1', name: '내 페이지', pictureUrl: undefined, pageAccessToken: 'PT1', tasks: ['MODERATE'] }]);

    respond.set('/P1/live_videos', { data: [{ id: 'L1', title: '방송', status: 'LIVE', creation_time: '2026-12-01T00:00:00+0000', video: { id: 'V1' } }] });
    const live = await adapter.findActiveLive('P1', 'PT1');
    expect(live.data).toMatchObject({ liveVideoId: 'L1', videoId: 'V1', status: 'LIVE' });
    expect(decodeURIComponent(calls.at(-1)!.url)).toContain('broadcast_status=["LIVE"]');

    respond.set('/V1/comments', { id: 'V1_C9' });
    const posted = await adapter.postLiveComment({ liveVideoId: 'L1', videoId: 'V1' }, 'PT1', '[도네이도 후원] 테스트');
    expect(posted.data?.commentId).toBe('V1_C9');
    const post = calls.at(-1)!;
    expect(post.method).toBe('POST');
    expect(post.url).toBe('https://graph.facebook.com/v25.0/V1/comments');
    const body = new URLSearchParams(post.body);
    expect(body.get('message')).toBe('[도네이도 후원] 테스트');
    expect(body.get('access_token')).toBe('PT1');
    // 토큰은 주소가 아니라 본문으로 보낸다
    expect(post.url).not.toContain('PT1');
  });

  it('방송이 없으면 null, 오류는 Graph 코드를 그대로 돌려준다(메시지에 토큰 없음)', async () => {
    respond.set('/P1/live_videos', { data: [] });
    expect((await adapter.findActiveLive('P1', 'PT1')).data).toBeNull();
    respond.set('/V1/comments', { error: { message: 'Error validating access token', type: 'OAuthException', code: 190 } });
    const r = await adapter.postLiveComment({ liveVideoId: 'L1', videoId: 'V1' }, 'PT1', 'x');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('190');
    expect(JSON.stringify(r)).not.toContain('PT1');
  });
});
