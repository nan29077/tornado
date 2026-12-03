import { NotFoundNotice } from '@/components/layout/not-found-notice';


/** 최고관리자 — 없는 크리에이터 · 후원자 · 문의 · 상품 */
export default function AdminNotFound() {
  return (
    <NotFoundNotice
      embedded
      title="요청한 항목을 찾을 수 없어요"
      description="삭제되었거나 주소의 번호가 올바르지 않아요."
      actions={[
        { href: '/admin', label: '대시보드', primary: true },
        { href: '/admin/creators', label: '크리에이터' },
        { href: '/admin/inquiries', label: '문의 관리' },
      ]}
    />
  );
}
