import Link from 'next/link';
import { PageHeader } from '@/components/layout/console-shell';
import { Badge, Card, CardTitle, EmptyState, Notice, SectionTitle, StatTile, Table, Td, Th } from '@/components/ui';
import { ActionButton, ActionForm } from '@/components/admin/action-form';
import { AdminField, AdminInput } from '@/components/admin/controls';
import { SwitchField } from '@/components/admin/switch';
import { shortId } from '@/components/admin/mask';
import { BroadcastPlatformTabs } from '@/components/admin/youtube-tabs';
import { prisma } from '@/server/db';
import { requireAdminPage } from '@/server/admin-guard';
import { env } from '@/lib/env';
import { formatNumber } from '@/lib/money';
import { formatKst, kstStartOfDay } from '@/lib/datetime';
import { facebookDeliveryReasonLabel, facebookModeLabel } from '@/lib/facebook-labels';
import type { YouTubeConnectionStatus } from '@/generated/prisma/enums';
import { facebookRedirectUri, resolveFacebookCredentials, resolveFacebookRuntime } from '@/server/services/facebook-settings';
import {
  clearFacebookAppKeysAction,
  disconnectFacebook,
  saveFacebookAppKeysAction,
  saveFacebookSwitchesAction,
  testFacebookAppKeysAction,
} from '@/app/actions/admin/facebook';

export const dynamic = 'force-dynamic';

const connStatusTone: Record<YouTubeConnectionStatus, 'success' | 'warning' | 'danger' | 'neutral'> = {
  CONNECTED: 'success',
  EXPIRED: 'warning',
  REVOKED: 'neutral',
  ERROR: 'danger',
};
const connStatusText: Record<YouTubeConnectionStatus, string> = {
  CONNECTED: '연결됨',
  EXPIRED: '권한 만료',
  REVOKED: '해제됨',
  ERROR: '오류',
};

const CONNECTION_LIST_LIMIT = 200;

