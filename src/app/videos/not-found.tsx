import { Clapperboard } from '@/components/brand/icons';
import { NotFoundNotice } from '@/components/layout/not-found-notice';


export default function VideosNotFound() {
  return (
    <NotFoundNotice
      icon={Clapperboard}
      title="지금은 방송국을 볼 수 없어요"
      description="방송국 영상 목록이 잠시 닫혀 있어요. 잠시 후 다시 들러 주세요."
      actions={[{ href: '/', label: '홈으로', primary: true }]}
    />
  );
}
