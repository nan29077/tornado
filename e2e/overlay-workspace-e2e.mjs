/** 시드된 일회용 DB에서 실행한다. 게임 생성·수정·실제 방송 시작을 모두 확인한다. */
import assert from 'node:assert/strict';
import { BASE, launch, loginCreator } from './_helpers.mjs';

const browser = await launch();
try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  const writes = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', req => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method())) writes.push(req.url());
  });
  await loginCreator(page);
  await page.goto(`${BASE}/studio/overlay`);
  const donation = page.getByRole('region', { name: '후원 미리보기' });
  const button = name => page.getByRole('button', { name, exact: true });
  const priorWrites = writes.length;
  await button('하트 포옹').click();
  await button('10,000원').click();
  await donation.getByText('10,000원', { exact: false }).first().waitFor();
  assert.match(await donation.locator('img[data-overlay-sticker]').getAttribute('src'), /heart-hug/);
  await button('전체 효과 보기').click();
  await button('황금 왕관식').click();
  await button('선물 팡').click();
  const firstSticker = await donation.locator('img[data-overlay-sticker]').elementHandle();
  await button('선물 팡').click();
  assert.equal(await firstSticker.evaluate(el => el.isConnected), false);
  assert.equal(writes.length, priorWrites);
  assert.equal(await page.locator('iframe[src*="/overlay/"]').count(), 0);
  assert.equal(await donation.getByRole('button').count(), 0);
  const canvas = await donation.boundingBox();
  const effect = await button('선물 팡').boundingBox();
  assert.ok(canvas.x + canvas.width <= effect.x);
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileCanvas = await donation.boundingBox();
  const mobileAmount = await button('10,000원').boundingBox();
  assert.ok(mobileCanvas.y + mobileCanvas.height <= mobileAmount.y);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByText('후원 상세 설정', { exact: true }).click();
  await button('3,000원').click();
  for (const theme of ['도네이도 기본', '미니멀', '네온', '카드형']) {
    await page.getByRole('button', { name: new RegExp(theme) }).click();
    const headline = donation.locator('.donation-headline');
    assert.equal(await headline.textContent(), '하늘님이 3,000원을 후원하셨습니다');
    const text = await headline.evaluate(async element => {
      const entrance = element.closest('[class*="animate-text-"]');
      await Promise.all((entrance?.getAnimations() ?? []).map(animation => animation.finished));
      const range = document.createRange();
      range.selectNodeContents(element);
      const lines = [...range.getClientRects()].filter(rect => rect.width > 0);
      const canvas = element.closest('.aspect-video').getBoundingClientRect();
      return {
        stroke: getComputedStyle(element).webkitTextStrokeWidth,
        minHeight: Math.min(...lines.map(line => line.height)),
        fits: lines.every(line => line.left >= canvas.left && line.right <= canvas.right &&
          line.top >= canvas.top && line.bottom <= canvas.bottom),
      };
    });
    assert.equal(text.stroke, '0px', theme);
    assert.ok(text.minHeight >= 15 && text.fits, `${theme}: ${JSON.stringify(text)}`);
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.getByRole('button', { name: /도네이도 기본/ }).click();
  await page.getByText('후원 상세 설정', { exact: true }).click();
  console.log('PASS 모바일 후원 제목 4개 테마의 글자 크기, 캔버스 내 줄바꿈 및 외곽선 제거');
  console.log('PASS 후원 금액·효과 선택, 동일 효과 재생, 방송 연결 분리');

  await button('설정 저장').click();
  await page.getByRole('dialog').getByRole('button', { name: '저장', exact: true }).click();
  await page.getByText('저장되었습니다', { exact: true }).waitFor();
  await page.reload();
  assert.equal(await button('선물 팡').getAttribute('aria-pressed'), 'true');
  await button('하트 포옹').click();
  await page.getByText('후원 상세 설정', { exact: true }).click();
  const tts = page.getByRole('switch', { name: /TTS/ });
  if (await tts.getAttribute('aria-checked') === 'false') await tts.click();
  await page.getByRole('button', { name: /네이버 클로바 Voice/ }).click();
  await page.locator('input[name=naverClientId]').fill('preview-test');
  await button('설정 저장').click();
  await page.getByRole('dialog').getByRole('button', { name: '저장', exact: true }).click();
  await page.getByText('저장하지 못했습니다', { exact: true }).waitFor();
  await page.reload();
  assert.equal(await button('선물 팡').getAttribute('aria-pressed'), 'true');
  console.log('PASS 음성 설정 오류 시 기존 방송 효과 보존');

  await page.getByText('방송 화면 확인 및 배치 조정', { exact: true }).click();
  await page.locator('iframe[src*="/overlay/"]').first().waitFor({ state: 'attached' });
  await page.getByText('방송 화면 확인 및 배치 조정', { exact: true }).click();
  await page.locator('iframe[src*="/overlay/"]').first().waitFor({ state: 'detached' });
  console.log('PASS 후원 설정 저장·새로고침 및 방송 배치 도구 열기·닫기');

  await page.getByRole('link', { name: '게임 오버레이', exact: true }).click();
  const game = page.getByRole('region', { name: '게임 미리보기' });
  const data = async () => (await page.request.get(`${BASE}/api/studio/games`)).json();
  const before = await data();
  const picker = page.locator('#studio-game-picker button');
  // (10차) 탭 이동을 기다린 뒤 센다. 바로 세면 서버가 느릴 때 이전 화면에서 0개로 세어 실패했다
  await page.waitForURL(/tab=game/);
  await picker.first().waitFor({ state: 'visible', timeout: 30_000 });
  assert.equal(await picker.count(), 8);
  const beforeSelections = writes.length;
  for (const name of await picker.allTextContents()) {
    await button(name.trim()).click();
    await game.getByRole('heading', { name: name.trim(), exact: true }).waitFor();
  }
  assert.equal(writes.length, beforeSelections);
  assert.equal((await data()).state?.roundId, before.state?.roundId);
  await button('실시간 투표').click();
  const title = '오버레이 화면 검증 투표';
  await page.getByPlaceholder('예) 오늘의 선물 추첨').fill(title);
  await page.getByPlaceholder('예) 다음 곡은?').fill('다음 방송은 어디에서?');
  await game.getByRole('heading', { name: title }).waitFor();
  await game.getByText('다음 방송은 어디에서?', { exact: true }).waitFor();
  await button('게임 만들기').click();
  await button('방송에 띄우기').waitFor();
  const saved = (await data()).games.find(g => g.title === title);
  assert.ok(saved);
  await page.reload();
  await page.getByLabel('내 게임', { exact: false }).selectOption(saved.id);
  await page.getByPlaceholder('예) 다음 곡은?').fill('다음 방송 시간은?');
  await button('저장').click();
  await page.getByText('수정했습니다', { exact: true }).waitFor();
  assert.equal((await data()).games.find(g => g.id === saved.id).config.topic, '다음 방송 시간은?');
  assert.equal((await data()).state?.roundId, before.state?.roundId);
  console.log('PASS 게임 8종과 작성 중 미리보기, 게임 생성·수정·재선택');

  const enable = page.getByRole('switch', { name: '게임 오버레이 사용' });
  if (await enable.isVisible() && await enable.getAttribute('aria-checked') === 'false') await enable.click();
  await button('방송에 띄우기').click();
  await page.getByText('방송 화면에 띄웠습니다', { exact: true }).waitFor();
  assert.equal((await data()).state.gameId, saved.id);
  await button('회오리 룰렛').click();
  assert.equal((await data()).state.gameId, saved.id);
  assert.equal(ctx.pages().length, 1);
  await page.setViewportSize({ width: 390, height: 844 });
  const previewBox = await game.boundingBox();
  const controlsBox = await picker.first().boundingBox();
  assert.ok(previewBox.y + previewBox.height <= controlsBox.y);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
  console.log('PASS 명시적 게임 송출, 방송 중 다른 게임 미리보기, 모바일 배치 및 런타임 오류 점검');
} finally {
  await browser.close();
}
