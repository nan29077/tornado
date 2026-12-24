'use server';

import { logger } from '@/lib/logger';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { prisma } from '@/server/db';
import { hashPassword, requireCreator, verifyPassword, writeAudit } from '@/server/auth';
import { newId } from '@/lib/id';
import { env } from '@/lib/env';
import { accountTail4, decrypt, encrypt, generateToken, isValidResident, maskName, maskSecret, normalizeResident, tokenHash } from '@/lib/crypto';
import { sendTestOverlay } from '@/server/services/broadcast-dispatch';
import { revokeOverlayToken } from '@/server/services/overlay-bus';
import { OVERLAY_TIER_MODES, tierModeOf } from '@/lib/overlay-ladder';
import { DISPLAY_PAID_STATUSES } from '@/components/studio/shared';
import { OVERLAY_EFFECTS } from '@/server/services/overlay-tiers';
import { OVERLAY_TEXT_ANIM_VALUES, textAnimOf } from '@/lib/overlay-text-anim';
import { resolvePolicy } from '@/server/services/limits';
import { createSettlementRequest } from '@/server/services/settlement';
import { notifySuperAdmins, notifyUser } from '@/server/services/notifications';
import { formatWon } from '@/lib/money';
import { imageUrlSchema } from '@/lib/image-url';
import { loadBannedWords } from '@/server/services/donation-flow';
import { THANKS_MT_MAX_LENGTH, THANKS_MT_VARIABLES } from '@/server/services/mt-templates';
import { bannedNeedle, filterContent } from '@/server/services/content-filter';
import { resolveYouTubeRuntime } from '@/server/services/youtube-settings';
import {
  ensureYouTubeAccessToken,
  resolveActiveBroadcast,
  upsertBroadcastRow,
  invalidateBroadcastCache,
  revokeYouTubeConnection,
} from '@/server/services/youtube-connection';
import { getPublicBaseUrl } from '@/server/public-base-url';
import { bankName } from '@/components/studio/banks';
import { SNS_PLATFORMS, deriveLiveState, type SnsLinkState } from '@/lib/sns-platforms';
import { normalizeTaxType, taxTypeLabel } from '@/lib/labels';
import { CATEGORY_CHANGE_DAYS, CONTENT_CATEGORY_SLUGS, categoryLabel } from '@/lib/video-hub';

/**
 * 크리에이터 관리자(/studio) 서버 액션.
 *
 * 공통 규칙
 *  - 모든 액션은 requireCreator() 로 로그인/권한을 확인한다.
 *  - 대상 레코드의 creatorId 가 본인 것인지 반드시 재검증한 뒤에만 변경한다.
 *  - 입력은 zod 로 검증하고, 실패 사유는 사람이 읽을 수 있는 한국어로 반환한다.
 *  - 후원자 전화번호 원문/금융정보는 어떤 경로로도 반환하지 않는다.
 */

export interface StudioActionState {
  ok: boolean;
  message?: string;
  /** 1회만 노출하는 비밀값(오버레이 URL, 스트림 키). 저장하지 않는다. */
  secret?: string;
  secretLabel?: string;
  secretHint?: string;
}

type Handler = (creatorId: string, userId: string) => Promise<StudioActionState>;

async function withCreator(fn: Handler): Promise<StudioActionState> {
  let creatorId: string;
  let userId: string;
  try {
    const user = await requireCreator();
    creatorId = user.creatorId;
    userId = user.id;
  } catch (e) {
    return { ok: false, message: (e as Error).message || '크리에이터 권한이 필요합니다.' };
  }
  try {
    return await fn(creatorId, userId);
  } catch (e) {
    return { ok: false, message: userFacingError(e) };
  }
}

/**
 * 서비스 계층이 던진 한국어 안내문은 그대로 보여 주고,
 * Prisma/복호화 등 내부 오류 메시지는 로그로만 남기고 일반 문구로 바꾼다.
 */
function userFacingError(e: unknown): string {
  const message = (e as Error)?.message ?? '';
  const internal = !message || /prisma|invocation|decrypt|ECONNREFUSED|ETIMEDOUT/i.test(message) || !/[가-힣]/.test(message);
  if (internal) {
    logger.error('스튜디오 액션 처리 오류', { message });
    return '처리 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.';
  }
  return message;
}

function text(formData: FormData, key: string): string {
  const v = formData.get(key);
  return typeof v === 'string' ? v.trim() : '';
}

/** 비밀번호 입력값. 공백도 비밀번호의 일부이므로 trim 하지 않는다 (SEC-2). */
function rawPassword(formData: FormData, key: string): string {
  const v = formData.get(key);
  return typeof v === 'string' ? v : '';
}

function checked(formData: FormData, key: string): boolean {
  return formData.get(key) != null;
}

function parseAmount(input: string): bigint | null {
  const v = input.replace(/[,\s원]/g, '');
  if (!/^\d{1,12}$/.test(v)) return null;
  return BigInt(v);
}

// ===========================================================================
// 후원자 차단 / 해제
// ===========================================================================

/** 본인 채널과 실제로 연결된 후원자인지 확인한다. */
async function assertDonorLinked(creatorId: string, donorId: string) {
  const [donation, link] = await Promise.all([
    prisma.donation.findFirst({ where: { creatorId, donorId }, select: { id: true } }),
    prisma.donorCreatorLink.findUnique({
      where: { donorId_creatorId: { donorId, creatorId } },
      select: { id: true },
    }),
  ]);
  if (!donation && !link) throw new Error('본인 채널과 연결된 후원자가 아닙니다.');
}

export async function blockDonorAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId, userId) => {
    const parsed = z
      .object({ donorId: z.string().min(1), reason: z.string().max(200).optional() })
      .safeParse({ donorId: text(formData, 'donorId'), reason: text(formData, 'reason') || undefined });
    if (!parsed.success) return { ok: false, message: '차단할 후원자 정보가 올바르지 않습니다.' };

    const { donorId, reason } = parsed.data;
    await assertDonorLinked(creatorId, donorId);

    await prisma.blockedDonor.upsert({
      where: { creatorId_donorId: { creatorId, donorId } },
      create: { id: newId(), creatorId, donorId, reason: reason ?? null, blockedBy: userId },
      update: { reason: reason ?? null, blockedBy: userId },
    });

    revalidatePath('/studio/moderation');
    revalidatePath('/studio/donations');
    // 동적 경로는 목록 경로 무효화로 갱신되지 않는다. 상세 화면의 차단 버튼이
    // 누른 뒤에도 그대로 남아 있던 원인이다.
    revalidatePath('/studio/donations/[id]', 'page');
    revalidatePath('/studio/messages');
    revalidatePath('/studio/fans');
    return { ok: true, message: '해당 후원자를 차단했습니다. 이후 문자는 후원으로 접수되지 않습니다.' };
  });
}

export async function unblockDonorAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const donorId = text(formData, 'donorId');
    if (!donorId) return { ok: false, message: '후원자 정보가 올바르지 않습니다.' };

    const deleted = await prisma.blockedDonor.deleteMany({ where: { creatorId, donorId } });
    if (deleted.count === 0) return { ok: false, message: '차단 목록에 없는 후원자입니다.' };

    revalidatePath('/studio/moderation');
    revalidatePath('/studio/donations');
    revalidatePath('/studio/donations/[id]', 'page');
    // 차단할 때는 재검증하면서 해제할 때는 하지 않아, 문자 관리 화면에 [차단] 버튼이
    // 그대로 남아 있었다(이미 해제된 후원자인데도). 양쪽 목록을 같이 갱신한다.
    revalidatePath('/studio/messages');
    revalidatePath('/studio/fans');
    return { ok: true, message: '차단을 해제했습니다.' };
  });
}

/**
 * 팬 메모 저장 (크리에이터 비공개).
 *
 * 후원자에게는 어떤 경로로도 노출하지 않는다. 크리에이터가 "매주 후원하는 단골",
 * "이벤트 당첨자" 같은 운영 메모를 남기는 곳이다.
 */
export async function saveFanMemoAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const donorId = text(formData, 'donorId');
    const memo = text(formData, 'memo');
    if (!donorId) return { ok: false, message: '후원자 정보가 올바르지 않습니다.' };
    if (memo.length > 200) return { ok: false, message: '메모는 200자 이내로 입력해 주세요.' };

    // 남의 팬에 메모를 남길 수 없도록 creatorId 를 조건에 함께 넣는다.
    const updated = await prisma.donorCreatorLink.updateMany({
      where: { creatorId, donorId },
      data: { creatorMemo: memo || null },
    });
    if (updated.count === 0) return { ok: false, message: '본인 채널과 연결된 후원자가 아닙니다.' };

    revalidatePath('/studio/fans');
    return { ok: true, message: memo ? '메모를 저장했습니다.' : '메모를 지웠습니다.' };
  });
}

