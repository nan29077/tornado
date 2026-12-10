'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { prisma } from '@/server/db';
import { writeAudit, requireAdmin } from '@/server/auth';
import { phoneHash } from '@/lib/crypto';
import { notifyUser } from '@/server/services/notifications';
import { newId, newCreatorCode } from '@/lib/id';
import { env } from '@/lib/env';
import { logger } from '@/lib/logger';
import { formatMoNumber } from '@/server/emma';
import { creatorStatusLabel } from '@/lib/labels';
import { closeOverlayConnections } from '@/server/services/overlay-connections';
import type { AdminActionState } from '@/components/admin/state';
import { issueMoNumberForCreator, reclaimMoNumberForCreator } from '@/server/services/mo-number-issue';
import { issueTemporaryPassword } from '@/server/services/password-reset';
import { hasDirectTriggerWrittenApproval } from '@/server/services/financial-approval';
import { resolvePolicy } from '@/server/services/limits';
import { verifyCreatorChannels } from '@/server/services/creator-application';
import { CONTENT_CATEGORY_SLUGS, categoryLabel } from '@/lib/video-hub';
import { createAdminInvite, revokeAdminInvite, ADMIN_INVITE_PERMISSIONS } from '@/server/services/admin-invite';
import { run, text, optText, money, optMoney, enumValue, requiredId, assertOperationAdmin, assertFinanceAdmin } from './shared';

/**
 * 회원 / 후원자 / 크리에이터 / 코드 / 관리자 권한 관련 서버 액션.
 * 모든 변경은 writeAudit 으로 변경 전/후 값을 남긴다.
 */

// =========================================================== 회원 상태

export async function updateUserStatus(_prev: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    const userId = requiredId(fd, 'userId', '회원');
    const status = enumValue(fd, 'status', ['ACTIVE', 'SUSPENDED', 'WITHDRAWN'] as const, '회원 상태');

    const before = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, status: true, role: true },
    });
    if (!before) throw new Error('회원을 찾을 수 없습니다.');
    if (before.id === admin.id) throw new Error('본인 계정의 상태는 변경할 수 없습니다.');
    if (before.status === status) throw new Error('이미 해당 상태입니다.');
    /**
     * 관리자 계정의 상태 변경은 최고관리자만 할 수 있다.
     *
     * 상태를 내리면 그 계정의 모든 세션이 즉시 무효화되고 재로그인도 막힌다.
     * 이 가드가 없으면 고객지원·재무 계정 하나로 **모든 최고관리자를 잠글 수 있다.**
     * (바로 아래 임시 비밀번호 발급에는 같은 가드가 이미 있었다)
     */
    if (before.role === 'ADMIN' && admin.adminPermission !== 'SUPER_ADMIN') {
      throw new Error('관리자 계정의 상태 변경은 SUPER_ADMIN 만 수행할 수 있습니다.');
    }
    /**
     * 크리에이터 계정의 정지·탈퇴는 **운영 권한** 이상만 가능하다.
     *
     * 바로 아래 `updateCreatorStatus` 는 "크리에이터의 수입이 그날로 끊기는 조치" 라는
     * 이유로 이미 운영 권한을 요구한다. 그런데 이쪽(회원 상태)으로 들어오면 같은 결과를
     * 낮은 등급으로 낼 수 있었다 — 상태를 내리면 세션이 전부 폐기되고 재로그인도 막히므로
     * 채널 운영이 그대로 멈춘다. 두 문을 같은 등급으로 맞춘다.
     * (일반 후원자 계정은 고객지원 업무 범위이므로 그대로 둔다)
     *
     * [SEC-B2] 예전에는 `status !== 'ACTIVE'` 일 때만 검사해서, 운영 권한이 정지시킨
     * 크리에이터를 고객지원(SUPPORT)이 **다시 활성화**할 수 있었다. 정지 해제도 운영 판단이므로
     * 크리에이터 계정의 상태 변경은 방향과 무관하게 운영 권한 이상을 요구한다.
     */
    if (before.role === 'CREATOR') {
      assertOperationAdmin(admin, '크리에이터 계정 상태 변경');
    }

    await prisma.user.update({ where: { id: userId }, data: { status } });
    if (status !== 'ACTIVE') {
      // 상태가 내려가면 활성 세션을 즉시 만료시킨다.
      await prisma.userSession.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }

    await writeAudit({
      adminUserId: admin.id,
      action: 'USER_STATUS_UPDATE',
      targetType: 'User',
      targetId: userId,
      before: { status: before.status },
      after: { status },
    });
    revalidatePath('/admin/users');
    /**
     * [11차 P2-1] 크리에이터 계정을 내리면 그 채널은 새 후원 · 팬투표 · 팬챗 구독 · 1:1 예약 · 샵 주문을 받지 않는다
     * (채널 심사 상태는 '승인' 그대로다). 관리자가 무엇이 멈추고 무엇이 남는지 알 수 있게 결과에 적어 준다.
     */
    if (before.role === 'CREATOR' && status !== 'ACTIVE') {
      return `${before.email ?? userId} 회원 상태를 변경했습니다. 이 계정의 크리에이터 채널은 지금부터 새 후원 · 팬투표 · 팬챗 구독 · 샵 주문을 받지 않습니다. 배정된 MO 번호는 그대로이므로, 번호까지 회수하려면 크리에이터 심사 상태를 '정지'로 바꿔 주세요.`;
    }
    return `${before.email ?? userId} 회원 상태를 변경했습니다.`;
  });
}

/**
 * 임시 비밀번호 발급.
 *
 * 고객센터 경로로 **본인 확인을 마친 뒤에만** 사용한다. 발급 즉시 기존 비밀번호는
 * 사용할 수 없게 되고, 해당 계정의 모든 세션이 끊기며, 살아 있던 재설정 링크도 무효가 된다.
 *
 * 발급된 비밀번호는 이 응답에서 **한 번만** 볼 수 있다(해시만 저장한다).
 * 감사 로그에도 비밀번호 원문은 남기지 않는다.
 */
export async function issueTemporaryPasswordAction(
  _prev: AdminActionState,
  fd: FormData,
): Promise<AdminActionState> {
  return run(async (admin) => {
    if (admin.adminPermission === 'READ_ONLY') throw new Error('읽기 전용 권한입니다.');
    const userId = requiredId(fd, 'userId', '회원');

    const target = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, status: true, deletedAt: true, role: true },
    });
    if (!target) throw new Error('회원을 찾을 수 없습니다.');
    if (target.deletedAt || target.status !== 'ACTIVE') {
      throw new Error('활성 상태의 계정에만 임시 비밀번호를 발급할 수 있습니다.');
    }
    if (target.id === admin.id) {
      throw new Error('본인 계정에는 임시 비밀번호를 발급할 수 없습니다.');
    }
    // 관리자 계정 비밀번호 초기화는 최고관리자만 할 수 있게 한다(권한 상승 경로 차단).
    if (target.role === 'ADMIN' && admin.adminPermission !== 'SUPER_ADMIN') {
      throw new Error('관리자 계정의 임시 비밀번호 발급은 SUPER_ADMIN 만 수행할 수 있습니다.');
    }
    /**
     * [SEC-B] 크리에이터 계정의 임시 비밀번호 발급은 운영 권한(OPERATION) 이상만 가능하다.
     * 크리에이터 계정을 넘겨받으면 정산 계좌 변경·후원 페이지 조작까지 이어지므로
     * 고객지원(SUPPORT) 등급의 본인확인만으로는 부족하다. (후원자 계정은 기존대로 SUPPORT 허용)
     */
    if (target.role === 'CREATOR') {
      assertOperationAdmin(admin, '크리에이터 계정 임시 비밀번호 발급');
    }

    const { password } = await issueTemporaryPassword(userId);

    await writeAudit({
      adminUserId: admin.id,
      action: 'USER_TEMP_PASSWORD_ISSUE',
      targetType: 'User',
      targetId: userId,
      after: { email: target.email, sessionsRevoked: true },
    });
    revalidatePath('/admin/users');
    return {
      message: `${target.email ?? userId} 계정의 임시 비밀번호를 발급했습니다. 이 값은 지금 화면에서만 확인할 수 있습니다.`,
      detail: { tempPassword: password },
    };
  });
}

