/**
 * SNS 채널 연결 [유튜브 | 페이스북] 탭 · 페이스북 모의 연동 E2E (2026-12-01)
 *
 * 1) 크리에이터: 메뉴 이름 · 탭 · 유튜브 탭 회귀 · 페이스북 연결(거부/권한 누락/페이지 없음/여러 페이지/1개)
 *                · 라이브 조회 · 테스트 메시지 · 송출 스위치 · 재사용 링크 거절 · 연결 해제
 * 2) 최고관리자: 메뉴 이름 · 플랫폼 탭 · 유튜브 탭 3개 회귀 · 페이스북 현황 · 앱 키 형식 검사 · 실연동 잠금
 *                · 전체 송출 스위치(크리에이터 화면 안내) · 강제 해제
 * 3) 모바일: 두 탭 가로 넘침 없음
 *
 * 모의(mock) 연동 환경에서 돈다(FACEBOOK_PROVIDER=auto 또는 mock, 앱 키 없음).
 */
import {
  launch, createReporter, bodyText, gotoReady, loginCreator, login,
  ACCOUNTS, BASE, desktop, mobile, assertServerUp,
} from './_helpers.mjs';

await assertServerUp();
const r = createReporter('SNS 채널 연결 — 유튜브 · 페이스북 탭 / 페이스북 모의 연동');
const { step } = r;
const b = await launch();

