/** 재시드한 테스트 DB에서만 실행한다. 후원 표시 설정, 게임 설정과 퀴즈를 저장한다. */
import assert from 'node:assert/strict';
import { BASE, desktop, launch, loginCreator } from './_helpers.mjs';

const browser = await launch();
try {
  const page = await browser.newPage(desktop);
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const button = name => page.getByRole('button', { name, exact: true });
  const games = async () => (await page.request.get(`${BASE}/api/studio/games`)).json();
  await loginCreator(page);
  await page.goto(`${BASE}/studio/overlay`);

  // TTS 등록이 거절되더라도 같은 폼에서 수정한 세부 설정을 복구해야 한다.
  await page.getByText('후원 상세 설정', { exact: true }).click();
  const tts = page.getByRole('switch', { name: /TTS/ });
  if (await tts.getAttribute('aria-checked') === 'false') await tts.click();
  await page.getByRole('button', { name: /네이버 클로바 Voice/ }).click();
  const clientId = page.locator('input[name=naverClientId]');
  const secret = page.locator('input[name=naverClientSecret]');
  await clientId.fill('x');
  await secret.fill('invalid-test-value');
  await page.getByText('세부 표시 설정', { exact: true }).click();
  const enabled = page.locator('input[name=enabled]');
  const duration = page.locator('input[name=durationMs]');
  const nextEnabled = !(await enabled.isChecked());
  const nextDuration = await duration.inputValue() === '4000' ? '4500' : '4000';
  await enabled.setChecked(nextEnabled);
  await duration.fill(nextDuration);
  await button('설정 저장').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '저장', exact: true }).click();
  await dialog.getByText('저장하지 못했습니다', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '확인', exact: true }).click();
  assert.equal(await enabled.isChecked(), nextEnabled);
  assert.equal(await duration.inputValue(), nextDuration);
  assert.equal(await clientId.inputValue(), 'x');
  assert.equal(await secret.inputValue(), '');
  console.log('PASS 음성 설정 실패 시 입력값 복원 및 비밀키 지우기');
  await tts.click();
  await button('설정 저장').click();
  await dialog.getByRole('button', { name: '저장', exact: true }).click();
  await dialog.getByText('저장되었습니다', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '확인', exact: true }).click();
  await page.reload();
  if (!(await tts.isVisible())) await page.getByText('후원 상세 설정', { exact: true }).click();
  assert.equal(await enabled.isChecked(), nextEnabled);
  assert.equal(await duration.inputValue(), nextDuration);
  assert.equal(await tts.getAttribute('aria-checked'), 'false');
  console.log('PASS 네이버 음성 선택 후 키 없이 TTS 끄기 및 표시 설정 저장');

  const openTiers = async () => {
    await page.getByText('금액별 후원 연출 설정', { exact: true }).click();
    await page.getByText('고급 설정 — 금액 구간별 효과', { exact: true }).click();
  };
  await openTiers();
  await button('구간 추가').click();
  await page.getByRole('checkbox', { name: /TTS 읽어주기/ }).last().check();
  const pitch = page.getByRole('slider', { name: /피치/ }).last();
  await pitch.fill('0');
  await button('구간 저장').click();
  await page.getByText(/금액 구간 \d+개를 저장했습니다/).first().waitFor();
  await page.reload();
  await openTiers();
  assert.equal(await pitch.inputValue(), '0');
  console.log('PASS 금액 구간 TTS 피치 0 저장 및 새로고침');

  await page.getByRole('link', { name: '게임 오버레이', exact: true }).click();
  await page.waitForURL(/tab=game/);
  const before = await games();
  assert.ok(before.overlayConfigured && !before.state, '연결 주소가 있고 진행 중인 게임이 없는 시드 계정이 필요합니다.');
  const toggle = page.getByRole('switch', { name: '게임 오버레이 사용' });
  for (const value of [!before.gameEnabled, before.gameEnabled]) {
    const saved = page.waitForResponse(r => r.url().endsWith('/api/studio/games/settings') && r.request().method() === 'POST');
    await toggle.click();
    assert.ok((await saved).ok());
    await page.locator(`[role="switch"][aria-label="게임 오버레이 사용"][aria-checked="${value}"]`).waitFor();
    assert.equal((await games()).gameEnabled, value);
  }
  console.log('PASS 방송 전 게임 오버레이 스위치 켜기·끄기');

  await button('라이브 퀴즈').click();
  const title = `정답 이동 검증 ${Date.now()}`;
  await page.getByPlaceholder('예) 오늘의 선물 추첨').fill(title);
  await button('선택지 추가').click();
  await page.getByLabel('C 선택지', { exact: true }).fill('별빛');
  await button('C 를 정답으로 지정').click();
  await button('B 선택지 삭제').click();
  assert.equal(await button('B 를 정답으로 지정').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.getByLabel('B 선택지', { exact: true }).inputValue(), '별빛');
  await button('게임 만들기').click();
  await page.getByText('게임을 만들었습니다', { exact: true }).waitFor();
  const quiz = (await games()).games.find(game => game.title === title);
  assert.deepEqual(quiz.config.choices, ['바다', '별빛']);
  assert.equal(quiz.config.answerIndex, 1);
  assert.deepEqual(errors, []);
  console.log('PASS 퀴즈 선택지 삭제 시 정답 유지 및 저장 확인');
} finally {
  await browser.close();
}
