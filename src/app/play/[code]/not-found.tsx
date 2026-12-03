import { Gamepad2 } from '@/components/brand/icons';
import { NotFoundNotice } from '@/components/layout/not-found-notice';


/** 방송 게임 참여 — 참여 코드가 틀렸거나 끝난 게임 */
export default function PlayNotFound() {
  return (
    <NotFoundNotice
      icon={Gamepad2}
      title="참여할 수 없는 게임이에요"
      description="참여 코드가 맞지 않거나 이미 끝난 게임이에요."
      hints={['방송 화면에 보이는 참여 주소나 QR 코드를 다시 확인해 주세요.', '크리에이터가 게임을 새로 열면 참여 주소가 바뀔 수 있어요.']}
      actions={[{ href: '/', label: '홈으로', primary: true }]}
    />
  );
}
