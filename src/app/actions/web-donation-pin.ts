'use server';

import { cookies } from 'next/headers';
import { consumeIpRateLimit } from '@/server/rate-limit';
import { prisma } from '@/server/db';
import { OPEN_CREATOR_WHERE } from '@/server/services/creator-open';
import { kv } from '@/server/redis';
import { newId } from '@/lib/id';
import { encrypt, maskPhone, normalizePhone, phoneHash } from '@/lib/crypto';
import { decodePinCookie, encodePinCookie } from '@/server/services/web-pin-cookie';
import { env, isLocal } from '@/lib/env';
import { logger } from '@/lib/logger';
import { issueSecureLink } from '@/server/services/secure-link';
import { createWebDonation, resolveWebDonationChannel } from '@/server/services/web-donation';
import { sendMt } from '@/server/services/donation-flow';
import { expirePinSessionIfStale, cancelPendingPinDonation } from '@/server/services/pin-authorization';
import * as tpl from '@/server/services/mt-templates';

/**
 * 후원샵 PC 웹 후원 — PIN 인증 흐름 서버 액션.
 *
 *   금액·메시지 작성 → 휴대전화 번호 입력 → 결제사 PIN 링크 요청 → MT 발송
 *   → (후원자가 문자 링크에서 PIN 입력) → 콜백 → 결제 완료
 *
 * 이 경로에는 인증번호(SMS OTP) 단계가 없다. 결제를 확정하는 주체는
 * **문자를 받은 휴대전화 본인**이며, PIN 을 입력하지 않으면 출금은 일어나지 않는다.
 *
 * 그래도 남는 위험이 있어 아래 두 가지로 막는다.
 *  1) PIN 링크는 **이미 결제수단이 등록된 번호**로만 나간다. 임의의 번호로는 발송되지 않는다.
 *  2) 번호당 발송 횟수를 제한한다(문자 폭탄·한도 소모 방지).
 *
 * 진행 상태는 클라이언트가 보낸 값이 아니라 **HttpOnly 쿠키에 담긴 후원 ID**로만 조회한다.
 * (거래번호·후원 상태가 ID 를 아는 제3자에게 노출되지 않도록)
 */

/** 번호당 PIN 링크 발송 제한 (문자 폭탄과 한도 소모 방지) */
const PIN_SEND_WINDOW_SEC = 600;
const PIN_SEND_MAX = 3;
const pinSendKey = (ph: string) => `webdon:pinsend:${ph}`;

/** 같은 브라우저의 다른 탭에서 시작한 후원이 서로의 쿠키를 덮어쓰지 않게 한다. */
const PIN_COOKIE = 'webdon_pin';

function pinCookieName(pinKey?: string) {
  // 이전 화면에서 발급한 단일 쿠키는 키 없이 조회할 때만 사용한다.
  return pinKey === undefined ? PIN_COOKIE : `${PIN_COOKIE}_${pinKey}`;
}

async function setPinCookie(donationId: string, pinKey: string, ttlSec: number) {
  const jar = await cookies();
  // 조회 키도 함께 서명해 서로 다른 요청의 쿠키 값이 바뀌면 거절한다.
  jar.set(pinCookieName(pinKey), encodePinCookie(`${pinKey}:${donationId}`), {
    httpOnly: true,
    sameSite: 'lax',
    secure: !isLocal && env.baseUrl.startsWith('https'),
    path: '/',
    // 링크 유효시간이 지난 뒤에도 결과 화면(만료 안내)을 볼 수 있도록 조금 더 길게 잡는다.
    maxAge: ttlSec + 600,
  });
}

async function readPinCookie(pinKey?: string): Promise<string | null> {
  if (pinKey !== undefined && (typeof pinKey !== 'string' || !/^[0-9A-Z]{26}$/.test(pinKey))) return null;
  const jar = await cookies();
  const raw = jar.get(pinCookieName(pinKey))?.value;
  const value = decodePinCookie(raw);
  if (raw && !value) logger.warn('웹 PIN 진행 쿠키 서명 불일치 — 무시합니다.');
  if (!value) return null;
  if (pinKey === undefined) return value.includes(':') ? null : value;
  return value.startsWith(`${pinKey}:`) ? value.slice(pinKey.length + 1) : null;
}

/**
 * [처음부터 다시] — 이 브라우저에서 대기 중인 PIN 후원을 취소한다(UI-2).
 * 쿠키에 담긴 후원만 다루므로 남의 후원을 취소할 수 없다. PIN 을 아직 입력하지 않은 건만 취소된다.
 */
