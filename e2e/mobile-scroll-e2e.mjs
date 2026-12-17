/** 모바일 고정 버튼 · 자동 흐름 선반 회귀 검증. DB 변경 없이 실행한다. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { webkit, devices } from 'playwright';
import { launch } from './_helpers.mjs';

const base = process.env.E2E_BASE ?? 'http://localhost:3025';
// 크로미움은 공통 도우미로 띄운다(E2E_CHROMIUM · 사전 설치본 경로를 함께 따른다). 사파리 엔진은 E2E_BROWSER=webkit
const browser =
  process.env.E2E_BROWSER === 'webkit'
    ? await webkit.launch()
    : await launch(process.env.E2E_CHANNEL ? { channel: process.env.E2E_CHANNEL } : {});
const { userAgent, viewport, deviceScaleFactor, isMobile, hasTouch } = devices['iPhone 13'];
const context = await browser.newContext({ userAgent, viewport, deviceScaleFactor, isMobile, hasTouch });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));

// 선반 치수 읽기를 계측한다. 화면 밖 선반이 매 프레임 레이아웃을 읽으면 실패한다.
await page.addInitScript(() => {
  window.railLayoutReads = 0;
  for (const [prototype, key] of [[HTMLElement.prototype, 'offsetLeft'], [Element.prototype, 'clientWidth']]) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
    Object.defineProperty(prototype, key, {
      ...descriptor,
      get() {
        if (this.matches?.('[data-auto-rail]') || this.parentElement?.matches('[data-auto-rail]')) {
          window.railLayoutReads += 1;
        }
        return descriptor.get.call(this);
      },
    });
  }
});

try {
  await page.goto(`${base}/?tab=fan`, { waitUntil: 'networkidle', timeout: 120_000 });
  const support = page.getByRole('button', { name: '문의하기', exact: true });
  const broadcast = page.getByRole('button', { name: '방송국', exact: true });
  await support.click();
  await page.getByRole('dialog', { name: '고객 문의', exact: true }).waitFor();
  await page.getByRole('button', { name: '문의 창 닫기', exact: true }).click();
  await broadcast.waitFor({ state: 'visible' });

  for (const viewport of [{ width: 390, height: 844 }, { width: 390, height: 664 }, { width: 320, height: 568 }, { width: 768, height: 1024 }]) {
    await page.setViewportSize(viewport);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(250);
    const samples = await page.evaluate(async () => {
      const support = document.querySelector('button[aria-label="문의하기"]');
      const broadcast = [...document.querySelectorAll('button')].find((button) => button.textContent.trim() === '방송국');
      const nav = document.querySelector('nav[aria-label="하단 메뉴"]');
      const samples = [];
      // 700ms 후 다시 나타나는 기존 동작도 잡도록, 멈추지 않고 위아래로 움직인다.
      for (const y of [0, 180, 360, 540, 720, 900, 1080, 1260, 1440, 1620, 1800, 1620, 1440, 1260, 1080, 900, 720, 540, 360, 180, 0]) {
        window.scrollTo(0, y);
        await new Promise((resolve) => setTimeout(resolve, 50));
        const a = support.getBoundingClientRect();
        const b = broadcast.getBoundingClientRect();
        samples.push({ x: a.x, y: a.y, bottom: a.bottom, bx: b.x, by: b.y, broadcastBottom: b.bottom, navTop: nav.getBoundingClientRect().top, scrollY });
      }
      return samples;
    });
    assert(samples.some((sample) => sample.scrollY > 1000), '실제로 본문을 스크롤해야 한다');
    for (const sample of samples) {
      assert(Math.abs(sample.x - samples[0].x) < 1 && Math.abs(sample.y - samples[0].y) < 1, '문의 버튼 위치 고정');
      assert(Math.abs(sample.bx - samples[0].bx) < 1 && Math.abs(sample.by - samples[0].by) < 1, '방송국 버튼 위치 고정');
      assert(sample.bottom < sample.navTop, '하단 메뉴 위에 문의 버튼 표시');
      assert(sample.broadcastBottom < sample.y && sample.by >= 0, '두 버튼이 겹치지 않고 화면 안에 표시');
    }
    console.log(`PASS | ${viewport.width}×${viewport.height} 스크롤 중 두 버튼 위치 고정`);
  }

  await page.setViewportSize({ width: 390, height: 844 });
  const rails = page.locator('[data-auto-rail="on"]');
  assert(await rails.count() > 1, '자동 흐름 선반 여러 개로 검증');
  const rail = rails.first();
  await rail.scrollIntoViewIfNeeded();
  // 화면 크기 변경으로 가로 위치가 보정됐으면 수동 넘김 보호 시간(2.5초)을 기다린다.
  await page.waitForTimeout(2800);
  const position = () => rail.evaluate((element) => element.scrollLeft);
  const start = await position();
  await page.waitForTimeout(500);
  assert(Math.abs(await position() - start) > 2, '보이는 선반은 자동으로 흐른다');
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(350);
  const stopped = await position();
  await page.evaluate(() => { window.railLayoutReads = 0; });
  await page.waitForTimeout(600);
  assert.equal(await position(), stopped, '화면 밖 선반은 위치 변경 중단');
  const reads = await page.evaluate(() => window.railLayoutReads);
  assert.equal(reads, 0, '안정된 화면에서 선반 치수 재측정 없음');
  await rail.scrollIntoViewIfNeeded();
  await page.waitForTimeout(250);
  const resumed = await position();
  await page.waitForTimeout(500);
  assert(Math.abs(await position() - resumed) > 2, '다시 보이는 선반은 자동 흐름 재개');
  console.log('PASS | 화면 밖 선반 정지 · 치수 읽기 0회 · 재진입 시 재개');

  // 수동 가로 스와이프/넘김 뒤에도 선반을 계속 사용할 수 있다.
  await rail.evaluate((element) => { element.scrollLeft += 100; });
  await page.waitForTimeout(300);
  assert(await rail.evaluate((element) => element.scrollLeft > 0), '가로 넘김 유지');

  await broadcast.click();
  await page.getByRole('dialog', { name: '방송국 미리보기', exact: true }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '방송국 미리보기 닫기', exact: true }).click();
  await support.click();
  await page.getByRole('dialog', { name: '고객 문의', exact: true }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '문의 창 닫기', exact: true }).click();
  console.log('PASS | 방송국 · 문의 패널 열기/닫기');

  fs.mkdirSync('tmp/mobile-scroll', { recursive: true });
  await page.evaluate(() => window.scrollTo(0, 1600));
  await page.screenshot({ path: `tmp/mobile-scroll/${process.env.E2E_BROWSER ?? 'chromium'}.png` });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForTimeout(250);
  assert.equal(await broadcast.isVisible(), false, 'PC는 방송국 플로팅 버튼을 숨긴다');
  assert(await support.isVisible(), 'PC 문의 버튼 표시');

  // (2026-12-17) PC 우측 메뉴는 스크롤 위치와 무관하게 같은 자리에 있어야 한다.
  // 예전에는 메뉴 자체가 sticky + translateY(-50%) 라서 화면 끝까지 내리면 부모 바닥에 밀려 위로 올라갔다.
  const railTops = await page.evaluate(async () => {
    const railEl = document.querySelector('aside[aria-label="PC 메뉴"]');
    const max = document.documentElement.scrollHeight - window.innerHeight;
    const tops = [];
    for (const ratio of [0, 0.5, 0.9, 1]) {
      window.scrollTo(0, Math.round(max * ratio));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      tops.push(Math.round(railEl.getBoundingClientRect().top));
    }
    window.scrollTo(0, 0);
    return { tops, max, bottom: Math.round(railEl.getBoundingClientRect().bottom) };
  });
  assert(railTops.max > 900, '메인 화면이 스크롤될 만큼 길다');
  assert(Math.max(...railTops.tops) - Math.min(...railTops.tops) <= 1, `PC 우측 메뉴가 스크롤 끝에서도 고정 (${railTops.tops.join(', ')})`);
  assert(railTops.tops[0] >= 0 && railTops.bottom <= (await support.boundingBox()).y + 1, 'PC 우측 메뉴가 화면 안 · 문의 버튼 위');
  console.log('PASS | PC 우측 메뉴 스크롤 끝까지 고정');
  assert.deepEqual(errors, [], '브라우저 런타임 오류 없음');
  console.log('PASS | PC 표시 · 브라우저 런타임 오류 0건');
} finally {
  await browser.close();
}
