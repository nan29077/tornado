import * as React from 'react';
import Link from 'next/link';
import { TableCards } from './table-cards';

/**
 * 도네이도 공통 UI 프리미티브.
 * - 이모지를 사용하지 않는다. 아이콘은 lucide-react 라인 아이콘만 사용한다.
 * - 카드형 UI, 둥근 모서리, 부드러운 그림자, 충분한 여백.
 */

export function cx(...parts: Array<string | false | null | undefined>) {
  return parts.filter(Boolean).join(' ');
}

// --------------------------------------------------------------------- Button

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'accent';
type ButtonSize = 'sm' | 'md' | 'lg';

/**
 * `whitespace-nowrap` 이 없으면 좁은 열에서 버튼 글자가 두 줄로 접힌다.
 * (스튜디오 오른쪽 조작 열의 [새 게임 만들기] 가 그랬다) 버튼은 줄바꿈하지 않는다 —
 * 자리가 모자라면 버튼이 줄어드는 게 아니라 줄 자체가 바뀌어야 한다.
 */
const buttonBase =
  'inline-flex items-center justify-center gap-2 whitespace-nowrap font-extrabold transition-all disabled:opacity-45 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500 active:scale-[0.985]';

/**
 * 노랑 계열 면 위에는 흰 글자를 쓰지 않는다 (대비 부족).
 * 기본 버튼은 꿀색 바탕 + 검은 글자, 강조 버튼은 검은 바탕 + 흰 글자로 둔다.
 */
const buttonVariants: Record<ButtonVariant, string> = {
  primary: 'bg-brand-400 text-ink-900 shadow-[0_8px_20px_rgba(237,166,0,0.28)] hover:-translate-y-0.5 hover:bg-brand-500 active:bg-brand-600',
  accent: 'bg-ink-900 text-white shadow-[0_8px_20px_rgba(23,22,26,0.22)] hover:-translate-y-0.5 hover:opacity-90',
  secondary: 'bg-white text-ink-900 border border-ink-200 shadow-sm hover:-translate-y-0.5 hover:bg-ink-50',
  ghost: 'bg-transparent text-ink-500 hover:bg-ink-100',
  danger: 'bg-danger-500 text-white hover:opacity-90',
};

const buttonSizes: Record<ButtonSize, string> = {
  sm: 'h-9 px-3.5 text-[12.5px] rounded-xl',
  md: 'h-11 px-4.5 text-[14px] rounded-xl',
  lg: 'h-14 px-6 text-[15px] rounded-2xl w-full',
};

export function Button({
  variant = 'primary',
  size = 'md',
  className,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: ButtonSize }) {
  return <button className={cx(buttonBase, buttonVariants[variant], buttonSizes[size], className)} {...props} />;
}

export function LinkButton({
  href,
  variant = 'primary',
  size = 'md',
  className,
  children,
  ...props
}: React.ComponentProps<typeof Link> & { variant?: ButtonVariant; size?: ButtonSize }) {
  return (
    <Link href={href} className={cx(buttonBase, buttonVariants[variant], buttonSizes[size], className)} {...props}>
      {children}
    </Link>
  );
}

// ----------------------------------------------------------------------- Card

export function Card({
  className,
  padded = true,
  ...props
}: React.HTMLAttributes<HTMLDivElement> & { padded?: boolean }) {
  // min-w-0: 그리드·플렉스 안에서 안쪽의 넓은 표 때문에 카드가 화면 밖으로 밀려나지 않게 한다
  return <div className={cx('card min-w-0', padded && 'p-5 sm:p-6', className)} {...props} />;
}

