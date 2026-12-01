import { Badge, Card, CardTitle, DataRow, EmptyState, LinkButton, Notice, SectionTitle, Table, Td, Th } from '@/components/ui';
import { PageHeader } from '@/components/layout/console-shell';
import { ActionForm } from '@/components/studio/action-form';
import { SnsConnectTabs } from '@/components/studio/sns-connect-tabs';
import { one, type SearchParamsRecord } from '@/components/studio/shared';
import {
  disconnectFacebookAction,
  refreshFacebookLiveAction,
  selectFacebookPageAction,
  sendFacebookTestAction,
  setFacebookChatEnabledAction,
} from '@/app/actions/studio-facebook';
import { requireCreator } from '@/server/auth';
import { prisma } from '@/server/db';
import { formatChatMessage } from '@/server/adapters/youtube';
import { FACEBOOK_COMMENT_MAX_LENGTH } from '@/server/adapters/facebook';
import { resolveFacebookRuntime } from '@/server/services/facebook-settings';
import { createFacebookOAuthState, getFacebookSendUsage, listPendingFacebookPages } from '@/server/services/facebook-connection';
import { formatKst, kstStartOfDay } from '@/lib/datetime';
import { deliveryStatusLabel } from '@/lib/labels';
import { facebookDeliveryReasonLabel } from '@/lib/facebook-labels';

export const dynamic = 'force-dynamic';

/**
 * 크리에이터 SNS 채널 연결 > 페이스북 (2026-12-01).
 *
 * 크리에이터가 하는 일은 "내 페이지 연결" 하나뿐이다(유튜브 탭과 같은 구성).
 * 앱 ID·앱 시크릿·실연동 전환 같은 연동 설정은 통합 관리자가 처리하므로 이 화면에는 노출하지 않는다.
 */

const CONNECTION_LABEL = {
  CONNECTED: { text: '연결됨', tone: 'success' as const },
  EXPIRED: { text: '권한 만료', tone: 'warning' as const },
  REVOKED: { text: '연결 해제', tone: 'neutral' as const },
  ERROR: { text: '오류', tone: 'danger' as const },
};

const CALLBACK_MESSAGE: Record<string, { tone: 'success' | 'warning' | 'danger'; text: string }> = {
  connected: { tone: 'success', text: '페이스북 페이지를 연결했습니다.' },
  denied: { tone: 'warning', text: '페이지 연결 동의가 거부되었습니다.' },
  invalid: { tone: 'danger', text: '인증 응답이 올바르지 않습니다. 다시 시도해 주세요.' },
  state_mismatch: { tone: 'danger', text: '요청 검증에 실패했습니다. 다시 시도해 주세요.' },
  state_expired: {
    tone: 'warning',
    text: '연결 요청이 만료되었거나 이미 사용되었습니다. 이 화면에서 [페이스북 페이지 연결]을 다시 눌러 주세요.',
  },
  scope_missing: {
    tone: 'danger',
    text: '페이스북 동의 화면에서 댓글 관리 권한이 허용되지 않았습니다. 이 권한이 없으면 후원 메시지를 라이브 방송에 올릴 수 없습니다. 다시 연결하면서 모든 항목에 동의해 주세요.',
  },
  no_pages: {
    tone: 'warning',
    text: '이 페이스북 계정이 관리하는 페이지가 없습니다. 개인 프로필 방송은 지원하지 않으며, 페이지를 만들거나 페이지 관리자 계정으로 다시 연결해 주세요.',
  },
  pages_failed: { tone: 'danger', text: '페이지 목록 조회에 실패했습니다. 잠시 후 다시 시도해 주세요.' },
  token_failed: { tone: 'danger', text: '페이스북 로그인 확인에 실패했습니다. 다시 시도해 주세요.' },
  unavailable: { tone: 'warning', text: '페이스북 연동이 아직 준비되지 않았습니다.' },
  error: { tone: 'danger', text: '연결 처리 중 오류가 발생했습니다.' },
};

