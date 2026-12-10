import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { ConsoleShell, type NavGroup } from '@/components/layout/console-shell';
import { prisma } from '@/server/db';
import { requireAdmin, type SessionUser } from '@/server/auth';
import { EMPTY_ADMIN_SHOP_PENDING, loadAdminShopPending } from '@/server/services/admin-pending';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: '통합 관리자 | 도네이도',
  robots: { index: false, follow: false },
};

/**
 * 통합 관리자 좌측 메뉴.
 *
 * 그룹 기준은 화면의 소재가 아니라 **"누가 언제 하는 일인가"** 다.
 * 예전 구성은 `회원·크리에이터` 안에 MO 번호가, `거래·결제` 안에 문자 발송이 섞여 있어서
 * 문자 사고 하나를 볼 때 두 그룹을 오가야 했고, 정산과 수수료가 서로 다른 그룹에 갈라져 있었다.
 *
 *   운영 현황       — 아침에 가장 먼저 여는 곳
 *   회원 관리       — 사람(회원·크리에이터·후원자)에 대한 일
 *   문자·번호       — 문자후원 경로(MO 수신 ~ MT 발송) 전체
 *   결제·거래       — 돈이 들어오는 쪽
 *   정산·세무       — 돈이 나가는 쪽과 신고
 *   방송·오버레이   — 크리에이터 방송 화면
 *   콘텐츠·고객지원 — 대외 노출물과 문의
 *   시스템·보안     — 권한과 기록
 *
 * 메뉴 라벨은 각 화면의 PageHeader 제목과 **같은 말**을 쓴다. 메뉴에서는 "회원",
 * 화면에서는 "회원 관리" 처럼 다르면 같은 화면인지 확신할 수 없다.
 */

/** 대기 건수 조회가 실패해도 메뉴는 떠야 한다. 배지는 부가 정보이지 화면의 조건이 아니다. */
async function loadPendingCounts() {
  try {
    const [creators, settlements, inquiries, unverifiedAccounts, riskOpen, talkReports, shop] = await Promise.all([
      prisma.creatorProfile.count({ where: { status: 'PENDING' } }),
      prisma.settlementRequest.count({ where: { status: { in: ['REQUESTED', 'REVIEWING'] } } }),
      prisma.supportInquiry.count({ where: { status: 'OPEN' } }),
      prisma.settlementAccount.count({ where: { verified: false } }),
      prisma.riskDetection.count({ where: { resolved: false } }),
      prisma.talkReport.count({ where: { status: 'OPEN' } }),
      // (11차 P2-2) 환불 요청 · 샵 주문 · 취소·반품 · 직접 상품 검수 대기도 메뉴에 표시한다
      loadAdminShopPending(),
    ]);
    return { creators, settlements, inquiries, unverifiedAccounts, riskOpen, talkReports, ...shop };
  } catch {
    return { creators: 0, settlements: 0, inquiries: 0, unverifiedAccounts: 0, riskOpen: 0, talkReports: 0, ...EMPTY_ADMIN_SHOP_PENDING };
  }
}

