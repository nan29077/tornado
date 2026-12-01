import { prisma } from '@/server/db';
import { newId } from '@/lib/id';
import { logger } from '@/lib/logger';
import { decrypt } from '@/lib/crypto';
import { broadcastDonorName } from '@/lib/donor-name';
import { formatChatMessage } from '@/server/adapters/youtube';
import { FACEBOOK_COMMENT_MAX_LENGTH } from '@/server/adapters/facebook';
import { resolveFacebookRuntime } from './facebook-settings';
import {
  invalidateFacebookLiveCache,
  isFacebookPermissionError,
  isFacebookTokenInvalid,
  markFacebookConnectionRevoked,
  releaseFacebookSend,
  reserveFacebookSend,
  resolveActiveFacebookLive,
  upsertFacebookLiveRow,
} from './facebook-connection';

/**
 * 결제 성공 건의 페이스북 페이지 라이브 댓글 전송 (2026-12-01).
 *
 * 원칙 (유튜브 전송과 같다)
 *  - 결제 성공 이후에만 호출된다. 전송 실패가 결제·정산 결과를 바꾸지 않는다.
 *  - 유튜브·오버레이와 서로 독립이다. 한쪽이 실패해도 나머지는 그대로 나간다.
 *  - `ok` 는 후원 상태 확정에 쓰인다. "방송 중이 아님"·"미연결" 같은 정상적인 건너뜀은 ok:true,
 *    조회 실패·등록 실패 같은 진짜 오류만 ok:false 다.
 *  - 페이지를 연결한 적이 없는 크리에이터의 후원에는 **아무 기록도 만들지 않는다**
 *    (대부분의 후원이 여기에 해당하므로 기존 후원 처리에 부담을 주지 않는다).
 */

export interface FacebookSendResult {
  ok: boolean;
  reason?: string;
  /** 전송을 시도할 연결 자체가 없어 아무 것도 하지 않았다 */
  untouched?: boolean;
}

/** 다시 시도할 가치가 있는 실패인가. 권한·설정 문제는 사람이 고쳐야 한다. */
export function isRetryableFacebookFailure(code: string | null | undefined): boolean {
  const c = String(code ?? '').toUpperCase();
  if (!c) return true;
  if (['PERMISSION_DENIED', 'TOKEN_REVOKED', 'RECONNECT_REQUIRED', 'NOT_FOUND', 'TOKEN_DECRYPT_FAILED'].includes(c)) return false;
  if (isFacebookTokenInvalid(c) || isFacebookPermissionError(c)) return false;
  // 100 = 잘못된 파라미터(대상 영상이 사라짐 등). 다시 보내도 같은 결과다.
  if (c === '100') return false;
  return true;
}

