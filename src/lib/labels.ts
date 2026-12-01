import type {
  DonationStatus,
  DeliveryStatus,
  MoProcessResult,
  PaymentTxStatus,
  RefundStatus,
  CreatorStatus,
  MoNumberStatus,
  SettlementRequestStatus,
  LedgerEntryType,
  RiskLevel,
  RiskType,
  DonorOnboardingStatus,
  HolidayKind,
  PaymentMethodKind,
  UserStatus,
  AdminPermission,
  UserRole,
  PolicyScope,
  YouTubeConnectionStatus,
} from '@/generated/prisma/enums';
import { SUPPORT_CATEGORIES } from '@/components/public/support-options';

export type Tone = 'neutral' | 'brand' | 'success' | 'warning' | 'danger';

/** 결제수단 종류. CARD 는 스키마·로직만 준비된 상태이며 등록 화면은 아직 없다. */
export const paymentMethodKindLabel: Record<PaymentMethodKind, string> = {
  ACCOUNT: '계좌 (내통장결제)',
  CARD: '신용카드',
};

export const donorOnboardingStatusLabel: Record<DonorOnboardingStatus, { text: string; tone: Tone }> = {
  UNREGISTERED: { text: '최초 안내 전', tone: 'neutral' },
  LINK_SENT: { text: '가입 링크 발송', tone: 'warning' },
  REGISTERED: { text: '가입 완료', tone: 'success' },
  SUSPENDED: { text: '이용 중지', tone: 'danger' },
  WITHDRAWN: { text: '탈퇴', tone: 'neutral' },
};

export const donationStatusLabel: Record<DonationStatus, { text: string; tone: Tone }> = {
  RECEIVED: { text: '수신', tone: 'neutral' },
  UNREGISTERED: { text: '미등록', tone: 'warning' },
  LIMIT_BLOCKED: { text: '한도차단', tone: 'warning' },
  CONTENT_BLOCKED: { text: '내용차단', tone: 'danger' },
  PENDING_CONFIRM: { text: '확인대기', tone: 'brand' },
  PENDING_PIN: { text: 'PIN인증대기', tone: 'brand' },
  PENDING_PAYMENT: { text: '결제요청', tone: 'brand' },
  PAYMENT_SUCCESS: { text: '결제성공', tone: 'success' },
  PAYMENT_FAILED: { text: '결제실패', tone: 'danger' },
  BROADCAST_PENDING: { text: '송출대기', tone: 'brand' },
  BROADCASTED: { text: '송출완료', tone: 'success' },
  PARTIAL_DELIVERY_FAILED: { text: '일부 송출실패', tone: 'warning' },
  REFUND_REQUESTED: { text: '환불요청', tone: 'warning' },
  REFUNDED: { text: '환불완료', tone: 'danger' },
  SETTLEMENT_PENDING: { text: '정산대기', tone: 'success' },
  SETTLED: { text: '정산완료', tone: 'success' },
};

export const deliveryStatusLabel: Record<DeliveryStatus, { text: string; tone: Tone }> = {
  PENDING: { text: '대기', tone: 'neutral' },
  SENT: { text: '성공', tone: 'success' },
  FAILED: { text: '실패', tone: 'danger' },
  SKIPPED: { text: '건너뜀', tone: 'neutral' },
};

/**
 * 유튜브 전송 결과 사유를 사람이 읽을 수 있는 문구로 바꾼다.
 *
 * 화면에 `QUOTA_EXCEEDED` 나 구글 API 원문 메시지를 그대로 보여 주면 크리에이터는
 * 무엇을 해야 할지 알 수 없고, 원문에는 내부 설정 정보가 섞이기도 한다.
 */