/** 최고관리자 > 방송 플랫폼 연동 > 페이스북 (2026-12-01) */
export default async function AdminFacebookPage() {
  // 레이아웃 가드에만 기대지 않는다(레이아웃과 페이지는 병렬로 렌더된다).
  const admin = await requireAdminPage('/admin/youtube/facebook');
  const todayStart = kstStartOfDay();

  const [fb, connections, connectionTotal, todayDeliveries, recentFailures, lives] = await Promise.all([
    resolveFacebookRuntime(),
    prisma.facebookConnection.findMany({
      orderBy: { updatedAt: 'desc' },
      take: CONNECTION_LIST_LIMIT,
      // 토큰 암호문은 읽지 않는다.
      select: {
        id: true, creatorId: true, provider: true, pageId: true, pageName: true, status: true, chatEnabled: true,
        lastError: true, lastCheckedAt: true, updatedAt: true,
        creator: { select: { id: true, displayName: true, code: true } },
      },
    }),
    prisma.facebookConnection.count(),
    prisma.facebookCommentDelivery.groupBy({ by: ['status'], where: { createdAt: { gte: todayStart } }, _count: { _all: true } }),
    prisma.facebookCommentDelivery.findMany({
      where: { status: 'FAILED' },
      orderBy: { createdAt: 'desc' },
      take: 30,
      select: {
        id: true, errorCode: true, createdAt: true, attempts: true,
        donation: { select: { transactionNo: true, creator: { select: { displayName: true } } } },
      },
    }),
    prisma.facebookLiveVideo.findMany({
      where: { endedAt: null },
      orderBy: { detectedAt: 'desc' },
      take: 10,
      select: { id: true, title: true, startedAt: true, detectedAt: true, creator: { select: { id: true, displayName: true } } },
    }),
  ]);

  const settings = fb.settings;
  const cred = resolveFacebookCredentials(settings);
  const mode = facebookModeLabel(fb.mode, fb.ready);
  const isSuper = admin.adminPermission === 'SUPER_ADMIN';
  const superOnly = isSuper ? undefined : '앱 키 등록·삭제와 실연동 전환은 최고관리자만 할 수 있습니다.';
  const envForced = ['mock', 'graph', 'off'].includes(env.facebook.provider);

  const count = (status: string) => todayDeliveries.find((d) => d.status === status)?._count._all ?? 0;
  const todaySent = count('SENT');
  const todayFailed = count('FAILED');
  const todaySkipped = count('SKIPPED');
  const activeCount = connections.filter((c) => c.status === 'CONNECTED').length;
  const stale = connections.filter((c) => c.status === 'CONNECTED' && fb.mode !== 'off' && c.provider !== fb.mode).length;

  return (
    <>
      <PageHeader
        title="페이스북 연동 관리"
        description="크리에이터의 페이스북 페이지 연결과 라이브 방송 댓글 송출을 관리합니다. 페이스북 전송 실패는 결제 결과를 바꾸지 않습니다."
      />
      <BroadcastPlatformTabs active="facebook" />

      <div className="mb-4 grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <StatTile label="현재 모드" value={mode.text} sub={fb.sendingEnabled ? '전체 송출 켜짐' : '전체 송출 꺼짐'} tone={mode.tone} />
        <StatTile label="연결된 페이지" value={formatNumber(activeCount)} sub={`전체 ${formatNumber(connectionTotal)}건`} />
        <StatTile label="오늘 전송 성공" value={formatNumber(todaySent)} tone="success" />
        <StatTile label="오늘 전송 실패" value={formatNumber(todayFailed)} sub={`건너뜀 ${formatNumber(todaySkipped)}건`} tone={todayFailed > 0 ? 'danger' : 'neutral'} />
      </div>

      {fb.mode === 'mock' ? (
        <Notice tone="warning" title="페이스북 어댑터가 모의(mock)로 동작 중입니다">
          실제 페이스북 API 호출이 발생하지 않습니다. 화면의 전송 성공/실패는 모의 결과입니다. Meta 앱 승인을 받은 뒤 아래에
          앱 ID·앱 시크릿을 넣고 [실연동 사용]을 켜면 실제 댓글 송출이 시작됩니다.
        </Notice>
      ) : fb.mode === 'off' ? (
        <Notice tone="neutral" title="페이스북 연동이 꺼져 있습니다">
          {fb.reason} 크리에이터 화면에는 &quot;준비 중&quot;으로 표시됩니다.
        </Notice>
      ) : !fb.ready ? (
        <Notice tone="danger" title="실연동 모드인데 앱 키가 없습니다">
          {fb.reason} 아래에서 앱 ID·앱 시크릿을 등록해 주세요. 등록 전에는 연결·전송이 모두 멈춥니다.
        </Notice>
      ) : null}

      {stale > 0 ? (
        <div className="mt-3">
          <Notice tone="warning" title={`다시 연결이 필요한 페이지 ${formatNumber(stale)}건`}>
            연동 방식(모의 ↔ 실연동)이 바뀌기 전에 만든 연결입니다. 해당 크리에이터가 스튜디오에서 페이지를 한 번 다시
            연결해야 후원 메시지가 올라갑니다.
          </Notice>
        </div>
      ) : null}

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card>
          <CardTitle>앱 키 관리</CardTitle>
          <p className="mt-1 text-[12.5px] leading-relaxed text-ink-500">
            Meta 개발자 센터에서 만든 앱의 앱 ID와 앱 시크릿입니다. 시크릿은 암호화해 저장하며 저장한 뒤에는 원문을 다시 볼
            수 없습니다(앞뒤 4자리만 표시).
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2 text-[12.5px]">
            <span className="font-semibold text-ink-500">현재</span>
            {settings.appSecretEnc ? (
              <Badge tone="success">
                관리자 화면 키 · 앱 ID {settings.appId} · {settings.appSecretMasked}
              </Badge>
            ) : (
              <Badge>화면 키 없음</Badge>
            )}
            {cred.source === 'env' ? <Badge tone="brand">환경변수 키 사용 중 {cred.appSecretMasked}</Badge> : null}
            {settings.lastTestOk == null ? null : (
              <Badge tone={settings.lastTestOk ? 'success' : 'danger'}>
                마지막 확인 {settings.lastTestOk ? '정상' : '실패'}
                {settings.lastTestAt ? ` · ${formatKst(new Date(settings.lastTestAt), false)}` : ''}
              </Badge>
            )}
          </div>
          {settings.lastTestOk === false && settings.lastTestMessage ? (
            <p className="mt-2 break-words text-[12px] leading-relaxed text-danger-600">{settings.lastTestMessage}</p>
          ) : null}

          <ActionForm
            action={saveFacebookAppKeysAction}
            submitLabel={settings.appSecretEnc ? '새 키로 바꾸기' : '키 저장하고 확인'}
            className="mt-3"
            disabledReason={superOnly}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <AdminField label="앱 ID">
                <AdminInput name="appId" inputMode="numeric" autoComplete="off" spellCheck={false} placeholder="숫자 15~17자리" required maxLength={24} />
              </AdminField>
              <AdminField label="앱 시크릿 코드">
                <AdminInput name="appSecret" type="password" autoComplete="off" spellCheck={false} placeholder="32자리 코드" required maxLength={80} />
              </AdminField>
            </div>
          </ActionForm>
          <div className="mt-3 flex flex-wrap gap-2 border-t border-ink-100 pt-3">
            <ActionForm action={testFacebookAppKeysAction} submitLabel="앱 키 확인" variant="secondary" compact />
            {settings.appSecretEnc ? (
              <ActionForm
                action={clearFacebookAppKeysAction}
                submitLabel="화면 키 삭제"
                variant="danger"
                compact
                confirm="관리자 화면에 저장한 앱 키를 삭제할까요? 실연동이 꺼지고 크리에이터의 페이스북 송출이 멈춥니다."
                disabledReason={superOnly}
              />
            ) : null}
          </div>
        </Card>

        <Card>
          <CardTitle>연동 스위치</CardTitle>
          <p className="mt-1 text-[12.5px] leading-relaxed text-ink-500">
            실연동을 켜면 크리에이터가 실제 페이스북 로그인으로 페이지를 연결합니다. 모의 연동에서 만든 연결은 쓸 수 없으므로
            크리에이터가 한 번 다시 연결해야 합니다.
          </p>
          <ActionForm action={saveFacebookSwitchesAction} submitLabel="스위치 저장" className="mt-3">
            <div className="grid gap-2.5">
              <SwitchField
                label="실연동 사용"
                hint={
                  envForced
                    ? `서버 환경변수 FACEBOOK_PROVIDER=${env.facebook.provider} 로 고정돼 있어 이 스위치와 무관하게 동작합니다.`
                    : '앱 키를 등록하고 [앱 키 확인]이 정상이어야 켤 수 있습니다. (최고관리자만)'
                }
                name="liveEnabled"
                value={settings.liveEnabled}
                tone="danger"
              />
              <SwitchField
                label="전체 송출"
                hint="끄면 모든 크리에이터의 페이스북 댓글 등록을 잠시 멈춥니다. 연결과 후원·오버레이는 그대로입니다."
                name="sendingEnabled"
                value={settings.sendingEnabled}
              />
            </div>
          </ActionForm>
          <dl className="mt-3 grid gap-x-6 border-t border-ink-100 pt-3 text-[12.5px] sm:grid-cols-2">
            <ConfigRow label="어댑터 모드" value={fb.mode} />
            <ConfigRow label="환경변수 설정" value={`FACEBOOK_PROVIDER=${env.facebook.provider}`} />
            <ConfigRow label="Graph API 버전" value={env.facebook.graphVersion} />
            <ConfigRow
              label="분당 전송 상한(크리에이터)"
              value={env.facebook.creatorPerMinuteLimit > 0 ? `${formatNumber(env.facebook.creatorPerMinuteLimit)}건` : '없음'}
            />
          </dl>
          <p className="mt-2 text-[12px] leading-relaxed text-ink-400">{fb.reason}</p>
        </Card>
      </div>

      <div className="mt-4">
        <Card>
          <CardTitle>Meta 앱 준비 순서</CardTitle>
          <ol className="mt-2 list-decimal space-y-1.5 pl-5 text-[13px] leading-relaxed text-ink-700">
            <li>Meta 개발자 센터에서 비즈니스 유형 앱을 만들고 [Facebook 로그인] 제품을 추가합니다.</li>
            <li>
              [Facebook 로그인 &gt; 설정]의 &quot;유효한 OAuth 리디렉션 URI&quot;에 아래 주소를 그대로 등록합니다.
              <span className="mt-1 block break-all rounded-lg bg-ink-50 px-3 py-2 font-mono text-[12px] text-ink-900">{facebookRedirectUri()}</span>
            </li>
            <li>
              앱 검수에서 아래 권한을 신청합니다. 검수용 화면 녹화는 지금의 모의 연동 화면으로 찍을 수 있습니다.
              <span className="mt-1 block break-all rounded-lg bg-ink-50 px-3 py-2 font-mono text-[12px] text-ink-900">
                {env.facebook.scopes.join(', ')}
              </span>
            </li>
            <li>승인되면 위에 앱 ID·앱 시크릿을 넣고 [앱 키 확인] → [실연동 사용] 순서로 켭니다.</li>
            <li>테스트 페이지로 방송을 켜고 스튜디오의 [테스트 메시지 보내기]로 댓글이 올라오는지 확인합니다.</li>
          </ol>
          <div className="mt-3">
            <Notice tone="neutral" title="알아 둘 점">
              페이지 방송만 지원합니다(개인 프로필·그룹 방송 불가). 댓글은 연결된 페이지 이름으로 올라갑니다. 실제 API 호출
              부분은 승인 전에는 실측할 수 없었으므로, 첫 실연동 때 테스트 페이지로 한 번 확인해 주세요.
            </Notice>
          </div>
        </Card>
      </div>

      <div className="mt-5">
        <SectionTitle
          title="페이지 연결 상태"
          description={
            connectionTotal > connections.length
              ? `전체 ${formatNumber(connectionTotal)}건 중 최근 갱신 ${formatNumber(connections.length)}건만 표시합니다.`
              : '크리에이터가 스튜디오에서 연결한 페이지입니다.'
          }
        />
        {connections.length === 0 ? (
          <EmptyState title="연결된 페이스북 페이지가 없습니다" description="크리에이터 스튜디오 > SNS 채널 연결 > 페이스북에서 연결하면 이곳에 표시됩니다." />
        ) : (
          <>
            <ul className="grid gap-2.5 md:hidden" aria-label="페이지 연결 목록">
              {connections.map((c) => (
                <li key={c.id} className="rounded-[18px] border border-ink-100 bg-white p-4 shadow-[0_8px_24px_rgba(23,22,26,0.05)]">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <Link href={`/admin/creators/${c.creator.id}`} className="block truncate text-[15px] font-extrabold text-brand-700">
                        {c.creator.displayName}
                      </Link>
                      <p className="mt-0.5 truncate text-[12px] text-ink-500">
                        {c.pageName ?? '페이지명 없음'} · <span className="font-mono">{c.creator.code}</span>
                      </p>
                    </div>
                    <Badge tone={connStatusTone[c.status]}>{connStatusText[c.status]}</Badge>
                  </div>
                  <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 rounded-xl bg-ink-50 px-3 py-2.5 text-[12px]">
                    <div className="min-w-0">
                      <dt className="text-ink-400">연동 방식</dt>
                      <dd className="mt-0.5 font-semibold text-ink-800">{c.provider === 'graph' ? '실연동' : '모의'}</dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-ink-400">송출</dt>
                      <dd className="mt-0.5 font-semibold text-ink-800">{c.chatEnabled ? '켜짐' : '꺼짐'}</dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-ink-400">페이지 ID</dt>
                      <dd className="mt-0.5 truncate font-mono text-ink-700">{shortId(c.pageId, 10, 4)}</dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-ink-400">마지막 점검</dt>
                      <dd className="mt-0.5 font-semibold tabular-nums text-ink-800">{formatKst(c.lastCheckedAt, false)}</dd>
                    </div>
                  </dl>
                  {c.lastError ? <p className="mt-2 break-words text-[12px] leading-relaxed text-danger-600">마지막 오류: {c.lastError}</p> : null}
                  <div className="mt-3 flex justify-end">
                    {c.status === 'REVOKED' ? (
                      <span className="text-[12px] text-ink-400">해제됨</span>
                    ) : (
                      <ActionButton
                        action={disconnectFacebook}
                        values={{ creatorId: c.creatorId }}
                        label="연결 강제 해제"
                        variant="danger"
                        confirm="연결을 해제하고 저장된 토큰을 폐기합니다. 크리에이터가 다시 연결해야 합니다."
                      />
                    )}
                  </div>
                </li>
              ))}
            </ul>
            <div className="hidden md:block">
              <Table className="min-w-[980px]">
                <thead>
                  <tr>
                    <Th>크리에이터</Th>
                    <Th>페이지</Th>
                    <Th>상태</Th>
                    <Th>연동 방식</Th>
                    <Th>송출</Th>
                    <Th>마지막 점검</Th>
                    <Th>마지막 오류</Th>
                    <Th>처리</Th>
                  </tr>
                </thead>
                <tbody>
                  {connections.map((c) => (
                    <tr key={c.id}>
                      <Td>
                        <Link href={`/admin/creators/${c.creator.id}`} className="font-semibold text-brand-700">
                          {c.creator.displayName}
                        </Link>
                        <span className="mt-0.5 block text-[11px] text-ink-400">{c.creator.code}</span>
                      </Td>
                      <Td>
                        {c.pageName ?? '-'}
                        <span className="mt-0.5 block font-mono text-[11px] text-ink-400">{shortId(c.pageId, 10, 4)}</span>
                      </Td>
                      <Td>
                        <Badge tone={connStatusTone[c.status]}>{connStatusText[c.status]}</Badge>
                      </Td>
                      <Td>{c.provider === 'graph' ? '실연동' : '모의'}</Td>
                      <Td>{c.chatEnabled ? '켜짐' : '꺼짐'}</Td>
                      <Td className="whitespace-nowrap tabular-nums">{formatKst(c.lastCheckedAt, false)}</Td>
                      <Td className="max-w-[220px] break-words text-[12px] text-danger-600">{c.lastError ?? '-'}</Td>
                      <Td>
                        {c.status === 'REVOKED' ? (
                          <span className="text-[12px] text-ink-400">해제됨</span>
                        ) : (
                          <ActionButton
                            action={disconnectFacebook}
                            values={{ creatorId: c.creatorId }}
                            label="강제 해제"
                            variant="danger"
                            confirm="연결을 해제하고 저장된 토큰을 폐기합니다. 크리에이터가 다시 연결해야 합니다."
                          />
                        )}
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </div>
          </>
        )}
      </div>

      <div className="mt-5 grid gap-4 lg:grid-cols-2">
        <section>
          <SectionTitle title="진행 중인 페이지 방송" description="최근 감지한 방송 10건입니다." />
          {lives.length === 0 ? (
            <EmptyState title="진행 중인 방송이 없습니다" />
          ) : (
            <ul className="grid gap-2">
              {lives.map((l) => (
                <li key={l.id} className="rounded-2xl border border-ink-100 bg-white px-3.5 py-3 text-[12.5px]">
                  <p className="truncate font-bold text-ink-900">{l.creator.displayName}</p>
                  <p className="mt-0.5 truncate text-ink-500">{l.title || '제목 없음'}</p>
                  <p className="mt-0.5 tabular-nums text-ink-400">시작 {formatKst(l.startedAt, false)} · 조회 {formatKst(l.detectedAt, false)}</p>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section>
          <SectionTitle title="최근 전송 실패" description="최근 30건입니다. 일시적 실패는 3분 뒤부터 최대 3회 자동 재시도합니다." />
          {recentFailures.length === 0 ? (
            <EmptyState title="전송 실패가 없습니다" />
          ) : (
            <ul className="grid gap-2">
              {recentFailures.map((f) => (
                <li key={f.id} className="rounded-2xl border border-ink-100 bg-white px-3.5 py-3 text-[12.5px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-bold text-ink-900">{f.donation.creator.displayName}</span>
                    <span className="shrink-0 tabular-nums text-ink-400">{formatKst(f.createdAt, false)}</span>
                  </div>
                  <p className="mt-0.5 break-all font-mono text-[11px] text-ink-400">{f.donation.transactionNo}</p>
                  <p className="mt-0.5 text-danger-600">
                    {facebookDeliveryReasonLabel(f.errorCode)} · 시도 {f.attempts}회
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}

function ConfigRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-ink-100 py-2 last:border-b-0">
      <dt className="min-w-0 font-semibold text-ink-500">{label}</dt>
      <dd className="shrink-0 font-mono text-ink-900">{value}</dd>
    </div>
  );
}
