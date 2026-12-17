'use client';

import * as React from 'react';
import Link from 'next/link';
import { UserPlus } from '@/components/brand/icons';
import { Button, Field, Input, Notice, Checkbox } from '@/components/ui';
import { signupDonor, type SignupFormState } from '@/app/actions/auth';
import { GeneratedAvatar } from '@/components/profile/generated-avatar';
import { useKeepFormValuesOnError } from '@/components/ui/keep-form-values';

const initial: SignupFormState = { ok: false };

/**
 * 가입 동의 (2026-12-17 12차): 이용약관 · 개인정보 수집·이용 · 만 19세 이상을 각각 받는다.
 * 예전에는 체크박스 하나에 약관과 개인정보처리방침을 묶고, 연령은 안내 문구뿐이었다.
 * [전체 동의] 는 편의 기능이고, 서버는 세 항목을 각각 확인한다.
 */
const CONSENTS = [
  { name: 'agreeTerms', label: <><Link href="/terms" target="_blank" className="font-semibold text-brand-700 underline-offset-2 hover:underline">이용약관</Link>에 동의합니다. (필수)</> },
  { name: 'agreePrivacy', label: <><Link href="/privacy" target="_blank" className="font-semibold text-brand-700 underline-offset-2 hover:underline">개인정보 수집·이용</Link>에 동의합니다. (필수)</> },
  { name: 'agreeAge', label: <>만 19세 이상입니다. (필수)</> },
] as const;
type ConsentName = (typeof CONSENTS)[number]['name'];
const isFailed = (st: SignupFormState) => !st.ok && Boolean(st.message);

export function SignupForm({ nextPath }: { nextPath?: string } = {}) {
  const [state, formAction, pending] = React.useActionState(signupDonor, initial);
  const [agreed, setAgreed] = React.useState<Record<ConsentName, boolean>>({ agreeTerms: false, agreePrivacy: false, agreeAge: false });
  const all = CONSENTS.every((c) => agreed[c.name]);
  // 오류로 돌아왔을 때 React 가 체크박스 화면 값을 지워 화면 상태(agreed)와 어긋나지 않게 되살린다
  const formRef = React.useRef<HTMLFormElement>(null);
  useKeepFormValuesOnError(formRef, state, isFailed);

  return (
    <form ref={formRef} action={formAction} className="space-y-4">
      {nextPath ? <input type="hidden" name="next" value={nextPath} /> : null}
      <div className="overflow-hidden rounded-2xl border border-brand-200 bg-brand-50/70 p-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="text-[13.5px] font-extrabold text-ink-900">나만의 캐릭터를 선물해 드려요</p>
            <p className="mt-1 text-[12px] leading-relaxed text-ink-500">가입이 완료되면 50종 중 하나가 무작위로 배정됩니다.</p>
          </div>
          <div className="flex -space-x-2" aria-hidden>
            {['preview-a', 'preview-b', 'preview-c'].map((seed) => (
              <GeneratedAvatar key={seed} seed={seed} className="h-10 w-10" />
            ))}
          </div>
        </div>
      </div>

      <Field label="이름" required hint="후원 내역 확인 시 사용할 이름입니다.">
        <Input name="name" required maxLength={20} defaultValue={state.values?.name} autoComplete="name" placeholder="홍길동" />
      </Field>

      <Field label="이메일" required>
        <Input
          type="email"
          name="email"
          required
          defaultValue={state.values?.email}
          autoComplete="email"
          inputMode="email"
          placeholder="tornado@example.com"
        />
      </Field>

      <Field label="비밀번호" required hint="8자 이상 입력해 주세요.">
        <Input type="password" name="password" required minLength={8} autoComplete="new-password" />
      </Field>

      <Field label="비밀번호 확인" required>
        <Input type="password" name="passwordConfirm" required minLength={8} autoComplete="new-password" />
      </Field>

      <div className="rounded-xl border border-ink-200 px-3 py-1">
        <Checkbox
          checked={all}
          onChange={(e) => {
            const v = e.currentTarget.checked;
            setAgreed({ agreeTerms: v, agreePrivacy: v, agreeAge: v });
          }}
          label={<span className="font-extrabold">전체 동의</span>}
          className="border-b border-ink-100"
        />
        {CONSENTS.map((c) => (
          <Checkbox
            key={c.name}
            name={c.name}
            checked={agreed[c.name]}
            onChange={(e) => {
              const v = e.currentTarget.checked;
              setAgreed((prev) => ({ ...prev, [c.name]: v }));
            }}
            label={<span>{c.label}</span>}
          />
        ))}
      </div>

      {state.message ? <Notice tone="warning">{state.message}</Notice> : null}

      <Button type="submit" size="lg" disabled={pending}>
        {pending ? '가입 중' : '회원가입'}
        <UserPlus size={16} strokeWidth={1.7} />
      </Button>
    </form>
  );
}
