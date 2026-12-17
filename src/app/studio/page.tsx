import Link from 'next/link';
import {
  CircleAlert,
  CircleCheck,
  ChevronRight,
  Info,
  MessagesSquare,
  Trophy,
} from '@/components/brand/icons';
import { Badge, Card, EmptyState, LinkButton } from '@/components/ui';
import { PageHeader } from '@/components/layout/console-shell';
import { BannerStrip } from '@/components/public/banner-strip';
import { DISPLAY_PAID_STATUSES } from '@/components/studio/shared';
import { OnboardingChecklist } from '@/components/studio/onboarding-checklist';
import { DonationCardGrid } from '@/components/studio/donation-cards';
import { requireCreator } from '@/server/auth';
import { prisma } from '@/server/db';
import { getSettlementSummary } from '@/server/services/settlement';
import { formatNumber, formatWon } from '@/lib/money';
import { kstMonthKey, kstStartOfDay } from '@/lib/datetime';
import { moNumberStatusLabel } from '@/lib/labels';
import { donationSources } from '@/server/services/donation-source';
import { env } from '@/lib/env';
import { resolveYouTubeRuntime } from '@/server/services/youtube-settings';

export const dynamic = 'force-dynamic';

/**
 * mock 안내 띠에 쓸 실제 연동 상태.
 *
 * 예전에는 "현재 mock 모드입니다" 가 하드코딩돼 있어, 결제·문자를 실연동한 뒤에도
 * 크리에이터 화면에는 계속 모의라고 떴다. 정말 모의인 것만 골라서 이름을 대야
 * 크리에이터가 무엇을 믿고 무엇을 믿지 말아야 하는지 알 수 있다.
 */
function mockNotice(youtubeMock: boolean): { mocked: string[]; live: string[] } {
  const parts: Array<{ label: string; mock: boolean }> = [
    { label: '결제', mock: env.payment.provider === 'mock' },
    // 엠마(문자 수신 DB 폴링)를 쓰면 MO_PROVIDER 값과 무관하게 실연동이다.
    { label: '문자 수신', mock: !env.emma.enabled && env.mo.provider === 'mock' },
    { label: '문자 발송', mock: env.mt.provider === 'mock' },
    { label: '유튜브 전송', mock: youtubeMock },
  ];
  return {
    mocked: parts.filter((p) => p.mock).map((p) => p.label),
    live: parts.filter((p) => !p.mock).map((p) => p.label),
  };
}

/**
 * 크리에이터 대시보드.
 * 카드가 많아 어수선해지지 않도록 화면을 네 덩어리로만 나눈다.
 *   1) 핵심 수치 (오늘 + 정산)
 *   2) 연동 상태 (카드 대신 한 줄 목록)
 *   3) 최근 후원 메시지
 * 세부 관리 진입은 각 줄의 링크와 좌측 메뉴로 처리한다.
 */