export async function sendFacebook(
  donationId: string,
  /** 재시도에서만 넘긴다. 처음 겨냥했던 방송의 행 id. 그 사이 방송이 바뀌었으면 올리지 않는다. */
  expectedLiveRowId?: string | null,
): Promise<FacebookSendResult> {
  const donation = await prisma.donation.findUnique({
    where: { id: donationId },
    select: {
      id: true,
      creatorId: true,
      amount: true,
      message: true,
      displayName: true,
      anonymous: true,
      creator: { select: { facebookConnection: true } },
    },
  });
  if (!donation) return { ok: false, reason: 'NOT_FOUND', untouched: true };

  const conn = donation.creator.facebookConnection;
  // 연결한 적이 없거나 해제해 토큰을 지운 상태. 기록을 만들지 않고 조용히 지나간다.
  if (!conn || !conn.pageTokenEnc) return { ok: true, reason: 'NO_CONNECTION', untouched: true };

  const delivery = await prisma.facebookCommentDelivery.upsert({
    where: { donationId },
    create: { id: newId(), donationId, status: 'PENDING' },
    update: { status: 'PENDING', errorCode: null, errorMessage: null },
  });

  const skip = async (reason: string): Promise<FacebookSendResult> => {
    await prisma.facebookCommentDelivery.update({ where: { id: delivery.id }, data: { status: 'SKIPPED', errorCode: reason } });
    return { ok: true, reason };
  };
  const failure = async (reason: string, message?: string, liveVideoRowId?: string): Promise<FacebookSendResult> => {
    await prisma.facebookCommentDelivery.update({
      where: { id: delivery.id },
      data: {
        status: 'FAILED',
        errorCode: reason,
        errorMessage: message ? message.slice(0, 300) : null,
        attempts: { increment: 1 },
        ...(liveVideoRowId ? { liveVideoRowId } : {}),
      },
    });
    return { ok: false, reason };
  };

  const runtime = await resolveFacebookRuntime();
  if (runtime.mode === 'off' || !runtime.adapter) return skip('OFF');
  if (!runtime.sendingEnabled) return skip('SENDING_DISABLED');
  if (!conn.chatEnabled) return skip('CHAT_OFF');
  if (conn.status !== 'CONNECTED') return skip('TOKEN_REVOKED');
  // 모의 연결의 가짜 토큰을 실연동에 쓰지 않는다(반대도 마찬가지). 페이지를 다시 연결해야 한다.
  if (conn.provider !== runtime.mode) return skip('RECONNECT_REQUIRED');

  let pageToken: string;
  try {
    pageToken = decrypt(conn.pageTokenEnc);
  } catch {
    return failure('TOKEN_DECRYPT_FAILED', '저장된 페이지 토큰을 읽지 못했습니다.');
  }

  const adapter = runtime.adapter;
  const live = await resolveActiveFacebookLive(conn, pageToken, adapter);
  if (!live.ok) {
    if (live.reason === 'NO_ACTIVE_LIVE') return skip('NO_ACTIVE_LIVE');
    if (live.reason === 'TOKEN_REVOKED') return skip('TOKEN_REVOKED');
    if (live.reason === 'PERMISSION_DENIED') return failure('PERMISSION_DENIED', live.message);
    return failure('LIVE_LOOKUP_FAILED', live.message);
  }

  const liveRow = await upsertFacebookLiveRow(donation.creatorId, live.live);
  if (expectedLiveRowId && liveRow.id !== expectedLiveRowId) {
    logger.info('페이스북 재시도 건너뜀 — 그 사이 방송이 바뀌었습니다.', { donationId });
    return skip('LIVE_CHANGED');
  }

  const ticket = await reserveFacebookSend(donation.creatorId);
  if (!ticket) {
    logger.warn('페이스북 전송 상한 초과로 댓글 등록 보류', { donationId });
    return failure('RATE_LIMITED', '전송 상한 초과', liveRow.id);
  }

  // 오버레이·유튜브와 **같은 표시 규칙**을 적용한다(익명 · 금액 숨김 · 메시지 숨김).
  const overlay = await prisma.overlaySetting.findUnique({ where: { creatorId: donation.creatorId } });
  const donorName = overlay?.anonymize || donation.anonymous ? '익명의 후원자' : broadcastDonorName(donation.displayName);
  const text = formatChatMessage({
    donorName,
    amount: donation.amount,
    message: overlay?.showMessage === false ? '' : donation.message,
    hideAmount: overlay?.showAmount === false,
    maxLength: FACEBOOK_COMMENT_MAX_LENGTH,
  });

  const res = await adapter.postLiveComment({ liveVideoId: live.live.liveVideoId, videoId: live.live.videoId }, pageToken, text);
  if (!res.ok) {
    await releaseFacebookSend(ticket);
    if (isFacebookTokenInvalid(res.code)) {
      await markFacebookConnectionRevoked(conn.id, donation.creatorId, res.message);
      await prisma.facebookCommentDelivery.update({
        where: { id: delivery.id },
        data: { status: 'SKIPPED', errorCode: 'TOKEN_REVOKED', liveVideoRowId: liveRow.id, attempts: { increment: 1 } },
      });
      return { ok: true, reason: 'TOKEN_REVOKED' };
    }
    // 대상 방송이 사라졌을 수 있다. 캐시를 버려 다음 건에서 새로 찾는다.
    await invalidateFacebookLiveCache(donation.creatorId);
    const reason = isFacebookPermissionError(res.code) ? 'PERMISSION_DENIED' : res.code === '100' ? '100' : 'SEND_FAILED';
    return failure(reason, res.message, liveRow.id);
  }

  await prisma.facebookCommentDelivery.update({
    where: { id: delivery.id },
    data: {
      status: 'SENT',
      liveVideoRowId: liveRow.id,
      providerCommentId: res.data?.commentId ?? null,
      attempts: { increment: 1 },
      errorCode: null,
      errorMessage: null,
      sentAt: new Date(),
    },
  });
  await prisma.facebookConnection
    .update({ where: { id: conn.id }, data: { lastError: null, lastCheckedAt: new Date() } })
    .catch(() => undefined);
  return { ok: true };
}

/**
 * 일시적 사유로 실패한 페이스북 전송을 다시 시도한다(정리 배치에서 호출).
 *  - 일시적 실패만, 최대 3회, 3분 뒤부터 1시간 이내.
 *  - 처음 겨냥했던 방송이 아니면 올리지 않는다(지난 후원이 다음 방송에 뜨지 않게).
 */
