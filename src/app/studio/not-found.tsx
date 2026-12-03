import { NotFoundNotice } from '@/components/layout/not-found-notice';


/** 크리에이터 관리자 — 내 샵의 항목이 아니거나 삭제된 후원 · 상품 · 1:1 채팅 */
export default function StudioNotFound() {
  return (
    <NotFoundNotice
      embedded
      title="요청한 항목을 찾을 수 없어요"
      description="삭제되었거나 내 샵의 항목이 아니에요."
      actions={[
        { href: '/studio', label: '대시보드', primary: true },
        { href: '/studio/donations', label: '후원 내역' },
        { href: '/studio/shop', label: '도네이도 샵 관리' },
      ]}
    />
  );
}