export function CardTitle({ className, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  return <h3 className={cx('text-[15px] font-bold text-ink-900', className)} {...props} />;
}

export function SectionTitle({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="mb-3.5 flex flex-col items-stretch justify-between gap-2.5 sm:flex-row sm:items-end sm:gap-3">
      <div className="min-w-0">
        <h2 className="text-[18px] font-black tracking-[-0.025em] text-ink-900 sm:text-[19px]">{title}</h2>
        {description ? <p className="mt-1 text-[13px] leading-relaxed text-ink-500">{description}</p> : null}
      </div>
      {action ? <div className="w-full sm:w-auto [&>*]:w-full sm:[&>*]:w-auto">{action}</div> : null}
    </div>
  );
}

// ---------------------------------------------------------------------- Badge

type Tone = 'neutral' | 'brand' | 'success' | 'warning' | 'danger';

const toneClass: Record<Tone, string> = {
  neutral: 'bg-ink-100 text-ink-500',
  // 밝은 꿀색 배경 위에는 진한 브랜드색 글자만 쓴다 (대비 확보)
  brand: 'bg-brand-100 text-brand-800',
  // 예전에는 팔레트에 흰 배경용 진한 초록이 없어 색값을 직접 박아 두었다. 이제 토큰이 있다.
  success: 'bg-success-50 text-success-600',
  warning: 'bg-warning-50 text-warning-600',
  danger: 'bg-danger-50 text-danger-600',
};

export function Badge({
  tone = 'neutral',
  className,
  ...props
}: React.HTMLAttributes<HTMLSpanElement> & { tone?: Tone }) {
  return (
    <span
      className={cx(
        'inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap',
        toneClass[tone],
        className,
      )}
      {...props}
    />
  );
}

// ---------------------------------------------------------------------- Input

export function Input({ className, ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cx(
        'h-12 w-full rounded-xl border border-ink-200 bg-white px-4 text-[15px] text-ink-900 placeholder:text-ink-300',
        'focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-100',
        className,
      )}
      {...props}
    />
  );
}

/**
 * React.ComponentProps<'textarea'> 를 쓰는 이유
 * ---------------------------------------------
 * TextareaHTMLAttributes 에는 ref 가 없어 <Textarea ref={...}> 가 타입 오류였다.
 * 감사 문자 편집기처럼 "버튼을 눌러 커서 자리에 글자를 넣는" 화면은 ref 로 커서
 * 위치(selectionStart)를 읽어야 만들 수 있다. React 19 에서 ref 는 일반 prop 이므로
 * ComponentProps 로 바꾸면 그대로 전달된다.
 */
export function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <textarea
      className={cx(
        'w-full rounded-xl border border-ink-200 bg-white px-4 py-3 text-[15px] text-ink-900 placeholder:text-ink-300',
        'focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-100',
        className,
      )}
      {...props}
    />
  );
}

/**
 * 저장 후 드롭다운이 이전 값으로 보이는 문제 대응 키 (10차 P2-1, 2026-12-03).
 *
 * React 19 는 서버 액션이 끝나면 폼을 처음 값(defaultValue)으로 되돌린다. 입력칸·체크박스는 새로 내려온
 * defaultValue 를 따라가지만, <select> 는 처음 그린 값을 그대로 기억해 **저장 전 값으로 돌아간다.**
 * 그 상태로 다른 항목을 고쳐 다시 저장하면 방금 바꾼 설정이 되돌아간다.
 * defaultValue 가 바뀌면 select 를 새로 그려 저장된 값을 보이게 한다. value 로 제어하는 select 는 해당 없다.
 */
export function selectResetKey(props: { value?: unknown; defaultValue?: unknown }): string | undefined {
  if (props.value !== undefined || props.defaultValue === undefined) return undefined;
  const v = props.defaultValue;
  return `dv:${Array.isArray(v) ? v.join('\u0001') : String(v)}`;
}

export function Select({ className, ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      key={selectResetKey(props)}
      className={cx(
        'h-12 w-full rounded-xl border border-ink-200 bg-white px-3 text-[15px] text-ink-900',
        'focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-100',
        className,
      )}
      {...props}
    />
  );
}

export function Field({
  label,
  hint,
  required,
  error,
  children,
}: {
  label: string;
  hint?: string;
  required?: boolean;
  /** 입력값이 잘못됐을 때의 안내. 있으면 hint 대신 이쪽이 보인다. */
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1.5 flex items-center gap-1 text-[13px] font-semibold text-ink-700">
        {label}
        {required ? <span className="text-accent-500">*</span> : null}
      </span>
      {children}
      {error ? (
        <span role="alert" className="mt-1.5 block text-[12px] leading-relaxed font-semibold text-danger-600">
          {error}
        </span>
      ) : hint ? (
        <span className="mt-1.5 block text-[12px] leading-relaxed text-ink-400">{hint}</span>
      ) : null}
    </label>
  );
}

export function Checkbox({
  label,
  description,
  className,
  ...props
}: React.InputHTMLAttributes<HTMLInputElement> & { label: React.ReactNode; description?: string }) {
  return (
    <label className={cx('flex cursor-pointer items-start gap-3 py-2', className)}>
      <input
        type="checkbox"
        className="mt-0.5 h-5 w-5 shrink-0 rounded-md border-ink-300 text-brand-700 focus:ring-brand-300"
        {...props}
      />
      <span>
        <span className="block text-[14px] leading-snug text-ink-900">{label}</span>
        {description ? <span className="mt-0.5 block text-[12px] text-ink-400">{description}</span> : null}
      </span>
    </label>
  );
}