// ===========================================================================
// 후원 상세 - 오버레이 테스트 재생
// ===========================================================================

/**
 * 후원 내용을 오버레이에 다시 띄운다.
 * 실제 송출 파이프라인(dispatchBroadcast)은 후원 상태를 다시 기록하므로 사용하지 않고,
 * 동일한 내용을 테스트 이벤트로만 재생한다.
 */
export async function replayOverlayTestAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const donationId = text(formData, 'donationId');
    if (!donationId) return { ok: false, message: '후원 정보가 올바르지 않습니다.' };

    const donation = await prisma.donation.findFirst({
      where: { id: donationId, creatorId },
      select: { amount: true, displayName: true, message: true, anonymous: true, status: true },
    });
    if (!donation) return { ok: false, message: '본인 채널의 후원 내역이 아닙니다.' };

    /**
     * 결제가 확정된 후원만 다시 재생한다.
     *
     * 예전에는 상태를 보지 않아 **결제 실패·한도 차단·금칙어 차단·환불 완료** 건도 재생할 수
     * 있었다. 방송 중에 누르면 결제되지 않은 후원이 시청자 화면에 그대로 뜬다. 화면에는
     * "후원 상태에 영향이 없습니다" 라고만 적혀 있어 그게 문제라는 것을 알기 어렵다.
     */
    if (!DISPLAY_PAID_STATUSES.includes(donation.status)) {
      return {
        ok: false,
        message: '결제가 완료된 후원만 다시 재생할 수 있습니다.',
      };
    }

    await sendTestOverlay(creatorId, {
      donorName: donation.anonymous ? '익명의 후원자' : donation.displayName,
      amount: donation.amount,
      message: donation.message,
    });

    return {
      ok: true,
      message: '오버레이에 테스트 재생을 보냈습니다. 실제 재송출이 아니며 후원 상태와 정산에는 반영되지 않습니다.',
    };
  });
}

// ===========================================================================
// 유튜브
// ===========================================================================

export async function disconnectYouTubeAction(
  _prev: StudioActionState,
  _formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const conn = await prisma.youTubeConnection.findUnique({ where: { creatorId } });
    if (!conn) return { ok: false, message: '연결된 유튜브 채널이 없습니다.' };

    // 상태만 REVOKED 로 바꾸면 구글 계정에는 권한이 그대로 남고 우리 DB 에도 복호화 가능한
    // 토큰이 남는다. 안내 문구("더 이상 사용되지 않습니다")와 실제 동작을 일치시킨다.
    const { providerRevoked } = await revokeYouTubeConnection({
      connectionId: conn.id,
      refreshTokenEnc: conn.refreshTokenEnc,
      reason: '크리에이터 연결 해제',
    });

    revalidatePath('/studio/youtube');
    revalidatePath('/studio');
    return {
      ok: true,
      message: providerRevoked
        ? '유튜브 채널 연결을 해제했습니다. 구글 쪽 권한도 회수했고 저장된 토큰은 폐기했습니다.'
        : '유튜브 채널 연결을 해제하고 저장된 토큰을 폐기했습니다. 구글 계정의 앱 권한은 구글 보안 설정에서 직접 해제해 주세요.',
    };
  });
}

export async function refreshYouTubeBroadcastAction(
  _prev: StudioActionState,
  _formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const conn = await prisma.youTubeConnection.findUnique({ where: { creatorId } });
    if (!conn) return { ok: false, message: '유튜브 채널이 연결되어 있지 않습니다.' };
    // EXPIRED 는 토큰 갱신이 한 번 실패했다는 뜻이다. 일시적인 오류였을 수 있으므로
    // 크리에이터가 이 버튼으로 직접 재시도할 수 있게 허용한다.
    // (REVOKED / ERROR 는 구글 쪽에서 권한이 회수된 상태라 재연결이 필요하다)
    if (conn.status === 'REVOKED' || conn.status === 'ERROR') {
      return { ok: false, message: '유튜브 연결 권한이 해제되었습니다. 채널을 다시 연결해 주세요.' };
    }

    const runtime = await resolveYouTubeRuntime();
    if (!runtime.adapter) return { ok: false, message: '유튜브 연동이 아직 준비되지 않았습니다.' };
    if (conn.provider !== runtime.mode) {
      return { ok: false, message: '유튜브 연동 방식이 바뀌었습니다. 채널을 다시 연결해 주세요.' };
    }
    const adapter = runtime.adapter;

    // 갱신 로직은 services/youtube-connection.ts 한 곳에만 둔다.
    // 예전에는 이 화면·후원 송출·게임 공유 세 곳에 복제되어 있어, 동시에 호출되면
    // 서로의 액세스 토큰을 무효화했다.
    const token = await ensureYouTubeAccessToken(conn, adapter);
    if (!token.ok) {
      revalidatePath('/studio/youtube');
      return {
        ok: false,
        message: token.permanent
          ? '유튜브 연결 권한이 해제되었습니다. 채널을 다시 연결해 주세요.'
          : '액세스 토큰 갱신에 실패했습니다. 잠시 후 다시 시도해 보시고, 계속 실패하면 채널을 다시 연결해 주세요.',
      };
    }

    // 사용자가 직접 누른 조회다. 캐시를 비우고 실제로 다시 확인한다.
    await invalidateBroadcastCache(creatorId);
    const live = await resolveActiveBroadcast(creatorId, token.accessToken, adapter);
    if (!live.ok) {
      revalidatePath('/studio/youtube');
      if (live.reason === 'NO_ACTIVE_BROADCAST') {
        return { ok: true, message: '현재 진행 중인 라이브 방송이 없습니다.' };
      }
      if (live.reason === 'CHAT_DISABLED') {
        return { ok: false, message: '라이브 방송은 찾았지만 실시간 채팅이 꺼져 있습니다. 유튜브에서 채팅을 켜 주세요.' };
      }
      return { ok: false, message: `라이브 방송 조회에 실패했습니다. ${live.message ?? ''}`.trim() };
    }

    await prisma.youTubeConnection.update({
      where: { id: conn.id },
      data: { lastCheckedAt: new Date(), lastError: null },
    });
    await upsertBroadcastRow(creatorId, live.broadcast);

    revalidatePath('/studio/youtube');
    return {
      ok: true,
      message: `라이브 방송을 확인했습니다. 방송 ID ${live.broadcast.broadcastId}`,
    };
  });
}

// ===========================================================================
// 오버레이
// ===========================================================================

const POSITIONS = [
  'TOP_LEFT',
  'TOP_CENTER',
  'TOP_RIGHT',
  'BOTTOM_LEFT',
  'BOTTOM_CENTER',
  'BOTTOM_RIGHT',
] as const;

/** 음성 합성 제공사. browser = 오버레이 브라우저 음성, naver = 네이버 클로바 Voice 서버 합성 */
const TTS_PROVIDERS = ['browser', 'naver'] as const;

// ===========================================================================
// 온보딩 체크리스트 (수동 체크 항목)
// ===========================================================================

/** 크리에이터가 직접 체크하는 온보딩 항목. 서버가 자동 판별할 수 없는 두 가지다. */
const MANUAL_ONBOARDING_STEPS = {
  obsLinked: {
    field: 'onboardingObsLinked',
    done: 'OBS/프리즘에 오버레이 URL 등록을 완료로 표시했습니다.',
  },
  testDone: {
    field: 'onboardingTestDone',
    done: '테스트 후원 확인을 완료로 표시했습니다.',
  },
} as const;

type ManualOnboardingStep = keyof typeof MANUAL_ONBOARDING_STEPS;

function isManualOnboardingStep(v: string): v is ManualOnboardingStep {
  return Object.prototype.hasOwnProperty.call(MANUAL_ONBOARDING_STEPS, v);
}

/**
 * 온보딩 체크리스트의 수동 항목을 완료로 표시한다.
 * 화면 안내용 플래그일 뿐이며 결제·송출 동작에는 영향을 주지 않는다.
 */
export async function completeOnboardingStepAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const step = text(formData, 'step');
    if (!isManualOnboardingStep(step)) {
      return { ok: false, message: '알 수 없는 항목입니다. 화면을 새로고침한 뒤 다시 시도해 주세요.' };
    }

    const { field, done } = MANUAL_ONBOARDING_STEPS[step];
    await prisma.creatorProfile.update({ where: { id: creatorId }, data: { [field]: true } });

    revalidatePath('/studio');
    return { ok: true, message: done };
  });
}

/**
 * 브라우저 소스 URL 재발급.
 * tokenHash 만 저장하므로 원문 복구가 불가능하다. 발급 직후 1회만 전체 URL 을 반환한다.
 */