function buildGroups(c: Awaited<ReturnType<typeof loadPendingCounts>>): NavGroup[] {
  return [
    {
      title: '운영 현황',
      items: [
        { href: '/admin', label: '대시보드', icon: 'dashboard' },
        { href: '/admin/system', label: '시스템 상태', icon: 'system' },
      ],
    },
    {
      title: '회원 관리',
      items: [
        { href: '/admin/users', label: '회원 관리', icon: 'users' },
        {
          href: '/admin/creators',
          label: '크리에이터 심사·관리',
          icon: 'creators',
          badge: c.creators,
          badgeTone: 'warning',
        },
        { href: '/admin/donors', label: '후원자 관리', icon: 'donors' },
        { href: '/admin/codes', label: '크리에이터 코드', icon: 'codes' },
      ],
    },
    {
      title: '문자·번호',
      items: [
        { href: '/admin/mo-numbers', label: 'MO 번호 관리', icon: 'numbers' },
        { href: '/admin/mo-messages', label: '수신 문자 (MO)', icon: 'messages' },
        { href: '/admin/mt-messages', label: '발송 문자 (MT)', icon: 'send' },
        { href: '/admin/mt-templates', label: '문자 템플릿', icon: 'templates' },
        { href: '/admin/simulator', label: 'MO 시뮬레이터', icon: 'simulator' },
      ],
    },
    {
      title: '결제·거래',
      items: [
        { href: '/admin/payments', label: '결제 내역', icon: 'payments' },
        { href: '/admin/refunds', label: '환불 관리', icon: 'refunds', badge: c.refunds, badgeTone: 'warning' },
        {
          href: '/admin/risk',
          label: '한도·이상거래',
          icon: 'risk',
          badge: c.riskOpen,
          badgeTone: 'danger',
        },
      ],
    },
    {
      title: '정산·세무',
      items: [
        {
          href: '/admin/settlements',
          label: '정산 관리',
          icon: 'settlement',
          // 정산 요청과 실명확인 대기는 둘 다 "지급이 막혀 있는" 상태라 한 숫자로 합친다.
          badge: c.settlements + c.unverifiedAccounts,
          badgeTone: 'brand',
        },
        { href: '/admin/tax', label: '세무 관리', icon: 'tax' },
        { href: '/admin/fees', label: '수수료 정책', icon: 'fees' },
        { href: '/admin/policies', label: '후원 한도 정책', icon: 'policies' },
        { href: '/admin/holidays', label: '공휴일 관리', icon: 'holidays' },
      ],
    },
    {
      title: '방송·오버레이',
      items: [
        { href: '/admin/tts', label: 'TTS·음성 연동', icon: 'tts' },
        { href: '/admin/youtube', label: '방송 플랫폼 연동', icon: 'youtube' },
        { href: '/admin/overlay', label: '오버레이 현황', icon: 'overlay' },
        { href: '/admin/overlay-effects', label: '후원 연출 기준', icon: 'effects' },
      ],
    },
    {
      title: '도네이도 샵',
      items: [
        { href: '/admin/shop/products', label: '상품 관리', icon: 'products', badge: c.productReviews, badgeTone: 'warning' },
        { href: '/admin/shop/orders', label: '주문·배송', icon: 'orders', badge: c.shopOrders, badgeTone: 'brand' },
        { href: '/admin/shop/purchase-orders', label: '발주서', icon: 'truck' },
        { href: '/admin/shop/claims', label: '취소·반품', icon: 'refunds', badge: c.shopClaims, badgeTone: 'warning' },
        { href: '/admin/shop/settings', label: '공급처·수익률·설정', icon: 'shop' },
      ],
    },
    {
      // 2026-11-17 크리에이터 팬투표 · 팬투표권
      title: '팬투표 관리',
      items: [
        { href: '/admin/vote', label: '팬투표 설정', icon: 'vote' },
        { href: '/admin/vote/products', label: '팬투표권 상품', icon: 'ticket' },
        { href: '/admin/vote/offerwall', label: '오퍼월 연동', icon: 'gift' },
        { href: '/admin/vote/rounds', label: '왕중왕전 · 이벤트', icon: 'effects' },
        { href: '/admin/vote/activity', label: '출석 · 미션 · 초대 · 응원', icon: 'gift' },
        { href: '/admin/vote/rewards', label: '순위 보상 (신문 광고 등)', icon: 'award' },
        { href: '/admin/vote/support', label: '서포트', icon: 'megaphone' },
        { href: '/admin/vote/casts', label: '팬투표 내역 · 이상 팬투표', icon: 'risk' },
        { href: '/admin/vote/tickets', label: '팬투표권 지급·회수', icon: 'payments' },
      ],
    },
    {
      // 2026-11-17 팬챗방(월 구독) · 1:1 예약 채팅
      title: '팬챗 관리',
      items: [
        { href: '/admin/talk', label: '팬챗 설정 · 1:1 스위치', icon: 'talk' },
        { href: '/admin/talk/advanced', label: '버블형 · 팬레터 · 묶음 구독', icon: 'letter' },
        { href: '/admin/talk/creators', label: '크리에이터별 요율·권한', icon: 'policy' },
        { href: '/admin/talk/subscriptions', label: '팬챗방 · 구독 현황', icon: 'users' },
        { href: '/admin/talk/sessions', label: '1:1 예약 관리', icon: 'calendar' },
        { href: '/admin/talk/reports', label: '신고 메시지', icon: 'flag', badge: c.talkReports, badgeTone: 'danger' },
      ],
    },
    {
      title: '콘텐츠·고객지원',
      items: [
        { href: '/admin/site', label: '사이트 관리', icon: 'banners' },
        { href: '/admin/banners', label: '배너 관리', icon: 'banners' },
        { href: '/admin/contents', label: '공지·FAQ', icon: 'contents' },
        { href: '/admin/moderation', label: '신고·금칙어', icon: 'moderation' },
        {
          href: '/admin/inquiries',
          label: '문의 관리',
          icon: 'inquiries',
          badge: c.inquiries,
          badgeTone: 'warning',
        },
        { href: '/admin/terms', label: '약관 버전', icon: 'terms' },
      ],
    },
    {
      title: '시스템·보안',
      items: [
        { href: '/admin/admins', label: '관리자 권한', icon: 'admins' },
        { href: '/admin/audit', label: '감사로그', icon: 'audit' },
      ],
    },
  ];
}