const YOUTUBE_REASON_TEXT: Record<string, string> = {
  NO_CONNECTION: '채널 미연결',
  TOKEN_REVOKED: '연결 만료 — 채널 재연결 필요',
  TOKEN_REFRESH_FAILED: '로그인 갱신 실패 — 잠시 후 자동 재시도',
  NO_ACTIVE_BROADCAST: '방송 중이 아님',
  CHAT_DISABLED: '방송의 실시간 채팅이 꺼져 있음',
  BROADCAST_LOOKUP_FAILED: '유튜브 조회 실패 — 잠시 후 자동 재시도',
  QUOTA_EXCEEDED: '오늘 전송 한도 초과',
  SEND_FAILED: '채팅 전송 실패 — 잠시 후 자동 재시도',
  DISPATCH_ERROR: '전송 처리 오류 — 잠시 후 자동 재시도',
  STATUS_CHANGED: '후원 상태가 바뀌어 전송하지 않음',
  NOT_FOUND: '후원 정보를 찾을 수 없음',
  OFF: '유튜브 연동이 꺼져 있음',
  RECONNECT_REQUIRED: '연동 방식이 바뀜 — 채널 재연결 필요',
  BROADCAST_CHANGED: '그 사이 방송이 바뀌어 전송하지 않음',
};

export function youtubeDeliveryReasonLabel(code: string | null | undefined): string {
  if (!code) return '-';
  return YOUTUBE_REASON_TEXT[code] ?? '전송 실패 — 관리자 확인 필요';
}

export const moResultLabel: Record<MoProcessResult, { text: string; tone: Tone }> = {
  PENDING: { text: '처리중', tone: 'neutral' },
  ROUTED: { text: '정상', tone: 'success' },
  UNKNOWN_ROUTE: { text: '대상없음', tone: 'warning' },
  DUPLICATE: { text: '중복', tone: 'neutral' },
  UNREGISTERED_DONOR: { text: '미등록', tone: 'warning' },
  BLOCKED: { text: '차단', tone: 'danger' },
  ERROR: { text: '오류', tone: 'danger' },
};

export const paymentTxStatusLabel: Record<PaymentTxStatus, { text: string; tone: Tone }> = {
  REQUESTED: { text: '요청', tone: 'neutral' },
  APPROVED: { text: '승인', tone: 'success' },
  FAILED: { text: '실패', tone: 'danger' },
  CANCELED: { text: '취소', tone: 'neutral' },
  TIMEOUT: { text: '타임아웃', tone: 'warning' },
  UNKNOWN: { text: '확인필요', tone: 'danger' },
};

export const refundStatusLabel: Record<RefundStatus, { text: string; tone: Tone }> = {
  REQUESTED: { text: '요청', tone: 'warning' },
  APPROVED: { text: '승인', tone: 'brand' },
  PENDING_RECOVERY: { text: '재시도 대기', tone: 'danger' },
  REJECTED: { text: '거절', tone: 'neutral' },
  DONE: { text: '완료', tone: 'success' },
  FAILED: { text: '실패', tone: 'danger' },
};

export const creatorStatusLabel: Record<CreatorStatus, { text: string; tone: Tone }> = {
  PENDING: { text: '심사대기', tone: 'warning' },
  APPROVED: { text: '승인', tone: 'success' },
  REJECTED: { text: '반려', tone: 'danger' },
  SUSPENDED: { text: '정지', tone: 'danger' },
};

export const moNumberStatusLabel: Record<MoNumberStatus, { text: string; tone: Tone }> = {
  AVAILABLE: { text: '재고', tone: 'neutral' },
  RESERVED: { text: '예약', tone: 'warning' },
  ASSIGNED: { text: '배정', tone: 'success' },
  RECLAIMED: { text: '회수', tone: 'neutral' },
  DISABLED: { text: '중지', tone: 'danger' },
};

export const settlementStatusLabel: Record<SettlementRequestStatus, { text: string; tone: Tone }> = {
  REQUESTED: { text: '요청', tone: 'warning' },
  REVIEWING: { text: '검토중', tone: 'brand' },
  APPROVED: { text: '승인', tone: 'brand' },
  PAID: { text: '지급완료', tone: 'success' },
  PAYOUT_FAILED: { text: '지급실패', tone: 'danger' },
  REJECTED: { text: '반려', tone: 'danger' },
};