export async function regenerateOverlayTokenAction(
  _prev: StudioActionState,
  _formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const before = await prisma.overlaySetting.findUnique({
      where: { creatorId },
      select: { tokenMasked: true, updatedAt: true },
    });
    const token = generateToken(24);
    const data = { tokenHash: tokenHash(token), tokenMasked: maskSecret(token) };

    await prisma.overlaySetting.upsert({
      where: { creatorId },
      create: { id: newId(), creatorId, ...data },
      update: data,
    });

    /**
     * 이미 붙어 있는 방송용 연결을 끊는다.
     *
     * 토큰 검사는 연결을 **열 때 한 번만** 한다. 끊어 주지 않으면 아래 안내 문구
     * ("기존 URL은 즉시 무효화되었습니다")가 사실이 아니게 되고, 유출된 OBS 가 계속
     * 후원 알림을 받는다. 스튜디오 미리보기는 세션으로 열리므로 건드리지 않는다.
     *
     * [OV-1] 이 인스턴스만 끊으면 다른 인스턴스에 붙은 유출 OBS 는 그대로 남는다.
     * Redis 로 모든 인스턴스에 알리고(각자 현재 해시와 다른 연결만 끊는다), 알림이 닿지 않아도
     * 각 스트림이 하트비트마다 토큰을 다시 확인해 끊는다. closed 는 이 인스턴스에서 끊은 수다.
     */
    const closed = revokeOverlayToken(creatorId, data.tokenHash);

    /**
     * 주소는 **요청 호스트 기준**으로 만든다.
     *
     * 예전에는 `env.baseUrl` 을 그대로 썼다. 터널(trycloudflare)이나 사내망 IP 로 접속해
     * 발급하면 `http://localhost:3025/...` 가 나와서 다른 PC 의 OBS 에서는 아예 열리지 않았다.
     * 후원 페이지 공유 URL 은 이미 요청 호스트를 반영하고 있어 기준도 서로 달랐다.
     */
    const baseUrl = await getPublicBaseUrl().catch(() => env.baseUrl);

    /**
     * 재발급은 **되돌릴 수 없고 방송에 즉시 영향을 준다** (S-8).
     *
     * 기존 브라우저 소스가 전부 끊기므로, 방송 중 알림이 멈췄을 때 "누가 언제 재발급했나" 를
     * 확인할 수단이 필요하다. 계정이 탈취돼 남이 재발급한 경우에도 이 기록이 유일한 흔적이다.
     * 토큰 원문은 남기지 않는다(마스킹 값만). 기록 실패가 발급을 되돌리면 안 되므로 예외는 삼킨다.
     */
    await writeAudit({
      // 접미사 _BY_CREATOR 로 "본인이 한 변경" 임을 표시한다. 감사로그 화면이 이 규칙을 읽는다.
      action: 'OVERLAY_TOKEN_REGENERATE_BY_CREATOR',
      targetType: 'OverlaySetting',
      targetId: creatorId,
      before: before ? { tokenMasked: before.tokenMasked, updatedAt: before.updatedAt } : null,
      after: { tokenMasked: data.tokenMasked, closedConnections: closed },
    }).catch(() => undefined);

    revalidatePath('/studio/overlay');
    return {
      ok: true,
      message:
        '새 브라우저 소스 URL을 발급했습니다. 기존 URL은 즉시 무효화되었습니다.' +
        (closed > 0 ? ` 연결돼 있던 방송 소스 ${closed}개는 끊었습니다 — OBS·PRISM 소스 주소를 새 값으로 바꿔 주세요.` : ''),
      secret: `${baseUrl}/overlay/${creatorId}?token=${token}`,
      secretLabel: '브라우저 소스 URL (후원 알림)',
      secretHint: `이 값은 지금 한 번만 표시됩니다. 게임 오버레이는 같은 토큰으로 ${baseUrl}/overlay/${creatorId}/game?token=... 주소를 쓰면 됩니다.`,
    };
  });
}

export async function updateOverlaySettingAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const parsed = z
      .object({
        maxMessageLen: z.coerce.number().int().min(10).max(200),
        durationMs: z.coerce.number().int().min(2000).max(30000),
        position: z.enum(POSITIONS),
        theme: z.string().min(1).max(30),
        stickerSet: z.string().min(1).max(30),
        soundVolume: z.coerce.number().int().min(0).max(100),
        // 모르는 값이 들어오면 저장하지 않고 AUTO 로 떨어뜨린다.
        textAnim: z.enum(OVERLAY_TEXT_ANIM_VALUES),
      })
      .safeParse({
        maxMessageLen: text(formData, 'maxMessageLen'),
        durationMs: text(formData, 'durationMs'),
        position: text(formData, 'position'),
        theme: text(formData, 'theme'),
        stickerSet: text(formData, 'stickerSet'),
        soundVolume: text(formData, 'soundVolume') || '80',
        textAnim: textAnimOf(text(formData, 'textAnim')),
      });
    if (!parsed.success) {
      return { ok: false, message: '입력값을 확인해 주세요. 최대 글자 수는 10~200자, 표시 시간은 2000~30000ms, 효과음 음량은 0~100 입니다.' };
    }

    const existing = await prisma.overlaySetting.findUnique({ where: { creatorId }, select: { id: true } });
    if (!existing) {
      return { ok: false, message: '오버레이 설정이 없습니다. 먼저 브라우저 소스 URL을 발급해 주세요.' };
    }

    // Prisma 쿼리는 await 전에는 실행되지 않는다. 음성 입력까지 검증한 뒤 함께 저장한다.
    const saveOverlay = prisma.overlaySetting.update({
      where: { creatorId },
      data: {
        enabled: checked(formData, 'enabled'),
        showAmount: checked(formData, 'showAmount'),
        showMessage: checked(formData, 'showMessage'),
        anonymize: checked(formData, 'anonymize'),
        maxMessageLen: parsed.data.maxMessageLen,
        durationMs: parsed.data.durationMs,
        position: parsed.data.position,
        theme: parsed.data.theme,
        stickerSet: parsed.data.stickerSet,
        textAnim: parsed.data.textAnim,
        soundEnabled: checked(formData, 'soundEnabled'),
        soundVolume: parsed.data.soundVolume,
      },
    });

    // 간편 설정 폼에서만 TTS 값을 함께 보낸다(withTts=1).
    // 고급 설정 폼에는 이 필드가 없으므로 기존 동작은 그대로다.
    if (text(formData, 'withTts') === '1') {
      const tts = z
        .object({
          voice: z.string().max(120),
          speed: z.coerce.number().min(0.5).max(2),
          provider: z.enum(TTS_PROVIDERS),
        })
        .safeParse({
          voice: text(formData, 'ttsVoice'),
          speed: text(formData, 'ttsSpeed') || '1',
          provider: text(formData, 'ttsProvider') || 'browser',
        });
      if (!tts.success) {
        return { ok: false, message: '음성 설정값을 확인해 주세요. 속도는 0.5 ~ 2.0 사이입니다.' };
      }

      // 외부 TTS 인증 정보. 빈 칸으로 저장하면 기존 키를 그대로 둔다(원문은 다시 보여 주지 않는다).
      const naverClientId = text(formData, 'naverClientId').trim();
      const naverClientSecret = text(formData, 'naverClientSecret').trim();
      if ((naverClientId && !naverClientSecret) || (!naverClientId && naverClientSecret)) {
        return { ok: false, message: 'Client ID 와 Client Secret 을 함께 입력해 주세요.' };
      }
      if (naverClientId && !/^[A-Za-z0-9_-]{8,64}$/.test(naverClientId)) {
        return { ok: false, message: 'Client ID 형식을 확인해 주세요. 영문/숫자 8~64자입니다.' };
      }
      if (naverClientSecret && naverClientSecret.length > 200) {
        return { ok: false, message: 'Client Secret 이 너무 깁니다.' };
      }

      const existingTts = await prisma.ttsSetting.findUnique({
        where: { creatorId },
        select: { naverClientIdEnc: true },
      });
      const ttsEnabled = checked(formData, 'ttsEnabled');
      // TTS 를 끄면 인증 입력란도 닫힌다. 실제로 네이버 음성을 켤 때만 키가 필요하다.
      if (ttsEnabled && tts.data.provider === 'naver' && !naverClientId && !existingTts?.naverClientIdEnc && !env.tts.naver.clientId) {
        return { ok: false, message: '네이버 클로바 Voice 를 쓰려면 Client ID 와 Client Secret 을 입력해 주세요.' };
      }

      const credential = naverClientId
        ? {
            naverClientIdEnc: encrypt(naverClientId),
            naverClientSecretEnc: encrypt(naverClientSecret),
            naverClientIdMasked: maskSecret(naverClientId),
          }
        : {};

      const saveTts = prisma.ttsSetting.upsert({
        where: { creatorId },
        // 간편 설정에는 최소 금액 항목이 없다. 새로 만들 때 0 으로 두어야
        // 화면의 [읽어주기] 스위치와 실제 동작이 어긋나지 않는다.
        // 이미 값이 있는 크리에이터의 최소 금액·글자수 설정은 건드리지 않는다.
        create: {
          id: newId(),
          creatorId,
          enabled: ttsEnabled,
          voice: tts.data.voice,
          speed: tts.data.speed,
          minAmount: 0n,
          provider: tts.data.provider,
          ...credential,
        },
        update: {
          enabled: ttsEnabled,
          voice: tts.data.voice,
          speed: tts.data.speed,
          provider: tts.data.provider,
          ...credential,
        },
      });
      await prisma.$transaction([saveOverlay, saveTts]);
    } else {
      await saveOverlay;
    }

    revalidatePath('/studio/overlay');
    return { ok: true, message: '오버레이 설정을 저장했습니다.' };
  });
}