export async function cancelWebPinDonation(pinKey?: string): Promise<{ ok: boolean; canceled: boolean }> {
  const donationId = await readPinCookie(pinKey);
  if (!donationId) return { ok: true, canceled: false };
  let canceled = false;
  try {
    canceled = await cancelPendingPinDonation(donationId, '후원자가 처음부터 다시 시작해 이전 요청을 취소');
  } catch (e) {
    logger.warn('웹 PIN 후원 취소 실패', { message: (e as Error).message });
    return { ok: false, canceled: false };
  }
  // 이미 승인됐거나 결제 중이면 결과를 계속 조회해야 한다.
  if (canceled) (await cookies()).delete(pinCookieName(pinKey));
  return { ok: true, canceled };
}

export type WebPinStep = 'compose' | 'phone' | 'register' | 'waiting' | 'done' | 'failed';

export interface WebPinState {
  ok: boolean;
  step: WebPinStep;
  message?: string;
  phoneMasked?: string;
  /** 이 탭에서 발급받은 쿠키를 고르는 키. 키 단독으로는 후원에 접근할 수 없다. */
  pinKey?: string;
  /** PIN 승인 후 결제가 진행 중이면 입력 유효시간이 지나도 취소되지 않는다. */
  processing?: boolean;
  /** PIN 미지원 결제수단에서 구 확인 링크를 발급한 경우 */
  confirmLink?: boolean;
  /** PIN 링크 만료 시각 (ISO). 대기 화면 카운트다운에 쓴다. */
  expiresAt?: string;
  /** 결제사 실연동이 아닌 mock 링크인지 */
  mock?: boolean;
  transactionNo?: string;
}

// ---------------------------------------------------------------- 1) PIN 링크 요청

export async function startWebPinDonation(_prev: WebPinState, formData: FormData): Promise<WebPinState> {
  // 이 화면에서는 번호 소유 인증을 하지 않는다. 결제 설정이 바뀌어도 즉시 결제로 넘기면 안 된다.
  if (resolveWebDonationChannel() !== 'PIN') {
    return { ok: false, step: 'phone', message: '결제 방식이 변경되었습니다. 새로고침 후 다시 진행해 주세요.' };
  }
  const phoneRaw = String(formData.get('phone') ?? '');
  const creatorId = String(formData.get('creatorId') ?? '');
  const requestId = String(formData.get('requestId') ?? '');
  const message = String(formData.get('message') ?? '').trim();
  const amountRaw = String(formData.get('amount') ?? '').replace(/[^\d]/g, '');

  const phone = normalizePhone(phoneRaw);
  if (!/^01[0-9]{8,9}$/.test(phone)) {
    return { ok: false, step: 'phone', message: '휴대전화 번호 형식을 확인해 주세요. (예: 010-1234-5678)' };
  }
  if (!creatorId || !requestId) return { ok: false, step: 'phone', message: '요청 정보가 올바르지 않습니다.' };
  if (!message) return { ok: false, step: 'phone', message: '후원 메시지를 입력해 주세요.' };
  if (message.length > 200) return { ok: false, step: 'phone', message: '후원 메시지는 200자 이내로 입력해 주세요.' };
  if (!/^\d{3,7}$/.test(amountRaw)) return { ok: false, step: 'phone', message: '후원 금액을 확인해 주세요.' };

  const ph = phoneHash(phone);
  const masked = maskPhone(phone);

  /**
   * 이 흐름은 로그인도 인증번호도 없이 **전화번호 문자열만 받아** 그 번호로 결제 요청 문자를
   * 보낸다. 번호 단위 제한만 있으면 공격자가 번호를 바꿔 가며 광범위하게 발송할 수 있고,
   * 피해자에게는 공격자가 정한 금액·문구의 "PIN 을 입력하세요" 문자가 도착한다.
   * **발신 측(IP) 제한을 함께 건다.**
   */
  const ipLimit = await consumeIpRateLimit('web-pin-start', 10, PIN_SEND_WINDOW_SEC, { failClosed: true });
  if (!ipLimit.ok) {
    return {
      ok: false,
      step: 'phone',
      message: '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.',
    };
  }

  const sent = await kv.incr(pinSendKey(ph), PIN_SEND_WINDOW_SEC);
  if (sent > PIN_SEND_MAX) {
    return {
      ok: false,
      step: 'phone',
      phoneMasked: masked,
      message: '결제 문자 발송이 너무 잦습니다. 10분 후 다시 시도해 주세요.',
    };
  }

  // 결제수단이 등록된 번호인지 먼저 확인한다.
  // 등록되지 않은 번호로는 PIN 링크를 만들 수 없으므로 가입 안내로 보낸다.
  const donor = await prisma.donorProfile.findUnique({ where: { phoneHash: ph }, select: { id: true } });
  const token = donor
    ? await prisma.paymentMethodToken.findFirst({ where: { donorId: donor.id, status: 'ACTIVE' }, select: { id: true } })
    : null;

  if (!donor || !token) {
    return registerGuide({ phone, ph, masked, creatorId, donorExists: Boolean(donor) });
  }

  const result = await createWebDonation({
    phoneHash: ph,
    creatorId,
    amount: BigInt(amountRaw),
    message,
    requestId,
  });

  if (!result.ok || !result.donationId) {
    // 결제수단 문제로 막힌 경우에는 가입 안내로 되돌린다.
    if (result.message.includes('가입')) {
      return registerGuide({ phone, ph, masked, creatorId, donorExists: true, reason: result.message });
    }
    return { ok: false, step: 'phone', phoneMasked: masked, message: result.message };
  }

  const pinKey = newId();
  const confirmLink = result.status === 'PENDING_CONFIRM';
  await setPinCookie(result.donationId, pinKey, confirmLink ? env.payment.confirmTtlSec : env.payment.pinTtlSec);
  if (confirmLink) return { ...await confirmationState(result.donationId, pinKey), phoneMasked: masked };
  logger.info('후원샵 웹 후원 PIN 링크 발송', { phone: masked, donationId: result.donationId });

  return {
    ok: true,
    step: 'waiting',
    pinKey,
    phoneMasked: masked,
    expiresAt: result.pinExpiresAt?.toISOString(),
    mock: result.pinMock,
    message: result.message,
  };
}

