'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';
import { prisma } from '@/server/db';
import { newId } from '@/lib/id';
import { createSession, hashPassword } from '@/server/auth';
import { isLocal } from '@/lib/env';
import { isDevFeatureRequestAllowed } from '@/server/request-ip';
import { consumeIpRateLimit, clientIpFromHeaders } from '@/server/rate-limit';
import { activeSignupTerms, recordSignupConsents, SignupTermsMissingError } from '@/server/services/signup-consent';
import { authReturnPath } from '@/lib/auth-return-path';
import { ensureDonorPreviewSeed } from '@/server/services/donor-preview-seed';
import { attributeFanFromReturnPath } from '@/server/services/creator-fans';

/**
 * 후원자 회원가입.
 * - 회원가입은 선택 기능이다. 문자후원 자체는 계좌 등록만으로 이용할 수 있다.
 * - 여기서는 전화번호를 수집하지 않는다. 후원자 프로필(DonorProfile)은 MO 수신 시 생성된다.
 */

export interface SignupFormState {
  ok: boolean;
  message?: string;
  /** 재입력 편의를 위한 값 (비밀번호는 보관하지 않는다) */
  values?: { email: string; name: string };
}

const schema = z
  .object({
    email: z.string().trim().toLowerCase().email('이메일 형식이 올바르지 않습니다.'),
    name: z
      .string()
      .trim()
      .min(1, '이름을 입력해 주세요.')
      .max(20, '이름은 20자 이내로 입력해 주세요.'),
    password: z
      .string()
      .min(8, '비밀번호는 8자 이상이어야 합니다.')
      .max(72, '비밀번호는 72자 이내로 입력해 주세요.'),
    passwordConfirm: z.string(),
    agreeTerms: z.string().optional(),
    agreePrivacy: z.string().optional(),
    agreeAge: z.string().optional(),
  })
  .refine((v) => v.password === v.passwordConfirm, {
    message: '비밀번호가 서로 일치하지 않습니다.',
    path: ['passwordConfirm'],
  })
  // (2026-12-17 12차) 동의는 항목별로 받는다
  .refine((v) => v.agreeTerms === 'on', { message: '이용약관에 동의해 주세요.', path: ['agreeTerms'] })
  .refine((v) => v.agreePrivacy === 'on', { message: '개인정보 수집·이용에 동의해 주세요.', path: ['agreePrivacy'] })
  .refine((v) => v.agreeAge === 'on', { message: '만 19세 이상만 가입할 수 있어요.', path: ['agreeAge'] });

export async function signupDonor(_prev: SignupFormState, formData: FormData): Promise<SignupFormState> {
  const raw = {
    email: String(formData.get('email') ?? ''),
    name: String(formData.get('name') ?? ''),
    password: String(formData.get('password') ?? ''),
    passwordConfirm: String(formData.get('passwordConfirm') ?? ''),
    agreeTerms: formData.get('agreeTerms') ? 'on' : undefined,
    agreePrivacy: formData.get('agreePrivacy') ? 'on' : undefined,
    agreeAge: formData.get('agreeAge') ? 'on' : undefined,
  };
  const values = { email: raw.email.trim(), name: raw.name.trim() };

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? '입력값을 확인해 주세요.', values };
  }

  // 자동화 도구로 계정을 대량 생성하는 것을 막는다. (같은 IP 기준 분당 5회)
  const limited = await consumeIpRateLimit('signup', 5, 60);
  if (!limited.ok) {
    return { ok: false, message: '가입 시도가 너무 많습니다. 잠시 후 다시 시도해 주세요.', values };
  }

  const email = parsed.data.email;

  const exists = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (exists) {
    return { ok: false, message: '이미 가입된 이메일입니다. 로그인해 주세요.', values };
  }

  let userId: string;
  try {
    const passwordHash = await hashPassword(parsed.data.password);
    const ip = await clientIpFromHeaders();
    userId = await prisma.$transaction(async (tx) => {
      // [SEC-E] 동의 기록 없이 계정만 생기지 않도록 같은 트랜잭션에서 남긴다(소셜 가입과 같은 규칙).
      const terms = await activeSignupTerms(tx);
      const user = await tx.user.create({
        data: { id: newId(), email, name: parsed.data.name, role: 'DONOR', passwordHash },
        select: { id: true },
      });
      await recordSignupConsents(tx, user.id, terms, { ip });
      return user.id;
    });
  } catch (e) {
    if (e instanceof SignupTermsMissingError) return { ok: false, message: e.message, values };
    return { ok: false, message: '가입 처리 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.', values };
  }

  // 기존에 문자만으로 생성된 후원자 프로필이 있다면 이후 연결은 계좌 등록 흐름에서 처리한다.
  await createSession(userId);

  // 도네이도 샵(/c/코드/signup)에서 가입하면 그 샵으로 돌아간다. 같은 계정이므로 다른 샵도 바로 이용할 수 있다.
  // 샵에서 시작한 가입이면 그 크리에이터를 유입 크리에이터 · 팬으로 기록한다 (creator-fans)
  const back = authReturnPath(formData.get('next'), '/my');
  await attributeFanFromReturnPath(userId, back);
  redirect(back);
}

