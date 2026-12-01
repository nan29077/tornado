'use server';

/**
 * 최고관리자 — 방송 플랫폼 연동 > 페이스북 (2026-12-01)
 * 권한: 앱 키 등록·삭제·실연동 전환 = 최고관리자(SUPER_ADMIN)만 / 송출 스위치·연결 해제·키 확인 = 운영(OPERATION) 이상
 * 앱 시크릿·토큰 원문은 감사로그·화면·응답 어디에도 남기지 않는다(앞뒤 4자리 마스킹만).
 */
import { revalidatePath } from 'next/cache';
import { prisma } from '@/server/db';
import { writeAudit } from '@/server/auth';
import { notifyUser } from '@/server/services/notifications';
import { assertOperationAdmin, requiredId, run, text, type AdminActionState } from './shared';
import {
  FB_SETTING_KEY,
  clearFacebookAppKeys,
  getFacebookSettings,
  isPlausibleFacebookAppId,
  isPlausibleFacebookAppSecret,
  resolveFacebookCredentials,
  resolveFacebookRuntime,
  saveFacebookAppKeys,
  testFacebookAppKeys,
  updateFacebookSettings,
} from '@/server/services/facebook-settings';
import { revokeFacebookConnection } from '@/server/services/facebook-connection';

function assertSuperAdmin(admin: { adminPermission?: string | null }, what: string) {
  if (admin.adminPermission !== 'SUPER_ADMIN') throw new Error(`${what}은(는) 최고관리자만 할 수 있습니다.`);
}

function refresh() {
  revalidatePath('/admin/youtube/facebook');
  revalidatePath('/studio/youtube/facebook');
}

export async function saveFacebookAppKeysAction(_p: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    assertSuperAdmin(admin, '페이스북 앱 키 등록');
    const appId = text(fd, 'appId').replace(/\s+/g, '');
    const appSecret = text(fd, 'appSecret').replace(/\s+/g, '');
    if (!isPlausibleFacebookAppId(appId)) throw new Error('앱 ID 형식이 아닙니다. Meta 개발자 센터 > 앱 설정 > 기본 설정의 앱 ID(숫자)를 붙여 넣어 주세요.');
    if (!isPlausibleFacebookAppSecret(appSecret)) throw new Error('앱 시크릿 형식이 아닙니다. Meta 개발자 센터 > 앱 설정 > 기본 설정의 앱 시크릿 코드를 붙여 넣어 주세요.');
    const before = await getFacebookSettings();
    const next = await saveFacebookAppKeys({ appId, appSecret }, admin.id);
    await writeAudit({
      adminUserId: admin.id,
      action: 'FACEBOOK_APP_KEY_SAVE',
      targetType: 'SystemSetting',
      targetId: FB_SETTING_KEY,
      before: { appId: before.appId, secret: before.appSecretMasked, liveEnabled: before.liveEnabled },
      after: { appId: next.appId, secret: next.appSecretMasked, liveEnabled: next.liveEnabled },
    });
    const test = await testFacebookAppKeys(admin.id);
    refresh();
    return test.ok
      ? `앱 키를 저장했고 확인했습니다. 실연동을 시작하려면 아래 [실연동 사용] 스위치를 켜 주세요.`
      : `앱 키는 저장했지만 확인에 실패했습니다: ${test.message}`;
  });
}

export async function clearFacebookAppKeysAction(): Promise<AdminActionState> {
  return run(async (admin) => {
    assertSuperAdmin(admin, '페이스북 앱 키 삭제');
    const before = await getFacebookSettings();
    if (!before.appSecretEnc) throw new Error('관리자 화면에 등록된 앱 키가 없습니다.');
    await clearFacebookAppKeys(admin.id);
    await writeAudit({
      adminUserId: admin.id,
      action: 'FACEBOOK_APP_KEY_CLEAR',
      targetType: 'SystemSetting',
      targetId: FB_SETTING_KEY,
      before: { appId: before.appId, secret: before.appSecretMasked, liveEnabled: before.liveEnabled },
      after: { appId: null, secret: null, liveEnabled: false },
    });
    refresh();
    return '앱 키를 삭제했습니다. 실연동은 꺼졌습니다.';
  });
}

