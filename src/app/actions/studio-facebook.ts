'use server';

/**
 * 크리에이터 스튜디오 — SNS 채널 연결 > 페이스북 (2026-12-01)
 * 모든 액션은 requireCreator() 로 본인 확인 후 **본인 연결만** 다룬다. 토큰은 어떤 경로로도 반환하지 않는다.
 */
import { revalidatePath } from 'next/cache';
import { prisma } from '@/server/db';
import { logger } from '@/lib/logger';
import { decrypt } from '@/lib/crypto';
import { requireCreator } from '@/server/auth';
import type { StudioActionState } from '@/app/actions/studio';
import { resolveFacebookRuntime } from '@/server/services/facebook-settings';
import {
  completePendingFacebookPick,
  invalidateFacebookLiveCache,
  resolveActiveFacebookLive,
  revokeFacebookConnection,
  upsertFacebookLiveRow,
} from '@/server/services/facebook-connection';
import { sendFacebookTestComment } from '@/server/services/facebook-dispatch';

const PAGE = '/studio/youtube/facebook';

async function withCreator(fn: (creatorId: string) => Promise<StudioActionState>): Promise<StudioActionState> {
  let creatorId: string;
  try {
    creatorId = (await requireCreator()).creatorId;
  } catch (e) {
    return { ok: false, message: (e as Error).message || '크리에이터 권한이 필요합니다.' };
  }
  try {
    return await fn(creatorId);
  } catch (e) {
    const message = (e as Error)?.message ?? '';
    // 내부 오류 원문(Prisma·복호화 등)은 화면에 내보내지 않는다.
    if (!message || !/[가-힣]/.test(message) || /prisma|invocation|decrypt/i.test(message)) {
      logger.error('스튜디오 페이스북 액션 처리 오류', { message });
      return { ok: false, message: '처리 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' };
    }
    return { ok: false, message };
  }
}

function text(fd: FormData, key: string): string {
  const v = fd.get(key);
  return typeof v === 'string' ? v.trim() : '';
}

/** 관리하는 페이지가 여러 개일 때 연결할 페이지를 고른다. */
export async function selectFacebookPageAction(_prev: StudioActionState, fd: FormData): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const res = await completePendingFacebookPick(creatorId, text(fd, 'pick'), text(fd, 'pageId'));
    revalidatePath(PAGE);
    revalidatePath('/studio');
    if (!res.ok) {
      return {
        ok: false,
        message:
          res.reason === 'EXPIRED'
            ? '페이지 선택 시간이 지났습니다. [페이스북 페이지 연결]을 다시 눌러 주세요.'
            : '선택한 페이지를 찾을 수 없습니다. 다시 시도해 주세요.',
      };
    }
    return { ok: true, message: `${res.pageName} 페이지를 연결했습니다.` };
  });
}

export async function disconnectFacebookAction(): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const conn = await prisma.facebookConnection.findUnique({ where: { creatorId } });
    if (!conn) return { ok: false, message: '연결된 페이스북 페이지가 없습니다.' };
    const fb = await resolveFacebookRuntime();
    const { providerRevoked } = await revokeFacebookConnection({
      connectionId: conn.id,
      creatorId,
      userTokenEnc: conn.userTokenEnc,
      // 다른 방식(모의 ↔ 실연동)으로 만든 연결의 토큰은 지금 어댑터로 회수할 수 없다. 우리 쪽 토큰만 폐기한다.
      adapter: conn.provider === fb.mode ? fb.adapter : null,
      reason: '크리에이터 연결 해제',
    });
    revalidatePath(PAGE);
    revalidatePath('/studio');
    return {
      ok: true,
      message: providerRevoked
        ? '페이스북 페이지 연결을 해제했습니다. 페이스북 쪽 앱 권한도 회수했고 저장된 토큰은 폐기했습니다.'
        : '페이스북 페이지 연결을 해제하고 저장된 토큰을 폐기했습니다. 페이스북의 앱 권한은 페이스북 설정 > 비즈니스 통합에서 직접 해제할 수 있습니다.',
    };
  });
}

/** 후원 메시지 송출 스위치. 연결은 유지하고 댓글 등록만 켜고 끈다. */
export async function setFacebookChatEnabledAction(_prev: StudioActionState, fd: FormData): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const conn = await prisma.facebookConnection.findUnique({ where: { creatorId }, select: { id: true } });
    if (!conn) return { ok: false, message: '연결된 페이스북 페이지가 없습니다.' };
    const enabled = text(fd, 'enabled') === 'on';
    await prisma.facebookConnection.update({ where: { id: conn.id }, data: { chatEnabled: enabled } });
    revalidatePath(PAGE);
    return {
      ok: true,
      message: enabled
        ? '페이스북 후원 메시지 송출을 켰습니다.'
        : '페이스북 후원 메시지 송출을 껐습니다. 후원·오버레이는 그대로 동작합니다.',
    };
  });
}

export async function refreshFacebookLiveAction(): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const conn = await prisma.facebookConnection.findUnique({ where: { creatorId } });
    if (!conn || !conn.pageTokenEnc) return { ok: false, message: '페이스북 페이지가 연결되어 있지 않습니다.' };
    if (conn.status !== 'CONNECTED') return { ok: false, message: '페이스북 연결 권한이 만료되었습니다. 페이지를 다시 연결해 주세요.' };

    const fb = await resolveFacebookRuntime();
    if (fb.mode === 'off' || !fb.adapter) return { ok: false, message: '페이스북 연동이 아직 준비되지 않았습니다.' };
    if (conn.provider !== fb.mode) return { ok: false, message: '연동 방식이 바뀌었습니다. 페이지를 다시 연결해 주세요.' };

    // 사용자가 직접 누른 조회다. 캐시를 비우고 실제로 다시 확인한다.
    await invalidateFacebookLiveCache(creatorId);
    const live = await resolveActiveFacebookLive(conn, decrypt(conn.pageTokenEnc), fb.adapter);
    revalidatePath(PAGE);
    if (!live.ok) {
      if (live.reason === 'NO_ACTIVE_LIVE') return { ok: true, message: '현재 진행 중인 페이지 라이브 방송이 없습니다.' };
      if (live.reason === 'TOKEN_REVOKED') return { ok: false, message: '페이스북 연결 권한이 만료되었습니다. 페이지를 다시 연결해 주세요.' };
      if (live.reason === 'PERMISSION_DENIED') {
        return { ok: false, message: '페이지 권한이 부족합니다. 페이지를 다시 연결하면서 모든 권한을 허용해 주세요.' };
      }
      return { ok: false, message: '라이브 방송 조회에 실패했습니다. 잠시 후 다시 시도해 주세요.' };
    }
    await prisma.facebookConnection.update({ where: { id: conn.id }, data: { lastCheckedAt: new Date(), lastError: null } });
    await upsertFacebookLiveRow(creatorId, live.live);
    return { ok: true, message: `라이브 방송을 확인했습니다.${live.live.title ? ` (${live.live.title})` : ''}` };
  });
}

export async function sendFacebookTestAction(): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const res = await sendFacebookTestComment(creatorId);
    revalidatePath(PAGE);
    return res;
  });
}