/**
 * 테스트 후원·구간 미리보기에 쓸 표시 문구를 만든다.
 *
 * 실제 후원은 결제 전에 반드시 filterContent 를 거쳐 저장된 결과만 송출한다.
 * 그런데 이 두 경로는 입력을 그대로 발행하고 있었고, 그 이벤트는 미리보기 전용 채널이 아니라
 * **실제 방송용 SSE 연결로도** 나간다. 방송 중에 테스트를 누르면 크리에이터가 직접 등록한
 * 금칙어나 전화번호가 OBS 화면과 음성에 그대로 나오게 된다.
 *
 * 저장은 하지 않고 필터만 통과시켜, 실제 후원과 같은 기준으로 보이게 한다.
 */
async function previewSafeText(creatorId: string, donorName: string, message: string) {
  const rules = await loadBannedWords(creatorId);
  const name = filterContent(donorName, { bannedWords: rules, maxLength: 20 });
  const body = filterContent(message, { bannedWords: rules, maxLength: 200 });

  if (name.action === 'BLOCK' || body.action === 'BLOCK') {
    return { blocked: true as const };
  }
  return {
    blocked: false as const,
    donorName: name.clean,
    // filterContent 는 빈 문자열을 "(내용 없음)" 으로 바꾼다. 미리보기에서는 그냥 비워 둔다.
    message: body.clean === '(내용 없음)' ? '' : body.clean,
  };
}

export async function testOverlayAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const donorName = text(formData, 'donorName') || '테스트 후원자';
    const message = text(formData, 'message').slice(0, 200);
    const amount = parseAmount(text(formData, 'amount'));

    if (donorName.length > 20) return { ok: false, message: '표시명은 20자 이내로 입력해 주세요.' };
    if (amount === null) return { ok: false, message: '금액은 숫자만 입력해 주세요.' };
    if (amount < 100n || amount > 1_000_000n) return { ok: false, message: '테스트 금액은 100원 ~ 1,000,000원 사이로 입력해 주세요.' };

    const safe = await previewSafeText(creatorId, donorName, message);
    if (safe.blocked) {
      return { ok: false, message: '등록한 금칙어가 들어 있어 보내지 않았습니다. 실제 후원도 같은 기준으로 차단됩니다.' };
    }

    await sendTestOverlay(creatorId, { donorName: safe.donorName, amount, message: safe.message });
    return { ok: true, message: '테스트 후원을 전송했습니다. 실제 결제와 정산에는 반영되지 않습니다.' };
  });
}

// ===========================================================================
// 금액 구간별 오버레이 효과
// ===========================================================================

/** 한 크리에이터가 만들 수 있는 구간 수. 화면과 재생 모두 이 이상은 의미가 없다. */
const MAX_TIERS = 6;

const tierSchema = z.object({
  minAmount: z.coerce.number().int().min(100).max(10_000_000),
  label: z.string().trim().min(1).max(20),
  effect: z.enum(OVERLAY_EFFECTS),
  banner: z.boolean(),
  durationMs: z.coerce.number().int().min(2000).max(30000),
  ttsEnabled: z.boolean(),
  ttsVoice: z.string().max(120),
  ttsSpeed: z.coerce.number().min(0.5).max(2),
  ttsPitch: z.coerce.number().min(0).max(2),
  // 연출 단계 1~5. 값이 없으면(null) 예전처럼 구간 순서로 정한다.
  intensity: z.number().int().min(1).max(5).nullable().optional(),
});

/**
 * 금액 구간 저장.
 * 화면에서 행을 자유롭게 추가/삭제하므로 전체 목록을 통째로 바꾼다(삭제 후 삽입).
 * 구간을 모두 지우면 전역 표시 설정만으로 동작하는 기존 방식으로 돌아간다.
 */
export async function saveOverlayTiersAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    let raw: unknown;
    try {
      raw = JSON.parse(text(formData, 'tiers') || '[]');
    } catch {
      return { ok: false, message: '구간 정보를 읽지 못했습니다. 화면을 새로고침한 뒤 다시 시도해 주세요.' };
    }

    const parsed = z.array(tierSchema).max(MAX_TIERS).safeParse(raw);
    if (!parsed.success) {
      return {
        ok: false,
        message:
          '구간 입력값을 확인해 주세요. 금액은 100원~10,000,000원, 이름은 20자 이내, 지속시간은 2000~30000ms 입니다.',
      };
    }

    const tiers = parsed.data;
    const amounts = tiers.map((t) => t.minAmount);
    if (new Set(amounts).size !== amounts.length) {
      return { ok: false, message: '같은 시작 금액을 가진 구간이 두 개 이상입니다. 금액을 서로 다르게 입력해 주세요.' };
    }

    await prisma.$transaction(async (tx) => {
      await tx.overlayTier.deleteMany({ where: { creatorId } });
      if (tiers.length === 0) return;
      await tx.overlayTier.createMany({
        data: tiers.map((t) => ({
          id: newId(),
          creatorId,
          minAmount: BigInt(t.minAmount),
          label: t.label,
          effect: t.effect,
          banner: t.banner,
          durationMs: t.durationMs,
          ttsEnabled: t.ttsEnabled,
          ttsVoice: t.ttsVoice,
          ttsSpeed: t.ttsSpeed,
          ttsPitch: t.ttsPitch,
          intensity: t.intensity ?? null,
        })),
      });
    });

    /**
     * 연출 방식과 맞춘다 (2026-11-12).
     *  - 금액별 연출을 꺼 둔(OFF) 크리에이터가 구간을 처음 만들면 [직접 설정]으로 바꾼다.
     *    구간을 만들었는데 아무 일도 일어나지 않으면 고장으로 보인다(예전에는 구간을 만들면 곧바로 적용됐다).
     *  - [자동] 방식은 건드리지 않는다. 자동으로 잘 쓰고 있는 화면이 구간 저장 한 번으로 바뀌면 안 된다.
     */
    const profile = await prisma.creatorProfile.findUnique({
      where: { id: creatorId },
      select: { overlayTierMode: true },
    });
    const mode = tierModeOf(profile?.overlayTierMode);
    let switched = false;
    if (tiers.length > 0 && mode === 'OFF') {
      await prisma.creatorProfile.update({ where: { id: creatorId }, data: { overlayTierMode: 'CUSTOM' } });
      switched = true;
    }

    revalidatePath('/studio/overlay');
    return {
      ok: true,
      message:
        tiers.length === 0
          ? '구간을 모두 삭제했습니다. 이제 전역 표시 설정으로만 재생됩니다.'
          : `금액 구간 ${tiers.length}개를 저장했습니다.` +
            (switched ? ' 금액별 연출 방식을 [직접 설정]으로 바꿨습니다.' : '') +
            (mode === 'AUTO'
              ? ' 지금은 금액별 연출 방식이 [자동]이라 이 구간은 쓰이지 않습니다. [직접 설정]으로 바꾸면 적용됩니다.'
              : ''),
    };
  });
}

/**
 * 금액별 연출 방식 저장 (2026-11-12).
 *  - 방식: 자동(AUTO) / 직접 설정(CUSTOM) / 끄기(OFF)
 *  - 연속 후원 단계 상승, 가벼운 효과 모드
 * 오버레이 주소를 아직 발급하지 않은 크리에이터도 저장할 수 있다(creator_profile 에 둔다).
 */
