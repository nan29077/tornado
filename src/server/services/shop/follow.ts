/** 도네이도 구독 (팬 귀속과 별개 — 여러 크리에이터를 구독할 수 있다) */
import { prisma } from '@/server/db';
import { isOpenCreator } from '@/server/services/creator-open';
import { newId } from '@/lib/id';

export async function setFollow(userId: string, creatorId: string, on: boolean) {
  if (on) {
    const creator = await prisma.creatorProfile.findUnique({ where: { id: creatorId }, select: { status: true, user: { select: { status: true } } } });
    if (!isOpenCreator(creator)) throw new Error('구독할 수 없는 크리에이터입니다.');
    // 빈 update 의 upsert 는 SELECT → INSERT 라 연달아 누르면 유니크 충돌이 난다 (13차 점검). 한 문장으로 넣는다.
    await prisma.memberFollow.createMany({ data: [{ id: newId(), userId, creatorId }], skipDuplicates: true });
  } else {
    await prisma.memberFollow.deleteMany({ where: { userId, creatorId } });
  }
}

export async function setFollowNotify(userId: string, creatorId: string, notify: boolean) {
  await prisma.memberFollow.updateMany({ where: { userId, creatorId }, data: { notify } });
}

export async function isFollowing(userId: string | null | undefined, creatorId: string): Promise<boolean> {
  if (!userId) return false;
  return Boolean(await prisma.memberFollow.findUnique({ where: { userId_creatorId: { userId, creatorId } }, select: { id: true } }));
}

export async function followerCount(creatorId: string): Promise<number> {
  return prisma.memberFollow.count({ where: { creatorId } });
}