const permissionLabel: Record<string, string> = {
  SUPER_ADMIN: '최고 관리자',
  OPERATION: '운영',
  FINANCE: '재무',
  SUPPORT: '고객지원',
  READ_ONLY: '읽기 전용',
};

/**
 * 최고관리자에게만 보이는 메뉴.
 * 화면 자체의 권한 검사는 각 페이지가 하고, 여기서는 "보이지도 않게" 한 겹 더 둔다.
 * (세무 관리에는 사업자번호·지급명세서 자료가 들어간다)
 */
const SUPER_ADMIN_ONLY = new Set(['/admin/inquiries', '/admin/tax', '/admin/site', '/admin/banners']);

/**
 * 최고관리자 + 운영 등급에게만 보이는 메뉴.
 * 감사로그의 변경 전/후 값에는 다른 화면에서 등급으로 가려 둔 값이 그대로 담긴다.
 * 시스템 상태에는 서비스 주소·MO 허용 IP 같은 운영 정보가 있다.
 */
const OPERATION_ONLY = new Set(['/admin/audit']);

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  let admin: SessionUser | null = null;
  try {
    admin = await requireAdmin();
  } catch {
    admin = null;
  }
  if (!admin) redirect('/login?next=/admin');

  const counts = await loadPendingCounts();
  const isSuper = admin.adminPermission === 'SUPER_ADMIN';
  const isOperation = isSuper || admin.adminPermission === 'OPERATION';

  const visibleGroups = buildGroups(counts)
    .map((group) => ({
      ...group,
      items: group.items.filter(
        (item) =>
          (!SUPER_ADMIN_ONLY.has(item.href) || isSuper) && (!OPERATION_ONLY.has(item.href) || isOperation),
      ),
    }))
    .filter((group) => group.items.length > 0);

  return (
    <ConsoleShell
      title="도네이도 통합 관리자"
      groups={visibleGroups}
      user={{
        id: admin.id,
        name: admin.name ?? admin.email ?? '관리자',
        role: permissionLabel[admin.adminPermission ?? ''] ?? '권한 미지정',
        avatarIndex: admin.avatarIndex,
      }}
    >
      {children}
    </ConsoleShell>
  );
}