const consoleErrors = [];
const watch = (page, tag) => {
  page.on('pageerror', (e) => consoleErrors.push(`[${tag}] ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/favicon|Failed to load resource/.test(m.text())) consoleErrors.push(`[${tag}] ${m.text().slice(0, 160)}`);
  });
};

const FB = `${BASE}/studio/youtube/facebook`;
const connectLink = (p) => p.locator('a:has-text("페이스북 페이지 연결"), a:has-text("다른 페이지로 다시 연결")').first();
const confirmDialog = async (p) => {
  const dlg = p.locator('[role=dialog],[role=alertdialog]');
  if (await dlg.count()) await dlg.last().getByRole('button', { name: /확인|연결 해제|해제/ }).last().click();
};
/** 연결 버튼 → 모의 동의 화면 → 주어진 선택지 */
const consent = async (p, choice) => {
  await gotoReady(p, FB);
  await connectLink(p).click();
  await p.getByText('테스트용 모의 동의 화면입니다').first().waitFor({ timeout: 15_000 });
  await p.locator(`a:has-text("${choice}")`).first().click();
  await p.waitForURL(/\/studio\/youtube\/facebook/, { timeout: 15_000 });
  await p.waitForLoadState('load');
  await p.waitForTimeout(600);
  return bodyText(p);
};

try {
  // ------------------------------------------------------------------ 1) 크리에이터
  const ctx = await b.newContext(desktop);
  const p = await ctx.newPage();
  watch(p, 'creator');
  p.on('dialog', (d) => d.accept());
  await step('크리에이터 로그인', () => loginCreator(p));

  await step('메뉴 이름이 [SNS 채널 연결]이고 유튜브 탭에서 활성 표시된다', async () => {
    await gotoReady(p, `${BASE}/studio/youtube`);
    const item = p.locator('nav.console-navigation a[href="/studio/youtube"]');
    return (await item.innerText()).includes('SNS 채널 연결') && (await item.getAttribute('aria-current')) === 'page';
  });
  await step('유튜브 탭: 제목 · 탭 2개 · 기존 내용 그대로', async () => {
    const t = await bodyText(p);
    const nav = p.locator('nav[aria-label="SNS 채널 연결 메뉴"]');
    return (
      (await nav.getByRole('link').count()) === 2 &&
      (await nav.locator('a[aria-current=page]').innerText()).trim() === '유튜브' &&
      ['SNS 채널 연결', '내 유튜브 채널', '현재 라이브 방송', '채팅에 표시되는 형식', '최근 전송 결과'].every((s) => t.includes(s))
    );
  });
  await step('페이스북 탭으로 이동 · 메뉴 활성 유지 · 모의 연동 고지', async () => {
    await p.locator('nav[aria-label="SNS 채널 연결 메뉴"] a:has-text("페이스북")').click();
    await p.waitForURL(/\/studio\/youtube\/facebook$/, { timeout: 15_000 });
    await p.waitForTimeout(500);
    const t = await bodyText(p);
    const item = p.locator('nav.console-navigation a[href="/studio/youtube"]');
    return (
      (await item.getAttribute('aria-current')) === 'page' &&
      (await p.locator('nav[aria-label="SNS 채널 연결 메뉴"] a[aria-current=page]').innerText()).trim() === '페이스북' &&
      ['현재 모의(mock) 연동 상태입니다', '연결된 페이지 없음', '미연결', '페이지 방송만 지원', '댓글에 표시되는 형식', '[도네이도 후원 3,000원] 홍길동: 오늘 방송 재미있어요'].every((s) => t.includes(s))
    );
  });
  await step('동의 거부 → 안내만 뜨고 연결되지 않는다', async () => {
    const t = await consent(p, '거부');
    return t.includes('페이지 연결 동의가 거부되었습니다.') && t.includes('연결된 페이지 없음');
  });
  await step('댓글 권한을 빼고 허용 → 연결하지 않고 이유를 알려 준다', async () => {
    const t = await consent(p, '댓글 권한을 빼고 허용');
    return t.includes('댓글 관리 권한이 허용되지 않았습니다') && t.includes('연결된 페이지 없음');
  });
  await step('페이지가 없는 계정 → 페이지 방송만 지원한다고 안내', async () => {
    const t = await consent(p, '페이지가 없는 계정');
    return t.includes('관리하는 페이지가 없습니다') && t.includes('연결된 페이지 없음');
  });
  let oldCallback = '';
  await step('페이지가 여러 개인 계정 → 고르기 화면 → 고른 페이지로 연결', async () => {
    await gotoReady(p, FB);
    await connectLink(p).click();
    await p.getByText('테스트용 모의 동의 화면입니다').first().waitFor({ timeout: 15_000 });
    oldCallback = await p.locator('a:has-text("페이지가 여러 개인 계정")').getAttribute('href');
    await p.locator('a:has-text("페이지가 여러 개인 계정")').click();
    await p.waitForURL(/pick=/, { timeout: 15_000 });
    await p.getByText('연결할 페이지 고르기').waitFor({ timeout: 15_000 });
    const list = p.locator('ul[aria-label="연결할 페이지 목록"] li');
    if ((await list.count()) !== 2) return false;
    await list.nth(1).getByRole('button', { name: '이 페이지로 연결' }).click();
    await p.getByText('도네이도 테스트 페이지 2 페이지 연결을 마쳤습니다.').first().waitFor({ timeout: 15_000 });
    await gotoReady(p, FB);
    const t = await bodyText(p);
    return t.includes('도네이도 테스트 페이지 2') && t.includes('연결됨') && t.includes('MOCKPAGE0002');
  });
  await step('이미 쓴 연결 링크를 다시 열면 거절된다', async () => {
    await gotoReady(p, `${BASE}${oldCallback}`);
    return (await bodyText(p)).includes('연결 요청이 만료되었거나 이미 사용되었습니다');
  });
  await step('현재 라이브 방송 조회', async () => {
    await gotoReady(p, FB);
    await p.getByRole('button', { name: '현재 라이브 방송 조회' }).click();
    await p.getByText(/라이브 방송을 확인했습니다/).first().waitFor({ timeout: 15_000 });
    await gotoReady(p, FB);
    return (await bodyText(p)).includes('테스트 페이스북 라이브');
  });
  await step('테스트 메시지 보내기(모의 연동 안내)', async () => {
    await p.getByRole('button', { name: '테스트 메시지 보내기' }).click();
    await p.getByText(/모의 연동이라 실제 페이스북에는 올라가지 않았습니다/).first().waitFor({ timeout: 15_000 });
    return true;
  });
  await step('송출 끄기 → 꺼짐 표시 → 다시 켜기', async () => {
    await gotoReady(p, FB);
    await p.getByRole('button', { name: '송출 끄기' }).click();
    await p.getByText(/페이스북 후원 메시지 송출을 껐습니다/).first().waitFor({ timeout: 15_000 });
    await gotoReady(p, FB);
    if ((await p.getByRole('button', { name: '송출 켜기' }).count()) !== 1) return false;
    await p.getByRole('button', { name: '송출 켜기' }).click();
    await p.getByText(/페이스북 후원 메시지 송출을 켰습니다/).first().waitFor({ timeout: 15_000 });
    await gotoReady(p, FB);
    return (await p.getByRole('button', { name: '송출 끄기' }).count()) === 1;
  });
  await step('다른 페이지로 다시 연결(페이지 1개) → 바로 연결', async () => {
    const t = await consent(p, '페이지 연결 허용');
    return t.includes('페이스북 페이지를 연결했습니다.') && t.includes('MOCKPAGE0001');
  });
  await step('유튜브 탭 회귀: 모의 유튜브 연결이 그대로 동작한다', async () => {
    await gotoReady(p, `${BASE}/studio/youtube`);
    await p.locator('a:has-text("구글 계정으로 채널 연결"), a:has-text("다른 채널로 다시 연결")').first().click();
    await p.locator('a:has-text("채널 연결 허용")').click();
    await p.getByText('유튜브 채널을 연결했습니다.').first().waitFor({ timeout: 15_000 });
    return true;
  });
  await step('대시보드 · 후원 내역 화면이 정상으로 열린다', async () => {
    for (const path of ['/studio', '/studio/donations', '/studio/overlay']) {
      const res = await p.goto(`${BASE}${path}`, { waitUntil: 'load' });
      if (!res || res.status() >= 400) return false;
    }
    return true;
  });

  // ------------------------------------------------------------------ 2) 최고관리자
  const actx = await b.newContext(desktop);
  const a = await actx.newPage();
  watch(a, 'admin');
  a.on('dialog', (d) => d.accept());
  const AFB = `${BASE}/admin/youtube/facebook`;
  await step('관리자 로그인', () => login(a, ACCOUNTS.admin, { expectUrl: /\/admin/ }));
  await step('관리자 메뉴 이름 [방송 플랫폼 연동] · 유튜브 화면 탭 3개 회귀 · 플랫폼 탭', async () => {
    await gotoReady(a, `${BASE}/admin/youtube`);
    const item = a.locator('nav.console-navigation a[href="/admin/youtube"]');
    const tabs = a.locator('nav[aria-label="유튜브 연동 메뉴"]');
    const platforms = a.locator('nav[aria-label="방송 플랫폼"]');
    return (
      (await item.innerText()).includes('방송 플랫폼 연동') &&
      (await tabs.getByRole('link').count()) === 3 &&
      (await platforms.getByRole('link').count()) === 2 &&
      (await bodyText(a)).includes('채널 연결 상태')
    );
  });
  await step('API 키 관리 · 영상 수집 탭도 그대로 열린다', async () => {
    for (const path of ['/admin/youtube/api', '/admin/youtube/videos']) {
      await gotoReady(a, `${BASE}${path}`);
      if ((await a.locator('nav[aria-label="방송 플랫폼"] a[aria-current=page]').innerText()).trim() !== '유튜브') return false;
    }
    return true;
  });
  await step('페이스북 관리 화면: 모드 · 연결 목록 · 준비 순서 · 메뉴 활성', async () => {
    await a.locator('nav[aria-label="방송 플랫폼"] a:has-text("페이스북")').click();
    await a.waitForURL(/\/admin\/youtube\/facebook$/, { timeout: 15_000 });
    await a.waitForTimeout(500);
    const t = await bodyText(a);
    const item = a.locator('nav.console-navigation a[href="/admin/youtube"]');
    return (
      (await item.getAttribute('aria-current')) === 'page' &&
      ['페이스북 연동 관리', '모의(테스트)', '앱 키 관리', '연동 스위치', 'Meta 앱 준비 순서', '/api/facebook/oauth/callback', '페이지 연결 상태', '도네이도 테스트 페이지', '바람소리'].every((s) => t.includes(s))
    );
  });
  await step('앱 키: 형식이 틀리면 저장하지 않는다', async () => {
    await a.fill('input[name=appId]', 'abc');
    await a.fill('input[name=appSecret]', 'short');
    await a.getByRole('button', { name: /키 저장하고 확인|새 키로 바꾸기/ }).click();
    await a.getByText(/앱 ID 형식이 아닙니다/).first().waitFor({ timeout: 15_000 });
    await gotoReady(a, AFB);
    return (await bodyText(a)).includes('화면 키 없음');
  });
  await step('앱 키 없이 실연동을 켤 수 없다', async () => {
    await a.locator('input[name=liveEnabled]').check({ force: true });
    await a.getByRole('button', { name: '스위치 저장' }).click();
    await a.getByText(/앱 ID·앱 시크릿을 먼저 등록해 주세요/).first().waitFor({ timeout: 15_000 });
    await gotoReady(a, AFB);
    return (await bodyText(a)).includes('모의(테스트)');
  });
  await step('전체 송출 끄기 → 크리에이터 화면에 안내 → 다시 켜기', async () => {
    await a.locator('input[name=sendingEnabled]').uncheck({ force: true });
    await a.getByRole('button', { name: '스위치 저장' }).click();
    await a.getByText(/전체 송출: 꺼짐/).first().waitFor({ timeout: 15_000 });
    await gotoReady(p, FB);
    const off = (await bodyText(p)).includes('관리자가 페이스북 송출을 잠시 꺼 두었습니다');
    await gotoReady(a, AFB);
    await a.locator('input[name=sendingEnabled]').check({ force: true });
    await a.getByRole('button', { name: '스위치 저장' }).click();
    await a.getByText(/전체 송출: 켜짐/).first().waitFor({ timeout: 15_000 });
    await gotoReady(p, FB);
    return off && !(await bodyText(p)).includes('관리자가 페이스북 송출을 잠시 꺼 두었습니다');
  });
  await step('관리자 강제 해제 → 크리에이터 화면은 미연결', async () => {
    await gotoReady(a, AFB);
    await a.locator('table').getByRole('button', { name: '강제 해제' }).first().click();
    await confirmDialog(a);
    // 해제되면 그 줄의 버튼이 사라지고 [해제됨]으로 바뀐다
    await a.locator('table').getByText('해제됨').first().waitFor({ timeout: 15_000 });
    await gotoReady(p, FB);
    const t = await bodyText(p);
    return t.includes('연결된 페이지 없음') && t.includes('페이스북 페이지 연결');
  });
  await step('크리에이터: 다시 연결 후 직접 연결 해제', async () => {
    await consent(p, '페이지 연결 허용');
    await p.getByRole('button', { name: '연결 해제' }).click();
    await confirmDialog(p);
    await p.getByText('연결된 페이지 없음').first().waitFor({ timeout: 15_000 });
    await gotoReady(p, FB);
    return (await bodyText(p)).includes('연결된 페이지 없음');
  });

  // ------------------------------------------------------------------ 2-1) 유튜브 실연동 준비 (2026-12-01)
  const AYT = `${BASE}/admin/youtube/api`;
  await step('유튜브 API 키 관리 탭: OAuth · 할당량 영역과 리디렉션 주소', async () => {
    await gotoReady(a, AYT);
    const t = await bodyText(a);
    return ['라이브 채팅 송출 (OAuth 클라이언트 · 할당량)', '모의(테스트)', '/api/youtube/oauth/callback', 'youtube.force-ssl', '영상 수집 (YouTube Data API 키)'].every((x) => t.includes(x));
  });
  await step('유튜브 OAuth: 형식이 틀리면 저장하지 않는다', async () => {
    await a.fill('input[name=clientId]', 'not-a-client');
    await a.fill('input[name=clientSecret]', 'short');
    await a.getByRole('button', { name: /클라이언트 저장|새 클라이언트로 바꾸기/ }).click();
    await a.getByText(/클라이언트 ID 형식이 아닙니다/).first().waitFor({ timeout: 15_000 });
    return true;
  });
  await step('유튜브: OAuth 없이 실연동을 켤 수 없다', async () => {
    await gotoReady(a, AYT);
    await a.locator('input[name=liveEnabled]').check({ force: true });
    await a.getByRole('button', { name: '설정 저장' }).click();
    await a.getByText(/OAuth 클라이언트 ID·보안 비밀번호를 먼저 등록해 주세요/).first().waitFor({ timeout: 15_000 });
    return true;
  });
  await step('유튜브: 하루 할당량을 바꾸면 채널 연동 화면 숫자도 바뀐다 → 되돌리기', async () => {
    await gotoReady(a, AYT);
    await a.fill('input[name=dailyQuota]', '1000000');
    await a.getByRole('button', { name: '설정 저장' }).click();
    await a.getByText(/저장했습니다\. 현재 모드: 모의\(테스트\)/).first().waitFor({ timeout: 15_000 });
    await gotoReady(a, `${BASE}/admin/youtube`);
    const changed = (await bodyText(a)).includes('1,000,000');
    await gotoReady(a, AYT);
    await a.fill('input[name=dailyQuota]', '');
    await a.getByRole('button', { name: '설정 저장' }).click();
    await a.getByText(/저장했습니다/).first().waitFor({ timeout: 15_000 });
    await gotoReady(a, `${BASE}/admin/youtube`);
    return changed && !(await bodyText(a)).includes('1,000,000');
  });
  await step('크리에이터 대시보드: 시작하기 목록이 [SNS 채널 연결]', async () => {
    await gotoReady(p, `${BASE}/studio`);
    const t = await bodyText(p);
    return !t.includes('유튜브 채널 연결') || t.includes('SNS 채널 연결');
  });

  // ------------------------------------------------------------------ 3) 모바일
  const mctx = await b.newContext(mobile);
  const m = await mctx.newPage();
  watch(m, 'mobile');
  await step('모바일 로그인', () => loginCreator(m));
  for (const [name, url] of [['유튜브 탭', `${BASE}/studio/youtube`], ['페이스북 탭', FB]]) {
    await step(`모바일 ${name}: 탭이 보이고 가로로 넘치지 않는다`, async () => {
      await gotoReady(m, url);
      const overflow = await m.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      return overflow <= 1 && (await m.locator('nav[aria-label="SNS 채널 연결 메뉴"]').isVisible());
    });
  }
  const mactx = await b.newContext(mobile);
  const ma = await mactx.newPage();
  watch(ma, 'mobile-admin');
  await step('모바일 관리자 페이스북 화면: 가로로 넘치지 않는다', async () => {
    await login(ma, ACCOUNTS.admin, { expectUrl: /\/admin/ });
    await gotoReady(ma, AFB);
    const overflow = await ma.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    return overflow <= 1 && (await bodyText(ma)).includes('페이스북 연동 관리');
  });

  r.ok('브라우저 스크립트 오류 없음', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' / '));
} finally {
  await b.close();
}
r.finish();
