/**
 * 유튜브 실연동 준비 (2026-12-01)
 *
 * 지키려는 것
 *  - 토네이도가 대표로 받은 OAuth 클라이언트를 관리자 화면에 넣고 [실연동 사용]을 켜야만 실연동이 된다.
 *  - 실연동 어댑터가 Google 문서대로 요청을 만든다(승인 전이라 가짜 fetch 로 확인).
 *  - 모의 연결의 가짜 토큰은 실연동에서 쓰이지 않는다.
 *  - 할당량 증설 뒤 관리자 화면 숫자만 바꾸면 상한이 바뀐다.
 *  - 연동이 꺼져 있어도 후원·오버레이는 그대로다.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '@/server/db';
import { env } from '@/lib/env';
import { resetDb, seedBasics, seedRegisteredDonor, moPayload } from './helpers';
import { mockMoAdapter } from '@/server/adapters/mo';
import { handleMoInbound } from '@/server/services/donation-flow';
import { mockYouTubeState, resetMockYouTube } from '@/server/adapters/youtube';
import { createGoogleYouTubeAdapter, googleErrorCode, YOUTUBE_SCOPE } from '@/server/adapters/youtube/google';
import {
  YT_OAUTH_SETTING_KEY,
  decideYouTubeMode,
  getYouTubeOAuthSettings,
  getYouTubeQuotaConfig,
  invalidateYouTubeSettingsCache,
  isPlausibleGoogleClientId,
  isPlausibleGoogleClientSecret,
  resolveYouTubeRuntime,
  saveYouTubeOAuthClient,
  updateYouTubeOAuthSettings,
} from '@/server/services/youtube-settings';
import { getYouTubeQuotaUsage, reserveYouTubeQuota, releaseYouTubeQuota } from '@/server/services/youtube-quota';
import { kv } from '@/server/redis';
import { ptDateKey } from '@/lib/datetime';

const CLIENT_ID = '123456789012-abcdefghijklmnop.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-abcdefghijklmnopqrstuvwx';

let creatorId: string;
let moNumber: string;
const originalProvider = env.youtube.provider;

async function clearSettings() {
  await prisma.systemSetting.deleteMany({ where: { key: YT_OAUTH_SETTING_KEY } });
  invalidateYouTubeSettingsCache();
}

let seq = 0;
async function paidDonation() {
  seq += 1;
  const phone = `0107777${String(1000 + (seq % 9000)).padStart(4, '0')}`;
  await seedRegisteredDonor(phone);
  const res = await handleMoInbound(mockMoAdapter.parse(moPayload({ to: moNumber, from: phone, text: '유튜브 테스트' })));
  expect(res.result).toBe('ROUTED');
  return res.donationId as string;
}

beforeEach(async () => {
  await resetDb();
  resetMockYouTube();
  const fx = await seedBasics({ paymentMode: 'DIRECT_TRIGGER' });
  creatorId = fx.creatorId;
  moNumber = fx.moNumber;
  await clearSettings();
});

afterEach(async () => {
  (env.youtube as { provider: string }).provider = originalProvider;
  await clearSettings();
});

describe('모드 결정', () => {
  it('auto: 키가 없으면 운영은 off · 그 외는 mock, 키 + 실연동 켬이면 google', () => {
    const d = (o: Partial<Parameters<typeof decideYouTubeMode>[0]>) =>
      decideYouTubeMode({ provider: 'auto', hasKeys: false, keySource: 'none', liveEnabled: false, isProd: false, ...o }).mode;
    expect(d({ isProd: true })).toBe('off');
    expect(d({})).toBe('mock');
    expect(d({ hasKeys: true, keySource: 'admin' })).toBe('mock');
    expect(d({ hasKeys: true, keySource: 'admin', isProd: true })).toBe('off');
    expect(d({ hasKeys: true, keySource: 'admin', liveEnabled: true, isProd: true })).toBe('google');
    expect(d({ provider: 'mock', hasKeys: true, keySource: 'admin', liveEnabled: true })).toBe('mock');
    expect(d({ provider: 'off' })).toBe('off');
    expect(d({ provider: 'google' })).toBe('google');
  });

  it('관리자 화면에 클라이언트를 넣고 실연동을 켜야 google 어댑터가 된다', async () => {
    (env.youtube as { provider: string }).provider = 'auto';
    expect((await resolveYouTubeRuntime()).mode).toBe('mock');
    await saveYouTubeOAuthClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    expect((await resolveYouTubeRuntime()).mode).toBe('mock');
    await updateYouTubeOAuthSettings({ liveEnabled: true });
    const rt = await resolveYouTubeRuntime();
    expect(rt.mode).toBe('google');
    expect(rt.ready).toBe(true);
    expect(rt.adapter?.info().provider).toBe('google');
  });

  it('YOUTUBE_PROVIDER=mock 이면 스위치와 무관하게 모의 연동이다', async () => {
    (env.youtube as { provider: string }).provider = 'mock';
    await saveYouTubeOAuthClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    await updateYouTubeOAuthSettings({ liveEnabled: true });
    expect((await resolveYouTubeRuntime()).mode).toBe('mock');
  });

  it('시크릿은 암호화해 저장하고 새 클라이언트를 넣으면 실연동 스위치가 내려간다', async () => {
    await updateYouTubeOAuthSettings({ liveEnabled: true });
    await saveYouTubeOAuthClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    const row = await prisma.systemSetting.findUnique({ where: { key: YT_OAUTH_SETTING_KEY } });
    expect(JSON.stringify(row?.value)).not.toContain(CLIENT_SECRET);
    const s = await getYouTubeOAuthSettings();
    expect(s.liveEnabled).toBe(false);
    expect(s.clientSecretMasked?.startsWith('GOCS')).toBe(true);
  });

  it('형식 검사', () => {
    expect(isPlausibleGoogleClientId(CLIENT_ID)).toBe(true);
    expect(isPlausibleGoogleClientId('abc')).toBe(false);
    expect(isPlausibleGoogleClientSecret(CLIENT_SECRET)).toBe(true);
    expect(isPlausibleGoogleClientSecret('short')).toBe(false);
  });
});

describe('할당량', () => {
  it('관리자 화면 값이 환경변수보다 우선하고, 비우면 기본값으로 돌아간다', async () => {
    expect((await getYouTubeQuotaConfig()).dailyQuota).toBe(env.youtube.dailyQuota);
    await updateYouTubeOAuthSettings({ dailyQuota: 500000, insertQuotaCost: 40 });
    const c = await getYouTubeQuotaConfig();
    expect(c).toMatchObject({ dailyQuota: 500000, insertQuotaCost: 40, source: 'admin' });
    const usage = await getYouTubeQuotaUsage();
    expect(usage.total).toBe(500000);
    expect(usage.insertCost).toBe(40);
    await updateYouTubeOAuthSettings({ dailyQuota: null, insertQuotaCost: null });
    expect((await getYouTubeQuotaConfig()).dailyQuota).toBe(env.youtube.dailyQuota);
  });

  it('하루 상한을 줄이면 바로 그 상한으로 막는다', async () => {
    await kv.del(`yt:quota:${ptDateKey()}`);
    await updateYouTubeOAuthSettings({ dailyQuota: 100 });
    expect(await reserveYouTubeQuota({ cost: 60 })).toBe(true);
    expect(await reserveYouTubeQuota({ cost: 60 })).toBe(false);
    await releaseYouTubeQuota({ cost: 60, dayKey: ptDateKey() });
    await kv.del(`yt:quota:${ptDateKey()}`);
  });
});

describe('후원 송출', () => {
  it('모의 연결은 실연동으로 바뀐 뒤 쓰이지 않는다(채널 재연결 필요) — 결제·오버레이는 그대로', async () => {
    (env.youtube as { provider: string }).provider = 'auto';
    await saveYouTubeOAuthClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    await updateYouTubeOAuthSettings({ liveEnabled: true });
    const id = await paidDonation();
    const d = await prisma.donation.findUnique({ where: { id } });
    expect(d?.paidAt).not.toBeNull();
    expect(d?.overlayStatus).toBe('SENT');
    expect(d?.youtubeStatus).toBe('SKIPPED');
    expect(d?.status).toBe('BROADCASTED');
    const delivery = await prisma.youTubeChatDelivery.findUnique({ where: { donationId: id } });
    expect(delivery?.errorCode).toBe('RECONNECT_REQUIRED');
    expect(mockYouTubeState().messages).toHaveLength(0);
  });

  it('운영에서 OAuth 등록 전(off)이면 채팅만 건너뛰고 후원은 송출완료다', async () => {
    (env.youtube as { provider: string }).provider = 'off';
    const id = await paidDonation();
    const d = await prisma.donation.findUnique({ where: { id } });
    expect(d?.status).toBe('BROADCASTED');
    expect(d?.overlayStatus).toBe('SENT');
    expect((await prisma.youTubeChatDelivery.findUnique({ where: { donationId: id } }))?.errorCode).toBe('OFF');
  });

  it('모의 연동(기존 그대로): 채팅에 올라가고 연결에는 provider=mock 이 남아 있다', async () => {
    const id = await paidDonation();
    expect((await prisma.donation.findUnique({ where: { id } }))?.youtubeStatus).toBe('SENT');
    expect(mockYouTubeState().messages).toHaveLength(1);
    expect((await prisma.youTubeConnection.findUnique({ where: { creatorId } }))?.provider).toBe('mock');
  });
});

describe('실연동 어댑터 (가짜 fetch)', () => {
  const calls: Array<{ url: string; method: string; body: string; auth: string | null }> = [];
  const respond: Array<[string, number, unknown]> = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, method: init?.method ?? 'GET', body: String(init?.body ?? ''), auth: headers.authorization ?? null });
    const hit = respond.find(([k]) => url.includes(k));
    const [, status, payload] = hit ?? ['', 404, { error: { code: 404, message: 'unexpected' } }];
    return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const adapter = createGoogleYouTubeAdapter({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    redirectUri: 'https://example.test/api/youtube/oauth/callback',
    insertQuotaCost: 50,
    fetchImpl: fakeFetch,
  });

  beforeEach(() => {
    calls.length = 0;
    respond.length = 0;
  });

  it('로그인 주소: 클라이언트 ID · 리디렉션 · 범위 · offline · consent · state, 시크릿 없음', () => {
    const url = new URL(adapter.getAuthUrl('STATE-1'));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe('https://example.test/api/youtube/oauth/callback');
    expect(url.searchParams.get('scope')).toBe(YOUTUBE_SCOPE);
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('state')).toBe('STATE-1');
    expect(url.toString()).not.toContain(CLIENT_SECRET);
  });

  it('code 교환 · 갱신 요청 모양', async () => {
    respond.push(['oauth2.googleapis.com/token', 200, { access_token: 'AT', refresh_token: 'RT', expires_in: 3599, scope: YOUTUBE_SCOPE }]);
    const t = await adapter.exchangeCode('CODE');
    expect(t.data).toMatchObject({ accessToken: 'AT', refreshToken: 'RT', scope: YOUTUBE_SCOPE });
    const body = new URLSearchParams(calls[0].body);
    expect(calls[0].method).toBe('POST');
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code')).toBe('CODE');
    expect(body.get('client_secret')).toBe(CLIENT_SECRET);

    respond.length = 0;
    respond.push(['oauth2.googleapis.com/token', 200, { access_token: 'AT2', expires_in: 3599, scope: YOUTUBE_SCOPE }]);
    const r = await adapter.refresh('RT');
    expect(r.data?.accessToken).toBe('AT2');
    // 갱신 응답에 refresh token 이 없으면 빈 값 → 호출부가 기존 값을 유지한다
    expect(r.data?.refreshToken).toBe('');
    expect(new URLSearchParams(calls[1].body).get('grant_type')).toBe('refresh_token');
  });

  it('갱신 실패(invalid_grant)는 그대로 코드로 돌려준다 → 연결이 재연결 필요로 바뀐다', async () => {
    respond.push(['oauth2.googleapis.com/token', 400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }]);
    const r = await adapter.refresh('RT');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('invalid_grant');
  });

  it('채널 · 진행 중 방송 · 채팅 등록 요청 모양', async () => {
    respond.push(['/channels?', 200, { items: [{ id: 'UC123', snippet: { title: '내 채널', thumbnails: { default: { url: 'https://yt3.ggpht.com/x' } } } }] }]);
    respond.push(['/liveBroadcasts?', 200, { items: [{ id: 'B1', snippet: { title: '방송', liveChatId: 'CHAT1', actualStartTime: '2026-12-01T00:00:00Z' }, status: { lifeCycleStatus: 'live' } }] }]);
    respond.push(['/liveChat/messages?', 200, { id: 'MSG1' }]);

    const ch = await adapter.getChannel('AT');
    expect(ch.data).toMatchObject({ channelId: 'UC123', title: '내 채널' });
    expect(calls[0].url).toContain('mine=true');
    expect(calls[0].auth).toBe('Bearer AT');

    const live = await adapter.findActiveBroadcast('AT');
    expect(live.data).toMatchObject({ broadcastId: 'B1', liveChatId: 'CHAT1', chatEnabled: true, lifeCycleStatus: 'live' });
    expect(calls[1].url).toContain('broadcastStatus=active');

    const sent = await adapter.insertChatMessage('AT', 'CHAT1', '[도네이도 후원 3,000원] 홍길동: 안녕');
    expect(sent.data).toEqual({ messageId: 'MSG1', quotaUnits: 50 });
    expect(calls[2].method).toBe('POST');
    expect(JSON.parse(calls[2].body)).toEqual({
      snippet: { liveChatId: 'CHAT1', type: 'textMessageEvent', textMessageDetails: { messageText: '[도네이도 후원 3,000원] 홍길동: 안녕' } },
    });
    // 토큰은 주소가 아니라 헤더로 보낸다
    expect(calls[2].url).not.toContain('AT');
  });

  it('방송이 없으면 null, 채팅방 없는 방송은 채팅 꺼짐', async () => {
    respond.push(['/liveBroadcasts?', 200, { items: [] }]);
    expect((await adapter.findActiveBroadcast('AT')).data).toBeNull();
    respond.length = 0;
    respond.push(['/liveBroadcasts?', 200, { items: [{ id: 'B2', snippet: { title: '채팅 없음' }, status: { lifeCycleStatus: 'live' } }] }]);
    expect((await adapter.findActiveBroadcast('AT')).data).toMatchObject({ broadcastId: 'B2', chatEnabled: false, liveChatId: null });
  });

  it('API 오류 코드 변환(할당량 초과는 재시도 판정과 같은 이름)', () => {
    expect(googleErrorCode(403, { error: { code: 403, errors: [{ reason: 'quotaExceeded' }] } })).toBe('quota_exceeded');
    expect(googleErrorCode(403, { error: { code: 403, errors: [{ reason: 'liveChatEnded' }] } })).toBe('liveChatEnded');
    expect(googleErrorCode(400, { error: 'invalid_grant' })).toBe('invalid_grant');
    expect(googleErrorCode(401, null)).toBe('unauthorized');
    expect(googleErrorCode(503, null)).toBe('backendError');
  });

  it('채팅 등록 실패 응답에 토큰이 섞이지 않는다', async () => {
    respond.push(['/liveChat/messages?', 403, { error: { code: 403, message: 'The live chat is no longer live.', errors: [{ reason: 'liveChatEnded' }] } }]);
    const r = await adapter.insertChatMessage('SECRET-AT', 'CHAT1', 'x');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('liveChatEnded');
    expect(JSON.stringify(r)).not.toContain('SECRET-AT');
  });
});