// =========================================================== 후원자

/**
 * 전화번호로 후원자 정확히 찾기 (A-9).
 *
 * 왜 검색창(GET)과 따로 두는가
 * ---------------------------
 * 목록의 필터는 GET 폼이라 입력값이 그대로 주소창에 실린다. 고객센터 직원이 민원인의
 * 전체 번호를 넣으면 `?q=01098765432` 가 되어 **웹서버 접근로그·브라우저 방문기록·
 * 외부로 나가는 Referer 헤더**에 평문 전화번호가 남는다. 화면에서는 마스킹해 놓고
 * 주소창으로 유출되면 마스킹은 의미가 없다.
 *
 * 그래서 전체 번호 조회는 POST(서버 액션)로만 받고, 찾으면 **후원자 상세로 보낸다.**
 * 주소에는 번호가 아니라 내부 ID 만 남는다. 번호 원문은 저장하지 않으므로 HMAC 해시로 대조한다.
 */
export async function findDonorByPhoneAction(
  _prev: AdminActionState,
  fd: FormData,
): Promise<AdminActionState> {
  let target: string | null = null;
  try {
    // 조회 기능이라 읽기 전용 등급도 쓸 수 있어야 한다(변경이 아니다).
    await requireAdmin();
    const digits = text(fd, 'phone').replace(/[^0-9]/g, '');
    if (!/^01[0-9]{8,9}$/.test(digits)) {
      throw new Error('휴대전화번호 전체를 입력해 주세요. (예: 010-9876-5432)');
    }
    const donor = await prisma.donorProfile.findFirst({
      where: { phoneHash: phoneHash(digits), retiredAt: null },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (!donor) return { ok: false, message: '해당 번호로 등록된 후원자를 찾을 수 없습니다.' };
    target = donor.id;
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : '조회 중 오류가 발생했습니다.' };
  }
  // redirect 는 내부적으로 예외를 던진다. 위 try 안에서 부르면 catch 가 삼켜 버린다.
  redirect(`/admin/donors/${target}`);
}

export async function unlockDonor(_prev: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    /**
     * 결제 실패 잠금은 "남의 계좌로 반복 결제를 시도한" 흔적일 수 있다. 해제는 위험 판단이므로
     * 고객지원(SUPPORT)이 아니라 운영 권한 이상이 한다(4차 점검 정책).
     */
    assertOperationAdmin(admin, '후원자 결제 실패 잠금 해제');
    const donorId = requiredId(fd, 'donorId', '후원자');
    const before = await prisma.donorProfile.findUnique({
      where: { id: donorId },
      select: { id: true, phoneMasked: true, failCount: true, lockedUntil: true },
    });
    if (!before) throw new Error('후원자를 찾을 수 없습니다.');

    await prisma.donorProfile.update({
      where: { id: donorId },
      data: { lockedUntil: null, failCount: 0 },
    });
    await writeAudit({
      adminUserId: admin.id,
      action: 'DONOR_UNLOCK',
      targetType: 'DonorProfile',
      targetId: donorId,
      before: { lockedUntil: before.lockedUntil, failCount: before.failCount },
      after: { lockedUntil: null, failCount: 0 },
    });
    revalidatePath('/admin/donors');
    revalidatePath(`/admin/donors/${donorId}`);
    return `${before.phoneMasked} 후원자의 결제 실패 잠금을 해제했습니다.`;
  });
}

export async function setDonorBlock(_prev: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    const donorId = requiredId(fd, 'donorId', '후원자');
    const next = enumValue(fd, 'next', ['BLOCK', 'UNBLOCK'] as const, '처리 구분');
    const reason = optText(fd, 'reason');
    if (next === 'BLOCK' && (!reason || reason.length < 2)) {
      throw new Error('이용 제한 사유를 2자 이상 입력해 주세요.');
    }
    // 제한은 고객지원도 즉시 걸 수 있어야 하지만(피해 확산 차단), 해제는 운영 판단이다.
    if (next === 'UNBLOCK') assertOperationAdmin(admin, '후원자 이용 제한 해제');

    const before = await prisma.donorProfile.findUnique({
      where: { id: donorId },
      select: { id: true, phoneMasked: true, blockedAt: true, blockedReason: true },
    });
    if (!before) throw new Error('후원자를 찾을 수 없습니다.');

    const after =
      next === 'BLOCK'
        ? { blockedAt: new Date(), blockedReason: reason }
        : { blockedAt: null, blockedReason: null };

    await prisma.donorProfile.update({ where: { id: donorId }, data: after });
    await writeAudit({
      adminUserId: admin.id,
      action: next === 'BLOCK' ? 'DONOR_BLOCK' : 'DONOR_UNBLOCK',
      targetType: 'DonorProfile',
      targetId: donorId,
      before: { blockedAt: before.blockedAt, blockedReason: before.blockedReason },
      after,
    });
    revalidatePath('/admin/donors');
    revalidatePath(`/admin/donors/${donorId}`);
    return next === 'BLOCK'
      ? `${before.phoneMasked} 후원자의 이용을 제한했습니다.`
      : `${before.phoneMasked} 후원자의 이용 제한을 해제했습니다.`;
  });
}

