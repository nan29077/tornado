'use client';

import * as React from 'react';

/**
 * 탭 주소로 바로 들어왔을 때 탭이 보이는 자리로 내려 준다 (2026-12-17 12차).
 *
 * `/c/코드?tab=shop` 같은 링크로 들어오면 탭과 상품이 첫 화면 아래(모바일 약 820px)에 있어,
 * 링크를 눌렀는데 샵 첫 화면만 보였다. 쇼핑 · 후원하기 · 팬챗 탭 주소로 **처음 들어왔을 때만** 한 번 내린다.
 * (탭을 눌러 옮길 때는 지금처럼 그 자리를 유지한다 — 이 컴포넌트는 처음 한 번만 실행된다)
 */
export function ShopTabsScroll({ targetId }: { targetId: string }) {
  React.useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const tab = params.get('tab');
    if (!tab || !['shop', 'donate', 'talk'].includes(tab) || window.location.hash || window.scrollY > 40) return;
    const el = document.getElementById(targetId);
    if (!el) return;
    const top = el.getBoundingClientRect().top + window.scrollY;
    // 모바일은 상단 머리글(64px) 아래에 탭이 붙는다. PC 는 머리글이 없어 조금만 띄운다.
    const offset = window.matchMedia('(min-width: 1024px)').matches ? 16 : 64;
    window.scrollTo({ top: Math.max(0, top - offset), behavior: 'auto' });
  }, [targetId]);
  return null;
}
