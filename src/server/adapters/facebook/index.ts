import type { AdapterInfo, ProviderResult } from '../types';

/**
 * 페이스북 어댑터 (2026-12-01).
 *
 * 유튜브 어댑터와 같은 역할이다: 크리에이터의 **페이스북 페이지**를 연결하고,
 * 그 페이지가 진행 중인 라이브 방송에 후원 메시지를 댓글로 올린다.
 *
 * 원칙
 *  - 개인 프로필·그룹 방송은 대상이 아니다. 페이지 방송만 지원한다(Meta API 제약).
 *  - 댓글은 연결된 **페이지 이름**으로 올라간다.
 *  - 외부 결제이므로 페이스북 스타(Stars) 후원으로 표시하거나 오인시키지 않는다.
 *  - 어댑터는 DB 를 만지지 않는다. 어떤 구현을 쓸지는 services/facebook-settings.ts 가 정한다.
 */

export interface FacebookUserToken {
  userAccessToken: string;
  /** 사용자가 실제로 허용한 권한 목록 */
  scopes: string[];
  /** 장기 토큰 만료 시각. 알 수 없으면 null */
  expiresAt: Date | null;
}

export interface FacebookPage {
  pageId: string;
  name: string;
  pictureUrl?: string;
  /** 이 페이지로 댓글을 올릴 때 쓰는 페이지 액세스 토큰 */
  pageAccessToken: string;
  /** 이 사용자가 페이지에서 할 수 있는 작업(MODERATE, CREATE_CONTENT …). 모르면 빈 배열 */
  tasks: string[];
}

export interface FacebookActiveLive {
  liveVideoId: string;
  /** 댓글을 올릴 영상 ID. 없으면 liveVideoId 에 올린다 */
  videoId: string | null;
  title: string;
  status: string;
  startedAt?: Date;
}

export interface FacebookAdapter {
  info(): AdapterInfo;
  getAuthUrl(state: string): string;
  exchangeCode(code: string): Promise<ProviderResult<FacebookUserToken>>;
  listPages(userAccessToken: string): Promise<ProviderResult<FacebookPage[]>>;
  findActiveLive(pageId: string, pageAccessToken: string): Promise<ProviderResult<FacebookActiveLive | null>>;
  postLiveComment(
    target: { liveVideoId: string; videoId: string | null },
    pageAccessToken: string,
    text: string,
  ): Promise<ProviderResult<{ commentId: string }>>;
  /** 앱 권한 회수. 사용자 토큰이 없으면 호출하지 않는다 */
  revoke(userAccessToken: string): Promise<ProviderResult<{ revokedAt: Date }>>;
}

// ---------------------------------------------------------------------------
// mock
// ---------------------------------------------------------------------------

/** 모의 페이지 목록. 여러 페이지를 관리하는 계정의 "페이지 고르기" 흐름까지 확인할 수 있게 2개를 둔다. */
const MOCK_PAGES: FacebookPage[] = [
  { pageId: 'MOCKPAGE0001', name: '도네이도 테스트 페이지', pageAccessToken: 'mock-page-token-0001', tasks: ['MODERATE', 'CREATE_CONTENT'] },
  { pageId: 'MOCKPAGE0002', name: '도네이도 테스트 페이지 2', pageAccessToken: 'mock-page-token-0002', tasks: ['MODERATE', 'CREATE_CONTENT'] },
];

const mockState = {
  live: true,
  liveVideoId: 'MOCK-FBLIVE-0001',
  videoId: 'MOCK-FBVIDEO-0001' as string | null,
  /** 모의 계정이 관리하는 페이지 수(0~2). 0 이면 "관리하는 페이지 없음" 경로 */
  pageCount: 1,
  /** 모의 동의 화면에서 댓글 권한을 뺀 경우 */
  grantCommentScope: true,
  comments: [] as Array<{ id: string; text: string; at: Date; target: string }>,
  /**
   * 실패 주입 스위치. mock 이 항상 성공만 돌려주면 "조회 실패 → 재시도", "전송 실패",
   * "권한 만료 → 재연결 안내" 경로를 한 번도 검증할 수 없다.
   */
  failures: {
    lookup: false,
    post: false,
    /** 페이지 토큰이 만료·회수된 것처럼 동작 (Graph 오류 코드 190) */
    tokenInvalid: false,
  },
};