// ----------------------------------------------------------------------- Misc

export function StatTile({
  label,
  value,
  sub,
  tone = 'neutral',
}: {
  label: string;
  value: string;
  sub?: string;
  tone?: Tone;
}) {
  const valueTone =
    tone === 'brand' ? 'text-brand-700'
    : tone === 'success' ? 'text-success-600'
    : tone === 'danger' ? 'text-danger-600'
    : tone === 'warning' ? 'text-warning-600'
    : 'text-ink-900';
  return (
    <div className="card min-h-[112px] p-4 transition-all hover:-translate-y-0.5 hover:shadow-[var(--shadow-lift)] sm:p-5">
      <p className="text-[11.5px] font-bold text-ink-400">{label}</p>
      <p className={cx('mt-2 text-[23px] font-black tracking-[-0.035em] tabular-nums', valueTone)}>{value}</p>
      {sub ? <p className="mt-1 text-[11px] leading-relaxed text-ink-400">{sub}</p> : null}
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  /** 빈 상태에서 바로 할 수 있는 행동 (버튼/링크) */
  action?: React.ReactNode;
}) {
  return (
    <div className="rounded-2xl border border-dashed border-ink-200 px-6 py-10 text-center">
      <p className="text-[14px] font-semibold text-ink-700">{title}</p>
      {description ? <p className="mt-1.5 text-[13px] text-ink-400">{description}</p> : null}
      {action ? <div className="mt-4 flex justify-center">{action}</div> : null}
    </div>
  );
}

export function Notice({
  tone = 'neutral',
  title,
  children,
}: {
  tone?: Tone;
  title?: string;
  children: React.ReactNode;
}) {
  const border =
    tone === 'warning' ? 'border-warning-500/30 bg-warning-50'
    : tone === 'danger' ? 'border-danger-500/30 bg-danger-50'
    : tone === 'success' ? 'border-success-500/30 bg-success-50'
    : tone === 'brand' ? 'border-brand-200 bg-brand-50'
    : 'border-ink-200 bg-white';
  return (
    <div className={cx('rounded-xl border px-4 py-3', border)}>
      {title ? <p className="mb-1 text-[13px] font-bold text-ink-900">{title}</p> : null}
      <div className="text-[13px] leading-relaxed text-ink-700">{children}</div>
    </div>
  );
}

export function DataRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-ink-100 py-2.5 last:border-0">
      <span className="text-[13px] text-ink-400">{label}</span>
      <span className="text-right text-[13px] font-semibold text-ink-900">{value}</span>
    </div>
  );
}

export function Table({ children, className, cards = true }: { children: React.ReactNode; className?: string; cards?: boolean }) {
  // className(min-w-* 등)은 안쪽 table 에 적용한다.
  // 바깥 래퍼에 min-w 를 주면 래퍼 자체가 부모보다 넓어져 가로 스크롤 컨테이너가
  // 무력화되고 페이지 전체가 옆으로 밀린다.
  // className 에 min-w-* 가 있으면 기본 최소 폭(720px)을 빼서 둘이 겹치지 않게 한다.
  const minW = /(^|\s)min-w-/.test(className ?? '') ? '' : 'min-w-[720px]';
  const wrap =
    '-mx-3 w-[calc(100%+1.5rem)] max-w-[calc(100%+1.5rem)] overflow-x-auto overscroll-x-contain rounded-[18px] border border-ink-100 bg-white shadow-[0_10px_30px_rgba(23,22,26,0.05)] sm:mx-0 sm:w-full sm:max-w-full sm:rounded-[20px]';
  const table = <table className={cx('w-full border-collapse text-[12.5px] sm:text-[13px]', minW, className)}>{children}</table>;
  // 휴대폰 폭에서는 한 행을 한 장의 카드로 그린다 (cards={false} 면 가로 스크롤 표 그대로)
  if (!cards) return <div className={wrap}>{table}</div>;
  return <TableCards className={cx(wrap, 'donaido-table-cards')}>{table}</TableCards>;
}

export function Th({ children, className }: { children?: React.ReactNode; className?: string }) {
  return (
    <th className={cx('whitespace-nowrap border-b border-ink-100 bg-ink-50/70 px-3 py-3 text-left text-[11.5px] font-extrabold text-ink-500', className)}>
      {children}
    </th>
  );
}

export function Td({ children, className }: { children?: React.ReactNode; className?: string }) {
  return <td className={cx('border-b border-ink-100 px-3 py-3 align-top text-ink-700', className)}>{children}</td>;
}
