import { Trophy } from '@/components/brand/icons';
import { NotFoundNotice } from '@/components/layout/not-found-notice';


/** 팬투표 — 끝났거나 없는 이벤트 · 서포트, 팬투표를 받지 않는 크리에이터 */
export default function VoteNotFound() {
  return (
    <NotFoundNotice
      icon={Trophy}
      title="찾는 팬투표 정보가 없어요"
      description="이벤트·서포트가 끝났거나, 지금은 팬투표를 받지 않는 크리에이터예요."
      hints={['지난 이벤트 결과는 명예의 전당에서 볼 수 있어요.', '이미 쓴 팬투표권과 남은 팬투표권은 마이페이지에서 확인할 수 있어요.']}
      actions={[
        { href: '/vote', label: '팬투표 홈', primary: true },
        { href: '/vote/hall-of-fame', label: '명예의 전당' },
        { href: '/my/votes', label: '내 팬투표' },
      ]}
    />
  );
}
