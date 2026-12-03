import { redirect } from 'next/navigation';

/** /explore 만 입력하면 방송국으로 보낸다 (목록은 /explore/live · /explore/creators 등). 예전에는 404 였다 */
export default function ExploreIndex() {
  redirect('/videos');
}
