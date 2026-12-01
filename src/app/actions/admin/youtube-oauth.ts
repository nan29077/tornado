'use server';

/**
 * 최고관리자 — 방송 플랫폼 연동 > 유튜브 > API 키 관리: OAuth 클라이언트 · 실연동 · 할당량 (2026-12-01)
 * 권한: OAuth 클라이언트 등록·삭제·실연동 전환·할당량 변경 = 최고관리자(SUPER_ADMIN)만
 * 시크릿 원문은 감사로그·화면·응답 어디에도 남기지 않는다(앞뒤 4자리 마스킹만).
 */
import { revalidatePath } from 'next/cache';
import { writeAudit } from '@/server/auth';
import { run, text, type AdminActionState } from './shared';
import {
  YT_OAUTH_SETTING_KEY,
  clearYouTubeOAuthClient,
  getYouTubeOAuthSettings,
  isPlausibleGoogleClientId,
  isPlausibleGoogleClientSecret,
  resolveYouTubeOAuthCredentials,
  resolveYouTubeRuntime,
  saveYouTubeOAuthClient,
  updateYouTubeOAuthSettings,
} from '@/server/services/youtube-settings';

function assertSuperAdmin(admin: { adminPermission?: string | null }, what: string) {
  if (admin.adminPermission !== 'SUPER_ADMIN') throw new Error(`${what}은(는) 최고관리자만 할 수 있습니다.`);
}

function refresh() {
  revalidatePath('/admin/youtube');
  revalidatePath('/admin/youtube/api');
  revalidatePath('/studio/youtube');
  revalidatePath('/studio');
}

export async function saveYouTubeOAuthClientAction(_p: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    assertSuperAdmin(admin, 'OAuth 클라이언트 등록');
    const clientId = text(fd, 'clientId').replace(/\s+/g, '');
    const clientSecret = text(fd, 'clientSecret').replace(/\s+/g, '');
    if (!isPlausibleGoogleClientId(clientId)) {
      throw new Error('클라이언트 ID 형식이 아닙니다. Google Cloud 콘솔 > 사용자 인증 정보 > OAuth 2.0 클라이언트 ID(…apps.googleusercontent.com)를 붙여 넣어 주세요.');
    }
    if (!isPlausibleGoogleClientSecret(clientSecret)) {
      throw new Error('클라이언트 보안 비밀번호 형식이 아닙니다. 같은 화면의 클라이언트 보안 비밀번호(보통 GOCSPX- 로 시작)를 붙여 넣어 주세요.');
    }
    const before = await getYouTubeOAuthSettings();
    const next = await saveYouTubeOAuthClient({ clientId, clientSecret }, admin.id);
    await writeAudit({
      adminUserId: admin.id,
      action: 'YOUTUBE_OAUTH_CLIENT_SAVE',
      targetType: 'SystemSetting',
      targetId: YT_OAUTH_SETTING_KEY,
      before: { clientId: before.clientId, secret: before.clientSecretMasked, liveEnabled: before.liveEnabled },
      after: { clientId: next.clientId, secret: next.clientSecretMasked, liveEnabled: next.liveEnabled },
    });
    refresh();
    return 'OAuth 클라이언트를 저장했습니다. 실연동을 시작하려면 [실연동 사용]을 켜 주세요. (구글 쪽 확인은 크리에이터가 처음 연결할 때 이루어집니다)';
  });
}

export async function clearYouTubeOAuthClientAction(): Promise<AdminActionState> {
  return run(async (admin) => {
    assertSuperAdmin(admin, 'OAuth 클라이언트 삭제');
    const before = await getYouTubeOAuthSettings();
    if (!before.clientSecretEnc) throw new Error('관리자 화면에 등록된 OAuth 클라이언트가 없습니다.');
    await clearYouTubeOAuthClient(admin.id);
    await writeAudit({
      adminUserId: admin.id,
      action: 'YOUTUBE_OAUTH_CLIENT_CLEAR',
      targetType: 'SystemSetting',
      targetId: YT_OAUTH_SETTING_KEY,
      before: { clientId: before.clientId, secret: before.clientSecretMasked, liveEnabled: before.liveEnabled },
      after: { clientId: null, secret: null, liveEnabled: false },
    });
    refresh();
    return 'OAuth 클라이언트를 삭제했습니다. 실연동은 꺼졌습니다.';
  });
}

/** 실연동 사용 스위치 · 하루 할당량 · 채팅 1건 비용 */
export async function saveYouTubeLiveSettingsAction(_p: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    assertSuperAdmin(admin, '유튜브 실연동·할당량 설정');
    const before = await getYouTubeOAuthSettings();
    const liveEnabled = text(fd, 'liveEnabled') === 'on';

    const parse = (key: string, label: string, max: number): number | null => {
      const raw = text(fd, key).replace(/[,\s]/g, '');
      if (!raw) return null; // 비우면 환경변수 값
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`${label}은(는) 1~${max.toLocaleString()} 사이 정수로 입력해 주세요. 비우면 서버 기본값을 씁니다.`);
      return n;
    };
    const dailyQuota = parse('dailyQuota', '하루 할당량', 100_000_000);
    const insertQuotaCost = parse('insertQuotaCost', '채팅 1건 비용', 10_000);

    if (liveEnabled && !before.liveEnabled) {
      const cred = resolveYouTubeOAuthCredentials(before);
      if (!cred.clientId || !cred.clientSecret) throw new Error('OAuth 클라이언트 ID·보안 비밀번호를 먼저 등록해 주세요.');
    }

    const next = await updateYouTubeOAuthSettings({ liveEnabled, dailyQuota, insertQuotaCost }, admin.id);
    await writeAudit({
      adminUserId: admin.id,
      action: 'YOUTUBE_LIVE_SETTINGS',
      targetType: 'SystemSetting',
      targetId: YT_OAUTH_SETTING_KEY,
      before: { liveEnabled: before.liveEnabled, dailyQuota: before.dailyQuota, insertQuotaCost: before.insertQuotaCost },
      after: { liveEnabled: next.liveEnabled, dailyQuota: next.dailyQuota, insertQuotaCost: next.insertQuotaCost },
    });
    refresh();
    const rt = await resolveYouTubeRuntime();
    const modeText = rt.mode === 'google' ? '실연동' : rt.mode === 'mock' ? '모의(테스트)' : '꺼짐';
    return `저장했습니다. 현재 모드: ${modeText}`;
  });
}