export function mockFacebookState() {
  return mockState;
}

export function setMockFacebookLive(live: boolean) {
  mockState.live = live;
}

export function setMockFacebookPageCount(count: number) {
  mockState.pageCount = Math.max(0, Math.min(MOCK_PAGES.length, Math.trunc(count)));
}

export function setMockFacebookFailure(next: Partial<typeof mockState.failures>) {
  Object.assign(mockState.failures, next);
}

export function resetMockFacebook() {
  mockState.live = true;
  mockState.liveVideoId = 'MOCK-FBLIVE-0001';
  mockState.videoId = 'MOCK-FBVIDEO-0001';
  mockState.pageCount = 1;
  mockState.grantCommentScope = true;
  mockState.comments = [];
  mockState.failures = { lookup: false, post: false, tokenInvalid: false };
}

/**
 * 모의 동의 화면이 돌려주는 code.
 *  - mock-code            : 페이지 1개
 *  - mock-code-multi      : 페이지 2개(페이지 고르기 화면 확인용)
 *  - mock-code-nopage     : 관리하는 페이지 없음
 *  - mock-code-noscope    : 댓글 권한을 허용하지 않음
 */
export const mockFacebookAdapter: FacebookAdapter = {
  info() {
    return { provider: 'mock', mode: 'mock', missingCredentials: [] };
  },
  getAuthUrl(state) {
    return `/mock/facebook/consent?state=${encodeURIComponent(state)}`;
  },
  async exchangeCode(code) {
    const scopes = ['pages_show_list', 'pages_read_engagement'];
    if (code !== 'mock-code-noscope' && mockState.grantCommentScope) scopes.push('pages_manage_engagement');
    return {
      ok: true,
      data: { userAccessToken: `mock-user-token:${code}`, scopes, expiresAt: new Date(Date.now() + 60 * 24 * 3600_000) },
    };
  },
  async listPages(userAccessToken) {
    let count = mockState.pageCount;
    if (userAccessToken.endsWith(':mock-code-multi')) count = 2;
    if (userAccessToken.endsWith(':mock-code-nopage')) count = 0;
    return { ok: true, data: MOCK_PAGES.slice(0, count).map((p) => ({ ...p })) };
  },
  async findActiveLive() {
    if (mockState.failures.tokenInvalid) {
      return { ok: false, code: '190', message: '페이지 액세스 토큰이 만료되었거나 회수되었습니다. (mock)' };
    }
    if (mockState.failures.lookup) {
      return { ok: false, code: 'server_error', message: '라이브 방송 조회 실패 (mock)' };
    }
    if (!mockState.live) return { ok: true, data: null };
    return {
      ok: true,
      data: {
        liveVideoId: mockState.liveVideoId,
        videoId: mockState.videoId,
        title: '테스트 페이스북 라이브',
        status: 'LIVE',
        startedAt: new Date(Date.now() - 600_000),
      },
    };
  },
  async postLiveComment(target, _token, text) {
    if (mockState.failures.tokenInvalid) {
      return { ok: false, code: '190', message: '페이지 액세스 토큰이 만료되었거나 회수되었습니다. (mock)' };
    }
    if (mockState.failures.post) {
      return { ok: false, code: 'server_error', message: '댓글 등록 실패 (mock)' };
    }
    // MOCKFBCMT- 접두사가 "이 기록은 실제 전송이 아니다"는 표식이다.
    const id = `MOCKFBCMT-${Date.now()}-${mockState.comments.length}`;
    mockState.comments.push({ id, text, at: new Date(), target: target.videoId ?? target.liveVideoId });
    if (mockState.comments.length > 200) mockState.comments.shift();
    return { ok: true, data: { commentId: id } };
  },
  async revoke() {
    return { ok: true, data: { revokedAt: new Date() } };
  },
};

/**
 * 페이스북 댓글 문구에 쓰는 최대 길이.
 * 유튜브 라이브 채팅(200자)과 같은 형식을 쓰되, 댓글은 조금 더 길게 허용한다.
 */
export const FACEBOOK_COMMENT_MAX_LENGTH = 300;
