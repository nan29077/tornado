import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { PublicShell } from '@/components/layout/public-shell';
import { MyNav } from '@/components/my/my-nav';
import { getSessionUser } from '@/server/auth';
import { prisma } from '@/server/db';
import { GeneratedAvatar } from '@/components/profile/generated-avatar';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: '마이페이지',
  robots: { index: false, follow: false },
};

export default async function MyLayout({ children }: { children: React.ReactNode }) {
  const user = await getSessionUser();
  if (!user) redirect('/login?next=/my');

  const donor = await prisma.donorProfile.findUnique({
    where: { userId: user.id },
    select: { phoneMasked: true, registeredAt: true },
  });

  return (
    <PublicShell>
      <header className="mb-4 flex items-center gap-3">
        <GeneratedAvatar seed={user.id} avatarIndex={user.avatarIndex} name={user.name} className="h-12 w-12" />
        <div className="min-w-0">
          <h1 className="truncate text-[18px] font-black tracking-[-0.03em] text-ink-900">
            {user.name ?? '후원자'} 님
          </h1>
          <p className="mt-0.5 truncate text-[12.5px] text-ink-400">
            {donor?.phoneMasked ?? user.email ?? '휴대폰 번호 미연결'}
          </p>
        </div>
      </header>

      <MyNav />
      {children}
    </PublicShell>
  );
}

