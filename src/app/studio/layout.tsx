import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ConsoleShell, type NavGroup } from '@/components/layout/console-shell';
import { getSessionUser, requireCreator } from '@/server/auth';
import { prisma } from '@/server/db';
import { getTalkConfig } from '@/server/services/engagement/config';
import { EMPTY_STUDIO_PENDING, loadStudioPending } from '@/server/services/admin-pending';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: '크리에이터 관리자 | 도네이도',
  robots: { index: false, follow: false },
};

const baseGroups: NavGroup[] = [
  {
    title: '현황',
    items: [
      { href: '/studio', label: '대시보드', icon: 'dashboard' },
      { href: '/studio/donations', label: '후원 내역', icon: 'donations' },
      { href: '/studio/messages', label: '문자 관리', icon: 'messages' },
      { href: '/studio/fans', label: '팬 관리', icon: 'donors' },
    ],
  },
  {
    title: '도네이도 샵',
    items: [
      { href: '/studio/shop', label: '도네이도 샵 관리', icon: 'shop' },
      { href: '/studio/shop/products', label: '상품 관리', icon: 'products' },
      { href: '/studio/shop/orders', label: '주문·배송', icon: 'orders' },
    ],
  },
  {
    title: '방송',
    items: [
      { href: '/studio/youtube', label: 'SNS 채널 연결', icon: 'youtube' },
      { href: '/studio/overlay', label: '후원. 게임 오버레이관리', icon: 'overlay' },
      { href: '/studio/overlay?tab=game', label: '게임', icon: 'game' },
    ],
  },
  {
    title: '운영',
    items: [
      { href: '/studio/settings', label: '후원 설정', icon: 'settings' },
      { href: '/studio/moderation', label: '금칙어·차단', icon: 'moderation' },
      { href: '/studio/reports', label: '신고', icon: 'reports' },
    ],
  },
  {
    title: '정산',
    items: [
      { href: '/studio/settlement', label: '정산 관리', icon: 'settlement' },
    ],
  },
  {
    title: '계정',
    items: [{ href: '/studio/profile', label: '프로필 설정', icon: 'profile' }],
  },
];

const STATUS_NOTICE: Record<string, { title: string; body: string }> = {
  PENDING: {
    title: '채널 심사가 진행 중입니다',
    body: '가입해 주셔서 감사합니다. 담당자가 채널 정보를 확인하고 있으며, 승인이 완료되면 등록하신 연락처로 안내드립니다. 승인 후 스튜디오의 모든 기능을 사용하실 수 있습니다.',
  },
  REJECTED: {
    title: '채널 심사가 반려되었습니다',
    body: '제출하신 채널 정보로는 승인이 어려웠습니다. 재심사 요청은 고객센터 문의로 접수해 주세요.',
  },
  SUSPENDED: {
    title: '채널이 정지되었습니다',
    body: '운영정책 위반 또는 관리자 조치로 채널이 정지된 상태입니다. 해제 절차는 고객센터로 문의해 주세요.',
  },
};

export default async function StudioLayout({ children }: { children: React.ReactNode }) {
  const session = await getSessionUser().catch(() => null);
  if (!session?.creatorId) redirect('/login?next=/studio');

  // 미승인·반려·정지 채널은 스튜디오 기능 대신 상태 안내만 노출한다.
  if (session.creatorStatus !== 'APPROVED') {
    const notice = STATUS_NOTICE[session.creatorStatus ?? 'PENDING'] ?? STATUS_NOTICE.PENDING;
    /**
     * 반려·정지 사유를 화면에 그대로 보여 준다.
     * 예전에는 "사유 확인은 고객센터로" 라고만 안내했는데, 사유를 담을 컬럼조차 없어
     * 고객센터도 답할 근거가 없었다. 이제 관리자가 입력한 문장을 그대로 노출한다.
     */
    const reason =
      session.creatorStatus === 'REJECTED' || session.creatorStatus === 'SUSPENDED'
        ? (
            await prisma.creatorProfile
              .findUnique({ where: { id: session.creatorId }, select: { rejectReason: true } })
              .catch(() => null)
          )?.rejectReason ?? null
        : null;
    return (
      <div className="console-canvas mx-auto flex min-h-screen max-w-[560px] flex-col justify-center px-5 py-16">
        <div className="card p-7">
          <h1 className="text-[19px] font-bold text-ink-900">{notice.title}</h1>
          <p className="mt-3 text-[14px] leading-relaxed text-ink-500">{notice.body}</p>
          {reason ? (
            <div className="mt-4 rounded-xl border border-danger-500/30 bg-danger-50 px-4 py-3">
              <p className="text-[12px] font-bold text-danger-600">관리자가 남긴 사유</p>
              <p className="mt-1 text-[13.5px] leading-relaxed break-words whitespace-pre-wrap text-ink-700">{reason}</p>
            </div>
          ) : null}
          <div className="mt-6 flex flex-wrap gap-2">
            <Link href="/" className="rounded-xl bg-ink-900 px-4 py-2.5 text-[13px] font-semibold text-white">
              메인으로
            </Link>
            <Link href="/support" className="rounded-xl border border-ink-200 px-4 py-2.5 text-[13px] font-semibold text-ink-700">
              고객센터 문의
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const user = await requireCreator().catch(() => null);
  if (!user) redirect('/login?next=/studio');

  // 팬챗 메뉴 (2026-11-17). 1:1 채팅은 최고관리자가 켰을 때만 보인다.
  const talk = await getTalkConfig().catch(() => null);
  // (11차 P2-2) 내가 처리해야 하는 일 — 배지는 부가 정보라 조회가 실패해도 메뉴는 그대로 뜬다
  const pending = await loadStudioPending(user.creatorId).catch(() => EMPTY_STUDIO_PENDING);
  const fanGroup: NavGroup = {
    title: '팬챗 · 팬투표',
    items: [
      { href: '/studio/vote', label: '팬투표·랭킹', icon: 'vote' },
      ...(talk?.enabled !== false ? [{ href: '/studio/talk', label: '팬챗 관리', icon: 'talk' as const }] : []),
      ...(talk?.enabled !== false && talk?.letterEnabled !== false ? [{ href: '/studio/talk/letters', label: '팬레터', icon: 'letter' as const, badge: pending.letters, badgeTone: 'brand' as const }] : []),
      ...(talk?.enabled && talk.sessionEnabled ? [{ href: '/studio/talk/sessions', label: '1:1 채팅', icon: 'calendar' as const, badge: pending.sessionRequests, badgeTone: 'warning' as const }] : []),
    ],
  };
  const groups = [baseGroups[0], fanGroup, ...baseGroups.slice(1)].map((group) => ({
    ...group,
    items: group.items.map((item) =>
      item.href === '/studio/shop/orders' ? { ...item, badge: pending.shopOrders, badgeTone: 'warning' as const } : item,
    ),
  }));

  return (
    <ConsoleShell
      title="크리에이터 관리자"
      groups={groups}
      user={{
        id: user.id,
        name: user.name ?? '크리에이터',
        role: '크리에이터',
        avatarUrl: user.creatorAvatarUrl,
        avatarSeed: user.creatorCode ?? user.id,
        avatarIndex: user.avatarIndex,
      }}
    >
      {children}
    </ConsoleShell>
  );
}
