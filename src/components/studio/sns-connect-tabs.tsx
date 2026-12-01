import Link from 'next/link';
import { cx } from '@/components/ui';

/** 크리에이터 스튜디오 > SNS 채널 연결 화면 탭 (2026-12-01) */
const TABS = [
  { key: 'youtube', href: '/studio/youtube', label: '유튜브' },
  { key: 'facebook', href: '/studio/youtube/facebook', label: '페이스북' },
] as const;

export type SnsConnectTab = (typeof TABS)[number]['key'];

export function SnsConnectTabs({ active }: { active: SnsConnectTab }) {
  return (
    <nav aria-label="SNS 채널 연결 메뉴" className="mb-4 flex gap-1 overflow-x-auto rounded-2xl bg-ink-100/70 p-1 [scrollbar-width:none]">
      {TABS.map((t) => (
        <Link
          key={t.key}
          href={t.href}
          aria-current={active === t.key ? 'page' : undefined}
          className={cx(
            'flex h-10 min-w-[96px] shrink-0 items-center justify-center rounded-xl px-5 text-[13px] font-bold transition-colors',
            active === t.key ? 'bg-white text-ink-900 shadow-sm' : 'text-ink-500 hover:text-ink-800',
          )}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
