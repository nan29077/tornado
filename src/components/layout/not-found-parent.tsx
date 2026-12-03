'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { notFoundButtonClass } from './not-found-button';

/**
 * 주소의 앞부분(예: /c/TOR-XXXX)으로 돌아가는 버튼.
 * not-found 화면은 주소 값(params)을 받지 못하므로 현재 주소에서 계산한다.
 * (안내 화면 본문은 서버에서 그리고, 이 버튼만 브라우저에서 그린다)
 */
export function NotFoundParentLink({ depth, label }: { depth: number; label: string }) {
  const path = usePathname() ?? '/';
  const parent = '/' + path.split('/').filter(Boolean).slice(0, depth).join('/');
  return (
    <Link href={parent} className={notFoundButtonClass(true)}>
      {label}
    </Link>
  );
}