export async function updateOverlayPlayModeAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const parsed = z.enum(OVERLAY_TIER_MODES).safeParse(text(formData, 'tierMode'));
    if (!parsed.success) {
      return { ok: false, message: '연출 방식을 다시 선택해 주세요.' };
    }
    const mode = parsed.data;

    const tierCount = mode === 'CUSTOM' ? await prisma.overlayTier.count({ where: { creatorId } }) : 0;

    await prisma.creatorProfile.update({
      where: { id: creatorId },
      data: {
        overlayTierMode: mode,
        overlayComboBoost: checked(formData, 'comboBoost'),
        overlayLightEffects: checked(formData, 'lightEffects'),
      },
    });

    revalidatePath('/studio/overlay');
    const label = mode === 'AUTO' ? '자동' : mode === 'CUSTOM' ? '직접 설정' : '끄기';
    return {
      ok: true,
      message:
        `금액별 연출 방식을 [${label}](으)로 저장했습니다. 다음 후원부터 적용됩니다.` +
        (mode === 'CUSTOM' && tierCount === 0
          ? ' 아직 만든 금액 구간이 없어 전역 표시 설정으로 재생됩니다. 아래 [금액 구간별 효과]에서 구간을 만들어 주세요.'
          : ''),
    };
  });
}

/**
 * 구간 미리보기.
 * 저장된 구간을 금액으로 다시 찾아 재생하므로, 저장하지 않은 수정 내용은 반영되지 않는다.
 * 실제 결제/정산과는 무관한 테스트 이벤트다.
 */
export async function previewOverlayTierAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const amount = parseAmount(text(formData, 'amount'));
    if (amount === null) return { ok: false, message: '금액은 숫자만 입력해 주세요.' };
    if (amount < 100n || amount > 10_000_000n) {
      return { ok: false, message: '미리보기 금액은 100원 ~ 10,000,000원 사이로 입력해 주세요.' };
    }

    const donorName = text(formData, 'donorName').slice(0, 20) || '테스트 후원자';
    const message = text(formData, 'message').slice(0, 200) || '오늘 방송 재미있어요';

    const safe = await previewSafeText(creatorId, donorName, message);
    if (safe.blocked) {
      return { ok: false, message: '등록한 금칙어가 들어 있어 보내지 않았습니다. 실제 후원도 같은 기준으로 차단됩니다.' };
    }

    // 구간 미리보기는 스튜디오 미리보기에만 보낸다. 방송(OBS) 화면에는 나가지 않는다(OV-6).
    await sendTestOverlay(
      creatorId,
      { donorName: safe.donorName, amount, message: safe.message },
      { previewOnly: true },
    );
    return { ok: true, message: `${formatWon(amount)} 미리보기를 보냈습니다. 방송 화면(OBS)에는 나가지 않습니다.` };
  });
}

// ===========================================================================
// 후원 설정
// ===========================================================================

export async function updateDonationSettingsAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const amount = parseAmount(text(formData, 'donationAmount'));
    if (amount === null) return { ok: false, message: '후원금은 숫자만 입력해 주세요.' };

    const [creator, policy] = await Promise.all([
      prisma.creatorProfile.findUnique({
        where: { id: creatorId },
        select: { minAmount: true, maxAmount: true },
      }),
      resolvePolicy(creatorId, null),
    ]);
    if (!creator) return { ok: false, message: '크리에이터 정보를 찾을 수 없습니다.' };

    // 유효 범위 = 관리자 지정 크리에이터 범위 ∩ 한도 정책 범위.
    // 정책 범위 밖 금액을 허용하면 후원 접수 시점에 AMOUNT_RANGE 로 전부 차단되므로 설정 단계에서 막는다.
    const effMin = creator.minAmount > policy.minAmount ? creator.minAmount : policy.minAmount;
    const effMax = creator.maxAmount < policy.maxAmount ? creator.maxAmount : policy.maxAmount;
    if (effMin > effMax) {
      return { ok: false, message: '관리자 설정과 한도 정책이 충돌해 설정할 수 있는 금액이 없습니다. 고객센터로 문의해 주세요.' };
    }
    if (amount < effMin || amount > effMax) {
      return {
        ok: false,
        message: `문자 1건당 후원금은 ${effMin.toString()}원 ~ ${effMax.toString()}원 사이에서만 설정할 수 있습니다.`,
      };
    }

    await prisma.creatorProfile.update({ where: { id: creatorId }, data: { donationAmount: amount } });
    revalidatePath('/studio/settings');
    revalidatePath('/studio');
    return { ok: true, message: '문자 1건당 후원금을 저장했습니다.' };
  });
}

// ===========================================================================
// 감사 문자 내용
// ===========================================================================

/** 감사 문자 본문에 허용하는 치환자 이름 */
const THANKS_TOKENS = THANKS_MT_VARIABLES.map((v) => v.token.slice(1, -1));

/**
 * 후원 감사 MT 문자 본문 저장.
 *
 * 검증 규칙
 *  - 200자 이내. 비우면 기본 문구로 돌아간다.
 *  - 링크(http/https/www) 금지. 감사 문자를 빌려 후원자를 외부로 유인하는 것을 막는다.
 *  - 정의되지 않은 치환자를 남기면 후원자에게 `{...}` 가 그대로 발송되므로 저장 단계에서 막는다.
 *  - 금칙어 필터는 후원자 메시지와 같은 규칙을 적용한다.
 */
export async function updateThanksMessageAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const raw = text(formData, 'thanksMtMessage');

    if (raw.length === 0) {
      await prisma.creatorProfile.update({ where: { id: creatorId }, data: { thanksMtMessage: null } });
      revalidatePath('/studio/settings');
      return { ok: true, message: '본문을 비워 두셔서 플랫폼 기본 문구로 발송됩니다.' };
    }

    if (raw.length > THANKS_MT_MAX_LENGTH) {
      return { ok: false, message: `감사 문자는 ${THANKS_MT_MAX_LENGTH}자 이내로 입력해 주세요. (현재 ${raw.length}자)` };
    }
    if (/https?:\/\/|www\./i.test(raw)) {
      return { ok: false, message: '감사 문자에는 링크를 넣을 수 없습니다. 링크가 포함된 문자는 스팸으로 차단됩니다.' };
    }

    const unknown = [...raw.matchAll(/\{([^{}]*)\}/g)]
      .map((m) => m[1])
      .filter((name) => !THANKS_TOKENS.includes(name));
    if (unknown.length > 0) {
      return {
        ok: false,
        // 크리에이터가 읽는 문구다. "치환자" 같은 개발 용어를 쓰지 않는다.
        message: `{${unknown[0]}} 는 없는 항목입니다. ${THANKS_MT_VARIABLES.map((v) => v.token).join(' ')} 만 쓸 수 있어요.`,
      };
    }

    // 후원자에게 발송되는 문구이므로 후원 메시지와 같은 금칙어 기준을 적용한다.
    const rules = await loadBannedWords(creatorId);
    const filtered = filterContent(raw, { bannedWords: rules, maxLength: THANKS_MT_MAX_LENGTH });
    if (filtered.action === 'BLOCK') {
      return {
        ok: false,
        message: `운영정책에 어긋나는 표현이 있어 저장할 수 없습니다.${filtered.reasons.length ? ` (${filtered.reasons.join(', ')})` : ''}`,
      };
    }
    if (filtered.containsPersonalInfo) {
      return { ok: false, message: '전화번호·계좌번호 등 개인정보는 감사 문자에 넣을 수 없습니다.' };
    }

    await prisma.creatorProfile.update({ where: { id: creatorId }, data: { thanksMtMessage: raw } });
    revalidatePath('/studio/settings');
    return { ok: true, message: '다음 후원부터 이 문구로 발송됩니다.' };
  });
}

// ===========================================================================
// 금칙어
// ===========================================================================

const WORD_ACTIONS = ['BLOCK', 'MASK', 'FLAG'] as const;

export async function createBannedWordAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const parsed = z
      .object({ word: z.string().trim().min(1).max(40), action: z.enum(WORD_ACTIONS) })
      .safeParse({ word: text(formData, 'word'), action: text(formData, 'action') });
    if (!parsed.success) return { ok: false, message: '금칙어는 1~40자로 입력하고 처리 방식을 선택해 주세요.' };

    const word = parsed.data.word;
    // 공백·구두점처럼 비교에서 무시하는 문자만으로 된 단어는 금칙어 구실을 못 한다.
    // (예전 정규식 구현에서는 이런 단어가 서버를 멈추게 만드는 입력이기도 했다)
    if (!bannedNeedle(word)) {
      return { ok: false, message: '공백이나 기호(. _ - * ~ = + /)만으로는 금칙어를 만들 수 없습니다.' };
    }

    const exists = await prisma.bannedWord.findFirst({ where: { creatorId, word, scope: 'CREATOR' } });
    if (exists) return { ok: false, message: '이미 등록된 금칙어입니다.' };

    await prisma.bannedWord.create({
      data: { id: newId(), word, action: parsed.data.action, scope: 'CREATOR', creatorId, active: true },
    });

    revalidatePath('/studio/moderation');
    return { ok: true, message: `금칙어 "${word}"를 등록했습니다.` };
  });
}

