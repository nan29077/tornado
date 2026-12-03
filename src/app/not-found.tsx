import { NotFoundNotice } from '@/components/layout/not-found-notice';

export const metadata = { title: '페이지를 찾을 수 없어요 | 도네이도', robots: { index: false, follow: false } };

/** 앱 전체 기본 안내. 아래 구역별 not-found 가 없는 주소에서 보인다 */
export default function NotFound() {
  return (
    <NotFoundNotice
      title="페이지를 찾을 수 없어요"
      description="주소가 바뀌었거나 없어진 페이지예요."
      hints={['주소를 직접 입력했다면 철자를 한 번 더 확인해 주세요.', '오래된 링크나 즐겨찾기라면 홈에서 다시 찾아 주세요.']}
      actions={[
        { href: '/', label: '홈으로', primary: true },
        { href: '/videos', label: '방송국' },
      ]}
    />
  );
}