export async function retryFailedFacebookDeliveries(now = new Date()): Promise<number> {
  const MAX_ATTEMPTS = 3;
  const RETRY_AFTER_MS = 3 * 60_000;
  const GIVE_UP_AFTER_MS = 60 * 60_000;

  const candidates = await prisma.facebookCommentDelivery.findMany({
    where: {
      status: 'FAILED',
      attempts: { lt: MAX_ATTEMPTS },
      createdAt: { lt: new Date(now.getTime() - RETRY_AFTER_MS), gt: new Date(now.getTime() - GIVE_UP_AFTER_MS) },
    },
    select: { id: true, donationId: true, errorCode: true, liveVideoRowId: true },
    orderBy: { createdAt: 'asc' },
    take: 50,
  });

  let count = 0;
  for (const d of candidates) {
    if (!isRetryableFacebookFailure(d.errorCode)) continue;
    // 처음 겨냥한 방송을 모르면(조회 단계에서 실패) 다시 보내지 않는다 — 어느 방송의 후원인지 알 수 없다.
    if (!d.liveVideoRowId) continue;
    try {
      const res = await sendFacebook(d.donationId, d.liveVideoRowId);
      if (res.ok && !res.reason) count += 1;
    } catch (e) {
      logger.warn('페이스북 전송 재시도 실패', { donationId: d.donationId, message: (e as Error).message });
    }
  }
  if (count > 0) logger.info('페이스북 전송 재시도 성공', { count });
  return count;
}

export type FacebookTestResult = { ok: boolean; message: string };

/** 크리에이터가 누르는 [테스트 메시지 보내기]. 후원·정산과 무관하다. */
export async function sendFacebookTestComment(creatorId: string): Promise<FacebookTestResult> {
  const conn = await prisma.facebookConnection.findUnique({ where: { creatorId } });
  if (!conn || !conn.pageTokenEnc || conn.status !== 'CONNECTED') {
    return { ok: false, message: '연결된 페이스북 페이지가 없습니다. 먼저 페이지를 연결해 주세요.' };
  }
  const runtime = await resolveFacebookRuntime();
  if (runtime.mode === 'off' || !runtime.adapter) return { ok: false, message: '페이스북 연동이 아직 준비되지 않았습니다.' };
  if (conn.provider !== runtime.mode) return { ok: false, message: '연동 방식이 바뀌었습니다. 페이지를 다시 연결해 주세요.' };

  let pageToken: string;
  try {
    pageToken = decrypt(conn.pageTokenEnc);
  } catch {
    return { ok: false, message: '저장된 연결 정보를 읽지 못했습니다. 페이지를 다시 연결해 주세요.' };
  }

  await invalidateFacebookLiveCache(creatorId);
  const live = await resolveActiveFacebookLive(conn, pageToken, runtime.adapter);
  if (!live.ok) {
    if (live.reason === 'NO_ACTIVE_LIVE') return { ok: false, message: '진행 중인 페이지 라이브 방송이 없습니다. 방송을 시작한 뒤 다시 눌러 주세요.' };
    if (live.reason === 'TOKEN_REVOKED') return { ok: false, message: '페이스북 연결 권한이 만료되었습니다. 페이지를 다시 연결해 주세요.' };
    if (live.reason === 'PERMISSION_DENIED') return { ok: false, message: '페이지 권한이 부족합니다. 페이지를 다시 연결하면서 모든 권한을 허용해 주세요.' };
    return { ok: false, message: '라이브 방송 조회에 실패했습니다. 잠시 후 다시 시도해 주세요.' };
  }
  await upsertFacebookLiveRow(creatorId, live.live);

  const ticket = await reserveFacebookSend(creatorId);
  if (!ticket) return { ok: false, message: '전송 한도를 넘었습니다. 잠시 후 다시 시도해 주세요.' };

  const res = await runtime.adapter.postLiveComment(
    { liveVideoId: live.live.liveVideoId, videoId: live.live.videoId },
    pageToken,
    '[도네이도] 연결 테스트 메시지입니다. 후원이 들어오면 이 자리에 후원 메시지가 올라옵니다.',
  );
  if (!res.ok) {
    await releaseFacebookSend(ticket);
    if (isFacebookTokenInvalid(res.code)) {
      await markFacebookConnectionRevoked(conn.id, creatorId, res.message);
      return { ok: false, message: '페이스북 연결 권한이 만료되었습니다. 페이지를 다시 연결해 주세요.' };
    }
    await prisma.facebookConnection
      .update({ where: { id: conn.id }, data: { lastError: res.message ?? '테스트 메시지 실패', lastCheckedAt: new Date() } })
      .catch(() => undefined);
    return {
      ok: false,
      message: isFacebookPermissionError(res.code)
        ? '페이지에 댓글을 올릴 권한이 없습니다. 페이지를 다시 연결하면서 모든 권한을 허용해 주세요.'
        : '테스트 메시지 등록에 실패했습니다. 잠시 후 다시 시도해 주세요.',
    };
  }
  await prisma.facebookConnection.update({ where: { id: conn.id }, data: { lastError: null, lastCheckedAt: new Date() } }).catch(() => undefined);
  return {
    ok: true,
    message:
      runtime.mode === 'mock'
        ? '모의 연동이라 실제 페이스북에는 올라가지 않았습니다. 전송 흐름은 정상입니다.'
        : '라이브 방송 댓글에 테스트 메시지를 올렸습니다. 방송 화면에서 확인해 주세요.',
  };
}