export async function updateDonorLimitsByAdmin(_prev: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    const donorId = requiredId(fd, 'donorId', '후원자');
    const dailyLimit = optMoney(fd, 'dailyLimit', '일일 한도');
    const monthlyLimit = optMoney(fd, 'monthlyLimit', '월간 한도');
    if (dailyLimit !== null && monthlyLimit !== null && dailyLimit > monthlyLimit) {
      throw new Error('일일 한도는 월간 한도보다 클 수 없습니다.');
    }
    if ((dailyLimit !== null && dailyLimit <= 0n) || (monthlyLimit !== null && monthlyLimit <= 0n)) {
      throw new Error('한도는 0원보다 커야 합니다. 이용을 막으려면 [이용 제한]을 사용해 주세요.');
    }

    /**
     * **개인 한도는 전역 정책을 넘을 수 없다.**
     *
     * `checkLimits` 는 개인값이 있으면 정책보다 우선 적용한다. 그래서 상한 검증이 없으면
     * 관리자 화면에서 특정 후원자의 한도를 15자리까지 올려 플랫폼 한도 정책을 무제한으로
     * 우회시킬 수 있었다. 후원자 본인 화면(actions/donor.ts)은 이미 정책 초과를 막고 있으니
     * 관리자 경로도 같은 기준을 따른다. 정말 필요하면 전역 정책 자체를 바꿔야 한다.
     */
    const policy = await resolvePolicy(null, donorId);
    if (dailyLimit !== null && dailyLimit > policy.donorDailyLimit) {
      throw new Error(
        `일일 한도는 전역 정책(${policy.donorDailyLimit.toString()}원)을 넘을 수 없습니다. ` +
          '더 높이려면 한도 정책을 변경해 주세요.',
      );
    }
    if (monthlyLimit !== null && monthlyLimit > policy.donorMonthlyLimit) {
      throw new Error(
        `월간 한도는 전역 정책(${policy.donorMonthlyLimit.toString()}원)을 넘을 수 없습니다. ` +
          '더 높이려면 한도 정책을 변경해 주세요.',
      );
    }

    const before = await prisma.donorProfile.findUnique({
      where: { id: donorId },
      select: { id: true, phoneMasked: true, dailyLimit: true, monthlyLimit: true },
    });
    if (!before) throw new Error('후원자를 찾을 수 없습니다.');

    await prisma.donorProfile.update({ where: { id: donorId }, data: { dailyLimit, monthlyLimit } });
    await writeAudit({
      adminUserId: admin.id,
      action: 'DONOR_LIMIT_UPDATE',
      targetType: 'DonorProfile',
      targetId: donorId,
      before: { dailyLimit: before.dailyLimit, monthlyLimit: before.monthlyLimit },
      after: { dailyLimit, monthlyLimit },
    });
    revalidatePath('/admin/donors');
    revalidatePath(`/admin/donors/${donorId}`);
    return `${before.phoneMasked} 후원자의 개인 한도를 저장했습니다.`;
  });
}

// =========================================================== 크리에이터 심사

export async function updateCreatorStatus(_prev: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    // 승인 취소·정지는 크리에이터의 수입이 그날로 끊기는 조치다. 고객지원 권한으로 할 일이 아니다.
    assertOperationAdmin(admin, '크리에이터 심사 상태 변경');
    const creatorId = requiredId(fd, 'creatorId', '크리에이터');
    const status = enumValue(fd, 'status', ['PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED'] as const, '심사 상태');

    /**
     * 반려·정지 사유.
     *
     * 크리에이터 상태 안내 화면은 "사유 확인은 고객센터로" 라고 안내했지만 사유를 담을 곳이
     * 아예 없어서, 반려된 사람은 무엇을 고쳐야 하는지 알 수 없었다. 사유는 알림 본문과
     * 상태 안내 화면에 그대로 노출되므로 반드시 사람이 읽을 문장으로 받는다.
     */
    const reasonInput = optText(fd, 'reason');
    if ((status === 'REJECTED' || status === 'SUSPENDED') && !reasonInput) {
      throw new Error('반려·정지는 사유를 입력해야 합니다. 크리에이터에게 그대로 전달됩니다.');
    }
    if (reasonInput && reasonInput.length > 300) {
      throw new Error('사유는 300자 이내로 입력해 주세요.');
    }

    const before = await prisma.creatorProfile.findUnique({
      where: { id: creatorId },
      select: {
        id: true, userId: true, displayName: true, status: true,
        approvedAt: true, suspendedAt: true, rejectReason: true,
      },
    });
    if (before && before.status === status) throw new Error('이미 같은 심사 상태입니다.');
    if (!before) throw new Error('크리에이터를 찾을 수 없습니다.');
    /**
     * [10차 P2-2] 탈퇴했거나 이용이 정지된 계정은 승인하지 않는다.
     * 승인하면 로그인할 수 없는 계정에 MO 번호가 발급되고 후원 문자가 그 번호로 결제된다.
     */
    if (status === 'APPROVED') {
      const owner = await prisma.user.findUnique({ where: { id: before.userId }, select: { status: true, deletedAt: true } });
      if (!owner || owner.status !== 'ACTIVE' || owner.deletedAt) {
        throw new Error(
          owner?.status === 'WITHDRAWN' || owner?.deletedAt
            ? '탈퇴한 회원의 신청이라 승인할 수 없습니다.'
            : '이용이 정지된 회원 계정이라 승인할 수 없습니다. 먼저 회원 상태를 확인해 주세요.',
        );
      }
    }

    const now = new Date();
    const data =
      status === 'APPROVED'
        ? // 승인으로 돌아가면 옛 반려 사유는 지운다. 남겨 두면 승인된 채널에 반려 안내가 뜬다.
          { status, approvedAt: before.approvedAt ?? now, suspendedAt: null, rejectReason: null, reviewNote: null, reviewRequestedAt: null }
        : status === 'SUSPENDED'
          ? { status, suspendedAt: now, rejectReason: reasonInput }
          : { status, rejectReason: reasonInput ?? null };

    /**
     * 상태 전이를 **원자적으로** 한다.
     *
     * 예전에는 위에서 읽은 `before.status` 로만 검사하고 무조건 update 했다. 읽기와 쓰기
     * 사이가 비어 있어서, 관리자가 [승인]을 두 번 빠르게 누르거나 두 관리자가 동시에
     * 처리하면 **두 요청이 모두 가드를 통과**했다. 승인 경로는 그 뒤에 MO 번호를 발급하므로
     * 한 크리에이터에게 전용번호가 두 개 붙고(각각 다른 서브번호라 번호 유니크 제약에도
     * 걸리지 않는다), 매월 회선 비용이 두 배로 나가며 스튜디오에 표시되는 번호가
     * 실행할 때마다 달라진다.
     *
     * `where` 에 이전 상태를 함께 걸어 **먼저 도착한 요청만 통과**시킨다.
     */
    const moved = await prisma.creatorProfile.updateMany({
      where: { id: creatorId, status: before.status },
      data,
    });
    if (moved.count === 0) {
      throw new Error('다른 관리자가 방금 이 크리에이터의 상태를 바꿨습니다. 새로고침 후 다시 확인해 주세요.');
    }

    /**
     * (2026-11-17) 승인 = 일반회원 → 크리에이터 전환.
     * 신청 단계에서는 계정을 일반회원(DONOR)으로 두므로, 승인할 때 역할을 바꾼다.
     * 관리자 계정은 건드리지 않는다(신청 단계에서 이미 차단).
     */
    let ownerRole: string | null = null;
    if (status === 'APPROVED') {
      await prisma.user.updateMany({ where: { id: before.userId, role: 'DONOR' }, data: { role: 'CREATOR' } });
      // [6차 P1-4] 승인 = 신청서의 채널을 확인한 것 → 확인 대기 채널을 모두 확인 처리한다
      await prisma.$transaction((tx) => verifyCreatorChannels(tx, creatorId)).catch((e) => logger.warn('채널 확인 처리 실패', { creatorId, message: (e as Error).message }));
    } else {
      ownerRole = (await prisma.user.findUnique({ where: { id: before.userId }, select: { role: true } }))?.role ?? null;
    }

    /**
     * 정지·반려는 **즉시** 효력이 있어야 한다.
     *
     * 예전에는 status 만 바꾸고 끝냈다. 세션은 `requireCreator()` 가 다시 호출될 때에야
     * 폐기되고, 이미 열려 있던 OBS 오버레이 연결은 그대로 살아 있어서 정지된 채널에
     * 후원 연출이 계속 재생됐다. 접속을 끊는 것까지가 정지 처리다.
     */
    if (status !== 'APPROVED' && before.status === 'APPROVED') {
      await prisma.userSession
        .updateMany({
          where: { userId: before.userId, revokedAt: null },
          data: { revokedAt: now },
        })
        .catch((e) => {
          logger.warn('크리에이터 상태 변경 시 세션 폐기 실패', { creatorId, message: (e as Error).message });
          return null;
        });
      try {
        // 방송용·미리보기용 연결을 모두 끊는다.
        closeOverlayConnections(creatorId, 'broadcast');
        closeOverlayConnections(creatorId, 'preview');
      } catch (e) {
        logger.warn('크리에이터 상태 변경 시 오버레이 연결 종료 실패', { creatorId, message: (e as Error).message });
      }
    }

    /**
     * 승인과 동시에 MO 서브번호를 발급한다.
     *
     * 뒤 4자리는 인포뱅크 승인 없이 우리가 직접 부여하므로, 관리자가 따로 배정해 줄 때까지
     * 기다릴 이유가 없다. 승인 즉시 후원을 받을 수 있게 한다.
     *
     * 실패해도 승인 자체는 되돌리지 않는다. 대표번호 계약 전이거나 번호가 소진된 상황에서
     * 심사 승인까지 막히면 운영이 멈춘다. 대신 결과를 관리자에게 문장으로 알려 준다.
     */
    let numberNotice = '';
    if (status === 'APPROVED') {
      try {
        const issued = await issueMoNumberForCreator(creatorId);
        numberNotice = issued.reused
          ? ` (기존 배정 번호 ${formatMoNumber(issued.phoneNumber)} 유지)`
          : issued.replaced
            ? ` 구 체계 번호 ${formatMoNumber(issued.replaced)} 을(를) 회수하고 ${formatMoNumber(issued.phoneNumber)} 으로 재발급했습니다. 크리에이터에게 방송 안내 문구 교체를 알려 주세요.`
            : ` MO 번호 ${formatMoNumber(issued.phoneNumber)} 을(를) 발급했습니다.`;
      } catch (e) {
        numberNotice = ` (MO 번호 자동 발급 실패: ${(e as Error).message} — 관리자 화면에서 수동 배정해 주세요)`;
        logger.warn('크리에이터 승인 후 MO 번호 자동 발급 실패', {
          creatorId,
          message: (e as Error).message,
        });
      }
    }

    /**
     * 승인이 풀리면(정지·반려·대기) 번호를 회수한다.
     * 배정을 남겨 두면 정지된 채널로 후원 문자가 계속 들어와 결제가 일어난다.
     */
    if (before.status === 'APPROVED' && status !== 'APPROVED') {
      const reclaimed = await reclaimMoNumberForCreator(creatorId, `심사 상태 ${status} 로 변경`).catch((e) => {
        logger.warn('크리에이터 상태 변경 시 MO 번호 회수 실패', { creatorId, message: (e as Error).message });
        return 0;
      });
      if (reclaimed > 0) numberNotice = ' 배정된 MO 번호는 회수했습니다.';
    }

    /**
     * 알림 본문은 사람이 읽는 문장이다.
     * 예전에는 `SUSPENDED(으)로 변경되었습니다` 처럼 영문 enum 이 그대로 나갔고, 사유도 없었다.
     */
    await notifyUser({
      userId: before.userId,
      title: status === 'APPROVED' ? '크리에이터 승인이 완료되었습니다' : '크리에이터 심사 상태가 변경되었습니다',
      body:
        status === 'APPROVED'
          ? '이제 크리에이터 관리자에서 후원페이지와 방송 연동을 설정할 수 있습니다.'
          : `${before.displayName}님의 심사 상태가 '${creatorStatusLabel[status].text}' 로 변경되었습니다.${
              reasonInput ? ` 사유: ${reasonInput}` : ''
            }`,
      // 아직 일반회원(전환 신청 중)이면 스튜디오가 아니라 마이페이지의 신청 화면으로 보낸다
      linkUrl: status === 'APPROVED' || ownerRole === 'CREATOR' ? '/studio' : '/my/creator',
    });
    await writeAudit({
      adminUserId: admin.id,
      action: 'CREATOR_STATUS_UPDATE',
      targetType: 'CreatorProfile',
      targetId: creatorId,
      before: {
        status: before.status,
        approvedAt: before.approvedAt,
        suspendedAt: before.suspendedAt,
        rejectReason: before.rejectReason,
      },
      after: data,
    });
    revalidatePath('/admin/creators');
    revalidatePath(`/admin/creators/${creatorId}`);
    return status === 'APPROVED'
      ? `${before.displayName} 님을 승인했습니다.${numberNotice}`
      : `${before.displayName} 님의 심사 상태를 변경했습니다.${numberNotice}`;
  });
}