export async function testFacebookAppKeysAction(): Promise<AdminActionState> {
  return run(async (admin) => {
    assertOperationAdmin(admin, '페이스북 앱 키 확인');
    const r = await testFacebookAppKeys(admin.id);
    refresh();
    if (!r.ok) throw new Error(r.message);
    return r.message;
  });
}

/** 실연동 사용 · 전체 송출 스위치 저장 */
export async function saveFacebookSwitchesAction(_p: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    assertOperationAdmin(admin, '페이스북 연동 설정');
    const before = await getFacebookSettings();
    const liveEnabled = text(fd, 'liveEnabled') === 'on';
    const sendingEnabled = text(fd, 'sendingEnabled') === 'on';

    if (liveEnabled !== before.liveEnabled) {
      // 모의 ↔ 실연동 전환은 모든 크리에이터의 연결에 영향을 준다(다시 연결해야 한다).
      assertSuperAdmin(admin, '실연동 전환');
      if (liveEnabled) {
        const cred = resolveFacebookCredentials(before);
        if (!cred.appId || !cred.appSecret) throw new Error('앱 ID·앱 시크릿을 먼저 등록해 주세요.');
        if (before.lastTestOk !== true) throw new Error('앱 키 확인이 끝나지 않았습니다. [앱 키 확인]을 먼저 눌러 정상인지 확인해 주세요.');
      }
    }

    const next = await updateFacebookSettings({ liveEnabled, sendingEnabled }, admin.id);
    await writeAudit({
      adminUserId: admin.id,
      action: 'FACEBOOK_SWITCHES',
      targetType: 'SystemSetting',
      targetId: FB_SETTING_KEY,
      before: { liveEnabled: before.liveEnabled, sendingEnabled: before.sendingEnabled },
      after: { liveEnabled: next.liveEnabled, sendingEnabled: next.sendingEnabled },
    });
    refresh();
    const runtime = await resolveFacebookRuntime();
    const modeText = runtime.mode === 'graph' ? '실연동' : runtime.mode === 'mock' ? '모의(테스트)' : '꺼짐';
    return `저장했습니다. 현재 모드: ${modeText} · 전체 송출: ${next.sendingEnabled ? '켜짐' : '꺼짐'}`;
  });
}

export async function disconnectFacebook(_prev: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    assertOperationAdmin(admin, '페이스북 연결 강제 해제');
    const creatorId = requiredId(fd, 'creatorId', '크리에이터');
    const before = await prisma.facebookConnection.findUnique({
      where: { creatorId },
      select: { id: true, status: true, provider: true, pageName: true, userTokenEnc: true, creator: { select: { userId: true } } },
    });
    if (!before) throw new Error('연결된 페이스북 페이지가 없습니다.');
    if (before.status === 'REVOKED') throw new Error('이미 해제된 연결입니다.');

    const fb = await resolveFacebookRuntime();
    const { providerRevoked } = await revokeFacebookConnection({
      connectionId: before.id,
      creatorId,
      userTokenEnc: before.userTokenEnc,
      adapter: before.provider === fb.mode ? fb.adapter : null,
      reason: '관리자에 의해 연결이 강제 해제되었습니다.',
    });
    await writeAudit({
      adminUserId: admin.id,
      action: 'FACEBOOK_DISCONNECT',
      targetType: 'FacebookConnection',
      targetId: before.id,
      before: { status: before.status, pageName: before.pageName },
      after: { status: 'REVOKED', tokensPurged: true, providerRevoked },
    });
    // 알리지 않으면 다음 방송에서 댓글이 안 올라오고 나서야 끊긴 사실을 안다.
    await notifyUser({
      userId: before.creator.userId,
      title: '페이스북 페이지 연결이 해제되었습니다',
      body: `관리자가 ${before.pageName ?? '연결된 페이지'} 의 연결을 해제했습니다. 다시 연결하기 전까지 후원 메시지가 페이스북 라이브 방송으로 전송되지 않습니다.`,
      linkUrl: '/studio/youtube/facebook',
    }).catch(() => undefined);

    refresh();
    return providerRevoked
      ? '페이스북 연결을 해제하고 앱 권한 회수와 토큰 폐기를 완료했습니다.'
      : '페이스북 연결을 해제하고 저장된 토큰을 폐기했습니다.';
  });
}
