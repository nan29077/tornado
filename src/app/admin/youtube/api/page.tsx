import { PageHeader } from '@/components/layout/console-shell';
import { Badge, Card, CardTitle, Notice, SectionTitle, StatTile } from '@/components/ui';
import { ActionForm } from '@/components/admin/action-form';
import { AdminField, AdminInput } from '@/components/admin/controls';
import { SwitchField } from '@/components/admin/switch';
import { env } from '@/lib/env';
import {
  getYouTubeQuotaConfig,
  resolveYouTubeOAuthCredentials,
  resolveYouTubeRuntime,
  youtubeRedirectUri,
} from '@/server/services/youtube-settings';
import {
  clearYouTubeOAuthClientAction,
  saveYouTubeLiveSettingsAction,
  saveYouTubeOAuthClientAction,
} from '@/app/actions/admin/youtube-oauth';
import { YouTubeAdminTabs } from '@/components/admin/youtube-tabs';
import { requireAdminPage } from '@/server/admin-guard';
import { getYouTubeApiSettings, resolveYouTubeApiKey } from '@/server/services/youtube-api';
import { getYouTubeQuotaUsage } from '@/server/services/youtube-quota';
import { clearYouTubeApiKeyAction, saveYouTubeApiKeyAction, testYouTubeApiKeyAction } from '@/app/actions/admin/youtube-api';
import { formatKst } from '@/lib/datetime';
import { formatNumber } from '@/lib/money';

export const dynamic = 'force-dynamic';