/**
 * 보완요청 (2026-11-17).
 * 심사 상태는 PENDING 그대로 두고 사유만 남긴다. 신청자는 마이페이지에서 고쳐 다시 제출한다.
 */
/** [6차 P1-4] 스튜디오에서 새로 넣은 채널을 확인(본인 채널 맞음) 처리하거나, 확인 대기 채널을 지운다 */
export async function reviewCreatorChannelAction(_prev: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    assertOperationAdmin(admin, '채널 확인');
    const creatorId = requiredId(fd, 'creatorId', '크리에이터');
    const channelId = requiredId(fd, 'channelId', '채널');
    const decision = text(fd, 'decision');
    const ch = await prisma.creatorChannel.findFirst({ where: { id: channelId, creatorId }, select: { id: true, url: true, verifiedAt: true, creator: { select: { userId: true } } } });
    if (!ch) throw new Error('채널을 찾을 수 없습니다.');
    if (decision === 'remove') {
      if (ch.verifiedAt) throw new Error('확인된 채널은 여기서 지울 수 없습니다.');
      await prisma.creatorChannel.delete({ where: { id: ch.id } });
      await notifyUser({ userId: ch.creator.userId, title: '등록한 채널이 반려되었습니다', body: `${ch.url} — 본인 채널로 확인되지 않아 등록되지 않았습니다. 문의는 고객센터로 부탁드립니다.`, linkUrl: '/studio/shop' }).catch(() => undefined);
    } else {
      await prisma.$transaction((tx) => verifyCreatorChannels(tx, creatorId, ch.id));
      await notifyUser({ userId: ch.creator.userId, title: '채널 확인이 완료되었습니다', body: `${ch.url} — 이제 샵 영상과 채널 링크에 반영됩니다.`, linkUrl: '/studio/shop' }).catch(() => undefined);
    }
    await writeAudit({ adminUserId: admin.id, action: decision === 'remove' ? 'CREATOR_CHANNEL_REJECT' : 'CREATOR_CHANNEL_VERIFY', targetType: 'CreatorChannel', targetId: ch.id, after: { url: ch.url } });
    revalidatePath(`/admin/creators/${creatorId}`);
    return decision === 'remove' ? '확인 대기 채널을 지웠습니다.' : '채널을 확인 처리했습니다. 샵에 반영됩니다.';
  });
}

