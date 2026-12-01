/**
 * 페이스북 전송 결과 사유 문구 (2026-12-01).
 * Graph API 원문이나 내부 코드를 화면에 그대로 보여 주지 않는다(유튜브 사유 문구와 같은 규칙).
 */
const FACEBOOK_REASON_TEXT: Record<string, string> = {
  OFF: '페이스북 연동이 꺼져 있음',
  SENDING_DISABLED: '관리자가 전체 송출을 꺼 둠',
  NO_CONNECTION: '페이지 미연결',
  CHAT_OFF: '크리에이터가 송출을 꺼 둠',
  TOKEN_REVOKED: '연결 만료 — 페이지 재연결 필요',
  RECONNECT_REQUIRED: '연동 방식이 바뀜 — 페이지 재연결 필요',
  NO_ACTIVE_LIVE: '방송 중이 아님',
  LIVE_CHANGED: '그 사이 방송이 바뀌어 전송하지 않음',
  LIVE_LOOKUP_FAILED: '페이스북 조회 실패 — 잠시 후 자동 재시도',
  RATE_LIMITED: '전송 한도 초과',
  SEND_FAILED: '댓글 등록 실패 — 잠시 후 자동 재시도',
  DISPATCH_ERROR: '전송 처리 오류 — 잠시 후 자동 재시도',
  PERMISSION_DENIED: '페이지 권한 부족 — 페이지 재연결 필요',
  NOT_FOUND: '후원 정보를 찾을 수 없음',
};

export function facebookDeliveryReasonLabel(code: string | null | undefined): string {
  if (!code) return '-';
  return FACEBOOK_REASON_TEXT[code] ?? '전송 실패 — 관리자 확인 필요';
}

export type FacebookModeLabel = { text: string; tone: 'success' | 'warning' | 'neutral' | 'danger' };

export function facebookModeLabel(mode: 'off' | 'mock' | 'graph', ready: boolean): FacebookModeLabel {
  if (mode === 'off') return { text: '꺼짐', tone: 'neutral' };
  if (mode === 'mock') return { text: '모의(테스트)', tone: 'warning' };
  return ready ? { text: '실연동', tone: 'success' } : { text: '실연동 · 키 필요', tone: 'danger' };
}
