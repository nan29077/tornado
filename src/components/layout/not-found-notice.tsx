import type * as React from 'react';
import Link from 'next/link';
import type { LucideIcon } from 'lucide-react';
import { SearchX } from '@/components/brand/icons';
import { Logo } from '@/components/brand/logo';
import { notFoundButtonClass as buttonClass } from './not-found-button';

/**
 * "찾을 수 없음" 안내 화면 (2026-12-03, 10차 점검 후속).
 *
 * 예전에는 앱에 not-found 화면이 하나도 없어, 없는 주소 · 닫힌 샵 · 끝난 이벤트 등에서
 * Next.js 기본 영어 화면("404 This page could not be found")이 그대로 떴다.
 * 이제 각 화면(구역)마다 상황에 맞는 안내와 돌아갈 곳을 보여 준다.
 * (검색엔진·브라우저에는 그대로 404 상태로 알린다 — 화면에만 안내가 나온다)
 *
 * 세션 · 쿠키를 읽지 않는다. 최상위 not-found 는 빌드 때 미리 그려지므로 요청 정보에 기대면 빌드가 깨진다.
 */
export interface NotFoundAction {
  href: string;
  label: string;
  primary?: boolean;
}

export function NotFoundNotice({
  title,
  description,
  hints,
  actions,
  icon: Icon = SearchX,
  embedded = false,
  leading,
}: {
  title: string;
  description: string;
  /** 이런 경우일 수 있어요 (선택) */
  hints?: string[];
  actions: NotFoundAction[];
  icon?: LucideIcon;
  /** 마이페이지 · 크리에이터 관리자 · 관리자처럼 이미 메뉴 틀(레이아웃) 안에 그릴 때. 로고 · 전체 화면 배경을 빼고 안내 카드만 그린다 */
  embedded?: boolean;
  /** 버튼 줄 맨 앞에 넣을 요소 (예: 주소에서 계산한 돌아가기 버튼) */
  leading?: React.ReactNode;
}) {
  const card = (
    <section
      aria-labelledby="not-found-title"
      className="w-full max-w-[480px] rounded-[1.75rem] border border-warm-300 bg-white px-6 py-8 text-center shadow-card"
    >
      <span className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-brand-50 text-brand-700">
        <Icon size={26} strokeWidth={1.7} />
      </span>
      <h1 id="not-found-title" className="mt-4 text-[19px] font-black tracking-[-0.02em] text-ink-900">
        {title}
      </h1>
      <p className="mt-2 text-[13.5px] leading-relaxed text-ink-500">{description}</p>
      {hints && hints.length > 0 ? (
        <ul className="mx-auto mt-4 max-w-[360px] space-y-1.5 rounded-2xl bg-warm-50 px-4 py-3 text-left text-[12.5px] leading-relaxed text-ink-600">
          {hints.map((h) => (
            <li key={h} className="flex gap-2">
              <span aria-hidden className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-ink-400" />
              <span>{h}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="mt-6 flex flex-wrap justify-center gap-2">
        {leading}
        {actions.map((a) =>
          /^https?:\/\//.test(a.href) ? (
            <a key={a.href} href={a.href} target="_blank" rel="noopener noreferrer" className={buttonClass(a.primary)}>
              {a.label}
            </a>
          ) : (
            <Link key={a.href} href={a.href} className={buttonClass(a.primary)}>
              {a.label}
            </Link>
          ),
        )}
      </div>
    </section>
  );
  if (embedded) return <div className="flex justify-center py-8">{card}</div>;
  return (
    <main className="flex min-h-dvh flex-col items-center bg-warm-50 px-4 py-10">
      <Link href="/" aria-label="도네이도 홈" className="mb-8">
        <Logo />
      </Link>
      {card}
      <p className="mt-6 text-[12px] text-ink-400">
        계속 같은 화면이 나오면{' '}
        <Link href="/support" className="font-bold text-ink-600 underline underline-offset-2">
          고객센터
        </Link>
        로 알려 주세요.
      </p>
    </main>
  );
}