/** [6차 P1-2] 활동 카테고리를 관리자가 바로 바꾼다 (크리에이터의 30일 제한과 무관) */
export async function updateCreatorCategoryAction(_prev: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    assertOperationAdmin(admin, '활동 카테고리 변경');
    const creatorId = requiredId(fd, 'creatorId', '크리에이터');
    const raw = text(fd, 'contentCategory');
    const next = raw === '' ? null : raw;
    if (next && !(CONTENT_CATEGORY_SLUGS as string[]).includes(next)) throw new Error('활동 카테고리를 다시 골라 주세요.');
    const before = await prisma.creatorProfile.findUnique({ where: { id: creatorId }, select: { contentCategory: true } });
    if (!before) throw new Error('크리에이터를 찾을 수 없습니다.');
    await prisma.creatorProfile.update({ where: { id: creatorId }, data: { contentCategory: next } });
    await writeAudit({ adminUserId: admin.id, action: 'CREATOR_CATEGORY_UPDATE', targetType: 'CreatorProfile', targetId: creatorId, before: { contentCategory: before.contentCategory }, after: { contentCategory: next } });
    revalidatePath(`/admin/creators/${creatorId}`);
    revalidatePath('/vote');
    return next ? `활동 카테고리를 '${categoryLabel(next)}'(으)로 바꿨습니다.` : '활동 카테고리를 비웠습니다.';
  });
}

export async function requestCreatorRevision(_prev: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    assertOperationAdmin(admin, '크리에이터 보완요청');
    const creatorId = requiredId(fd, 'creatorId', '크리에이터');
    const note = optText(fd, 'note');
    if (!note) throw new Error('보완할 내용을 입력해 주세요. 신청자에게 그대로 전달됩니다.');
    if (note.length > 500) throw new Error('보완요청은 500자 이내로 입력해 주세요.');
    const before = await prisma.creatorProfile.findUnique({
      where: { id: creatorId },
      select: { id: true, userId: true, displayName: true, status: true, reviewNote: true },
    });
    if (!before) throw new Error('크리에이터를 찾을 수 없습니다.');
    if (before.status !== 'PENDING') throw new Error('심사 대기 중인 신청에만 보완요청을 보낼 수 있습니다.');
    const now = new Date();
    const moved = await prisma.creatorProfile.updateMany({
      where: { id: creatorId, status: 'PENDING' },
      data: { reviewNote: note, reviewRequestedAt: now },
    });
    if (moved.count === 0) throw new Error('다른 관리자가 방금 상태를 바꿨습니다. 새로고침 후 확인해 주세요.');
    const role = (await prisma.user.findUnique({ where: { id: before.userId }, select: { role: true } }))?.role;
    await notifyUser({
      userId: before.userId,
      title: '크리에이터 신청에 보완이 필요합니다',
      body: `보완 요청: ${note}`,
      linkUrl: role === 'CREATOR' ? '/studio' : '/my/creator',
    });
    await writeAudit({
      adminUserId: admin.id,
      action: 'CREATOR_REVISION_REQUEST',
      targetType: 'CreatorProfile',
      targetId: creatorId,
      before: { reviewNote: before.reviewNote },
      after: { reviewNote: note },
    });
    revalidatePath('/admin/creators');
    revalidatePath(`/admin/creators/${creatorId}`);
    return `${before.displayName} 님에게 보완요청을 보냈습니다.`;
  });
}

export async function updateCreatorPaymentMode(_prev: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    /**
     * 결제 모드는 MO 수신 즉시 결제(DIRECT_TRIGGER)를 켜고 끄는 스위치다.
     * 심사 상태 변경·코드 재발급보다 훨씬 민감한데 가드가 없어 고객지원(SUPPORT) 권한으로도
     * 바꿀 수 있었다. 같은 파일의 다른 운영 액션과 같은 등급으로 맞춘다.
     */
    assertOperationAdmin(admin, '크리에이터 결제 모드 변경');
    const creatorId = requiredId(fd, 'creatorId', '크리에이터');
    const raw = text(fd, 'paymentMode');
    if (!['', 'CONFIRM_LINK', 'DIRECT_TRIGGER'].includes(raw)) throw new Error('결제 모드 값이 올바르지 않습니다.');
    const paymentMode = raw === '' ? null : (raw as 'CONFIRM_LINK' | 'DIRECT_TRIGGER');

    if (paymentMode === 'DIRECT_TRIGGER') {
      // 환경변수(ALLOW_DIRECT_TRIGGER)만으로는 열지 않는다. DB 에 금융사 서면승인
      // 레코드가 실제로 있는 경우에만 허용한다(M-3).
      if (!env.safety.allowDirectTrigger || !(await hasDirectTriggerWrittenApproval())) {
        throw new Error('금융사 서면승인이 등록되지 않아 즉시형 결제를 활성화할 수 없습니다.');
      }
    }

    const before = await prisma.creatorProfile.findUnique({
      where: { id: creatorId },
      select: { id: true, displayName: true, paymentMode: true },
    });
    if (!before) throw new Error('크리에이터를 찾을 수 없습니다.');

    await prisma.creatorProfile.update({ where: { id: creatorId }, data: { paymentMode } });
    await writeAudit({
      adminUserId: admin.id,
      action: 'CREATOR_PAYMENT_MODE_UPDATE',
      targetType: 'CreatorProfile',
      targetId: creatorId,
      before: { paymentMode: before.paymentMode },
      after: { paymentMode, allowDirectTrigger: env.safety.allowDirectTrigger },
    });
    revalidatePath(`/admin/creators/${creatorId}`);
    return `${before.displayName} 님의 결제 모드를 ${paymentMode ?? '전역 설정'} 으로 변경했습니다.`;
  });
}


// =========================================================== 크리에이터 1건 후원금 허용 범위

/**
 * [P2-15] 크리에이터별 1건 상한은 전역 한도 정책(GLOBAL DonationLimitPolicy.maxAmount)을 넘을 수 없다.
 * 전역 정책은 재무가 금융사·결제사 한도에 맞춰 정한 값이다. 채널 설정으로 그 위를 열면
 * 한도 검사(limits.ts)와 화면 안내가 서로 다른 상한을 말하게 된다.
 */
async function assertWithinGlobalMax(maxAmount: bigint): Promise<void> {
  const global = await resolvePolicy(null, null);
  if (maxAmount > global.maxAmount) {
    throw new Error(
      `1건 최대 후원금은 전역 한도 정책의 1건 상한(${global.maxAmount.toString()}원)을 넘을 수 없습니다. ` +
        '상한을 올리려면 [한도 정책]에서 전역 값을 먼저 변경해 주세요.',
    );
  }
}

/** 크리에이터의 donationAmount 를 [min, max] 범위 안으로 보정한다. */
function clampAmount(amount: bigint, min: bigint, max: bigint): bigint {
  if (amount < min) return min;
  if (amount > max) return max;
  return amount;
}

/**
 * 크리에이터 1명의 1건 후원금 허용 범위(최소/최대)를 변경한다.
 * 현재 설정된 1건 후원금이 새 범위를 벗어나면 범위 안으로 자동 보정한다.
 */
