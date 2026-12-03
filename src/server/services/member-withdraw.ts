import type { Prisma } from '@/generated/prisma/client';
import { prisma } from '@/server/db';
import { revokeLot } from '@/server/services/vote/wallet';

/**
 * [6차 P1-3] 회원 탈퇴 전 확인 · 정리.
 *
 * 탈퇴를 막는 것 (돈·배송이 아직 끝나지 않은 일)
 *  - 진행 중인 샵 주문(결제 대기 ~ 배송 중)과 처리 중인 취소·반품 요청
 *  - 아직 끝나지 않은 1:1 채팅 예약(신청·수락)
 * 동의가 필요한 것 (탈퇴하면 사라지는 유료 자산)
 *  - 남은 유료 팬투표권, 이용 기간이 남은 팬챗 구독
 * 탈퇴와 함께 지우는 것 (개인정보·개인 설정)
 *  - 배송지, 장바구니, 찜, 팔로우, 남은 팬투표권(이력은 원장에 남긴다), 팬챗 구독
 */
type Tx = Prisma.TransactionClient;

const OPEN_ORDER = ['PENDING_PAYMENT', 'PAID', 'PREPARING', 'SHIPPED'];

export interface WithdrawSummary {
  /** 탈퇴를 막는 사유 (비어 있으면 진행 가능) */
  blockers: string[];
  /** 남은 유료 팬투표권 수 */
  paidTickets: number;
  /** 이용 기간이 남은 팬챗 구독 수 */
  activeSubs: number;
}

export async function getWithdrawSummary(userId: string, now: Date = new Date()): Promise<WithdrawSummary> {
  const [orders, claims, sessions, paid, subs] = await Promise.all([
    prisma.shopOrder.count({ where: { userId, status: { in: OPEN_ORDER } } }),
    prisma.orderClaim.count({ where: { order: { userId }, status: { in: ['REQUESTED', 'APPROVED'] } } }),
    prisma.talkSession.count({ where: { userId, status: { in: ['REQUESTED', 'ACCEPTED'] }, endsAt: { gt: now } } }),
    prisma.voteTicketLot.aggregate({
      where: { userId, bucket: 'PAID', remaining: { gt: 0 }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      _sum: { remaining: true },
    }),
    prisma.talkSubscription.count({ where: { userId, status: 'ACTIVE', endsAt: { gt: now } } }),
  ]);
  const blockers: string[] = [];
  if (orders > 0) blockers.push(`진행 중인 상품 주문이 ${orders}건 있습니다. 배송이 끝나거나 주문을 취소한 뒤에 탈퇴할 수 있습니다.`);
  if (claims > 0) blockers.push(`처리 중인 취소·반품 요청이 ${claims}건 있습니다. 처리가 끝난 뒤에 탈퇴할 수 있습니다.`);
  if (sessions > 0) blockers.push(`예약된 1:1 채팅이 ${sessions}건 있습니다. 채팅을 마치거나 예약을 취소한 뒤에 탈퇴할 수 있습니다.`);
  return { blockers, paidTickets: paid._sum.remaining ?? 0, activeSubs: subs };
}

/** 탈퇴 트랜잭션 안에서 개인 데이터와 남은 이용권을 정리한다. */
export async function cleanupMemberOnWithdraw(tx: Tx, userId: string, now: Date = new Date()): Promise<void> {
  await tx.memberAddress.deleteMany({ where: { userId } });
  await tx.cartItem.deleteMany({ where: { userId } });
  await tx.productWish.deleteMany({ where: { userId } });
  await tx.memberFollow.deleteMany({ where: { userId } });
  const lots = await tx.voteTicketLot.findMany({ where: { userId, remaining: { gt: 0 } }, select: { id: true } });
  for (const l of lots) {
    await revokeLot(tx, l.id, 'WITHDRAW_FORFEIT', '회원 탈퇴로 소멸');
  }
  // 상태는 그대로 두고 이용 기간만 지금으로 끝낸다 (환불이 아니므로 크리에이터 수익 집계는 바뀌지 않는다)
  await tx.talkSubscription.updateMany({ where: { userId, status: 'ACTIVE', endsAt: { gt: now } }, data: { endsAt: now } });
  // (2026-11-18) 팬챗 닉네임 · 하트 · 팬레터 · 응원 댓글 · 팬 프로필(초대 코드) · 배지 정리 (작성한 글은 지운 것으로 표시)
  await tx.talkReadState.updateMany({ where: { userId }, data: { nickname: null } });
  await tx.talkReaction.deleteMany({ where: { userId } });
  await tx.talkLetter.updateMany({ where: { userId, deletedAt: null }, data: { deletedAt: now } });
  await tx.voteCheer.updateMany({ where: { userId, deletedAt: null }, data: { deletedAt: now, deletedBy: 'WITHDRAW' } });
  await tx.fanBadge.deleteMany({ where: { userId } });
  await tx.fanProfile.deleteMany({ where: { userId } });
  await withdrawCreatorApplication(tx, userId);
}

/** 회원 탈퇴로 철회된 크리에이터 신청에 남기는 사유 (관리자 화면 · 상태 안내에 그대로 보인다) */
export const WITHDRAWN_APPLICATION_REASON = '회원 탈퇴로 크리에이터 신청이 철회되었습니다.';

/**
 * [10차 P2-2] 아직 승인되지 않은 크리에이터 신청을 탈퇴와 함께 정리한다.
 *
 * 예전에는 신청(심사대기 · 반려)이 그대로 남아
 *  - 신청서의 채널 주소가 계속 "등록된 채널"로 잡혀 같은 채널로 다시 신청할 수 없었고
 *  - 관리자 심사 목록에 탈퇴 표시 없이 남아 승인하면 로그인할 수 없는 계정에 MO 번호까지 발급됐다.
 * 채널 주소는 풀어 주고, 신청은 사유와 함께 반려로 닫는다(신청 기록 자체는 남긴다).
 * 승인된 크리에이터는 이 경로로 탈퇴할 수 없으므로(고객센터 처리) 건드리지 않는다.
 */
export async function withdrawCreatorApplication(tx: Tx, userId: string): Promise<boolean> {
  const app = await tx.creatorProfile.findUnique({ where: { userId }, select: { id: true, status: true } });
  if (!app || app.status === 'APPROVED') return false;
  await tx.creatorChannel.deleteMany({ where: { creatorId: app.id } });
  await tx.creatorProfile.update({
    where: { id: app.id },
    data: { status: 'REJECTED', rejectReason: WITHDRAWN_APPLICATION_REASON, reviewRequestedAt: null },
  });
  return true;
}