export async function toggleBannedWordAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const id = text(formData, 'id');
    const row = await prisma.bannedWord.findUnique({ where: { id }, select: { creatorId: true, scope: true, active: true } });
    if (!row || row.creatorId !== creatorId || row.scope !== 'CREATOR') {
      return { ok: false, message: '본인이 등록한 금칙어만 변경할 수 있습니다.' };
    }

    await prisma.bannedWord.update({ where: { id }, data: { active: !row.active } });
    revalidatePath('/studio/moderation');
    return { ok: true, message: row.active ? '금칙어를 사용 중지했습니다.' : '금칙어를 다시 사용합니다.' };
  });
}

export async function deleteBannedWordAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const id = text(formData, 'id');
    const row = await prisma.bannedWord.findUnique({ where: { id }, select: { creatorId: true, scope: true } });
    if (!row || row.creatorId !== creatorId || row.scope !== 'CREATOR') {
      return { ok: false, message: '본인이 등록한 금칙어만 삭제할 수 있습니다.' };
    }

    await prisma.bannedWord.delete({ where: { id } });
    revalidatePath('/studio/moderation');
    return { ok: true, message: '금칙어를 삭제했습니다.' };
  });
}

/** 자주 쓰는 기본 금칙어 세트(비속어 위주). 마스킹으로 등록한다. */
const DEFAULT_BANNED_WORDS = [
  '씨발', '시발', '개새끼', '병신', '지랄', '좆', '존나', '썅', '엿먹어', '닥쳐',
  '창녀', '보지', '자지', '섹스', '느금마', '니미', '꺼져', '죽어', '새끼',
];

/**
 * 기본 금칙어 세트를 한 번에 추가한다.
 * 이미 등록된 단어는 건너뛴다. 등록 후 개별로 처리 방식·사용 여부를 조정할 수 있다.
 */
export async function addDefaultBannedWordsAction(
  _prev: StudioActionState,
  _formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const existing = new Set(
      (await prisma.bannedWord.findMany({ where: { creatorId, scope: 'CREATOR' }, select: { word: true } })).map((w) => w.word),
    );
    const toAdd = DEFAULT_BANNED_WORDS.filter((w) => !existing.has(w));
    if (toAdd.length === 0) return { ok: true, message: '기본 금칙어가 이미 모두 등록되어 있습니다.' };

    await prisma.bannedWord.createMany({
      data: toAdd.map((word) => ({ id: newId(), word, action: 'MASK' as const, scope: 'CREATOR' as const, creatorId, active: true })),
    });
    revalidatePath('/studio/moderation');
    return { ok: true, message: `기본 금칙어 ${toAdd.length}개를 마스킹으로 추가했습니다. 필요에 따라 차단으로 바꿀 수 있습니다.` };
  });
}

/**
 * 금칙어 미리보기 — 입력 문장에 내 금칙어/전역 금칙어를 적용한 결과를 돌려준다.
 * 실제 후원을 만들지 않고 필터 결과만 확인한다.
 */
export async function testBannedWordsAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const sample = text(formData, 'sample');
    if (!sample) return { ok: false, message: '테스트할 문장을 입력해 주세요.' };

    const rules = await loadBannedWords(creatorId);
    const result = filterContent(sample, { bannedWords: rules, maxLength: 200 });

    const verdict =
      result.action === 'BLOCK'
        ? '차단됨 (이 문장은 후원으로 접수되지 않습니다)'
        : result.action === 'MASK'
          ? '마스킹 적용됨 (일부가 가려집니다)'
          : '통과 (그대로 노출됩니다)';

    return {
      ok: true,
      message: `[${verdict}] 노출 결과: "${result.clean}"${result.reasons.length ? ` · 적용: ${result.reasons.join(', ')}` : ''}`,
    };
  });
}

// ===========================================================================
// 정산
// ===========================================================================

export async function requestSettlementAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const amount = parseAmount(text(formData, 'amount'));
    if (amount === null || amount <= 0n) return { ok: false, message: '정산 요청 금액을 숫자로 입력해 주세요.' };

    const memo = text(formData, 'memo').slice(0, 200) || undefined;

    /**
     * **사업자 크리에이터에게는 주민등록번호를 받지 않는다 (R-2).**
     *
     * 주민등록번호를 수집할 수 있는 근거는 소득세법상 원천징수 신고 의무뿐이다.
     * 일반과세·간이과세·면세사업자는 원천징수 대상이 아니므로(`taxTypeLabel[...].withholding === false`)
     * 수집 근거 자체가 없고, 그럼에도 입력을 강제하면 **법적 근거 없는 고유식별정보 수집**이 된다.
     * 정산 금액 계산(`createSettlementRequest`)도 같은 기준으로 원천징수를 건너뛴다.
     */
    const profileForTax = await prisma.creatorProfile.findUnique({
      where: { id: creatorId },
      select: { taxType: true },
    });
    const needResident = taxTypeLabel[normalizeTaxType(profileForTax?.taxType)].withholding;

    // 개인(사업소득 3.3% 원천징수) 크리에이터는 신고용 주민등록번호가 필수다.
    // 앞 6자리·뒤 7자리를 따로 받아 서버에서 합친다.
    // 화면에서 13자리를 숨은 입력칸으로 합쳐 보내면 뒤 7자리를 가린 의미가 없어진다.
    const residentTyped = (text(formData, 'residentFront') + text(formData, 'residentBack')).replace(
      /[^0-9]/g,
      '',
    );
    const agreed = checked(formData, 'residentAgree');
    // 아무것도 입력하지 않았으면(변경 없이 그대로 요청) 아래에서 직전 등록분을 재사용한다.
    const isNewResident = residentTyped.length > 0;

    let resident: string | null = null;
    if (!needResident) {
      // 사업자: 주민등록번호를 저장하지 않는다. 화면이 보내오더라도 무시한다.
      resident = null;
    } else {
      // 이미 등록해 둔(파기 전) 주민번호가 있으면 재입력 없이 진행할 수 있다.
      const prior = await prisma.settlementRequest.findFirst({
        where: { creatorId, residentEnc: { not: null } },
        orderBy: { requestedAt: 'desc' },
        select: { residentEnc: true },
      });

      if (isNewResident) {
        if (!agreed) return { ok: false, message: '주민등록번호 수집·이용에 동의해 주세요.' };
        const norm = normalizeResident(residentTyped);
        if (!norm) return { ok: false, message: '주민등록번호 13자리를 정확히 입력해 주세요.' };
        if (!isValidResident(norm)) return { ok: false, message: '주민등록번호가 올바르지 않습니다. 다시 확인해 주세요.' };
        resident = norm;
      } else if (prior?.residentEnc) {
        // 기존 등록분을 재사용한다.
        resident = decrypt(prior.residentEnc);
      } else {
        return {
          ok: false,
          message: '원천징수 신고를 위해 주민등록번호를 입력하고 수집·이용에 동의해 주세요.',
        };
      }
    }

    const created = await createSettlementRequest(creatorId, amount, { memo, resident });

    // 최고관리자에게 알린다.
    // 요청은 /admin/settlements 목록에 뜨지만, 아무도 통보받지 못하면
    // 관리자가 화면을 열어보기 전까지 지급이 그대로 밀린다.
    // 알림 실패가 요청 접수 자체를 되돌리면 안 되므로 예외는 삼킨다.
    const profile = await prisma.creatorProfile.findUnique({
      where: { id: creatorId },
      select: { displayName: true, code: true },
    });
    await notifySuperAdmins({
      title: '새 정산 요청이 접수되었습니다',
      body: `${profile?.displayName ?? '크리에이터'}(${profile?.code ?? creatorId}) · 요청금 ${formatWon(created.amount)} · 실지급 예정 ${formatWon(created.payoutAmount)}`,
      linkUrl: '/admin/settlements',
    }).catch(() => undefined);

    revalidatePath('/studio/settlement');
    revalidatePath('/studio');
    return {
      ok: true,
      message: `정산 요청을 접수했습니다. 요청금 ${created.amount.toString()}원, 원천징수 ${created.withholding.toString()}원, 실지급 예정 ${created.payoutAmount.toString()}원입니다.`,
    };
  });
}