export async function updateCreatorAmountBounds(_prev: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    /**
     * [P2-15] 1건 후원금 범위는 돈 관련 정책이다(SET-H: 최고관리자·재무만).
     * 예전에는 등급 가드가 없어 고객지원 계정으로도 특정 채널의 1건 상한을 올릴 수 있었다.
     */
    assertFinanceAdmin(admin, '1건 후원금 허용 범위 변경');
    const creatorId = requiredId(fd, 'creatorId', '크리에이터');
    const minAmount = money(fd, 'minAmount', '1건 최소 후원금', { min: 100n });
    const maxAmount = money(fd, 'maxAmount', '1건 최대 후원금', { min: 100n });
    if (minAmount > maxAmount) throw new Error('최소 금액이 최대 금액보다 클 수 없습니다.');
    await assertWithinGlobalMax(maxAmount);

    const before = await prisma.creatorProfile.findUnique({
      where: { id: creatorId },
      select: { id: true, displayName: true, minAmount: true, maxAmount: true, donationAmount: true },
    });
    if (!before) throw new Error('크리에이터를 찾을 수 없습니다.');

    const donationAmount = clampAmount(before.donationAmount, minAmount, maxAmount);
    const clamped = donationAmount !== before.donationAmount;

    await prisma.creatorProfile.update({
      where: { id: creatorId },
      data: { minAmount, maxAmount, donationAmount },
    });
    await writeAudit({
      adminUserId: admin.id,
      action: 'CREATOR_AMOUNT_BOUNDS_UPDATE',
      targetType: 'CreatorProfile',
      targetId: creatorId,
      before: { minAmount: before.minAmount, maxAmount: before.maxAmount, donationAmount: before.donationAmount },
      after: { minAmount, maxAmount, donationAmount },
    });
    revalidatePath(`/admin/creators/${creatorId}`);
    revalidatePath('/admin/creators');
    return clamped
      ? `${before.displayName} 님의 허용 범위를 변경했고, 1건 후원금을 범위에 맞게 ${donationAmount.toString()}원으로 보정했습니다.`
      : `${before.displayName} 님의 1건 후원금 허용 범위를 변경했습니다.`;
  });
}

/**
 * 모든 크리에이터의 1건 후원금 허용 범위를 공통으로 일괄 적용한다.
 * 범위를 벗어난 크리에이터의 1건 후원금은 범위 안으로 자동 보정한다.
 */
export async function applyGlobalAmountBounds(_prev: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    const minAmount = money(fd, 'minAmount', '1건 최소 후원금', { min: 100n });
    const maxAmount = money(fd, 'maxAmount', '1건 최대 후원금', { min: 100n });
    if (minAmount > maxAmount) throw new Error('최소 금액이 최대 금액보다 클 수 없습니다.');

    /**
     * 되돌릴 수 없는 일괄 변경이므로 권한을 제한하고, 대상도 승인된 크리에이터로 좁힌다.
     * 예전에는 where 없이 전 행을 덮어써 반려·정지 채널까지 함께 바뀌었고, 개별 조정값도 한 번에 사라졌다.
     *
     * [P2-15] 개별 변경(updateCreatorAmountBounds)과 같은 등급으로 맞춘다. 1건 후원금 범위는
     * 돈 관련 정책이므로 SET-H 규칙대로 **최고관리자·재무**만 바꾼다(한도 정책 변경과 동일).
     */
    assertFinanceAdmin(admin, '1건 후원금 허용 범위 전체 일괄 적용');
    await assertWithinGlobalMax(maxAmount);

    const scope = { status: 'APPROVED' as const };
    const result = await prisma.$transaction(async (tx) => {
      const total = await tx.creatorProfile.count({ where: scope });
      await tx.creatorProfile.updateMany({ where: scope, data: { minAmount, maxAmount } });
      const below = await tx.creatorProfile.updateMany({
        where: { ...scope, donationAmount: { lt: minAmount } },
        data: { donationAmount: minAmount },
      });
      const above = await tx.creatorProfile.updateMany({
        where: { ...scope, donationAmount: { gt: maxAmount } },
        data: { donationAmount: maxAmount },
      });
      return { total, clamped: below.count + above.count };
    });

    await writeAudit({
      adminUserId: admin.id,
      action: 'CREATOR_AMOUNT_BOUNDS_APPLY_ALL',
      targetType: 'CreatorProfile',
      targetId: 'ALL',
      after: { minAmount, maxAmount, appliedTo: result.total, clamped: result.clamped },
    });
    revalidatePath('/admin/creators');
    revalidatePath('/studio/settings');
    return `크리에이터 ${result.total}명 전체에 1건 후원금 허용 범위 ${minAmount.toString()}원 ~ ${maxAmount.toString()}원을 적용했습니다.` +
      (result.clamped > 0 ? ` 범위를 벗어난 ${result.clamped}명의 1건 후원금을 자동 보정했습니다.` : '');
  });
}

// =========================================================== 정산 계좌 실명확인

/**
 * 정산 계좌 실명확인 처리.
 *
 * 예금주 실명확인 API 가 아직 연동 전이라, 통합 관리자가 증빙(사업자등록증·통장사본 등)을
 * 확인한 뒤 수동으로 인증 상태를 전환한다. 인증되지 않은 계좌로는 정산을 요청할 수 없다.
 * 계좌를 변경하면 저장 시점에 verified 가 다시 false 로 내려가므로 재확인이 필요하다.
 */
export async function setSettlementAccountVerified(
  _prev: AdminActionState,
  fd: FormData,
): Promise<AdminActionState> {
  return run(async (admin) => {
    // 거부목록이 아니라 허용목록으로. (shared.ts 의 설계 원칙)
    assertFinanceAdmin(admin, '정산 계좌 실명확인');
    const creatorId = requiredId(fd, 'creatorId', '크리에이터');
    const verified = text(fd, 'verified') === 'true';

    const before = await prisma.settlementAccount.findUnique({
      where: { creatorId },
      select: { id: true, verified: true, verifiedAt: true, bankName: true, accountTail4: true, holderMasked: true },
    });
    if (!before) throw new Error('등록된 정산 계좌가 없습니다. 크리에이터가 계좌를 먼저 등록해야 합니다.');
    if (before.verified === verified) {
      throw new Error(verified ? '이미 인증된 계좌입니다.' : '이미 미인증 상태입니다.');
    }

    const verifiedAt = verified ? new Date() : null;
    if (verified) {
      /**
       * [SET-I] 인증은 **관리자가 화면에서 본 바로 그 계좌**에만 적용한다.
       *
       * 예전에는 creatorId 로 무조건 update 해서, 관리자가 증빙을 확인하는 사이 크리에이터가
       * 계좌를 다른 것으로 바꾸면 **확인하지 않은 새 계좌**가 인증 완료로 바뀌었다.
       * 폼이 보낸 끝 4자리 + 수정시각(updatedAt)이 지금 행과 같을 때만 갱신하고(조건부 updateMany),
       * 0행이면 거절한다. 조회-갱신 사이의 경쟁도 같은 조건으로 막힌다.
       */
      const seenTail4 = text(fd, 'accountTail4');
      const seenUpdatedAtRaw = text(fd, 'accountUpdatedAt');
      const seenUpdatedAt = new Date(seenUpdatedAtRaw);
      if (!seenTail4 || !seenUpdatedAtRaw || Number.isNaN(seenUpdatedAt.getTime())) {
        throw new Error('계좌 정보가 바뀌었습니다. 새로고침 후 다시 확인해 주세요.');
      }
      const updated = await prisma.settlementAccount.updateMany({
        where: { creatorId, accountTail4: seenTail4, updatedAt: seenUpdatedAt, verified: false },
        data: { verified, verifiedAt },
      });
      if (updated.count === 0) {
        throw new Error('계좌 정보가 바뀌었습니다. 새로고침 후 다시 확인해 주세요.');
      }
    } else {
      // 인증 해제는 안전한 방향이므로 화면 상태와 무관하게 허용한다.
      await prisma.settlementAccount.update({
        where: { creatorId },
        data: { verified, verifiedAt },
      });
    }

    await writeAudit({
      adminUserId: admin.id,
      action: verified ? 'SETTLEMENT_ACCOUNT_VERIFY' : 'SETTLEMENT_ACCOUNT_UNVERIFY',
      targetType: 'SettlementAccount',
      targetId: before.id,
      before: { verified: before.verified, verifiedAt: before.verifiedAt },
      after: {
        verified,
        verifiedAt,
        bankName: before.bankName,
        accountTail4: before.accountTail4,
        holderMasked: before.holderMasked,
      },
    });

    revalidatePath(`/admin/creators/${creatorId}`);
    revalidatePath('/admin/settlements');
    revalidatePath('/studio/settlement');
    return verified
      ? '정산 계좌를 실명확인 완료로 처리했습니다. 이제 크리에이터가 정산을 요청할 수 있습니다.'
      : '정산 계좌 인증을 해제했습니다. 재확인 전까지 정산 요청이 차단됩니다.';
  });
}

