import { prisma } from '@/server/db';

/**
 * 관리자가 손대지 않으면 멈춰 있는 대기열 — 샵 · 환불 쪽 (11차 점검 P2-2, 2026-12-11).
 *
 * 대시보드 "확인이 필요한 건"과 왼쪽 메뉴 배지는 문자 후원 시절의 대기열(심사 · 정산 · 문의 · 이상거래)만 세고 있었다.
 * 11월에 들어온 도네이도 샵은 주문이 들어와도, 취소 · 반품 요청이 와도, 크리에이터 직접 상품이 검수를 기다려도
 * 대시보드와 메뉴에 아무 표시가 없어 해당 메뉴를 직접 열어 봐야만 알 수 있었다. 환불 요청도 건수 없이 "바로가기"뿐이었다.
 *
 * 각 숫자는 해당 관리 화면의 "처리할 것" 기본 목록과 같은 조건으로 센다(눌러서 들어가면 같은 건수가 보이게).
 */
export interface AdminShopPending {
  /** 환불 요청 접수 + PG 취소 재시도 대기 (/admin/refunds) */
  refunds: number;
  /** 도네이도 판매분 중 결제 완료 · 상품 준비중 (/admin/shop/orders 의 [처리할 주문]) */
  shopOrders: number;
  /** 취소 · 반품 요청 접수 + 결제 취소 뒤 반영이 멈춘 건 (/admin/shop/claims 기본 목록) */
  shopClaims: number;
  /** 크리에이터 직접 상품 검수 대기 (/admin/shop/products?tab=creator) */
  productReviews: number;
}

export const EMPTY_ADMIN_SHOP_PENDING: AdminShopPending = { refunds: 0, shopOrders: 0, shopClaims: 0, productReviews: 0 };

export async function loadAdminShopPending(): Promise<AdminShopPending> {
  const [refunds, shopOrders, shopClaims, productReviews] = await Promise.all([
    prisma.refund.count({ where: { status: { in: ['REQUESTED', 'PENDING_RECOVERY'] } } }),
    prisma.shopOrder.count({ where: { sellerType: 'DONAIDO', status: { in: ['PAID', 'PREPARING'] } } }),
    prisma.orderClaim.count({ where: { OR: [{ status: 'REQUESTED' }, { status: 'APPROVED', refundAmount: { not: null } }] } }),
    prisma.product.count({ where: { ownerType: 'CREATOR', reviewStatus: 'PENDING', deletedAt: null } }),
  ]);
  return { refunds, shopOrders, shopClaims, productReviews };
}

/**
 * 크리에이터가 직접 처리해야 하는 대기열 (스튜디오 메뉴 배지, 11차 P2-2).
 *
 * 스튜디오 메뉴에는 배지가 하나도 없었다. 1:1 채팅 신청은 승인 기한이 지나면 자동 취소·환불되고,
 * 직접 상품 주문은 송장을 등록해야 진행되는데, 알림을 놓치면 해당 메뉴를 열어 보기 전에는 알 수 없었다.
 */
export interface StudioPending {
  /** 내 직접 상품 주문 중 발송 전(결제 완료 · 준비중) + 내가 확인해야 하는 취소·반품 요청 */
  shopOrders: number;
  /** 아직 읽지 않은 팬레터 */
  letters: number;
  /** 승인 대기 중인 1:1 채팅 신청 */
  sessionRequests: number;
}

export const EMPTY_STUDIO_PENDING: StudioPending = { shopOrders: 0, letters: 0, sessionRequests: 0 };

export async function loadStudioPending(creatorId: string, now: Date = new Date()): Promise<StudioPending> {
  const mine = { sellerType: 'CREATOR' as const, sellerCreatorId: creatorId };
  const [openOrders, openClaims, letters, sessionRequests] = await Promise.all([
    prisma.shopOrder.count({ where: { ...mine, status: { in: ['PAID', 'PREPARING'] } } }),
    // 발송 전 주문의 취소 요청은 위 숫자와 겹치므로, 발송 뒤(반품) 요청만 더한다
    prisma.orderClaim.count({ where: { status: 'REQUESTED', order: { ...mine, status: { in: ['SHIPPED', 'DELIVERED'] } } } }),
    prisma.talkLetter.count({ where: { creatorId, deletedAt: null, readAt: null } }),
    prisma.talkSession.count({ where: { creatorId, status: 'REQUESTED', approvalDeadline: { gt: now } } }),
  ]);
  return { shopOrders: openOrders + openClaims, letters, sessionRequests };
}