export default async function StudioDashboardPage() {
  const { creatorId } = await requireCreator();
  const shopCode = (await prisma.creatorProfile.findUnique({ where: { id: creatorId }, select: { code: true } }))?.code ?? null;
  const todayStart = kstStartOfDay();

  const [
    todayAmount,
    todayMessages,
    todaySuccess,
    todayFailed,
    monthLedger,
    summary,
    youtube,
    moNumber,
    recent,
  ] = await Promise.all([
    prisma.donation.aggregate({
      /**
       * 금액 집계 기준은 **결제 승인 시각(paidAt)** 이다.
       *
       * 예전에는 문자 수신 시각(receivedAt)으로 셌다. 확인형(PIN) 결제는 수신과 승인 사이에
       * 몇 분이 걸려서, 자정 직전 수신 → 자정 직후 승인 건이 대시보드에서는 전날로,
       * 정산 화면(paidAt 기준)에서는 당일로 잡혀 두 화면 숫자가 상시 어긋났다.
       */
      where: { creatorId, paidAt: { gte: todayStart }, status: { in: DISPLAY_PAID_STATUSES } },
      _sum: { amount: true },
    }),
    prisma.moInboundMessage.count({ where: { creatorId, receivedAt: { gte: todayStart } } }),
    prisma.donation.count({
      /**
       * 금액 집계 기준은 **결제 승인 시각(paidAt)** 이다.
       *
       * 예전에는 문자 수신 시각(receivedAt)으로 셌다. 확인형(PIN) 결제는 수신과 승인 사이에
       * 몇 분이 걸려서, 자정 직전 수신 → 자정 직후 승인 건이 대시보드에서는 전날로,
       * 정산 화면(paidAt 기준)에서는 당일로 잡혀 두 화면 숫자가 상시 어긋났다.
       */
      where: { creatorId, paidAt: { gte: todayStart }, status: { in: DISPLAY_PAID_STATUSES } },
    }),
    prisma.donation.count({
      // 실패는 승인 시각이 없으므로 수신 시각 기준을 유지한다(집계 성격이 다르다).
      where: { creatorId, receivedAt: { gte: todayStart }, status: 'PAYMENT_FAILED' },
    }),
    prisma.settlementLedger.aggregate({
      where: {
        creatorId,
        settlementKey: kstMonthKey(),
        entryType: { notIn: ['PAYOUT', 'PAYOUT_WITHHOLDING'] },
      },
      _sum: { amount: true },
    }),
    getSettlementSummary(creatorId),
    prisma.youTubeConnection.findUnique({
      where: { creatorId },
      select: { status: true, channelTitle: true, lastError: true },
    }),
    // 배정 중인 번호를 우선 보여 준다. 나중에 배정됐다 회수된 번호가 있어도 현재 번호가 가려지지 않게.
    prisma.creatorMoNumber
      .findFirst({
        where: { creatorId, status: 'ASSIGNED' },
        orderBy: { assignedAt: 'desc' },
        select: { phoneNumber: true, keyword: true, mode: true, status: true },
      })
      .then(
        (assigned) =>
          assigned ??
          prisma.creatorMoNumber.findFirst({
            where: { creatorId },
            orderBy: { assignedAt: 'desc' },
            select: { phoneNumber: true, keyword: true, mode: true, status: true },
          }),
      ),
    prisma.donation.findMany({
      where: { creatorId },
      orderBy: { receivedAt: 'desc' },
      take: 8,
      select: {
        id: true,
        transactionNo: true,
        displayName: true,
        message: true,
        amount: true,
        status: true,
        channel: true,
        receivedAt: true,
        anonymous: true,
        // 전화번호는 저장 시점에 마스킹된 값만 읽는다(원문/암호문은 화면으로 내리지 않는다).
        donor: { select: { phoneMasked: true } },
      },
    }),
  ]);

  const recentSources = await donationSources(recent);
  const ytConnected = youtube?.status === 'CONNECTED';
  const moAssigned = moNumber?.status === 'ASSIGNED';

  /**
   * 유튜브 어댑터가 mock 이면 **"정상" 으로 표시하지 않는다 (S-7).**
   *
   * mock 어댑터는 실제 유튜브 API 를 부르지 않고 성공 응답만 흉내 낸다. 연결 화면에서
   * 성공했다고 `CONNECTED` 가 되므로, 여기서 초록 "정상" 배지를 달면 크리에이터는
   * 라이브 채팅 전송까지 되는 줄 알고 방송에 들어간다. 실제로는 한 줄도 나가지 않는다.
   */
  // 실제 모드는 관리자 화면 설정(OAuth 클라이언트·실연동 스위치)까지 봐야 알 수 있다 (2026-12-01).
  const ytMock = (await resolveYouTubeRuntime().catch(() => null))?.mode !== 'google';

  const links: {
    label: string;
    ok: boolean;
    value: string;
    href: string;
    /** 선택 연동. 끝내지 않아도 문자후원·오버레이는 정상 동작한다. */
    optional?: boolean;
    /** 배지 문구/색을 직접 지정할 때 (mock 연결 등) */
    badge?: { text: string; tone: 'success' | 'warning' | 'neutral' };
  }[] = [
    {
      label: '유튜브 채널',
      ok: ytConnected,
      value: ytConnected
        ? ytMock
          ? `${youtube?.channelTitle ?? '연결됨'} · 모의 어댑터라 실제 채팅은 전송되지 않습니다`
          : (youtube?.channelTitle ?? '연결됨')
        : youtube
          ? '연결 상태 확인 필요'
          : '연결되지 않음 (선택 사항)',
      href: '/studio/youtube',
      optional: true,
      badge: ytConnected
        ? ytMock
          ? { text: '모의 연결', tone: 'warning' }
          : { text: '정상', tone: 'success' }
        : { text: '선택 연동', tone: 'neutral' },
    },
    {
      label: '문자번호',
      ok: moAssigned,
      value: moNumber
        ? `${moNumber.phoneNumber}${moNumber.keyword ? ` (${moNumber.keyword})` : ''} · ${moNumberStatusLabel[moNumber.status].text}`
        : '배정된 번호 없음',
      href: '/studio/messages',
    },
  ];

  // 연동 미완료 항목이 있으면 최상단에 '다음 할 일' 로 안내한다 (온보딩 완주 유도)
  // 선택 연동(유튜브)은 제외한다 — 유튜브를 쓰지 않는 크리에이터에게 영원히 남는 안내가 된다.
  const nextStep = links.find((l) => !l.ok && !l.optional) ?? null;
  const { mocked, live } = mockNotice(ytMock);

  return (
    <>
      <PageHeader
        title="대시보드"
        description="오늘 들어온 문자후원과 연동 상태를 한눈에 확인합니다. (KST 기준)"
        action={
          <div className="flex flex-wrap gap-2">
            {shopCode ? (
              <LinkButton href={`/c/${shopCode}`} target="_blank" size="sm">
                도네이도 샵 바로가기
              </LinkButton>
            ) : null}
            <LinkButton href="/studio/donations" variant="secondary" size="sm">
              후원 내역 전체 보기
            </LinkButton>
          </div>
        }
      />

      <div className="space-y-4">
        <BannerStrip position="CONSOLE_TOP" />

        {/* 0) 신규 크리에이터 온보딩 체크리스트 — 모두 완료되면 스스로 사라진다 */}
        <OnboardingChecklist creatorId={creatorId} />

        {nextStep ? (
          <Link
            href={nextStep.href}
            className="flex items-center justify-between gap-3 rounded-2xl border border-brand-300 bg-brand-100 px-4 py-3.5 transition-transform hover:-translate-y-0.5"
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <CircleAlert size={18} strokeWidth={1.8} className="shrink-0 text-brand-800" />
              <span className="min-w-0">
                <span className="block text-[13.5px] font-extrabold text-ink-900">
                  다음 할 일: {nextStep.label} 설정
                </span>
                <span className="block truncate text-[12px] text-ink-700">
                  {nextStep.value} — 설정을 마쳐야 후원 메시지가 방송에 표시됩니다.
                </span>
              </span>
            </span>
            <ChevronRight size={16} strokeWidth={1.8} className="shrink-0 text-brand-800" />
          </Link>
        ) : null}

        {/* mock 안내: 큰 박스 대신 한 줄 띠. 실제로 모의인 항목만 이름을 대서 알린다. */}
        {mocked.length > 0 ? (
          <p className="flex items-start gap-2 rounded-xl border border-warning-500/25 bg-warning-50 px-3.5 py-2.5 text-[12px] leading-relaxed text-ink-700">
            <Info size={15} strokeWidth={1.8} className="mt-0.5 shrink-0 text-warning-600" />
            <span>
              {/* (2026-12-17) "은(는)" 대신 조사 없이 읽히는 문장으로 */}
              지금 <strong className="text-warning-600">{mocked.join(' · ')}</strong> 기능은 모의(mock)로 처리 중입니다.
              화면의 성공 표시가 실제 금융 거래나 실제 전송을 뜻하지 않습니다.
              {live.length > 0 ? ` (실제 연동: ${live.join(' · ')})` : null}
            </span>
          </p>
        ) : null}

        {/* 팬챗 · 팬투표 안내 (2026-11-17) */}
        <section className="grid gap-2.5 sm:grid-cols-2" aria-label="팬챗 · 팬투표 안내">
          <Link href="/studio/vote" className="flex items-center gap-3 rounded-2xl border border-brand-200 bg-[linear-gradient(135deg,#fff3cf,#ffffff)] px-4 py-3.5 transition-transform hover:-translate-y-0.5">
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-white text-brand-700 shadow-sm"><Trophy size={19} strokeWidth={1.8} /></span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13.5px] font-extrabold text-ink-900">팬투표 · 랭킹</span>
              <span className="block text-[12px] text-ink-600">팬들이 팬투표권으로 나에게 팬투표해요. 실시간 · 주간 · 월간 순위와 나에게 팬투표한 팬을 확인하세요.</span>
            </span>
            <ChevronRight size={16} strokeWidth={1.8} className="shrink-0 text-ink-400" />
          </Link>
          <Link href="/studio/talk" className="flex items-center gap-3 rounded-2xl border border-ink-200 bg-white px-4 py-3.5 transition-transform hover:-translate-y-0.5">
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-ink-900 text-white"><MessagesSquare size={19} strokeWidth={1.8} /></span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13.5px] font-extrabold text-ink-900">팬챗방 (월 구독)</span>
              <span className="block text-[12px] text-ink-600">팬챗방을 열면 구독한 팬들과 함께 대화할 수 있어요. 구독료는 정산에 자동 적립돼요.</span>
            </span>
            <ChevronRight size={16} strokeWidth={1.8} className="shrink-0 text-ink-400" />
          </Link>
        </section>

        {/* 1) 핵심 수치 — 카드 8개 대신 한 판에 정리 */}
        <Card padded={false} className="overflow-hidden">
          <div className="grid grid-cols-2 divide-ink-100 lg:grid-cols-4 lg:divide-x">
            <Metric label="오늘 후원금" value={formatWon(todayAmount._sum.amount ?? 0n)} accent />
            <Metric label="오늘 문자 수신" value={`${formatNumber(todayMessages)}건`} />
            <Metric
              label="결제 성공"
              value={`${formatNumber(todaySuccess)}건`}
              sub={todayFailed > 0 ? `실패 ${formatNumber(todayFailed)}건` : '실패 없음'}
              subTone={todayFailed > 0 ? 'danger' : 'muted'}
            />
            <Metric label="이번 달 예상 정산금" value={formatWon(monthLedger._sum.amount ?? 0n)} sub={kstMonthKey()} />
          </div>

          <div className="grid grid-cols-3 border-t border-ink-100 bg-ink-50/60 divide-x divide-ink-100">
            <MiniMetric label="정산 가능" value={formatWon(summary.available)} accent />
            <MiniMetric label="정산 보류" value={formatWon(summary.pending)} />
            <MiniMetric label="정산 완료" value={formatWon(summary.totalPaid)} />
          </div>

          <Link
            href="/studio/settlement"
            className="flex items-center justify-between border-t border-ink-100 px-4 py-2.5 text-[12.5px] font-semibold text-ink-500 transition-colors hover:bg-ink-50 hover:text-ink-900"
          >
            정산 관리로 이동
            <ChevronRight size={15} strokeWidth={1.8} />
          </Link>
        </Card>

        {/* 2) 연동 상태 — 카드 3개 대신 목록 한 장 */}
        <Card padded={false}>
          <p className="border-b border-ink-100 px-4 py-3 text-[13px] font-bold text-ink-900">
            연동 상태
            <span className="ml-2 text-[11.5px] font-medium text-ink-400">
              연동이 끝나야 후원 메시지가 방송에 표시됩니다
            </span>
          </p>
          <ul>
            {links.map((l) => (
              <li key={l.href} className="border-b border-ink-100 last:border-0">
                <Link
                  href={l.href}
                  className="flex items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-ink-50"
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <span className={l.ok && l.badge?.tone !== 'warning' ? 'text-success-600' : l.optional && !l.ok ? 'text-ink-300' : 'text-warning-600'}>
                      {l.ok ? <CircleCheck size={16} strokeWidth={1.8} /> : <CircleAlert size={16} strokeWidth={1.8} />}
                    </span>
                    <span className="min-w-0">
                      <span className="block text-[13.5px] font-bold text-ink-900">{l.label}</span>
                      <span className="block truncate text-[12px] text-ink-500">{l.value}</span>
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    <Badge tone={l.badge?.tone ?? (l.ok ? 'success' : 'warning')}>
                      {l.badge?.text ?? (l.ok ? '정상' : '설정 필요')}
                    </Badge>
                    <ChevronRight size={15} strokeWidth={1.8} className="text-ink-300" />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </Card>

        {/* 3) 최근 문자 후원 내역 — 카드로 한 건씩 읽히게 */}
        <section>
          <div className="mb-2.5 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-[15px] font-bold tracking-tight text-ink-900">최근 문자 후원 내역</h2>
              <p className="mt-0.5 text-[12px] text-ink-400">
                최근 {recent.length}건입니다. 카드를 누르면 후원 상세로 이동합니다.
              </p>
            </div>
            <span className="flex shrink-0 items-center gap-3">
              <Link href="/studio/messages" className="text-[12.5px] font-semibold text-ink-500 hover:underline">
                문자 관리
              </Link>
              <Link href="/studio/donations" className="text-[12.5px] font-semibold text-brand-700 hover:underline">
                전체 보기
              </Link>
            </span>
          </div>

          {recent.length === 0 ? (
            <Card>
              <EmptyState
                title="아직 후원 내역이 없습니다"
                description="방송 화면에 후원 번호를 안내하면 후원이 시작됩니다. 안내 문구는 문자 관리에서 복사할 수 있습니다."
                action={
                  <LinkButton href="/studio/messages" variant="secondary" size="sm">
                    후원 번호 안내 문구 복사하러 가기
                  </LinkButton>
                }
              />
            </Card>
          ) : (
            <DonationCardGrid
              dense
              items={recent.map((d) => ({
                id: d.id,
                transactionNo: d.transactionNo,
                receivedAt: d.receivedAt,
                displayName: d.displayName,
                anonymous: d.anonymous,
                message: d.message,
                amount: d.amount,
                status: d.status,
                channel: d.channel,
                source: recentSources.get(d.id),
                phoneMasked: d.donor?.phoneMasked ?? null,
              }))}
            />
          )}
        </section>
      </div>
    </>
  );
}

function Metric({
  label,
  value,
  sub,
  subTone = 'muted',
  accent = false,
}: {
  label: string;
  value: string;
  sub?: string;
  subTone?: 'muted' | 'danger';
  accent?: boolean;
}) {
  return (
    <div className="border-b border-ink-100 px-4 py-4 last:border-b-0 lg:border-b-0">
      <p className="text-[11.5px] font-bold text-ink-400">{label}</p>
      <p
        className={
          accent
            ? 'mt-1.5 text-[22px] font-black tracking-[-0.035em] tabular-nums text-brand-700'
            : 'mt-1.5 text-[22px] font-black tracking-[-0.035em] tabular-nums text-ink-900'
        }
      >
        {value}
      </p>
      {sub ? (
        <p className={subTone === 'danger' ? 'mt-0.5 text-[11.5px] text-danger-600' : 'mt-0.5 text-[11.5px] text-ink-400'}>
          {sub}
        </p>
      ) : null}
    </div>
  );
}

function MiniMetric({ label, value, accent = false }: { label: string; value: string; accent?: boolean }) {
  return (
    <div className="px-4 py-3">
      <p className="text-[11px] font-semibold text-ink-400">{label}</p>
      <p
        className={
          accent
            ? 'mt-0.5 text-[15px] font-extrabold tabular-nums text-brand-700'
            : 'mt-0.5 text-[15px] font-extrabold tabular-nums text-ink-900'
        }
      >
        {value}
      </p>
    </div>
  );
}