// =========================================================== 크리에이터 코드

async function generateUniqueCode(): Promise<string> {
  for (let i = 0; i < 30; i += 1) {
    const candidate = newCreatorCode();
    const [dupCode, dupProfile] = await Promise.all([
      prisma.creatorCode.findUnique({ where: { code: candidate }, select: { id: true } }),
      prisma.creatorProfile.findUnique({ where: { code: candidate }, select: { id: true } }),
    ]);
    if (!dupCode && !dupProfile) return candidate;
  }
  throw new Error('사용 가능한 코드를 생성하지 못했습니다. 잠시 후 다시 시도해 주세요.');
}

export async function reissueCreatorCode(_prev: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    // 코드를 바꾸면 밖에 안내된 기존 코드가 전부 죽는다. 되돌릴 수 없다.
    assertOperationAdmin(admin, '후원 코드 재발급');
    const creatorId = requiredId(fd, 'creatorId', '크리에이터');
    const before = await prisma.creatorProfile.findUnique({
      where: { id: creatorId },
      select: { id: true, displayName: true, code: true },
    });
    if (!before) throw new Error('크리에이터를 찾을 수 없습니다.');

    const nextCode = await generateUniqueCode();
    const now = new Date();

    await prisma.$transaction([
      prisma.creatorCode.updateMany({
        where: { creatorId, active: true },
        data: { active: false, revokedAt: now },
      }),
      prisma.creatorCode.create({
        data: { id: newId(), creatorId, code: nextCode, active: true, issuedAt: now },
      }),
      prisma.creatorProfile.update({ where: { id: creatorId }, data: { code: nextCode } }),
    ]);

    await writeAudit({
      adminUserId: admin.id,
      action: 'CREATOR_CODE_REISSUE',
      targetType: 'CreatorProfile',
      targetId: creatorId,
      before: { code: before.code },
      after: { code: nextCode },
    });
    revalidatePath('/admin/codes');
    revalidatePath(`/admin/creators/${creatorId}`);
    return `${before.displayName} 님의 코드를 ${nextCode} 로 재발급했습니다. 기존 링크(/c/${before.code})는 더 이상 동작하지 않습니다.`;
  });
}

// =========================================================== 관리자 권한

type AccountsTx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/**
 * [P2-21] 마지막 SUPER_ADMIN 보호를 경쟁 조건 없이 검사한다.
 *
 * 예전에는 count() 후 update() 를 따로 실행했다. 최고관리자 두 명이 **동시에** 서로를 강등·회수하면
 * 두 요청 모두 "2명이니 괜찮다" 를 읽고 통과해 최고관리자가 0명이 되었다(아무도 되돌릴 수 없다).
 *
 * 활성 SUPER_ADMIN 행 전체를 `FOR UPDATE` 로 잠근 뒤 센다. 뒤따르는 요청은 잠금이 풀릴 때까지
 * 기다렸다가 **바뀐 값으로 다시 평가**하므로(PostgreSQL READ COMMITTED 재검사), 앞 요청이
 * 강등을 커밋했으면 남은 1명만 보고 거절된다. 대상이 SUPER_ADMIN 이 아니면 아무것도 막지 않는다.
 */