/**
 * 미가입 번호: 결제수단 등록 링크를 **문자로만** 보낸다.
 *
 * 이 액션은 비로그인 상태에서 전화번호만 받고, 본인확인(SMS 인증번호)을 거치지 않는다.
 * 그래서 발급한 가입 링크를 응답으로 돌려주면 남의 번호를 적어 넣은 사람이
 * 그 번호에 묶인 링크를 그대로 받아 가게 된다. 그 링크로는 피해자의 마스킹 번호를 보고,
 * 자기 카드로 등록을 마치고, 로그인 상태라면 그 후원자 프로필을 자기 계정에 붙일 수도 있다.
 *
 * 그래서 링크는 번호의 실제 소유자만 받을 수 있는 문자로만 내보낸다.
 * (인증번호를 확인하는 web-donation.ts 경로는 본인확인을 마친 뒤라 팝업으로 열어 준다)
 */
async function registerGuide(input: {
  phone: string;
  ph: string;
  masked: string;
  creatorId: string;
  donorExists: boolean;
  reason?: string;
}): Promise<WebPinState> {
  // 가입 화면(loadRegistrationContext)은 전화번호로 후원자 프로필을 찾으므로,
  // 문자를 한 번도 보낸 적 없는 번호는 여기서 프로필을 먼저 만들어 둔다.
  if (!input.donorExists) {
    // 같은 번호로 두 탭에서 동시에 시작해도 유니크 충돌이 나지 않게 한 문장으로 넣는다 (13차 점검)
    await prisma.donorProfile.createMany({
      data: [{ id: newId(), phoneHash: input.ph, phoneEnc: encrypt(input.phone), phoneMasked: input.masked }],
      skipDuplicates: true,
    });
  }

  // 폼의 creatorId 는 검증되지 않은 값이므로 승인된 크리에이터일 때만 링크에 연결한다.
  const linkedCreator = input.creatorId
    ? await prisma.creatorProfile.findFirst({
        where: { id: input.creatorId, ...OPEN_CREATOR_WHERE },
        select: { id: true, displayName: true },
      })
    : null;

  const link = await issueSecureLink({
    purpose: 'REGISTER_ACCOUNT',
    phoneHash: input.ph,
    creatorId: linkedCreator?.id,
    payload: { channel: 'WEB' },
  });

  // 등록 링크는 문자로만 전달하므로 발송에 실패하면 번호 입력 단계에서 재시도를 안내한다.
  let mtSent = false;
  try {
    mtSent = await sendMt({
      phone: input.phone,
      template: tpl.tplRegisterGuide(linkedCreator?.displayName ?? '도네이도', link.url),
      creatorId: linkedCreator?.id ?? null,
    });
  } catch (error) {
    logger.error('후원샵 웹 가입 안내 문자 발송 실패', { message: (error as Error).message });
  }

  if (!mtSent) {
    return { ok: false, step: 'phone', message: '결제수단 등록 안내 문자를 보내지 못했습니다. 번호를 확인하고 잠시 후 다시 시도해 주세요.' };
  }
  return {
    ok: true,
    step: 'register',
    phoneMasked: input.masked,
    // registerUrl 은 일부러 담지 않는다. 위 주석 참고.
    message: (input.reason ? `${input.reason} ` : '') + '등록 링크를 문자로 보냈습니다. 등록을 마치면 이 창에서 후원을 이어갈 수 있습니다.',
  };
}