/** 최고관리자 > 유튜브 연동 > API 키 관리 (2026-11-18) */
export default async function AdminYouTubeApiPage() {
  const admin = await requireAdminPage('/admin/youtube/api');
  const settings = await getYouTubeApiSettings();
  const [key, quota, runtime, quotaConfig] = await Promise.all([
    resolveYouTubeApiKey(settings),
    getYouTubeQuotaUsage().catch(() => null),
    resolveYouTubeRuntime(),
    getYouTubeQuotaConfig(),
  ]);
  const oauth = runtime.settings;
  const cred = resolveYouTubeOAuthCredentials(oauth);
  const envForced = ['mock', 'google', 'off'].includes(env.youtube.provider);
  const modeText =
    runtime.mode === 'google' ? (runtime.ready ? '실연동' : '실연동 · 키 필요') : runtime.mode === 'mock' ? '모의(테스트)' : '꺼짐';
  const isSuper = admin.adminPermission === 'SUPER_ADMIN';
  const superOnly = isSuper ? undefined : 'API 키 등록·삭제는 최고관리자만 할 수 있습니다.';

  return (
    <>
      <PageHeader
        title="유튜브 연동 관리"
        description="YouTube Data API v3 키를 등록하면 방송국(영상 허브)에 유튜브 영상을 수집해 조회수·채널 정보와 함께 보여 줄 수 있습니다."
      />
      <YouTubeAdminTabs active="api" />

      {/* ───────── 라이브 채팅 송출용 OAuth (토네이도 대표 Google Cloud 프로젝트, 2026-12-01) ───────── */}
      <SectionTitle
        title="라이브 채팅 송출 (OAuth 클라이언트 · 할당량)"
        description="토네이도가 대표로 받은 Google Cloud 프로젝트의 OAuth 클라이언트입니다. 크리에이터는 키를 넣지 않고 [구글 계정으로 채널 연결]만 누릅니다."
      />
      <div className="mb-3 flex flex-wrap items-center gap-2 text-[12.5px]">
        <Badge tone={runtime.mode === 'google' ? (runtime.ready ? 'success' : 'danger') : runtime.mode === 'mock' ? 'warning' : 'neutral'}>
          현재 모드 {modeText}
        </Badge>
        {oauth.clientSecretEnc ? (
          <Badge tone="success">관리자 화면 OAuth · {oauth.clientSecretMasked}</Badge>
        ) : (
          <Badge>화면 OAuth 없음</Badge>
        )}
        {cred.source === 'env' ? <Badge tone="brand">환경변수 OAuth 사용 중 {cred.clientSecretMasked}</Badge> : null}
        <Badge tone="neutral">
          하루 {formatNumber(quotaConfig.dailyQuota)} units · 1건 {formatNumber(quotaConfig.insertQuotaCost)} units
          {quotaConfig.source === 'admin' ? ' (관리자 화면)' : ' (서버 기본값)'}
        </Badge>
      </div>
      <p className="mb-3 text-[12px] leading-relaxed text-ink-400">{runtime.reason}</p>

      <div className="mb-6 grid gap-4 lg:grid-cols-2">
        <Card>
          <CardTitle>OAuth 클라이언트</CardTitle>
          <p className="mt-1 text-[12.5px] leading-relaxed text-ink-500">
            Google Cloud 콘솔 &gt; API 및 서비스 &gt; 사용자 인증 정보에서 만든 &quot;웹 애플리케이션&quot; 유형의 OAuth 2.0 클라이언트입니다.
            보안 비밀번호는 암호화해 저장하며 저장한 뒤에는 원문을 다시 볼 수 없습니다.
          </p>
          <ActionForm
            action={saveYouTubeOAuthClientAction}
            submitLabel={oauth.clientSecretEnc ? '새 클라이언트로 바꾸기' : '클라이언트 저장'}
            className="mt-3"
            disabledReason={superOnly}
          >
            <div className="grid gap-3">
              <AdminField label="클라이언트 ID">
                <AdminInput name="clientId" autoComplete="off" spellCheck={false} placeholder="123456789-xxxx.apps.googleusercontent.com" required maxLength={160} />
              </AdminField>
              <AdminField label="클라이언트 보안 비밀번호">
                <AdminInput name="clientSecret" type="password" autoComplete="off" spellCheck={false} placeholder="GOCSPX-…" required maxLength={80} />
              </AdminField>
            </div>
          </ActionForm>
          {oauth.clientSecretEnc ? (
            <div className="mt-3 border-t border-ink-100 pt-3">
              <ActionForm
                action={clearYouTubeOAuthClientAction}
                submitLabel="화면 OAuth 삭제"
                variant="danger"
                compact
                confirm="관리자 화면에 저장한 OAuth 클라이언트를 삭제할까요? 실연동이 꺼지고 유튜브 채팅 송출이 멈춥니다."
                disabledReason={superOnly}
              />
            </div>
          ) : null}
          <div className="mt-3 rounded-xl bg-ink-50 px-3 py-2.5 text-[12px] leading-relaxed text-ink-700">
            <p className="font-bold text-ink-900">구글 콘솔에 등록할 값</p>
            <p className="mt-1">승인된 리디렉션 URI</p>
            <p className="break-all font-mono text-[12px] text-ink-900">{youtubeRedirectUri()}</p>
            <p className="mt-1">요청 범위(스코프)</p>
            <p className="break-all font-mono text-[12px] text-ink-900">https://www.googleapis.com/auth/youtube.force-ssl</p>
          </div>
        </Card>

        <Card>
          <CardTitle>실연동 · 할당량</CardTitle>
          <p className="mt-1 text-[12.5px] leading-relaxed text-ink-500">
            실연동을 켜면 크리에이터가 실제 구글 로그인으로 채널을 연결합니다. 모의 연동에서 만든 연결은 쓸 수 없으므로 크리에이터가 한 번
            다시 연결해야 합니다. 할당량 증설 승인을 받으면 하루 할당량 숫자만 바꾸면 됩니다.
          </p>
          <ActionForm action={saveYouTubeLiveSettingsAction} submitLabel="설정 저장" className="mt-3" disabledReason={superOnly}>
            <div className="grid gap-3">
              <SwitchField
                label="실연동 사용"
                hint={
                  envForced
                    ? `서버 환경변수 YOUTUBE_PROVIDER=${env.youtube.provider} 로 고정돼 있어 이 스위치와 무관하게 동작합니다. 스위치로 바꾸려면 값을 auto 로 바꾸고 서버를 다시 시작해 주세요.`
                    : 'OAuth 클라이언트를 등록해야 켤 수 있습니다.'
                }
                name="liveEnabled"
                value={oauth.liveEnabled}
                tone="danger"
              />
              <div className="grid gap-3 sm:grid-cols-2">
                <AdminField label="하루 할당량 (units)" hint={`비우면 서버 기본값 ${formatNumber(env.youtube.dailyQuota)}`}>
                  <AdminInput name="dailyQuota" inputMode="numeric" defaultValue={oauth.dailyQuota ?? ''} placeholder={String(env.youtube.dailyQuota)} maxLength={12} />
                </AdminField>
                <AdminField label="채팅 1건 비용 (units)" hint={`비우면 서버 기본값 ${formatNumber(env.youtube.insertQuotaCost)}`}>
                  <AdminInput name="insertQuotaCost" inputMode="numeric" defaultValue={oauth.insertQuotaCost ?? ''} placeholder={String(env.youtube.insertQuotaCost)} maxLength={6} />
                </AdminField>
              </div>
            </div>
          </ActionForm>
          <ol className="mt-3 list-decimal space-y-1 border-t border-ink-100 pt-3 pl-5 text-[12.5px] leading-relaxed text-ink-700">
            <li>Google Cloud 프로젝트에서 YouTube Data API v3 사용 설정</li>
            <li>OAuth 동의 화면 작성 · youtube.force-ssl 범위 추가 · 앱 검증 신청</li>
            <li>OAuth 클라이언트(웹 애플리케이션) 생성 · 왼쪽의 리디렉션 URI 등록</li>
            <li>할당량 증설 신청 (승인되면 하루 할당량 숫자 변경)</li>
            <li>클라이언트 저장 → [실연동 사용] 켜기 → 테스트 채널로 연결·후원 확인</li>
          </ol>
        </Card>
      </div>

      <SectionTitle
        title="영상 수집 (YouTube Data API 키)"
        description="방송국(영상 허브)에 유튜브 영상을 모아 보여 줄 때 쓰는 키입니다. 채팅 송출과 같은 하루 할당량을 함께 씁니다."
      />

      <div className="mb-4 grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <StatTile
          label="사용 중인 키"
          value={key.source === 'admin' ? '관리자 화면' : key.source === 'env' ? '환경변수' : '없음'}
          sub={key.masked ?? '등록 필요'}
          tone={key.source === 'none' ? 'warning' : 'brand'}
        />
        <StatTile
          label="마지막 확인"
          value={settings.lastTestOk == null ? '확인 전' : settings.lastTestOk ? '정상' : '실패'}
          sub={settings.lastTestAt ? formatKst(new Date(settings.lastTestAt), false) : '-'}
          tone={settings.lastTestOk === false ? 'danger' : settings.lastTestOk ? 'success' : 'neutral'}
        />
        <StatTile
          label="오늘 할당량 사용"
          value={quota && !quota.usageUnavailable ? `${formatNumber(quota.used)} / ${formatNumber(quota.total)}` : '확인 불가'}
          sub="채팅 송출·영상 수집 합계"
        />
        <StatTile label="영상 수집" value={settings.enabled ? '켜짐' : '꺼짐'} sub="영상 수집 탭에서 설정" />
      </div>

      {settings.lastTestOk === false && settings.lastTestMessage ? (
        <div className="mb-4">
          <Notice tone="danger" title="마지막 연결 확인에 실패했습니다">
            {settings.lastTestMessage}
          </Notice>
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardTitle>API 키 등록</CardTitle>
          <p className="mt-1 text-[12.5px] leading-relaxed text-ink-500">
            키는 암호화해 저장하며, 저장한 뒤에는 원문을 다시 볼 수 없습니다(앞뒤 4자리만 표시). 새 키를 저장하면 기존 키를 대체하고 바로 연결을 확인합니다.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2 text-[12.5px]">
            <span className="font-semibold text-ink-500">현재</span>
            {settings.keyEnc ? <Badge tone="success">관리자 화면 키 {settings.keyMasked}</Badge> : <Badge>화면 키 없음</Badge>}
            {key.source === 'env' ? <Badge tone="brand">환경변수 키 사용 중 {key.masked}</Badge> : null}
          </div>
          <ActionForm action={saveYouTubeApiKeyAction} submitLabel={settings.keyEnc ? '새 키로 바꾸기' : '키 저장하고 확인'} className="mt-3" disabledReason={superOnly}>
            <AdminField label="YouTube Data API v3 키">
              <AdminInput name="apiKey" type="password" autoComplete="off" spellCheck={false} placeholder="AIza…" required maxLength={80} />
            </AdminField>
          </ActionForm>
          <div className="mt-3 flex flex-wrap gap-2 border-t border-ink-100 pt-3">
            <ActionForm action={testYouTubeApiKeyAction} submitLabel="연결 확인 (1 unit)" variant="secondary" compact />
            {settings.keyEnc ? (
              <ActionForm
                action={clearYouTubeApiKeyAction}
                submitLabel="화면 키 삭제"
                variant="danger"
                compact
                confirm="관리자 화면에 저장한 API 키를 삭제할까요? 환경변수 키가 없으면 영상 수집이 멈춥니다."
                disabledReason={superOnly}
              />
            ) : null}
          </div>
          {settings.lastTestMessage && settings.lastTestOk ? <p className="mt-2 text-[12px] text-success-600">{settings.lastTestMessage}</p> : null}
        </Card>

        <Card>
          <CardTitle>키 만드는 방법</CardTitle>
          <ol className="mt-2 list-decimal space-y-1.5 pl-5 text-[13px] leading-relaxed text-ink-700">
            <li>Google Cloud 콘솔에서 프로젝트를 고르고 [API 및 서비스 &gt; 라이브러리]에서 YouTube Data API v3 를 사용 설정합니다.</li>
            <li>[사용자 인증 정보 &gt; 사용자 인증 정보 만들기 &gt; API 키]로 키를 만듭니다.</li>
            <li>키 제한에서 API 제한을 YouTube Data API v3 로 걸어 두면 안전합니다. (서버에서 호출하므로 HTTP 리퍼러 제한은 걸지 않습니다)</li>
            <li>만든 키를 왼쪽에 붙여 넣고 저장합니다.</li>
          </ol>
          <div className="mt-3">
            <Notice tone="neutral" title="할당량">
              무료 할당량은 하루 10,000 units(태평양 시간 자정 초기화)이며 라이브 채팅 송출과 함께 씁니다. 영상 수집은 채널 1개당 약 2 units 이고,
              하루 사용량이 70%를 넘으면 자동 수집을 멈춰 후원 채팅 송출 몫을 남깁니다.
            </Notice>
          </div>
        </Card>
      </div>
    </>
  );
}
