import { isServiceInMockMode } from '@/server/service-mode';
import type { Metadata } from 'next';
import { PublicShell } from '@/components/layout/public-shell';
import { PageHeader } from '@/components/public/page-header';
import { CreatorApplyForm } from '@/components/public/creator-apply-form';
import { Card, CardTitle, Notice, LinkButton, Badge } from '@/components/ui';
import { getSessionUser } from '@/server/auth';
import { prisma } from '@/server/db';
import { creatorStatusLabel } from '@/lib/labels';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: '크리에이터 가입 신청',
  description: '문자후원 번호를 배정받고 방송에 후원 알림을 연결하려면 크리에이터 가입을 신청하세요.',
};

export default async function CreatorApplyPage() {
  const user = await getSessionUser();
  const existing = user
    ? await prisma.creatorProfile.findUnique({
        where: { userId: user.id },
        select: { code: true, status: true, displayName: true },
      })
    : null;

  return (
    <PublicShell>
      <PageHeader
        eyebrow="크리에이터"
        title="크리에이터 가입 신청"
        description="신청 후 관리자 심사를 거쳐 승인되면 전용 후원 번호가 배정됩니다."
      />

      {existing ? (
        <Card>
          <div className="flex items-center gap-2">
            <CardTitle>이미 신청한 계정입니다</CardTitle>
            <Badge tone={creatorStatusLabel[existing.status].tone}>{creatorStatusLabel[existing.status].text}</Badge>
          </div>
          <p className="mt-2 text-[13px] leading-relaxed text-ink-500">
            {existing.status === 'PENDING'
              ? '관리자 심사가 진행 중입니다. 승인되면 MO 후원 번호가 배정되고 후원 페이지가 공개됩니다.'
              : existing.status === 'APPROVED'
                ? '승인이 완료되었습니다. 크리에이터 콘솔에서 방송 연동과 정산을 설정하세요.'
                : '신청 상태에 대한 자세한 안내가 필요하면 고객센터로 문의해 주세요.'}
          </p>
          <div className="mt-4 rounded-xl border border-brand-200 bg-brand-50 px-4 py-3">
            <p className="text-[12px] font-semibold text-brand-700">크리에이터 코드</p>
            <p className="mt-1 font-mono text-[20px] font-extrabold tracking-[0.1em] text-ink-900">{existing.code}</p>
          </div>
          <div className="mt-4 grid grid-cols-2 gap-2">
            <LinkButton href={user?.role === 'CREATOR' ? '/studio' : '/my/creator'} variant="primary" size="md" className="w-full">
              {user?.role === 'CREATOR' ? '크리에이터 스튜디오' : '신청 상태 보기'}
            </LinkButton>
            <LinkButton href="/support" variant="secondary" size="md" className="w-full">
              고객센터 문의
            </LinkButton>
          </div>
        </Card>
      ) : (
        <>
          <div className="mb-4">
            <Notice tone="warning" title="MO 후원 번호는 승인 후 배정됩니다">
              신청 즉시 문자후원이 시작되지 않습니다. 관리자 승인 후 전용 번호(또는 대표번호 + 키워드)가 배정되며, 그
              전까지는 후원 페이지가 공개되지 않습니다.
            </Notice>
          </div>
          <CreatorApplyForm loggedIn={Boolean(user)} sessionEmail={user?.email ?? null} mockMode={isServiceInMockMode()} />
        </>
      )}
    </PublicShell>
  );
}