export default async function StudioFacebookPage({ searchParams }: { searchParams: Promise<SearchParamsRecord> }) {
  const { creatorId } = await requireCreator();
  const sp = await searchParams;
  const callback = CALLBACK_MESSAGE[one(sp.facebook)];
  const pick = one(sp.pick);

  const todayStart = kstStartOfDay();
  const [fb, connection, live, deliveries, todayCounts, usage, pendingPages] = await Promise.all([
    resolveFacebookRuntime(),
    // select 를 반드시 명시한다. 생략하면 토큰 암호문까지 이 화면의 메모리로 올라온다.
    prisma.facebookConnection.findUnique({
      where: { creatorId },
      select: {
        id: true, provider: true, pageId: true, pageName: true, status: true, chatEnabled: true,
        lastError: true, lastCheckedAt: true, createdAt: true,
      },
    }),
    prisma.facebookLiveVideo.findFirst({ where: { creatorId, endedAt: null }, orderBy: { detectedAt: 'desc' } }),
    prisma.facebookCommentDelivery.findMany({
      where: { donation: { creatorId } },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: {
        id: true, status: true, attempts: true, errorCode: true, sentAt: true, createdAt: true,
        donation: { select: { id: true, transactionNo: true, displayName: true } },
      },
    }),
    prisma.facebookCommentDelivery.groupBy({
      by: ['status'],
      where: { donation: { creatorId }, createdAt: { gte: todayStart } },
      _count: { _all: true },
    }),
    getFacebookSendUsage(creatorId),
    pick ? listPendingFacebookPages(creatorId, pick).catch(() => null) : Promise.resolve(null),
  ]);

  const available = fb.mode !== 'off' && fb.ready && Boolean(fb.adapter);
  // 연결 버튼 주소. 연동이 준비되지 않았으면 만들지 않는다.
  const authUrl = available && fb.adapter ? fb.adapter.getAuthUrl(await createFacebookOAuthState(creatorId)) : null;

  const active = connection && connection.status !== 'REVOKED' ? connection : null;
  const connected = connection?.status === 'CONNECTED';
  const connLabel = connection ? CONNECTION_LABEL[connection.status] : null;
  // 모의 연결을 실연동에서(또는 반대로) 쓰지 않는다. 다시 연결해야 한다.
  const providerChanged = Boolean(active && available && active.provider !== fb.mode);

  const todaySent = todayCounts.find((d) => d.status === 'SENT')?._count._all ?? 0;
  const todayFailed = todayCounts.find((d) => d.status === 'FAILED')?._count._all ?? 0;

  const preview = formatChatMessage({
    donorName: '홍길동',
    amount: 3000n,
    message: '오늘 방송 재미있어요',
    maxLength: FACEBOOK_COMMENT_MAX_LENGTH,
  });

  return (
    <>
      <PageHeader
        title="SNS 채널 연결"
        description="내 방송 채널을 연결하면 결제가 완료된 후원 메시지가 라이브 방송 채팅·댓글에 자동으로 올라갑니다."
      />
      <SnsConnectTabs active="facebook" />

      <div className="space-y-5">
        {callback ? <Notice tone={callback.tone}>{callback.text}</Notice> : null}

        {!available ? (
          <Notice tone="warning" title="페이스북 연동이 아직 준비되지 않았습니다">
            페이스북(Meta) 앱 승인 절차가 끝나지 않아 지금은 페이지를 연결할 수 없습니다. 통합 관리자가 설정을 마치면 이
            화면에서 바로 연결할 수 있습니다. 그동안에도 후원 메시지는 방송 화면 오버레이에 그대로 표시됩니다.
          </Notice>
        ) : fb.mode === 'mock' ? (
          <Notice tone="warning" title="현재 모의(mock) 연동 상태입니다">
            실제 페이스북 계정과 연결되지 않으며 댓글 등록도 실제로 이루어지지 않습니다. 페이스북 앱 승인과 키 등록은
            통합 관리자가 처리하며, 완료되면 이 화면에서 바로 실제 페이지를 연결할 수 있습니다.
          </Notice>
        ) : null}

        {available && !fb.sendingEnabled ? (
          <Notice tone="warning" title="관리자가 페이스북 송출을 잠시 꺼 두었습니다">
            연결은 유지되지만 후원 메시지가 페이스북 라이브 방송에 올라가지 않습니다. 후원·정산과 방송 화면 오버레이는
            그대로 동작합니다.
          </Notice>
        ) : null}

        {providerChanged ? (
          <Notice tone="danger" title="페이지를 다시 연결해 주세요">
            페이스북 연동 방식이 바뀌어 지금 연결로는 후원 메시지를 올릴 수 없습니다. 아래 [다른 페이지로 다시 연결]을 눌러
            한 번만 다시 연결하면 됩니다.
          </Notice>
        ) : null}

        {pick ? (
          <section id="facebook-page-pick">
            <SectionTitle title="연결할 페이지 고르기" description="관리하는 페이지가 여러 개입니다. 방송에 쓰는 페이지 하나를 골라 주세요." />
            {pendingPages && pendingPages.length > 0 ? (
              <ul className="grid gap-2.5 sm:grid-cols-2" aria-label="연결할 페이지 목록">
                {pendingPages.map((p) => (
                  <li key={p.pageId} className="rounded-2xl border border-ink-100 bg-white px-4 py-3.5 shadow-[0_6px_18px_rgba(23,22,26,0.04)]">
                    <p className="truncate text-[14.5px] font-extrabold text-ink-900">{p.name}</p>
                    <p className="mt-0.5 break-all font-mono text-[11px] text-ink-400">{p.pageId}</p>
                    <ActionForm action={selectFacebookPageAction} submitLabel="이 페이지로 연결" size="sm" className="mt-3">
                      <input type="hidden" name="pick" value={pick} />
                      <input type="hidden" name="pageId" value={p.pageId} />
                    </ActionForm>
                  </li>
                ))}
              </ul>
            ) : connected ? (
              // 방금 고른 페이지로 연결이 끝난 직후다(보관해 둔 목록은 한 번 쓰면 지운다).
              <Notice tone="success">{active?.pageName ?? '선택한'} 페이지 연결을 마쳤습니다.</Notice>
            ) : (
              <Notice tone="warning">
                페이지 선택 시간이 지났습니다. 다시 고르려면 아래 [페이스북 페이지 연결]을 눌러 주세요.
              </Notice>
            )}
          </section>
        ) : null}

        <section>
          <SectionTitle title="내 페이지" description="페이스북 계정으로 로그인해 페이지 사용 권한을 허용하면 연결됩니다." />
          <Card>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <CardTitle>{active?.pageName ?? '연결된 페이지 없음'}</CardTitle>
              {connLabel ? <Badge tone={connLabel.tone}>{connLabel.text}</Badge> : <Badge tone="neutral">미연결</Badge>}
            </div>

            {active ? (
              <div>
                <DataRow label="페이지 ID" value={<span className="font-mono text-[12px]">{active.pageId}</span>} />
                <DataRow label="마지막 점검" value={formatKst(active.lastCheckedAt)} />
                <DataRow
                  label="연결 상태 점검"
                  value={
                    active.lastError ? (
                      // 페이스북 API 응답 원문에는 내부 정보가 섞일 수 있어 그대로 노출하지 않는다.
                      <span className="text-danger-600">
                        마지막 시도에서 문제가 있었습니다. [현재 라이브 방송 조회]로 다시 확인해 보세요.
                      </span>
                    ) : (
                      '정상'
                    )
                  }
                />
              </div>
            ) : (
              <p className="text-[13px] leading-relaxed text-ink-500">
                아직 연결된 페이지가 없습니다. 아래 버튼을 눌러 페이스북 계정으로 로그인하고 방송에 쓰는 페이지를 연결해
                주세요. <strong className="font-bold text-ink-700">페이지 방송만 지원</strong>하며 개인 프로필 방송에는 올릴 수 없습니다.
              </p>
            )}

            <div className="mt-4 flex flex-wrap items-start gap-2">
              {authUrl ? (
                <LinkButton href={authUrl} prefetch={false} size="sm">
                  {active ? '다른 페이지로 다시 연결' : '페이스북 페이지 연결'}
                </LinkButton>
              ) : null}
              {active ? (
                <ActionForm
                  action={disconnectFacebookAction}
                  submitLabel="연결 해제"
                  variant="secondary"
                  size="sm"
                  confirmMessage="페이스북 페이지 연결을 해제하시겠습니까? 이후 후원 메시지가 페이스북 라이브 방송에 등록되지 않습니다."
                />
              ) : null}
            </div>
          </Card>
        </section>

        {active ? (
          <section>
            <SectionTitle title="후원 메시지 송출" description="연결은 그대로 두고 페이스북 댓글 등록만 켜고 끌 수 있습니다." />
            <Card>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <CardTitle>페이스북 라이브 방송에 후원 메시지 올리기</CardTitle>
                <Badge tone={active.chatEnabled ? 'success' : 'neutral'}>{active.chatEnabled ? '켜짐' : '꺼짐'}</Badge>
              </div>
              <DataRow label="오늘 전송 성공" value={`${todaySent.toLocaleString()}건`} />
              <DataRow
                label="오늘 전송 실패"
                value={<span className={todayFailed > 0 ? 'text-danger-600' : undefined}>{todayFailed.toLocaleString()}건</span>}
              />
              {usage.unavailable ? null : <DataRow label="오늘 등록 시도" value={`${(usage.creatorToday ?? 0).toLocaleString()}건 (테스트 메시지 포함)`} />}
              <div className="mt-4 flex flex-wrap items-start gap-2">
                <ActionForm
                  action={setFacebookChatEnabledAction}
                  submitLabel={active.chatEnabled ? '송출 끄기' : '송출 켜기'}
                  variant={active.chatEnabled ? 'secondary' : 'primary'}
                  size="sm"
                >
                  {active.chatEnabled ? null : <input type="hidden" name="enabled" value="on" />}
                </ActionForm>
                {connected && !providerChanged ? (
                  <ActionForm action={sendFacebookTestAction} submitLabel="테스트 메시지 보내기" variant="secondary" size="sm" />
                ) : null}
              </div>
              <p className="mt-3 text-[12.5px] leading-relaxed text-ink-500">
                페이스북 전송이 실패하거나 꺼져 있어도 <strong className="font-bold text-ink-700">결제와 정산은 정상 처리</strong>되고
                방송 화면 오버레이도 그대로 표시됩니다.
              </p>
            </Card>
          </section>
        ) : null}

        <section>
          <SectionTitle title="현재 라이브 방송" description="연결된 페이지에서 진행 중인 방송을 조회합니다." />
          <Card>
            {live && active ? (
              <div className="mb-3">
                <DataRow label="방송 제목" value={live.title || '-'} />
                <DataRow label="시작 시각" value={formatKst(live.startedAt)} />
                <DataRow label="마지막 조회" value={formatKst(live.detectedAt)} />
              </div>
            ) : (
              <p className="mb-3 text-[13px] leading-relaxed text-ink-500">
                아직 조회된 라이브 방송이 없습니다. 페이지에서 방송을 시작한 뒤 아래 버튼으로 조회해 주세요.
              </p>
            )}
            {connected && !providerChanged ? (
              <ActionForm action={refreshFacebookLiveAction} submitLabel="현재 라이브 방송 조회" variant="secondary" size="sm" />
            ) : null}
          </Card>
        </section>

        <section>
          <SectionTitle title="댓글에 표시되는 형식" />
          <Card>
            <p className="rounded-xl bg-ink-50 px-4 py-3 text-[13.5px] leading-relaxed text-ink-900">{preview}</p>
            <p className="mt-2.5 text-[12.5px] leading-relaxed text-ink-500">
              페이스북 공식 스타(Stars) 후원이 아니며 연결된 <strong className="font-bold text-ink-700">페이지 이름</strong>으로
              댓글이 올라갑니다. 페이스북에는 결제 정보가 전달되지 않습니다.
            </p>
          </Card>
        </section>

        <section>
          <SectionTitle title="최근 전송 결과" description="최근 20건입니다. 전송 실패는 결제 결과에 영향을 주지 않습니다." />
          {deliveries.length === 0 ? (
            <EmptyState title="전송 내역이 없습니다" description="페이지를 연결한 뒤 결제가 완료된 후원이 발생하면 여기에 기록됩니다." />
          ) : (
            <>
              <ul className="grid gap-2 md:hidden" aria-label="최근 전송 결과">
                {deliveries.map((d) => {
                  const tone = deliveryStatusLabel[d.status];
                  return (
                    <li key={d.id} className="rounded-2xl border border-ink-100 bg-white px-3.5 py-3 shadow-[0_6px_18px_rgba(23,22,26,0.04)]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-[13.5px] font-bold text-ink-900">{d.donation.displayName}</span>
                        <Badge tone={tone.tone}>{tone.text}</Badge>
                      </div>
                      <p className="mt-1 break-all font-mono text-[11px] text-ink-400">{d.donation.transactionNo}</p>
                      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-[12px] text-ink-500">
                        <span className="tabular-nums">{formatKst(d.sentAt ?? d.createdAt, false)}</span>
                        <span>
                          시도 {d.attempts}회{d.errorCode ? ` · ${facebookDeliveryReasonLabel(d.errorCode)}` : ''}
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ul>
              <div className="hidden md:block">
                <Table className="min-w-full">
                  <thead>
                    <tr>
                      <Th>시각</Th>
                      <Th>거래번호</Th>
                      <Th>표시명</Th>
                      <Th>상태</Th>
                      <Th>시도</Th>
                      <Th>사유</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {deliveries.map((d) => {
                      const tone = deliveryStatusLabel[d.status];
                      return (
                        <tr key={d.id}>
                          <Td className="whitespace-nowrap tabular-nums">{formatKst(d.sentAt ?? d.createdAt, false)}</Td>
                          <Td className="font-mono text-[12px]">{d.donation.transactionNo}</Td>
                          <Td className="whitespace-nowrap">{d.donation.displayName}</Td>
                          <Td>
                            <Badge tone={tone.tone}>{tone.text}</Badge>
                          </Td>
                          <Td className="tabular-nums">{d.attempts}</Td>
                          <Td>{facebookDeliveryReasonLabel(d.errorCode)}</Td>
                        </tr>
                      );
                    })}
                  </tbody>
                </Table>
              </div>
            </>
          )}
        </section>
      </div>
    </>
  );
}
