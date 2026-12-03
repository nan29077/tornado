import { NotFoundNotice } from '@/components/layout/not-found-notice';


/** 마이페이지 — 내 주문 · 1:1 채팅이 아니거나 없어진 항목 */
export default function MyNotFound() {
  return (
    <NotFoundNotice
      embedded
      title="내 내역에서 찾을 수 없어요"
      description="다른 계정의 내역이거나 이미 정리된 항목이에요."
      hints={['여러 계정을 쓴다면 로그인한 계정을 확인해 주세요.']}
      actions={[
        { href: '/my', label: '마이페이지', primary: true },
        { href: '/my/orders', label: '주문·배송' },
        { href: '/my/talk', label: '팬챗' },
      ]}
    />
  );
}
