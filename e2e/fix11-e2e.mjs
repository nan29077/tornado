/**
 * 11차 점검 수정 화면 검증 (2026-12-11).
 *
 *  1. 관리자 대시보드 "확인이 필요한 건"에 환불 · 샵 주문 · 취소·반품 · 직접 상품 검수 · 팬챗 신고 대기가 보인다
 *     관리자 메뉴 이름이 화면 제목과 같다 (환불 관리 · 주문·배송 · 발주서)
 *  2. 관리자 > 회원 관리에서 크리에이터 **계정**을 정지하면
 *     - 그 크리에이터의 팬투표 페이지가 닫히고(안내 화면), 팬투표 순위 · 검색에서 빠진다
 *     - 샵(/c/코드)도 닫힌다 (기존 동작 유지)
 *     - 계정을 다시 활성으로 돌리면 모두 되돌아온다
 *  3. 2027년 설 연휴 · 대체공휴일이 공휴일 관리에 등록돼 있다
 *
 * 시드 DB 를 바꾼다(크리에이터 계정 정지 → 복구). 전체 실행기는 이 스크립트 앞에서 재시드한다.
 */
import { ACCOUNTS, BASE, SEED, bodyText, createReporter, gotoReady, launch, loginAdmin, missingOf } from './_helpers.mjs';

const r = createReporter('11차 수정 화면 검증');
const b = await launch();

/** 확인창(화면 확인창)이 있으면 수락한다 */
async function acceptConfirm(page) {
  await page.waitForTimeout(600);
  for (const bt of await page.locator('[role=dialog] button, [role=alertdialog] button').all()) {
    const t = (await bt.innerText().catch(() => '')).trim();
    if (/확인|저장|변경|계속|정지|승인/.test(t) && (await bt.isVisible().catch(() => false))) {
      await bt.click().catch(() => {});
      break;
    }
  }
}

/** 회원 관리에서 한 계정의 상태를 바꾼다 */
async function setAccountStatus(page, email, status) {
  await gotoReady(page, `${BASE}/admin/users?q=${encodeURIComponent(email)}`);
  const row = page.locator('tr', { hasText: email }).first();
  const sel = row.locator('select[name=status]');
  await sel.selectOption(status);
  await row.locator('form:has(select[name=status]) button[type=submit]').click();
  await acceptConfirm(page);
  await page.waitForTimeout(2500);
  r.ok(`회원 상태 변경 후 드롭다운 ${status}`, (await sel.inputValue()) === status);
  return bodyText(page);
}

try {
  const actx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  const a = await actx.newPage();
  a.on('dialog', (d) => d.accept());
  await loginAdmin(a);

  // ══════════════ 1. 관리자 대시보드 · 메뉴 ══════════════
  await gotoReady(a, `${BASE}/admin`);
  {
    const text = await bodyText(a);
    const miss = missingOf(text, ['환불 요청 대기', '샵 처리할 주문', '샵 취소·반품 요청', '직접 상품 검수 대기', '팬챗 신고 메시지']);
    r.ok('대시보드에 샵 · 환불 · 팬챗 신고 대기열이 보인다', miss.length === 0, miss.join(','));
    r.ok('환불 타일이 건수를 보여 준다 ("바로가기" 아님)', !/환불 관리\s*바로가기/.test(text));
    for (const [href, label] of [
      ['/admin/refunds', '환불 관리'],
      ['/admin/shop/orders', '주문·배송'],
      ['/admin/shop/purchase-orders', '발주서'],
    ]) {
      const menu = (await a.locator(`nav a[href="${href}"]`).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      r.ok(`메뉴 이름이 화면 제목과 같다: ${label}`, menu.startsWith(label), menu);
    }
    r.ok('대시보드 타일이 같은 조건의 화면으로 이동한다', (await a.locator('a[href="/admin/shop/orders?f=todo"]').count()) > 0 && (await a.locator('a[href="/admin/shop/products?tab=creator"]').count()) > 0);
  }

  // ══════════════ 2. 크리에이터 계정 정지 → 팬투표 · 샵 닫힘 ══════════════
  {
    const code = SEED.creator2Code;
    const vctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    const v = await vctx.newPage();

    const before = await v.goto(`${BASE}/vote/creator/${code}`, { waitUntil: 'load' });
    r.ok('정지 전: 크리에이터 팬투표 페이지가 열린다', before?.status() === 200, String(before?.status()));
    await v.goto(`${BASE}/vote?vote=${code}`, { waitUntil: 'load' });
    r.ok('정지 전: /vote?vote=코드 로 팬투표 창이 열린다', (await bodyText(v)).includes('님에게 팬투표'));
    const shopBefore = await v.goto(`${BASE}/c/${code}`, { waitUntil: 'load' });
    r.ok('정지 전: 샵이 열린다', shopBefore?.status() === 200 && !(await bodyText(v)).includes('크리에이터를 찾을 수 없습니다'));

    const msg = await setAccountStatus(a, ACCOUNTS.creator2, 'SUSPENDED');
    r.ok('계정 정지 결과에 채널이 멈춘다는 안내가 나온다', msg.includes('새 후원') && msg.includes('MO 번호'), msg.slice(0, 160));

    const after = await v.goto(`${BASE}/vote/creator/${code}`, { waitUntil: 'load' });
    const afterText = await bodyText(v);
    r.ok('정지 뒤: 팬투표 페이지가 닫힌다 (안내 화면 · 404 상태)', after?.status() === 404 && afterText.includes('찾는 팬투표 정보가 없어요'), `${after?.status()} ${afterText.slice(0, 80)}`);
    r.ok('정지 뒤: 영어 기본 404 가 아니다', !afterText.includes('This page could not be found'));
    await v.goto(`${BASE}/c/${code}`, { waitUntil: 'load' });
    r.ok('정지 뒤: 샵도 닫힌다', (await bodyText(v)).includes('크리에이터를 찾을 수 없습니다'));
    await v.goto(`${BASE}/vote?vote=${code}`, { waitUntil: 'load' });
    r.ok('정지 뒤: /vote?vote=코드 로 팬투표 창이 열리지 않는다', !(await bodyText(v)).includes('님에게 팬투표'));
    const live = await v.goto(`${BASE}/api/shop/${code}/live`).then((res) => res?.status() ?? 0);
    r.ok('정지 뒤: 샵 실시간 후원 조회가 닫힌다', live === 404, String(live));

    const back = await setAccountStatus(a, ACCOUNTS.creator2, 'ACTIVE');
    r.ok('계정 복구', back.includes('회원 상태를 변경했습니다'), back.slice(0, 120));
    const restored = await v.goto(`${BASE}/vote/creator/${code}`, { waitUntil: 'load' });
    r.ok('복구 뒤: 팬투표 페이지가 다시 열린다', restored?.status() === 200, String(restored?.status()));
    await vctx.close();
  }

  // ══════════════ 3. 2027년 공휴일 ══════════════
  await gotoReady(a, `${BASE}/admin/holidays?year=2027`);
  {
    const text = await bodyText(a);
    const miss = missingOf(text, ['설날 대체공휴일', '추석', '노동절 대체공휴일', '제헌절', '부처님오신날', '성탄절 대체공휴일']);
    r.ok('2027년 설 · 추석 · 대체공휴일이 등록돼 있다', miss.length === 0, miss.join(','));
  }
  await actx.close();
} catch (e) {
  r.ok('스크립트 실행', false, String(e?.message ?? e).slice(0, 300));
} finally {
  await b.close();
  r.finish();
}