// ---------------------------------------------------------------- 2) 결제 완료 폴링

/** 결제가 승인되어 방송·정산으로 넘어간 상태들 */
const PAID_STATUSES = [
  'PAYMENT_SUCCESS',
  'BROADCAST_PENDING',
  'BROADCASTED',
  'PARTIAL_DELIVERY_FAILED',
  'SETTLEMENT_PENDING',
  'SETTLED',
];

/** 구 확인 링크도 발급된 뒤에는 실제 승인·만료 결과가 나올 때까지 대기한다. */
async function confirmationState(donationId: string, pinKey?: string): Promise<WebPinState> {
  const link = await prisma.secureLink.findUnique({
    where: { donationId },
    select: { expiresAt: true, usedAt: true, donation: { select: { mtStatus: true } } },
  });
  const processing = Boolean(link?.usedAt);
  return {
    ok: true,
    step: 'waiting',
    pinKey,
    confirmLink: true,
    processing,
    expiresAt: link?.expiresAt.toISOString(),
    message: processing
      ? '결제를 진행하고 있습니다.'
      : link?.donation?.mtStatus === 'SENT'
        ? '문자에 있는 확인 링크에서 후원 금액을 확인한 뒤 결제해 주세요.'
        : '확인 문자 발송을 확인하지 못했습니다. 문자가 오지 않으면 링크 만료 후 다시 시도해 주세요.',
  };
}

/**
 * 대기 화면 폴링.
 *
 * 조회 대상은 HttpOnly 쿠키에 담긴 후원 ID 뿐이다. 클라이언트가 후원 ID 를 보내
 * 남의 거래 상태를 들여다보는 일이 생기지 않는다.
 */
export async function checkWebPinDonationStatus(pinKey?: string): Promise<WebPinState> {
  const donationId = await readPinCookie(pinKey);
  if (!donationId) {
    return { ok: false, step: 'phone', message: '진행 중인 후원이 없습니다. 처음부터 다시 시도해 주세요.' };
  }

  // 배치가 돌기 전이라도 만료를 화면에 바로 반영한다.
  await expirePinSessionIfStale(donationId);

  const donation = await prisma.donation.findUnique({
    where: { id: donationId },
    select: {
      status: true,
      statusReason: true,
      transactionNo: true,
      pinSession: { select: { status: true, expiresAt: true, mock: true } },
    },
  });
  if (!donation) {
    return { ok: false, step: 'phone', message: '후원 정보를 찾을 수 없습니다. 처음부터 다시 시도해 주세요.' };
  }

  if (PAID_STATUSES.includes(donation.status)) {
    return {
      ok: true,
      step: 'done',
      transactionNo: donation.transactionNo,
      message: '후원이 완료되었습니다. 결제된 후원만 유튜브 댓글과 방송 오버레이로 전달됩니다.',
    };
  }

  if (donation.status === 'PENDING_CONFIRM') return confirmationState(donationId, pinKey);
  if (donation.status === 'PENDING_PIN' || donation.status === 'PENDING_PAYMENT') {
    const processing = donation.status === 'PENDING_PAYMENT' || donation.pinSession?.status === 'COMPLETED';
    return {
      ok: true,
      step: 'waiting',
      pinKey,
      processing,
      expiresAt: donation.pinSession?.expiresAt.toISOString(),
      mock: donation.pinSession?.mock,
      message: processing ? '결제를 진행하고 있습니다.' : undefined,
    };
  }

  // 만료·실패·차단 등 진행할 수 없는 상태
  const expired = donation.pinSession?.status === 'EXPIRED';
  return {
    ok: false,
    step: 'failed',
    message: expired
      ? 'PIN 입력 시간이 지나 후원이 취소되었습니다. 결제는 진행되지 않았습니다. 다시 시도해 주세요.'
      : donation.statusReason || '후원이 완료되지 않았습니다. 결제는 진행되지 않았습니다.',
  };
}
