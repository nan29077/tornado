import { Compass } from '@/components/brand/icons';
import { NotFoundNotice } from '@/components/layout/not-found-notice';


export default function ExploreNotFound() {
  return (
    <NotFoundNotice
      icon={Compass}
      title="없는 목록이에요"
      description="주소가 바뀌었거나 지금은 보여 줄 수 없는 목록이에요."
      actions={[
        { href: '/', label: '홈으로', primary: true },
        { href: '/videos', label: '방송국' },
      ]}
    />
  );
}