async function lockSuperAdminsAndAssertNotLast(tx: AccountsTx, profileId: string, message: string): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM admin_profile
    WHERE permission = 'SUPER_ADMIN' AND revoked_at IS NULL
    ORDER BY id
    FOR UPDATE`;
  if (!rows.some((r) => r.id === profileId)) return;
  if (rows.length <= 1) throw new Error(message);
}

export async function updateAdminPermission(_prev: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    if (admin.adminPermission !== 'SUPER_ADMIN') {
      throw new Error('관리자 권한 변경은 SUPER_ADMIN 만 수행할 수 있습니다.');
    }
    const profileId = requiredId(fd, 'profileId', '관리자');
    const permission = enumValue(
      fd,
      'permission',
      ['SUPER_ADMIN', 'OPERATION', 'FINANCE', 'SUPPORT', 'READ_ONLY'] as const,
      '권한',
    );

    const before = await prisma.adminProfile.findUnique({
      where: { id: profileId },
      select: { id: true, permission: true, userId: true, revokedAt: true, user: { select: { email: true } } },
    });
    if (!before) throw new Error('관리자를 찾을 수 없습니다.');
    // 자격이 회수된 계정은 권한만 올려도 콘솔에 들어오지 못한다(role 이 USER). 오해를 막는다.
    if (before.revokedAt) {
      throw new Error('관리자 자격이 회수된 계정입니다. 다시 부여하려면 [관리자 초대]로 새 초대 링크를 보내 주세요.');
    }
    if (before.userId === admin.id && permission !== before.permission) {
      throw new Error('본인의 권한은 변경할 수 없습니다. 다른 SUPER_ADMIN 에게 요청해 주세요.');
    }
    if (before.permission === permission) throw new Error('이미 해당 권한입니다.');

    await prisma.$transaction(async (tx) => {
      if (before.permission === 'SUPER_ADMIN' && permission !== 'SUPER_ADMIN') {
        await lockSuperAdminsAndAssertNotLast(tx, profileId, '마지막 SUPER_ADMIN 의 권한은 강등할 수 없습니다.');
      }
      await tx.adminProfile.update({ where: { id: profileId }, data: { permission } });
    });
    await writeAudit({
      adminUserId: admin.id,
      action: 'ADMIN_PERMISSION_UPDATE',
      targetType: 'AdminProfile',
      targetId: profileId,
      before: { permission: before.permission },
      after: { permission },
    });
    revalidatePath('/admin/admins');
    return `${before.user.email ?? profileId} 의 권한을 ${permission} 으로 변경했습니다.`;
  });
}

// =========================================================== 관리자 권한 회수

/**
 * 관리자 자격을 **완전히** 회수한다(AdminProfile 삭제 + role 을 USER 로 되돌림).
 *
 * 기존 화면에는 권한 "변경" 만 있어서, 퇴사자를 처리할 수 있는 가장 낮은 단계가
 * READ_ONLY 였다. 그런데 READ_ONLY 도 후원자 연락처·결제 이력·정산 내역을 전부 열람한다.
 * 조직을 떠난 사람의 계정이 관리자 콘솔에 계속 들어올 수 있다는 뜻이다.
 *
 * 감사로그(admin_audit_log)는 누가 무엇을 했는지의 기록이므로 **지우지 않는다.**
 * 그래서 AdminProfile 행이 사라져도 로그의 adminUserId 는 그대로 남는다.
 */
export async function revokeAdmin(_prev: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    if (admin.adminPermission !== 'SUPER_ADMIN') {
      throw new Error('관리자 권한 회수는 SUPER_ADMIN 만 수행할 수 있습니다.');
    }
    const profileId = requiredId(fd, 'profileId', '관리자');

    const before = await prisma.adminProfile.findUnique({
      where: { id: profileId },
      select: { id: true, permission: true, userId: true, user: { select: { email: true, role: true } } },
    });
    if (!before) throw new Error('관리자를 찾을 수 없습니다.');

    // 본인 회수는 막는다. 실수 한 번으로 콘솔에서 스스로 잠기는 사고를 만들지 않는다.
    if (before.userId === admin.id) {
      throw new Error('본인의 관리자 자격은 회수할 수 없습니다. 다른 SUPER_ADMIN 에게 요청해 주세요.');
    }
    // 마지막 SUPER_ADMIN 을 없애면 아무도 권한을 되돌릴 수 없다. (검사는 아래 트랜잭션 안에서 잠금과 함께 한다)

    /**
     * 프로필 행은 남기고 회수 표시만 한다(감사로그 FK 보존). 실제 접근 차단은
     * role 을 USER 로 되돌리는 쪽이 한다 — requireAdmin 이 role 만 본다.
     * 권한도 READ_ONLY 로 낮춰, 나중에 role 이 잘못 되돌아가도 최소 권한만 남게 한다.
     * 열려 있는 세션도 함께 끊는다. 그러지 않으면 브라우저를 켜 둔 사람은 그대로 들어온다.
     */
    await prisma.$transaction(async (tx) => {
      // 잠금 이후의 현재 값으로 다시 본다. before 를 읽은 뒤 다른 요청이 승격·강등했을 수 있다.
      await lockSuperAdminsAndAssertNotLast(tx, profileId, '마지막 SUPER_ADMIN 의 자격은 회수할 수 없습니다.');
      await tx.adminProfile.update({
        where: { id: profileId },
        data: { revokedAt: new Date(), permission: 'READ_ONLY' },
      });
      await tx.user.update({ where: { id: before.userId }, data: { role: 'DONOR' } });
      await tx.userSession.updateMany({
        where: { userId: before.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });

    await writeAudit({
      adminUserId: admin.id,
      action: 'ADMIN_REVOKE',
      targetType: 'User',
      targetId: before.userId,
      before: { role: before.user.role, permission: before.permission },
      after: { role: 'DONOR', permission: null },
    });
    revalidatePath('/admin/admins');
    revalidatePath('/admin/users');
    return `${before.user.email ?? before.userId} 계정의 관리자 자격을 회수했습니다.`;
  });
}

// =========================================================== 관리자 초대 (SEC-A)

/**
 * [SEC-A] 관리자 초대 생성.
 *
 * 예전 `createAdminByEmail` 은 이메일로 계정을 찾아 **즉시** 승격했다. 이메일 소유 확인이 없는
 * 가입 구조라, 초대될 이메일로 먼저 가입해 둔 사람이 그대로 관리자 콘솔을 얻을 수 있었다.
 * 이제는 1회용 초대 링크(72시간)를 만들고, 초대받은 이메일 계정으로 **로그인한 본인**이
 * `/admin-invite/{token}` 에서 수락해야 승격된다.
 *
 * 이메일 발송은 연동 전이다(CLAUDE.md 규칙 2). 성공으로 위장하지 않고 링크를 이 응답에서
 * 한 번만 보여 주며, 최고관리자가 직접 전달한다. 원문 토큰은 DB 에 남지 않는다.
 */
export async function createAdminInviteAction(_prev: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    if (admin.adminPermission !== 'SUPER_ADMIN') {
      throw new Error('관리자 초대는 SUPER_ADMIN 만 수행할 수 있습니다.');
    }
    const email = text(fd, 'email').toLowerCase();
    const permission = enumValue(fd, 'permission', ADMIN_INVITE_PERMISSIONS, '권한');

    const invite = await createAdminInvite({ invitedById: admin.id, email, permission });

    await writeAudit({
      adminUserId: admin.id,
      action: 'ADMIN_INVITE_CREATE',
      targetType: 'AdminInvite',
      targetId: invite.id,
      // 토큰·링크는 감사로그에도 남기지 않는다(로그 열람자가 링크를 재사용할 수 없게).
      after: { email: invite.email, permission, expiresAt: invite.expiresAt, replacedPrevious: invite.replaced },
    });
    revalidatePath('/admin/admins');
    return {
      message:
        `${invite.email} 앞으로 ${permission} 권한 초대 링크를 만들었습니다. 메일 발송 미연동 — 링크를 직접 전달해 주세요.` +
        (invite.replaced > 0 ? ' 같은 이메일의 이전 초대 링크는 회수했습니다.' : ''),
      detail: { inviteLink: invite.link, inviteEmail: invite.email },
    };
  });
}

/** [SEC-A] 대기 중인 초대 회수. */
export async function revokeAdminInviteAction(_prev: AdminActionState, fd: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    if (admin.adminPermission !== 'SUPER_ADMIN') {
      throw new Error('관리자 초대 회수는 SUPER_ADMIN 만 수행할 수 있습니다.');
    }
    const inviteId = requiredId(fd, 'inviteId', '초대');
    const before = await prisma.adminInvite.findUnique({
      where: { id: inviteId },
      select: { id: true, email: true, permission: true, acceptedAt: true, revokedAt: true, expiresAt: true },
    });
    if (!before) throw new Error('초대를 찾을 수 없습니다.');
    const ok = await revokeAdminInvite(inviteId, admin.id);
    if (!ok) throw new Error('이미 수락되었거나 회수된 초대입니다.');

    await writeAudit({
      adminUserId: admin.id,
      action: 'ADMIN_INVITE_REVOKE',
      targetType: 'AdminInvite',
      targetId: inviteId,
      before: { email: before.email, permission: before.permission, expiresAt: before.expiresAt },
      after: { revoked: true },
    });
    revalidatePath('/admin/admins');
    return `${before.email} 초대 링크를 회수했습니다. 이 링크로는 더 이상 수락할 수 없습니다.`;
  });
}
