/** 안내 화면 버튼 모양 (서버 · 브라우저 컴포넌트가 함께 쓴다) */
export function notFoundButtonClass(primary?: boolean) {
  return primary
    ? 'inline-flex h-11 items-center rounded-full bg-brand-400 px-5 text-[14px] font-extrabold text-ink-900 hover:bg-brand-500'
    : 'inline-flex h-11 items-center rounded-full border border-ink-200 bg-white px-5 text-[14px] font-bold text-ink-700 hover:bg-ink-50';
}
