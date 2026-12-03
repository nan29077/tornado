import { Store } from '@/components/brand/icons';
import { NotFoundNotice } from '@/components/layout/not-found-notice';


/** 크리에이터 샵(후원 페이지)과 그 아래 화면 — 없는 코드 · 심사 중 · 운영 중단 */
export default function ShopNotFound() {
  return (
    <NotFoundNotice
      icon={Store}
      title="지금 열 수 없는 크리에이터 샵이에요"
      description="샵 주소가 틀렸거나, 크리에이터 샵 운영이 잠시 멈춘 상태예요."
      hints={[
        '방송·프로필에 안내된 주소(예: /c/TOR-XXXX)를 다시 확인해 주세요.',
        '심사 중이거나 운영이 중단된 샵은 열리지 않아요.',
        '이미 보낸 후원과 주문 내역은 마이페이지에서 그대로 확인할 수 있어요.',
      ]}
      actions={[
        { href: '/', label: '홈으로', primary: true },
        { href: '/my', label: '마이페이지' },
      ]}
    />
  );
}
