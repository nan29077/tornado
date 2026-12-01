import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import Link from 'next/link';
import { AlertTriangle, KeyRound, MessageSquare, ShieldCheck } from '@/components/brand/icons';
import { Card, CardTitle, Notice } from '@/components/ui';
import { Logo } from '@/components/brand/logo';
import { isMockFacebookAllowed } from '@/server/mock-guard';
import { resolveFacebookRuntime } from '@/server/services/facebook-settings';

/**
 * Mock 페이스북 로그인·권한 동의 화면 (2026-12-01).
 *
 * 실연동(앱 키 등록 + 실연동 켬)으로 바뀌면 이 화면은 존재하지 않는 화면이 되고,
 * 크리에이터는 실제 페이스북 로그인 화면으로 이동한다.
 */

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: '테스트용 모의 동의 화면',
  robots: { index: false, follow: false },
};

type Search = Record<string, string | string[] | undefined>;

function one(v: string | string[] | undefined): string {
  if (Array.isArray(v)) return v[0] ?? '';
  return v ?? '';
}

export default async function MockFacebookConsentPage({ searchParams }: { searchParams: Promise<Search> }) {
  const fb = await resolveFacebookRuntime();
  if (!isMockFacebookAllowed(fb.mode)) notFound();

  const sp = await searchParams;
  const q = `state=${encodeURIComponent(one(sp.state))}`;
  const cb = '/api/facebook/oauth/callback';

  const secondary =
    'inline-flex h-12 w-full items-center justify-center rounded-2xl border border-ink-200 bg-white px-3 text-center text-[14px] font-semibold text-ink-900 hover:bg-ink-50';

  return (
    <main className="min-h-screen bg-ink-50 px-4 pb-14 pt-6">
      <div className="app-column">
        <div className="mb-4 flex items-center justify-between">
          <Logo />
          <span className="text-[11px] font-semibold text-ink-300">모의 동의 화면</span>
        </div>

        <div className="space-y-3">
          <div className="rounded-2xl border-2 border-warning-500/50 bg-warning-50 px-4 py-4">
            <div className="flex items-start gap-2">
              <AlertTriangle size={20} strokeWidth={1.7} className="mt-0.5 shrink-0 text-warning-600" />
              <div>
                <p className="text-[15px] font-extrabold text-ink-900">
                  테스트용 모의 동의 화면입니다. 실제 페이스북 계정과 연결되지 않습니다.
                </p>
                <p className="mt-1.5 text-[12.5px] leading-relaxed text-ink-700">
                  실제 서비스에서는 이 화면 대신 페이스북 로그인·권한 동의 화면이 열립니다.
                </p>
              </div>
            </div>
          </div>

          <Card>
            <div className="mb-3 flex items-center gap-2">
              <span className="grid h-8 w-8 place-items-center rounded-lg bg-brand-50 text-brand-700">
                <KeyRound size={17} strokeWidth={1.7} />
              </span>
              <div>
                <CardTitle>도네이도가 요청하는 권한</CardTitle>
                <p className="text-[12px] text-ink-400">페이스북 페이지 라이브 방송 댓글 연동에 필요한 권한입니다.</p>
              </div>
            </div>

            <div className="rounded-xl border border-ink-200 px-4 py-3">
              <ul className="space-y-1.5 text-[12.5px] leading-relaxed text-ink-700">
                <li className="flex gap-2">
                  <ShieldCheck size={15} strokeWidth={1.7} className="mt-0.5 shrink-0 text-brand-700" />
                  <span>관리하는 페이지 목록과 진행 중인 라이브 방송을 조회합니다.</span>
                </li>
                <li className="flex gap-2">
                  <MessageSquare size={15} strokeWidth={1.7} className="mt-0.5 shrink-0 text-brand-700" />
                  <span>페이지 이름으로 라이브 방송에 후원 메시지 댓글을 등록합니다.</span>
                </li>
              </ul>
            </div>

            <div className="mt-3">
              <Notice tone="neutral">
                개인 프로필 방송은 지원하지 않으며 페이지 방송만 연결됩니다. 연결은 크리에이터 콘솔에서 언제든지 해제할
                수 있습니다.
              </Notice>
            </div>

            <div className="mt-4 space-y-2">
              <Link
                href={`${cb}?code=mock-code&${q}`}
                prefetch={false}
                className="inline-flex h-14 w-full items-center justify-center gap-2 rounded-2xl bg-brand-400 text-[16px] font-extrabold text-ink-900 hover:bg-brand-500"
              >
                페이지 연결 허용
              </Link>
              <Link
                href={`${cb}?error=access_denied&${q}`}
                prefetch={false}
                className="inline-flex h-14 w-full items-center justify-center gap-2 rounded-2xl border border-ink-200 bg-white text-[16px] font-semibold text-ink-900 hover:bg-ink-50"
              >
                거부
              </Link>
            </div>

            <div className="mt-4 border-t border-ink-100 pt-3">
              <p className="mb-2 text-[12px] font-bold text-ink-500">다른 상황 확인하기 (테스트 전용)</p>
              <div className="grid gap-2 sm:grid-cols-3">
                <Link href={`${cb}?code=mock-code-multi&${q}`} prefetch={false} className={secondary}>
                  페이지가 여러 개인 계정
                </Link>
                <Link href={`${cb}?code=mock-code-nopage&${q}`} prefetch={false} className={secondary}>
                  페이지가 없는 계정
                </Link>
                <Link href={`${cb}?code=mock-code-noscope&${q}`} prefetch={false} className={secondary}>
                  댓글 권한을 빼고 허용
                </Link>
              </div>
            </div>
          </Card>
        </div>
      </div>
    </main>
  );
}
