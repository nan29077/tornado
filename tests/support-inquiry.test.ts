import { beforeEach, describe, expect, it, vi } from 'vitest';
import { newId } from '@/lib/id';
import { prisma } from '@/server/db';
import { claimGuestInquiry, INQUIRY_GUEST_COOKIE } from '@/server/services/inquiry';
import * as inquiryApi from '@/app/api/inquiry/route';
import { resetDb } from './helpers';

const session = vi.hoisted(() => ({
  userId: null as string | null,
  jar: new Map<string, string>(),
}));
vi.mock('@/server/auth', () => ({ getSessionUser: async () => session.userId ? { id: session.userId } : null }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (key: string) => ({ value: session.jar.get(key) }),
    delete: (key: string) => session.jar.delete(key),
  }),
}));

const origin = 'http://localhost:3025';
const read = (ids: string[], from = origin) => inquiryApi.PATCH(new Request(`${origin}/api/inquiry`, {
  method: 'PATCH',
  headers: { origin: from, 'content-type': 'application/json' },
  body: JSON.stringify({ ids }),
}));

async function thread(owner: { guestToken: string } | { userId: string }) {
  const id = newId();
  const answerId = newId();
  await prisma.supportInquiry.create({ data: { id, ...owner } });
  await prisma.supportMessage.create({ data: { id: answerId, inquiryId: id, sender: 'ADMIN', body: '답변입니다.' } });
  return { id, answerId };
}

beforeEach(async () => {
  await resetDb();
  session.userId = null;
  session.jar.clear();
});

describe('1:1 문의', () => {
  it('닫힌 위젯의 반복 조회는 읽음 처리하지 않고, 실제 본 답변만 해당 방문자가 읽음 처리한다', async () => {
    const guestToken = newId();
    const mine = await thread({ guestToken });
    const other = await thread({ guestToken: newId() });
    session.jar.set(INQUIRY_GUEST_COOKIE, guestToken);
    for (let i = 0; i < 2; i++) {
      const response = await inquiryApi.GET();
      expect(await response.json()).toMatchObject({ unread: 1, messages: [{ id: mine.answerId }] });
    }
    await prisma.supportMessage.create({ data: { id: newId(), inquiryId: mine.id, sender: 'ADMIN', body: '추가 답변' } });
    session.jar.clear();
    expect((await read([mine.answerId])).status).toBe(401);
    session.jar.set(INQUIRY_GUEST_COOKIE, guestToken);
    expect((await read([mine.answerId], 'https://example.org')).status).toBe(403);
    expect((await read([])).status).toBe(400);
    const scope = { inquiryId: { in: [mine.id, other.id] } };
    expect(await prisma.supportMessage.count({ where: { ...scope, readByUserAt: null } })).toBe(3);
    expect((await read([mine.answerId, other.answerId])).status).toBe(200);
    expect(await (await inquiryApi.GET()).json()).toMatchObject({ unread: 1 });
    expect(await prisma.supportMessage.findMany({ where: { ...scope, readByUserAt: { not: null } }, select: { id: true } })).toEqual([{ id: mine.answerId }]);
  });

  it('같은 비회원 문의를 두 계정이 동시에 승계해도 한 계정만 가져간다', async () => {
    const guestToken = newId();
    const guest = await thread({ guestToken });
    const users = [newId(), newId()];
    const results = await Promise.all(users.map((id) => claimGuestInquiry(id, guestToken)));
    expect(results.filter(Boolean)).toEqual([guest.id]);
    const owner = users[results.indexOf(guest.id)];
    expect(await prisma.supportInquiry.findUniqueOrThrow({ where: { id: guest.id } })).toMatchObject({ userId: owner, guestToken: null });
    session.userId = users.find((id) => id !== owner)!;
    await read([guest.answerId]);
    session.userId = owner;
    expect(await (await inquiryApi.GET()).json()).toMatchObject({ unread: 1 });
    await read([guest.answerId]);
    expect(await (await inquiryApi.GET()).json()).toMatchObject({ unread: 0 });
  });

  it('기존 회원 문의로 승계하면 비회원 답변도 남고 빈 문의와 쿠키가 사라진다', async () => {
    const guestToken = newId();
    const guest = await thread({ guestToken });
    session.userId = newId();
    const mine = await thread({ userId: session.userId });
    session.jar.set(INQUIRY_GUEST_COOKIE, guestToken);
    expect(await (await inquiryApi.GET()).json()).toMatchObject({ unread: 2 });
    expect(session.jar.has(INQUIRY_GUEST_COOKIE)).toBe(false);
    expect(await prisma.supportInquiry.findUnique({ where: { id: guest.id } })).toBeNull();
    expect(await prisma.supportMessage.findUniqueOrThrow({ where: { id: guest.answerId } })).toMatchObject({ inquiryId: mine.id });
  });
});