export async function saveSettlementAccountAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId, userId) => {
    const parsed = z
      .object({
        bankCode: z.string().min(2).max(4),
        account: z.string().regex(/^[0-9]{8,20}$/u, '계좌번호 형식이 올바르지 않습니다.'),
        holderName: z.string().trim().min(2).max(30),
      })
      .safeParse({
        bankCode: text(formData, 'bankCode'),
        account: text(formData, 'account').replace(/[-\s]/g, ''),
        holderName: text(formData, 'holderName'),
      });
    if (!parsed.success) {
      return { ok: false, message: '은행, 계좌번호(숫자 8~20자리), 예금주(2~30자)를 정확히 입력해 주세요.' };
    }

    const name = bankName(parsed.data.bankCode);
    if (!name) return { ok: false, message: '지원하지 않는 은행입니다.' };

    const data = {
      bankCode: parsed.data.bankCode,
      bankName: name,
      accountEnc: encrypt(parsed.data.account),
      accountTail4: accountTail4(parsed.data.account),
      holderNameEnc: encrypt(parsed.data.holderName),
      holderMasked: maskName(parsed.data.holderName),
      // 계좌 실명확인은 아직 mock 이다. 임의로 인증 성공 처리하지 않는다.
      verified: false,
      verifiedAt: null,
    };

    const before = await prisma.settlementAccount.findUnique({
      where: { creatorId },
      select: { bankCode: true, bankName: true, accountTail4: true, holderMasked: true, verified: true },
    });

    await prisma.settlementAccount.upsert({
      where: { creatorId },
      create: { id: newId(), creatorId, ...data },
      update: data,
    });

    /**
     * 돈이 나가는 계좌가 바뀌었다는 사실은 **반드시 흔적을 남긴다.**
     *
     * `SettlementAccount` 는 이력 테이블 없이 그 자리에서 덮어쓰는 구조라, 기록하지 않으면
     * "언제 어떤 계좌에서 무엇으로 바뀌었는지"가 어디에도 남지 않는다. 같은 테이블을 만지는
     * 관리자 경로에는 감사로그가 있는데 정작 당사자 경로에는 없었다.
     * 저장하는 값은 마스킹된 것만이다(은행코드 · 끝 4자리 · 예금주 마스킹).
     */
    await writeAudit({
      action: 'SETTLEMENT_ACCOUNT_UPDATE_BY_CREATOR',
      targetType: 'SettlementAccount',
      targetId: creatorId,
      before: before ?? null,
      after: {
        bankCode: data.bankCode,
        bankName: data.bankName,
        accountTail4: data.accountTail4,
        holderMasked: data.holderMasked,
        verified: false,
      },
    }).catch(() => undefined);

    // 계정 탈취로 계좌가 바뀌는 상황을 본인이 알아챌 수 있도록 알림을 남긴다.
    await notifyUser({
      userId,
      title: '정산 계좌가 변경되었습니다',
      body: `${data.bankName} ****${data.accountTail4} (예금주 ${data.holderMasked}) 로 변경되었습니다. 본인이 하지 않았다면 즉시 비밀번호를 바꾸고 고객센터로 문의해 주세요.`,
      linkUrl: '/studio/settlement?tab=account',
    }).catch(() => undefined);

    /**
     * 실명확인은 관리자가 수동으로 해야 하는데, 알림이 없으면 관리자는 계좌가 등록된 사실
     * 자체를 알 수 없다. 인증 전에는 정산 요청이 막혀 있으므로 이 알림이 없으면
     * 첫 정산이 영영 시작되지 않는다. (/admin/settlements 의 실명확인 대기 큐와 짝을 이룬다)
     */
    const profile = await prisma.creatorProfile.findUnique({
      where: { id: creatorId },
      select: { displayName: true, code: true },
    });
    await notifySuperAdmins({
      title: '정산 계좌 실명확인이 필요합니다',
      body: `${profile?.displayName ?? '크리에이터'}(${profile?.code ?? creatorId}) · ${data.bankName} ****${data.accountTail4} · 예금주 ${data.holderMasked}${before ? ' (기존 계좌에서 변경)' : ' (신규 등록)'}`,
      linkUrl: '/admin/settlements',
    }).catch(() => undefined);

    revalidatePath('/admin/settlements');

    revalidatePath('/studio/settlement/account');
    revalidatePath('/studio/settlement');
    return {
      ok: true,
      message: '정산 계좌를 저장했습니다. 예금주 실명확인은 통합 관리자 승인 후 완료됩니다. 변경 사실은 알림으로도 안내됩니다.',
    };
  });
}

// ===========================================================================
// 프로필
// ===========================================================================

export async function updateCreatorProfileAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    // 소개(description)는 후원샵 관리에서만 수정한다.
    // 여기서 함께 저장하면 프로필만 저장했을 때 후원샵 소개가 지워진다.
    const parsed = z
      .object({
        displayName: z.string().trim().min(1).max(30),
        channelName: z.string().trim().max(50),
        avatarUrl: imageUrlSchema,
      })
      .safeParse({
        displayName: text(formData, 'displayName'),
        channelName: text(formData, 'channelName'),
        avatarUrl: text(formData, 'avatarUrl'),
      });
    if (!parsed.success) {
      return {
        ok: false,
        message:
          '표시명(1~30자), 채널명(50자 이내)을 확인하고 아바타 주소는 http(s) 주소 또는 / 로 시작하는 경로로 입력해 주세요.',
      };
    }

    /**
     * 표시명·채널명도 후원 페이지에 그대로 노출되는 **공개 문자열**이다.
     *
     * 화면 안내는 "개인정보를 입력하지 마세요" 라고 하는데 정작 검증이 없어서, 전화번호나
     * 계좌번호를 표시명에 넣으면 그대로 공개됐다. 감사 문자 본문과 같은 기준을 적용한다.
     */
    const rules = await loadBannedWords(creatorId);
    for (const [label, value] of [
      ['표시명', parsed.data.displayName],
      ['채널명', parsed.data.channelName],
    ] as const) {
      if (!value) continue;
      const filtered = filterContent(value, { bannedWords: rules, maxLength: 50 });
      if (filtered.action === 'BLOCK') {
        return {
          ok: false,
          message: `${label}에 운영정책에 어긋나는 표현이 있어 저장할 수 없습니다.${filtered.reasons.length ? ` (${filtered.reasons.join(', ')})` : ''}`,
        };
      }
      if (filtered.containsPersonalInfo) {
        return { ok: false, message: `${label}에 전화번호·계좌번호 등 개인정보를 넣을 수 없습니다.` };
      }
    }

    await prisma.creatorProfile.update({
      where: { id: creatorId },
      data: {
        displayName: parsed.data.displayName,
        channelName: parsed.data.channelName || null,
        avatarUrl: parsed.data.avatarUrl || null,
      },
    });

    revalidatePath('/studio/profile');
    revalidatePath('/studio');
    return { ok: true, message: '프로필을 저장했습니다.' };
  });
}

/**
 * [6차 P1-2] 활동 카테고리 설정.
 *
 * 카테고리별 팬투표 랭킹은 이 값으로 묶는다. 예전에는 가입 신청서에서만 고를 수 있어, 카테고리 도입 전에
 * 승인된 크리에이터는 카테고리 랭킹에 들어갈 방법이 없었다.
 * 유리한 카테고리로 옮겨 다니며 순위를 만드는 것을 막기 위해, 한 번 정한 뒤에는 30일에 한 번만 바꿀 수 있다
 * (급한 변경은 최고관리자가 크리에이터 상세에서 바로 바꾼다).
 */
export async function updateContentCategoryAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const next = text(formData, 'contentCategory');
    if (!(CONTENT_CATEGORY_SLUGS as string[]).includes(next)) return { ok: false, message: '활동 카테고리를 골라 주세요.' };
    const cur = await prisma.creatorProfile.findUnique({ where: { id: creatorId }, select: { contentCategory: true, contentCategoryChangedAt: true } });
    if (!cur) return { ok: false, message: '채널 정보를 찾을 수 없습니다.' };
    if (cur.contentCategory === next) return { ok: true, message: '이미 이 카테고리입니다.' };
    if (cur.contentCategory && cur.contentCategoryChangedAt) {
      const nextAt = cur.contentCategoryChangedAt.getTime() + CATEGORY_CHANGE_DAYS * 86_400_000;
      if (Date.now() < nextAt) {
        const days = Math.ceil((nextAt - Date.now()) / 86_400_000);
        return { ok: false, message: `활동 카테고리는 ${CATEGORY_CHANGE_DAYS}일에 한 번 바꿀 수 있어요. ${days}일 뒤에 다시 바꿀 수 있습니다. (급하면 고객센터로 요청해 주세요)` };
      }
    }
    await prisma.creatorProfile.update({ where: { id: creatorId }, data: { contentCategory: next, contentCategoryChangedAt: new Date() } });
    revalidatePath('/studio/profile');
    revalidatePath('/studio/vote');
    revalidatePath('/vote');
    return { ok: true, message: `활동 카테고리를 '${categoryLabel(next)}'(으)로 정했습니다. 받은 표가 이 카테고리 랭킹에 함께 들어갑니다.` };
  });
}

