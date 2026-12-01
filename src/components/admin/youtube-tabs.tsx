import Link from 'next/link';
import { cx } from '@/components/ui';

/**
 * 최고관리자 > 방송 플랫폼 연동 화면 탭.
 *  - 위: 플랫폼 구분 [유튜브] [페이스북] (2026-12-01)
 *  - 아래: 플랫폼별 메뉴 (유튜브 3개는 2026-11-18)
 */
const PLATFORMS = [
  { key: 'youtube', href: '/admin/youtube', label: '유튜브' },
  { key: 'facebook', href: '/admin/youtube/facebook', label: '페이스북' },
] as const;

const TABS = [
  { key: 'connections', href: '/admin/youtube', label: '채널 연동·채팅 송출' },
  { key: 'api', href: '/admin/youtube/api', label: 'API 키 관리' },
  { key: 'videos', href: '/admin/youtube/videos', label: '영상 수집' },
] as const;

export type YouTubeAdminTab = (typeof TABS)[number]['key'];
export type BroadcastPlatform = (typeof PLATFORMS)[number]['key'];

/** 플랫폼 구분 줄. 유튜브·페이스북 화면 맨 위에 같은 모양으로 둔다. */
export function BroadcastPlatformTabs({ active }: { active: BroadcastPlatform }) {
  return (
    <nav aria-label="방송 플랫폼" className="mb-3 flex gap-2 overflow-x-auto [scrollbar-width:none]">
      {PLATFORMS.map((p) => (
        <Link
          key={p.key}
          href={p.href}
          aria-current={active === p.key ? 'page' : undefined}
          className={cx(
            'flex h-10 min-w-[96px] shrink-0 items-center justify-center rounded-full border px-5 text-[13px] font-extrabold transition-colors',
            active === p.key
              ? 'border-brand-300 bg-brand-100 text-brand-800'
              : 'border-ink-200 bg-white text-ink-500 hover:border-brand-200 hover:text-ink-800',
          )}
        >
          {p.label}
        </Link>
      ))}
    </nav>
  );
}

export function YouTubeAdminTabs({ active }: { active: YouTubeAdminTab }) {
  return (
    <>
      <BroadcastPlatformTabs active="youtube" />
      <nav aria-label="유튜브 연동 메뉴" className="mb-4 flex gap-1 overflow-x-auto rounded-2xl bg-ink-100/70 p-1 [scrollbar-width:none]">
        {TABS.map((t) => (
          <Link
            key={t.key}
            href={t.href}
            aria-current={active === t.key ? 'page' : undefined}
            className={cx(
              'flex h-10 shrink-0 items-center rounded-xl px-4 text-[13px] font-bold transition-colors',
              active === t.key ? 'bg-white text-ink-900 shadow-sm' : 'text-ink-500 hover:text-ink-800',
            )}
          >
            {t.label}
          </Link>
        ))}
      </nav>
    </>
  );
}
