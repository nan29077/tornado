import { Clapperboard } from '@/components/brand/icons';
import { NotFoundNotice } from '@/components/layout/not-found-notice';


/** 영상 화면 — 영상 주소 형식이 아니거나 방송국이 꺼져 있을 때. (목록에서 내려간 영상은 page.tsx 의 안내 화면) */
export default function WatchNotFound() {
  return (
    <NotFoundNotice
      icon={Clapperboard}
      title="영상을 열 수 없어요"
      description="영상 주소가 올바르지 않거나 지금은 방송국 영상을 볼 수 없어요."
      hints={['공유받은 링크라면 주소가 잘리지 않았는지 확인해 주세요.']}
      actions={[
        { href: '/videos', label: '방송국으로', primary: true },
        { href: '/', label: '홈으로' },
      ]}
    />
  );
}