export const ledgerEntryLabel: Record<LedgerEntryType, string> = {
  DONATION_GROSS: '후원 총액',
  PG_FEE: '결제수수료',
  PLATFORM_FEE: '플랫폼수수료',
  REFUND: '환불',
  REFUND_FEE_RETURN: '수수료 환입',
  ADJUSTMENT: '조정',
  PAYOUT: '정산 지급',
  PAYOUT_WITHHOLDING: '원천징수',
  REFERRAL_COMMISSION: '샵 레퍼럴 수익',
  SALES_PROCEEDS: '샵 판매 대금',
  BROKER_FEE: '샵 중개 수수료',
  VOTE_REVENUE_SHARE: '팬투표 수익 배분',
  TALK_SUBSCRIPTION_PROCEEDS: '팬챗 구독 정산',
  TALK_SESSION_PROCEEDS: '1:1 채팅 정산',
};

export const riskLevelLabel: Record<RiskLevel, { text: string; tone: Tone }> = {
  LOW: { text: '낮음', tone: 'neutral' },
  MEDIUM: { text: '보통', tone: 'warning' },
  HIGH: { text: '높음', tone: 'danger' },
  CRITICAL: { text: '심각', tone: 'danger' },
};

export const riskTypeLabel: Record<RiskType, string> = {
  VELOCITY: '연속 후원',
  DAILY_LIMIT: '일일 한도',
  MONTHLY_LIMIT: '월간 한도',
  REPEATED_FAILURE: '반복 실패',
  NEW_DONOR: '신규 후원자',
  MANUAL_REVIEW: '수동 검수',
  DUPLICATE_WEBHOOK: '중복 수신',
  ABNORMAL_AMOUNT: '이상 금액',
  PAYMENT_UNKNOWN: '결제결과 미확인',
};

/** 정산일(영업일) 계산에서 제외되는 공휴일 종류. */
export const holidayKindLabel: Record<HolidayKind, { text: string; tone: Tone }> = {
  STATUTORY: { text: '법정공휴일', tone: 'brand' },
  SUBSTITUTE: { text: '대체공휴일', tone: 'warning' },
  TEMPORARY: { text: '임시공휴일', tone: 'danger' },
  BANK_ONLY: { text: '은행 휴무일', tone: 'neutral' },
};

/**
 * 후원이 들어온 경로 (8차 점검, 2026-11-20).
 * 예전에는 화면마다 `channel === 'WEB' ? 웹 : 문자` 로만 나눠, 도네이도 샵의 신용카드·영상 후원(channel SHOP)이
 * 전부 "문자(MO) 후원" 으로 보였다. 샵 후원은 결제 종류(shop_payment.kind)로 신용카드 / 영상을 구분한다.
 */
export type DonationSource = 'MO' | 'WEB' | 'CARD' | 'VIDEO' | 'SHOP';

export function donationSourceOf(channel: string, shopKind?: string | null): DonationSource {
  if (channel === 'WEB') return 'WEB';
  if (channel === 'SHOP') return shopKind === 'CARD_DONATION' ? 'CARD' : shopKind === 'VIDEO_DONATION' ? 'VIDEO' : 'SHOP';
  return 'MO';
}

export const donationSourceLabel: Record<DonationSource, { short: string; long: string }> = {
  MO: { short: '문자(MO)', long: '문자(MO) 후원' },
  WEB: { short: '간편계좌이체', long: '간편계좌이체(웹) 후원' },
  CARD: { short: '신용카드', long: '신용카드 후원 (샵)' },
  VIDEO: { short: '영상 후원', long: '영상 후원 (샵)' },
  SHOP: { short: '샵 결제', long: '샵 결제 후원' },
};

/** 문자로 들어오지 않은 후원(샵 결제)은 결제 모드 · 감사문자가 적용되지 않는다 */
export function isShopDonationChannel(channel: string): boolean {
  return channel === 'SHOP';
}

export const paymentModeLabel = {
  CONFIRM_LINK: '확인형 (MT 링크 확인 후 결제)',
  DIRECT_TRIGGER: '즉시형 (MO 수신 즉시 결제)',
} as const;

/**
 * 계정 상태. `/admin/users` 가 같은 사전을 파일 안에 따로 갖고 있었고, `/admin/admins` 는
 * enum 원문(`ACTIVE`)을 그대로 화면에 노출했다. 한 곳에서 정의해 두 화면이 함께 쓴다.
 */
export const userStatusLabel: Record<UserStatus, { text: string; tone: Tone }> = {
  ACTIVE: { text: '활성', tone: 'success' },
  SUSPENDED: { text: '정지', tone: 'warning' },
  WITHDRAWN: { text: '탈퇴', tone: 'neutral' },
};

