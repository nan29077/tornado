import { Package } from '@/components/brand/icons';
import { NotFoundNotice } from '@/components/layout/not-found-notice';
import { NotFoundParentLink } from '@/components/layout/not-found-parent';

/** 샵 상품 상세 — 판매가 끝났거나 이 샵에서 팔지 않는 상품 */
export default function ProductNotFound() {
  return (
    <NotFoundNotice
      icon={Package}
      title="지금 판매하지 않는 상품이에요"
      description="판매가 끝났거나 이 샵에서 더 이상 진열하지 않는 상품이에요."
      hints={['장바구니에 담아 둔 상품이라면 장바구니에서 구매할 수 없는 상품으로 표시돼요.']}
      leading={<NotFoundParentLink depth={2} label="샵으로 돌아가기" />}
      actions={[{ href: '/my/orders', label: '내 주문 내역' }]}
    />
  );
}
