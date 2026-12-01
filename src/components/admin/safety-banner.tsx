import { ShieldCheck, ShieldAlert, TriangleAlert, Info } from '@/components/brand/icons';
import { Badge, Card, CardTitle, Notice } from '@/components/ui';
import { env, assertProductionSafety, bootWarnings } from '@/lib/env';
import { resolveYouTubeRuntime } from '@/server/services/youtube-settings';

/**
 * 운영 안전 배너.
 * 실제 계약이 없는 외부 연동은 mock 어댑터로 동작하며, 그 사실을 화면에 항상 명시한다.
 */

const providerRows: Array<{ key: string; label: string }> = [
  { key: 'payment', label: '결제(PG)' },
  { key: 'mo', label: 'MO 수신' },
  { key: 'mt', label: 'MT 발송' },
  { key: 'youtube', label: '유튜브' },
  { key: 'tts', label: 'TTS' },
];

export async function SafetyBanner() {
  // 유튜브는 관리자 화면 설정(OAuth 클라이언트·실연동 스위치)까지 봐야 실제 모드를 알 수 있다 (2026-12-01).
  const youtubeMode = await resolveYouTubeRuntime()
    .then((r) => r.mode)
    .catch(() => env.youtube.provider);
  const providers: Record<string, string> = {
    payment: env.payment.provider,
    mo: env.mo.provider,
    mt: env.mt.provider,
    youtube: youtubeMode,
    tts: env.tts.provider,
  };
  const warnings = assertProductionSafety();
  /**
   * 기동을 막지는 않지만 특정 기능이 조용히 멈추는 설정(EMMA 장문 미지원, 헥토 PIN mock 등).
   * 예전에는 부팅 콘솔에만 찍혀서 배포 뒤에는 아무도 볼 수 없었다.
   */
  const notices = bootWarnings();
  const mockCount = providerRows.filter((r) => providers[r.key] === 'mock').length;

  return (
    <Card className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="grid h-8 w-8 place-items-center rounded-lg bg-ink-50 text-brand-700">
            {warnings.length > 0 ? (
              <ShieldAlert size={18} strokeWidth={1.7} />
            ) : (
              <ShieldCheck size={18} strokeWidth={1.7} />
            )}
          </span>
          <CardTitle>운영 안전 상태</CardTitle>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone="neutral">환경 {env.appEnv}</Badge>
          <Badge tone={env.safety.safeMode ? 'success' : 'danger'}>
            SAFE_MODE {env.safety.safeMode ? '켜짐' : '꺼짐'}
          </Badge>
          <Badge tone={env.safety.allowDirectTrigger ? 'warning' : 'neutral'}>
            즉시형 결제 {env.safety.allowDirectTrigger ? '허용' : '차단'}
          </Badge>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-5">
        {providerRows.map((r) => {
          const mode = providers[r.key];
          const isMock = mode === 'mock';
          return (
            <div key={r.key} className="rounded-lg border border-ink-100 px-2.5 py-2">
              <p className="text-[11px] text-ink-400">{r.label}</p>
              <p className={`mt-0.5 text-[12px] font-bold ${isMock ? 'text-warning-600' : 'text-success-600'}`}>
                {isMock ? 'mock' : mode}
              </p>
            </div>
          );
        })}
      </div>

      {mockCount > 0 ? (
        <Notice tone="warning" title={`외부 연동 ${mockCount}개가 mock 어댑터로 동작 중입니다`}>
          mock 어댑터는 실제 결제·문자 발송·방송 전송을 수행하지 않습니다. 화면에 표시되는 성공 결과는 모의 처리
          결과이며, 실계약 체결 후 어댑터를 교체해야 실제 처리로 전환됩니다.
        </Notice>
      ) : null}

      {env.safety.safeMode ? (
        <Notice tone="brand" title="SAFE_MODE 가 켜져 있습니다">
          실제 결제 승인과 실제 MT 문자 발송이 차단되고 mock 으로 대체됩니다. 운영 전환 시 SAFE_MODE=false 로 변경해야
          합니다.
        </Notice>
      ) : null}

      {!env.safety.allowDirectTrigger ? (
        <Notice tone="neutral" title="즉시형(DIRECT_TRIGGER) 결제 비활성">
          {/*
            원인을 단정하지 않는다. 이 배너가 보는 값은 환경 설정(ALLOW_DIRECT_TRIGGER) 하나뿐이고
            서면승인 등록 여부는 확인하지 않는다. 예전 문구는 "서면승인이 등록되지 않아"라고 단정해
            승인이 이미 있는 상황에서도 운영자를 엉뚱한 곳으로 보냈다.
          */}
          환경 설정(ALLOW_DIRECT_TRIGGER)이 꺼져 있어 즉시형 결제를 사용할 수 없습니다. 즉시형은 금융사 서면승인
          등록과 이 설정이 <strong>둘 다</strong> 갖춰져야 열립니다. 지금은 모든 후원이 확인형(문자 링크 확인 후
          결제)으로만 처리됩니다.
        </Notice>
      ) : null}

      {warnings.length > 0 ? (
        <Notice tone="danger" title="운영 배포 전 반드시 해결해야 하는 항목">
          <ul className="mt-1 space-y-1">
            {warnings.map((w) => (
              <li key={w} className="flex items-start gap-1.5">
                <TriangleAlert size={14} strokeWidth={1.7} className="mt-0.5 shrink-0" />
                <span>{w}</span>
              </li>
            ))}
          </ul>
        </Notice>
      ) : null}

      {notices.length > 0 ? (
        <Notice tone="warning" title="확인이 필요한 설정 (기동은 되지만 일부 기능이 멈출 수 있습니다)">
          <ul className="mt-1 space-y-1">
            {notices.map((w) => (
              <li key={w} className="flex items-start gap-1.5">
                <Info size={14} strokeWidth={1.7} className="mt-0.5 shrink-0" />
                <span>{w}</span>
              </li>
            ))}
          </ul>
        </Notice>
      ) : null}
    </Card>
  );
}
