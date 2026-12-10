import type { Prisma } from '@/generated/prisma/client';

/**
 * "지금 거래를 받을 수 있는 크리에이터" 판정 (11차 점검 P2-1, 2026-12-11).
 *
 * 크리에이터를 멈추는 길은 두 가지다.
 *  1) 관리자 > 크리에이터 > 심사 상태를 정지·반려로 바꾼다  → creator_profile.status
 *  2) 관리자 > 회원 관리에서 그 **계정**을 정지·탈퇴 처리한다 → app_user.status
 *
 * 문자 후원 · 웹 후원 · 샵 주문은 둘 다 확인했지만, 팬투표 · 팬챗 구독 · 1:1 예약 · 영상 후원 · 구독(팔로우) ·
 * 팬투표 순위는 1)만 봤다. 그래서 2)로 멈춘 크리에이터는 샵은 닫혔는데 팬투표 순위에 그대로 남고,
 * 로그인할 수 없는 계정으로 유료 구독 · 예약 · 영상 후원 결제가 계속 들어왔다.
 *
 * 새 거래를 받는 곳과 공개 목록은 이 파일의 기준 하나만 쓴다. (shop/catalog 의 isOpenShopCreator 도 같은 기준)
 */
export const OPEN_CREATOR_WHERE = {
  status: 'APPROVED',
  user: { status: 'ACTIVE' },
} as const satisfies Prisma.CreatorProfileWhereInput;

/** 조회 결과로 판정할 때 함께 읽어야 하는 필드 */
export const OPEN_CREATOR_SELECT = {
  status: true,
  user: { select: { status: true } },
} as const satisfies Prisma.CreatorProfileSelect;

export function isOpenCreator(c: { status: string; user: { status: string } } | null | undefined): boolean {
  return Boolean(c && c.status === 'APPROVED' && c.user.status === 'ACTIVE');
}
