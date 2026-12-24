import { prisma, withAdvisoryLock } from '@/server/db';

/**
 * 1:1 문의 공통 로직.
 *
 * 서버 액션 파일('use server')에 두면 인증 없이 호출 가능한 RPC 엔드포인트가 되므로,
 * 관리자 전용/내부 전용 헬퍼는 반드시 이 모듈에 둔다.
 */

/** 게스트 문의 스레드를 식별하는 httpOnly 쿠키 이름. */
export const INQUIRY_GUEST_COOKIE = 'donaido_inquiry';

/** 문의를 읽음 처리한다 (관리자 상세 화면 진입 시 사용). 호출부에서 관리자 인증을 보장해야 한다. */
export async function markInquiryRead(inquiryId: string): Promise<void> {
  await prisma.supportMessage.updateMany({
    where: { inquiryId, sender: 'USER', readByAdminAt: null },
    data: { readByAdminAt: new Date() },
  });
}

/**
 * 게스트로 접수한 문의 스레드를 로그인 계정으로 승계한다.
 *
 * 비로그인 상태에서 문의 → 로그인 시, 기존 스레드를 이어받지 못하면
 * 관리자가 남긴 답변을 사용자가 영영 볼 수 없게 되는 문제를 막는다.
 *
 * @returns 승계된 스레드 id (승계 대상이 없으면 null)
 */
export async function claimGuestInquiry(userId: string, guestToken: string | null): Promise<string | null> {
  if (!guestToken) return null;

  return prisma.$transaction((tx) => withAdvisoryLock(tx, `inquiry-claim:${userId}`, async () => {
    // 비회원 토큰으로 소유권을 한 번만 넘긴다. 동시에 다른 계정이 요청해도
    // 이미 승계한 스레드의 소유자를 덮어쓰거나 메시지를 옮길 수 없다.
    const [guest] = await tx.supportInquiry.updateManyAndReturn({
      where: { guestToken, userId: null },
      data: { userId, guestToken: null, guestName: null },
      select: { id: true },
    });
    if (!guest) return null;
    const mine = await tx.supportInquiry.findFirst({
      where: { userId, id: { not: guest.id } },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (!mine) return guest.id;

    // 기존 회원 스레드가 있다면 모든 메시지를 합친 뒤 빈 스레드를 지운다.
    await tx.supportMessage.updateMany({ where: { inquiryId: guest.id }, data: { inquiryId: mine.id } });
    await tx.supportInquiry.delete({ where: { id: guest.id } });
    await tx.supportInquiry.update({
      where: { id: mine.id },
      data: { status: 'OPEN', lastMessageAt: new Date() },
    });
    return mine.id;
  }));
}