/** 관리자 권한 등급. 감사로그·계정 화면이 `SUPER_ADMIN` 같은 원문을 그대로 보여 주고 있었다. */
export const adminPermissionLabel: Record<AdminPermission, string> = {
  SUPER_ADMIN: '최고 관리자',
  OPERATION: '운영',
  FINANCE: '재무',
  SUPPORT: '고객지원',
  READ_ONLY: '읽기 전용',
};

/** 회원 역할. 문의 상세가 `CREATOR` 원문을 그대로 노출하고 있었다. */
export const userRoleLabel: Record<UserRole, string> = {
  DONOR: '후원자',
  CREATOR: '크리에이터',
  ADMIN: '관리자',
};

/**
 * 크리에이터 세무 과세유형 (`creator_profile.tax_type`).
 *
 * `withholding` 이 true 인 유형만 지급 시 사업소득 3.3% 원천징수 대상이다.
 * 화면과 계산이 같은 사전을 보게 해서, 라벨만 바꾸고 계산은 안 바뀌는 사고를 막는다.
 */
export const TAX_TYPES = ['GENERAL', 'SIMPLIFIED', 'EXEMPT', 'INDIVIDUAL'] as const;
export type TaxType = (typeof TAX_TYPES)[number];

export const taxTypeLabel: Record<TaxType, { text: string; tone: Tone; hint: string; withholding: boolean }> = {
  GENERAL: {
    text: '일반과세',
    tone: 'success',
    hint: '세금계산서 발행 가능 · 원천징수 없음',
    withholding: false,
  },
  SIMPLIFIED: {
    text: '간이과세',
    tone: 'brand',
    hint: '세금계산서 발행 불가(영수증) · 원천징수 없음',
    withholding: false,
  },
  EXEMPT: {
    text: '면세사업자',
    tone: 'neutral',
    hint: '계산서(면세) 발행 · 원천징수 없음',
    withholding: false,
  },
  INDIVIDUAL: {
    text: '비사업자(개인)',
    tone: 'warning',
    hint: '사업소득 3.3% 원천징수 대상 · 지급명세서 제출 의무',
    withholding: true,
  },
};

/** 모르는 값이 들어와도 화면이 깨지지 않게 한다. 확인 못 한 값은 원천징수 대상으로 본다. */
export function normalizeTaxType(value: string | null | undefined): TaxType {
  return (TAX_TYPES as readonly string[]).includes(value ?? '') ? (value as TaxType) : 'INDIVIDUAL';
}

/** 수수료 정책 적용 범위. 크리에이터 상세가 `GLOBAL` 원문을 그대로 보여 주고 있었다. */
export const policyScopeLabel: Record<PolicyScope, string> = {
  GLOBAL: '전체 공통',
  CREATOR: '이 크리에이터 전용',
  DONOR: '후원자 전용',
};

/** 유튜브 연결 상태. */
export const youtubeConnectionStatusLabel: Record<YouTubeConnectionStatus, { text: string; tone: Tone }> = {
  CONNECTED: { text: '연결됨', tone: 'success' },
  EXPIRED: { text: '토큰 만료', tone: 'warning' },
  REVOKED: { text: '연결 해제', tone: 'neutral' },
  ERROR: { text: '오류', tone: 'danger' },
};

/**
 * 크리에이터 신청서의 대표 채널 플랫폼.
 * 신청 폼(`components/public/creator-apply-form.tsx`)이 보내는 값과 같은 목록이다.
 */
export const channelPlatformLabel: Record<string, string> = {
  YOUTUBE: 'YouTube',
  INSTAGRAM: 'Instagram',
  FACEBOOK: 'Facebook',
  TIKTOK: 'TikTok',
  CHZZK: '치지직',
  SOOP: '숲 (구 아프리카TV)',
  TWITCH: 'Twitch',
  OTHER: '기타',
};

/** 신고·문의 분류. 신고 목록이 `ABUSE` 원문을 그대로 보여 주고 있었다. */
export function supportCategoryLabel(value: string): string {
  return SUPPORT_CATEGORIES.find((c) => c.value === value)?.label ?? value;
}
