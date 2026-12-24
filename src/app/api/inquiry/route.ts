import { cookies } from 'next/headers';
import { prisma } from '@/server/db';
import { getSessionUser } from '@/server/auth';
import { INQUIRY_GUEST_COOKIE, claimGuestInquiry } from '@/server/services/inquiry';
import { rejectCrossOrigin } from '@/server/request-guard';
import { readJsonObject } from '@/lib/json-body';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 내 1:1 문의 스레드 조회 (위젯 폴링용).
 * 로그인 사용자는 세션으로, 비로그인 사용자는 httpOnly 게스트 쿠키로 식별한다.
 * 다른 사람의 문의는 어떤 경로로도 조회할 수 없다.
 */

export async function GET() {
  const user = await getSessionUser().catch(() => null);
  const jar = await cookies();
  const guestToken = jar.get(INQUIRY_GUEST_COOKIE)?.value ?? null;

  // 게스트로 접수한 뒤 로그인한 경우, 기존 스레드를 계정으로 승계해 답변이 유실되지 않게 한다.
  if (user && guestToken) {
    try {
      await claimGuestInquiry(user.id, guestToken);
      jar.delete(INQUIRY_GUEST_COOKIE);
    } catch {
      // 일시적인 장애가 나면 쿠키를 유지해 다음 조회 때 다시 승계한다.
      return Response.json({ message: '문의 내역을 잠시 후 다시 확인해 주세요.' }, { status: 503 });
    }
  }

  const owner = user ? { userId: user.id } : guestToken ? { guestToken, userId: null } : null;
  const inquiry = owner && await prisma.supportInquiry.findFirst({
    where: owner,
    orderBy: { createdAt: 'desc' },
    select: { id: true, status: true },
  });

  if (!owner || !inquiry) {
    return Response.json({ exists: false, status: null, unread: 0, messages: [] });
  }

  // 최신 200건을 가져와 화면 표시용으로 다시 오래된 순으로 뒤집는다.
  // asc + take 200 으로 자르면 스레드가 길어질수록 "방금 보낸 메시지와 최신 답변"이 잘려 보이지 않는다.
  const recent = await prisma.supportMessage.findMany({
    // 위 조회와 메시지 조회 사이에 비회원 문의가 계정에 귀속될 수도 있다.
    where: { inquiryId: inquiry.id, inquiry: owner },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 201,
    select: { id: true, sender: true, body: true, createdAt: true, readByUserAt: true },
  });
  const messages = recent.slice(0, 200).reverse();
  const unread = messages.filter((m) => m.sender === 'ADMIN' && !m.readByUserAt).length;

  return Response.json({
    exists: true,
    status: inquiry.status,
    /** 문의창이 닫혀 있을 때 조회해도 읽음으로 바꾸지 않는다. */
    unread,
    truncated: recent.length > 200,
    messages: messages.map((m) => ({
      id: m.id,
      sender: m.sender,
      body: m.body,
      at: m.createdAt.toISOString(),
    })),
  });
}

/** 1:1 문의 탭을 열어 실제로 표시한 답변만 읽음 처리한다. */
export async function PATCH(request: Request) {
  const crossOrigin = rejectCrossOrigin(request);
  if (crossOrigin) return crossOrigin;
  const user = await getSessionUser();
  const guestToken = (await cookies()).get(INQUIRY_GUEST_COOKIE)?.value;
  if (!user && !guestToken) return Response.json({ ok: false }, { status: 401 });
  const { ids } = await readJsonObject(request);
  if (!Array.isArray(ids) || !ids.length || ids.length > 200 || !ids.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 80)) {
    return Response.json({ ok: false }, { status: 400 });
  }
  await prisma.supportMessage.updateMany({
    where: {
      id: { in: ids },
      inquiry: user ? { userId: user.id } : { guestToken, userId: null },
      sender: 'ADMIN',
      readByUserAt: null,
    },
    data: { readByUserAt: new Date() },
  });
  return Response.json({ ok: true });
}