/* ---------------------------------------------------------------------------
 * 테스트 로그인 (개발·검수 전용)
 *
 * 비밀번호 없이 시드 계정으로 바로 로그인한다.
 * APP_ENV=local 에서만 동작하며, 그 외 환경에서는 화면과 서버 액션 양쪽에서 차단된다.
 * ------------------------------------------------------------------------- */

export interface TestLoginState {
  message?: string;
}

/** 테스트 로그인이 허용되는 환경인지 */
export async function isTestLoginAllowed(): Promise<boolean> {
  // 화이트리스트 방식: local 에서만 허용한다. (APP_ENV 오타/미설정은 env 로더가 prod 로 간주)
  // [SEC-1] local 이어도 터널(외부 주소)로 들어온 요청에는 열지 않는다(ALLOW_DEV_LOGIN_ON_TUNNEL=1 예외).
  return isDevFeatureRequestAllowed();
}

const TEST_ACCOUNTS = {
  admin: { email: 'admin@tornado.kr', label: '최고관리자', redirect: '/admin' },
  creator: { email: 'creator1@tornado.kr', label: '크리에이터', redirect: '/studio' },
  donor: { email: 'donor@tornado.kr', label: '후원자', redirect: '/my' },
} as const;

export type TestAccountKey = keyof typeof TEST_ACCOUNTS;

export async function testLogin(_prev: TestLoginState, formData: FormData): Promise<TestLoginState> {
  if (!isLocal) {
    return { message: '이 환경에서는 테스트 로그인을 사용할 수 없습니다. (APP_ENV=local 전용)' };
  }
  if (!(await isDevFeatureRequestAllowed())) {
    return {
      message:
        '테스트 로그인은 이 컴퓨터(localhost)에서 직접 접속했을 때만 사용할 수 있습니다. ' +
        '터널 주소로 시연하려면 .env 에 ALLOW_DEV_LOGIN_ON_TUNNEL=1 을 넣고 다시 실행하십시오.',
    };
  }

  const key = String(formData.get('account') ?? '') as TestAccountKey;
  const account = TEST_ACCOUNTS[key];
  if (!account) return { message: '알 수 없는 테스트 계정입니다.' };

  if (key === 'donor') {
    try { await ensureDonorPreviewSeed(); }
    catch { return { message: '테스트 후원자 데이터를 준비하지 못했습니다. DB 마이그레이션과 테스트 계정 연결을 확인해 주세요.' }; }
  }

  const user = await prisma.user.findUnique({
    where: { email: account.email },
    select: { id: true, status: true, role: true },
  });

  if (!user) {
    return {
      message: `${account.label} 시드 계정(${account.email})이 없습니다. 도구_DB초기화.bat 으로 시드를 다시 생성해 주세요.`,
    };
  }
  if (user.status !== 'ACTIVE') {
    return { message: `${account.label} 계정이 활성 상태가 아닙니다.` };
  }

  if (key === 'donor' && user.role !== 'DONOR') return { message: '테스트 후원자 계정의 역할을 확인해 주세요.' };
  await createSession(user.id);
  if (key !== 'donor') redirect(account.redirect);
  const back = authReturnPath(formData.get('next'), account.redirect);
  await attributeFanFromReturnPath(user.id, back);
  redirect(back);
}