/**
 * 크리에이터 비밀번호 변경.
 *
 * 정산 계좌 변경 알림이 "즉시 비밀번호를 바꾸고 고객센터로 문의해 주세요" 라고 안내하는데
 * 정작 바꿀 화면이 없었다. 계정 탈취를 감지한 사람이 할 수 있는 일이 아무것도 없던 셈이다.
 *
 * 규칙
 *  - 현재 비밀번호를 확인한다(세션 탈취만으로 비밀번호를 바꾸지 못하게 한다).
 *  - 변경하면 **본인 것을 포함한 전 세션을 폐기**한다. 침입자 세션을 끊는 것이 목적이므로
 *    본인이 다시 로그인하는 불편은 감수한다. (비밀번호 재설정 경로와 같은 규칙)
 *  - 남아 있는 비밀번호 재설정 링크도 함께 무효화한다.
 */
export async function changeCreatorPasswordAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (_creatorId, userId) => {
    /**
     * [SEC-2] 비밀번호는 **다듬지 않은 원문** 그대로 쓴다.
     * text() 는 앞뒤 공백을 지운다. 가입·로그인·재설정은 원문을 쓰므로, 여기서만 trim 하면
     * 끝에 공백이 들어간 비밀번호를 가진 사람은 현재 비밀번호 확인에서 늘 실패하고,
     * 새 비밀번호를 " abc…" 로 정하면 실제로는 "abc…" 가 저장되어 다음 로그인이 막힌다.
     */
    const current = rawPassword(formData, 'currentPassword');
    const next = rawPassword(formData, 'newPassword');
    const confirm = rawPassword(formData, 'newPasswordConfirm');

    if (!current) return { ok: false, message: '현재 비밀번호를 입력해 주세요.' };
    if (next.length < 8 || next.length > 72) {
      return { ok: false, message: '새 비밀번호는 8자 이상 72자 이내로 입력해 주세요.' };
    }
    if (next !== confirm) return { ok: false, message: '새 비밀번호가 서로 일치하지 않습니다.' };
    if (next === current) return { ok: false, message: '현재 비밀번호와 다른 값을 입력해 주세요.' };

    const user = await prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
    if (!user?.passwordHash) {
      return {
        ok: false,
        message: '소셜 로그인으로 가입한 계정은 비밀번호가 없습니다. 로그인 화면의 비밀번호 찾기로 설정해 주세요.',
      };
    }
    if (!(await verifyPassword(current, user.passwordHash))) {
      return { ok: false, message: '현재 비밀번호가 일치하지 않습니다.' };
    }

    const passwordHash = await hashPassword(next);
    const now = new Date();
    await prisma.$transaction([
      prisma.user.update({ where: { id: userId }, data: { passwordHash } }),
      prisma.userSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } }),
      prisma.passwordResetToken.updateMany({
        where: { userId, usedAt: null, expiresAt: { gt: now } },
        data: { expiresAt: now },
      }),
    ]);

    await writeAudit({
      // 접미사 _BY_CREATOR 로 "본인이 한 변경" 임을 표시한다. 감사로그 화면이 이 규칙을 읽는다.
      action: 'PASSWORD_CHANGE_BY_CREATOR',
      targetType: 'User',
      targetId: userId,
      after: { sessionsRevoked: true },
    }).catch(() => undefined);

    return {
      ok: true,
      message: '비밀번호를 변경했습니다. 보안을 위해 모든 기기에서 로그아웃되었으니 새 비밀번호로 다시 로그인해 주세요.',
    };
  });
}

/**
 * 후원 페이지 설정 (배너 · 소개).
 *
 * 라이브 링크와 방송중 스위치는 **SNS·라이브 탭**(updateSnsLinksAction)으로 분리했다.
 * 한 폼에 같이 두면 배너만 바꾸려고 저장했을 때 폼에 없는 라이브 필드가 함께 덮여 꺼진다.
 */
export async function updateDonationPageAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const bannerPreset = text(formData, 'bannerPreset');
    const parsed = z
      .object({
        bannerUrl: imageUrlSchema,
        description: z.string().trim().max(300),
      })
      .safeParse({
        bannerUrl: text(formData, 'bannerUrl'),
        description: text(formData, 'description'),
      });
    if (!parsed.success) {
      return {
        ok: false,
        message: '배너 주소는 http(s) 주소 또는 / 로 시작하는 경로, 소개는 300자 이내로 입력해 주세요.',
      };
    }

    // 기본 배너 프리셋을 골랐으면 프리셋을, '직접 입력'이면 입력한 주소를 사용한다.
    if (bannerPreset && bannerPreset !== 'custom' && !/^\/banners\/[a-z0-9-]+\.png$/.test(bannerPreset)) {
      return { ok: false, message: '배너 선택 값이 올바르지 않습니다.' };
    }
    const bannerUrl =
      bannerPreset === 'custom' ? parsed.data.bannerUrl || null : bannerPreset ? bannerPreset : null;

    await prisma.creatorProfile.update({
      where: { id: creatorId },
      data: { bannerUrl, description: parsed.data.description || null },
    });

    revalidatePath('/studio/settings');
    revalidatePath('/studio/profile');
    revalidatePath('/studio');
    revalidatePath('/c');
    return { ok: true, message: '후원페이지 설정을 저장했습니다.' };
  });
}

// ===========================================================================
// SNS 링크 · 플랫폼별 방송중 스위치
// ===========================================================================

/**
 * SNS 링크와 플랫폼별 "지금 방송 중" 스위치를 저장한다.
 *
 * 링크는 방송 여부와 무관하게 후원 페이지에 버튼으로 노출된다. 스위치를 켠 플랫폼은
 * 프로필에 ON AIR 배지가 붙고, 배지를 누르면 그 주소로 이동한다.
 * 유튜브와 인스타에 동시송출하는 크리에이터가 있으므로 스위치는 여러 개를 켤 수 있다.
 *
 * liveOn / livePlatform / liveUrl 은 여기서 파생시켜 함께 저장한다(deriveLiveState).
 * 네 컬럼을 매번 OR 로 묶게 하면 한 화면만 빠뜨려도 서로 어긋나기 때문이다.
 */
export async function updateSnsLinksAction(
  _prev: StudioActionState,
  formData: FormData,
): Promise<StudioActionState> {
  return withCreator(async (creatorId) => {
    const links: SnsLinkState[] = [];

    for (const platform of SNS_PLATFORMS) {
      const url = text(formData, platform.urlField);
      const live = checked(formData, platform.liveField);

      if (url.length > 300) {
        return { ok: false, message: `${platform.label} 링크가 너무 깁니다. 300자 이내로 입력해 주세요.` };
      }
      // 엉뚱한 주소가 저장되면 후원자가 빈 페이지로 이동한다. 호스트까지 확인한다.
      if (url && !platform.test(url)) {
        return { ok: false, message: `${platform.label} 링크는 ${platform.hostHint} 주소만 사용할 수 있습니다.` };
      }
      // 스위치만 켜고 주소가 없으면 배지가 갈 곳이 없다.
      if (live && !url) {
        return {
          ok: false,
          message: `${platform.label} 방송중 스위치를 켜려면 ${platform.label} 링크를 먼저 입력해 주세요.`,
        };
      }

      links.push({ platform, url, live });
    }

    const derived = deriveLiveState(links);
    const byField = (field: SnsLinkState['platform']['urlField']) =>
      links.find((l) => l.platform.urlField === field);

    await prisma.creatorProfile.update({
      where: { id: creatorId },
      data: {
        youtubeLiveUrl: byField('youtubeLiveUrl')?.url || null,
        instagramLiveUrl: byField('instagramLiveUrl')?.url || null,
        tiktokLiveUrl: byField('tiktokLiveUrl')?.url || null,
        facebookLiveUrl: byField('facebookLiveUrl')?.url || null,
        youtubeLive: Boolean(byField('youtubeLiveUrl')?.live),
        instagramLive: Boolean(byField('instagramLiveUrl')?.live),
        tiktokLive: Boolean(byField('tiktokLiveUrl')?.live),
        facebookLive: Boolean(byField('facebookLiveUrl')?.live),
        liveOn: derived.liveOn,
        livePlatform: derived.livePlatform,
        liveUrl: derived.liveUrl,
      },
    });

    revalidatePath('/studio/settings');
    revalidatePath('/studio/profile');
    revalidatePath('/studio');

    const liveLabels = links.filter((l) => l.live).map((l) => l.platform.label);
    return {
      ok: true,
      message:
        liveLabels.length > 0
          ? `SNS 링크를 저장했습니다. ${liveLabels.join(' · ')} 방송중 표시가 켜졌습니다.`
          : 'SNS 링크를 저장했습니다. 방송중 표시는 모두 꺼져 있습니다.',
    };
  });
}
