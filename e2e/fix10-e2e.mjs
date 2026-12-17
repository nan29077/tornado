/**
 * 10차 점검 수정 화면 검증 (2026-12-03).
 *
 *  1. 저장 후 드롭다운이 저장한 값을 그대로 보여 준다 (스튜디오 샵 첫 화면 탭 · 관리자 활동 카테고리 · 심사 상태)
 *     그 상태로 다른 항목만 고쳐 다시 저장해도 앞서 바꾼 값이 되돌아가지 않는다
 *  2. 크리에이터 신청 중 회원 탈퇴 → 같은 채널로 다시 신청할 수 있고, 탈퇴 신청은 승인되지 않는다
 *  3. 정지된 크리에이터 샵 상품은 장바구니에 '구매 불가'로 보이고 결제되지 않는다
 *  4. 찾을 수 없는 화면은 영어 404 대신 화면별 안내를 보여 준다
 *
 * 시드 DB 를 바꾼다(샵 설정 · 크리에이터 정지 등). 전체 실행기는 이 스크립트 앞에서 재시드한다.
 */
import { ACCOUNTS, BASE, bodyText, createReporter, gotoReady, launch, login, loginAdmin, loginCreator, pickFirstOption } from './_helpers.mjs';

const r = createReporter('10차 수정 화면 검증');
const b = await launch();
const stamp = Date.now().toString(36);

/** 확인창(브라우저 confirm 또는 화면 확인창)이 있으면 수락한다 */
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

try {
  // ══════════════ 1-1. 스튜디오 · 샵 첫 화면 탭 ══════════════
  {
    const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
    const p = await ctx.newPage();
    p.on('dialog', (d) => d.accept());
    await loginCreator(p);
    await gotoReady(p, `${BASE}/studio/shop`);
    const form = p.locator('form:has(select[name=shopDefaultTab])');
    const sel = form.locator('select[name=shopDefaultTab]');
    const before = await sel.inputValue();
    const target = before === 'SHOP' ? 'DONATE' : 'SHOP';
    await sel.selectOption(target);
    await form.locator('button[type=submit]').click();
    await acceptConfirm(p);
    await p.waitForTimeout(2500);
    r.ok('샵 첫 화면 탭: 저장 후 저장한 값이 보인다', (await sel.inputValue()) === target, `${before} → ${await sel.inputValue()}`);

    // 다른 항목(최소 금액)만 고쳐 다시 저장해도 첫 화면 탭이 되돌아가지 않는다
    const min = form.locator('input[name=shopDonationMin]');
    const minBefore = await min.inputValue();
    await min.fill(minBefore === '2000' ? '1000' : '2000');
    await form.locator('button[type=submit]').click();
    await acceptConfirm(p);
    await p.waitForTimeout(2500);
    await p.reload({ waitUntil: 'load' });
    r.ok('다른 항목을 고쳐 다시 저장해도 앞서 바꾼 탭이 유지된다', (await sel.inputValue()) === target, await sel.inputValue());
    r.ok('스튜디오 샵 문구가 [후원하기] 탭 기준이다', (await bodyText(p)).includes('영상 · 쇼핑 · 후원하기'));

    // 되돌리기
    await sel.selectOption(before);
    await min.fill(minBefore);
    await form.locator('button[type=submit]').click();
    await acceptConfirm(p);
    await p.waitForTimeout(2000);
    await ctx.close();
  }

  // ══════════════ 2. 신청 → 탈퇴 → 같은 채널 재신청 ══════════════
  const email = `fix10-${stamp}@test.kr`;
  const channel = `https://www.youtube.com/@fix10${stamp}`;
  // 처음 신청과 다시 신청을 이름으로 구분한다 (관리자 목록 위쪽 '심사 대기' 표는 필터와 상관없이 늘 먼저 나온다)
  const displayName = `점검A${stamp}`.slice(0, 20);
  const displayName2 = `점검B${stamp}`.slice(0, 20);
  const pw = 'Fix10-pass!2026';
  const apply = async (page, name) => {
    await gotoReady(page, `${BASE}/creator-apply`);
    await page.fill('input[name=displayName]', name);
    const cat = page.locator('select[name=contentCategory]');
    const opt = (await cat.locator('option').evaluateAll((o) => o.map((x) => x.value).filter(Boolean)))[0];
    if (opt) await cat.selectOption(opt);
    await page.fill('input[name=channelUrl]', channel);
    await page.locator('input[name=channelTitle]').first().fill('점검채널');
    const fol = page.locator('input[name=channelFollowers]:not([type=hidden])');
    if (await fol.count()) await fol.first().fill('1200');
    if (await page.locator('input[name=contactEmail]').count()) await page.fill('input[name=contactEmail]', email);
    await page.locator('textarea[name=description]').fill('10차 점검용 신청입니다.');
    if (await page.locator('input[name=password]').count()) {
      await page.fill('input[name=password]', pw);
      await page.fill('input[name=passwordConfirm]', pw);
    }
    await page.locator('input[name=agree]').check({ force: true });
    await page.locator('button[type=submit]:has-text("가입 신청하기")').click();
    await page.waitForTimeout(3500);
    return (await bodyText(page)).replace(/\s+/g, ' ');
  };

  let firstCreatorId = '';
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    p.on('dialog', (d) => d.accept());
    const t = await apply(p, displayName);
    r.ok('크리에이터 가입 신청 접수', /심사가 진행 중|신청했|접수/.test(t), t.slice(0, 80));
    await gotoReady(p, `${BASE}/my/account`);
    await p.locator('button:has-text("회원 탈퇴 진행")').click().catch(() => {});
    await p.waitForTimeout(500);
    await p.locator('input[name=confirm]').fill('탈퇴합니다');
    const wf = p.locator('form:has(input[name=confirm])');
    for (const c of await wf.locator('input[type=checkbox]').all()) await c.check({ force: true }).catch(() => {});
    await wf.locator('button[type=submit]').click();
    await acceptConfirm(p);
    await p.waitForURL(/withdrawn=1/, { timeout: 15_000 }).catch(() => {});
    r.ok('신청자 회원 탈퇴 완료', p.url().includes('withdrawn=1'), p.url().replace(BASE, ''));
    await ctx.close();
  }
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    const t = await apply(p, displayName2);
    r.ok('같은 이메일 · 같은 채널로 다시 신청할 수 있다', !t.includes('이미 다른 크리에이터가 등록한 채널') && /심사가 진행 중|신청했|접수/.test(t), t.match(/이미[^.]*\./)?.[0] ?? '');
    await ctx.close();
  }
  {
    const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
    const p = await ctx.newPage();
    p.on('dialog', (d) => d.accept());
    await loginAdmin(p);
    await gotoReady(p, `${BASE}/admin/creators?status=REJECTED&q=${encodeURIComponent(displayName)}`);
    const link = p.locator(`a[href^="/admin/creators/"]:has-text("${displayName}")`).last();
    firstCreatorId = ((await link.getAttribute('href').catch(() => '')) ?? '').split('/').pop() ?? '';
    r.ok('탈퇴로 철회된 신청은 반려 목록으로 옮겨진다', Boolean(firstCreatorId));
    if (firstCreatorId) {
      await gotoReady(p, `${BASE}/admin/creators/${firstCreatorId}`);
      const t = await bodyText(p);
      r.ok('철회 사유와 탈퇴 안내가 보인다', t.includes('회원 탈퇴로 크리에이터 신청이 철회되었습니다') && t.includes('탈퇴한 회원의 신청입니다'));
      const form = p.locator('form:has(select[name=status])');
      await form.locator('select[name=status]').selectOption('APPROVED');
      await form.locator('button[type=submit]').click();
      await acceptConfirm(p);
      await p.waitForTimeout(2500);
      const after = await bodyText(p);
      r.ok('탈퇴한 회원의 신청은 승인되지 않는다', after.includes('탈퇴한 회원의 신청이라 승인할 수 없습니다'));
      r.ok('MO 번호가 발급되지 않는다', !/MO 번호 [0-9-]+ 을\(를\) 발급/.test(after));
    }

    // ══════════════ 1-2. 관리자 · 활동 카테고리 · 심사 상태 (새로 신청한 쪽) ══════════════
    await gotoReady(p, `${BASE}/admin/creators?status=PENDING&q=${encodeURIComponent(displayName2)}`);
    const id = ((await p.locator(`a[href^="/admin/creators/"]:has-text("${displayName2}")`).first().getAttribute('href').catch(() => '')) ?? '').split('/').pop() ?? '';
    r.ok('다시 신청한 건이 심사대기 목록에 있다', Boolean(id));
    if (id) {
      await gotoReady(p, `${BASE}/admin/creators/${id}`);
      const cform = p.locator('form:has(select[name=contentCategory])');
      const csel = cform.locator('select[name=contentCategory]');
      const opts = await csel.locator('option').evaluateAll((o) => o.map((x) => x.value).filter(Boolean));
      const cur = await csel.inputValue();
      const next = opts.find((o) => o !== cur) ?? '';
      await csel.selectOption(next);
      await cform.locator('button[type=submit]').click();
      await acceptConfirm(p);
      await p.waitForTimeout(2500);
      r.ok('관리자 활동 카테고리: 저장 후 저장한 값이 보인다', (await csel.inputValue()) === next, `${cur} → ${await csel.inputValue()}`);

      const sform = p.locator('form:has(select[name=status])');
      await sform.locator('select[name=status]').selectOption('APPROVED');
      await sform.locator('button[type=submit]').click();
      await acceptConfirm(p);
      await p.waitForTimeout(3000);
      const t = await bodyText(p);
      r.ok('활동 중인 계정의 신청은 승인되고 MO 번호가 발급된다', /승인했습니다/.test(t));
      r.ok('심사 상태: 승인 후 드롭다운이 [승인]을 보여 준다', (await sform.locator('select[name=status]').inputValue()) === 'APPROVED');
    }
    await ctx.close();
  }

  // ══════════════ 3. 정지된 샵 상품 장바구니 ══════════════
  {
    // 정지할 샵: 더미 데이터(DEMO_DATA=true) 크리에이터 샵에는 도네이도 상품이 진열돼 있다
    const shopCode = 'TOR-DM07';
    const otherCode = 'TOR-8K2M';
    const actx = await b.newContext({ viewport: { width: 1440, height: 900 } });
    const a = await actx.newPage();
    a.on('dialog', (d) => d.accept());
    await loginAdmin(a);

    const dctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    const d = await dctx.newPage();
    await login(d, ACCOUNTS.donor, { expectUrl: /\/(my)?$/ });
    await gotoReady(d, `${BASE}/c/${shopCode}?tab=shop`);
    const productHref = await d.locator(`a[href^="/c/${shopCode}/shop/"]`).first().getAttribute('href').catch(() => null);
    r.ok('정지 예정 샵에 판매 상품이 있다', Boolean(productHref), productHref ?? '');
    if (productHref) {
      await gotoReady(d, `${BASE}${productHref}`);
      await pickFirstOption(d);
      await d.locator('button[name=buyNow][value="0"]').click();
      await d.waitForTimeout(2000);
      r.ok('정지 전: 장바구니에 담긴다', (await bodyText(d)).includes('장바구니에 담았습니다'));

      // 관리자가 크리에이터 정지
      // 샵 이름으로 관리자 목록에서 찾는다 (아래쪽 전체 목록의 링크)
      await gotoReady(d, `${BASE}/c/${shopCode}`);
      const shopName = ((await bodyText(d)).match(/\n?([^\n]+?) 님에게/) ?? [])[1]?.trim() ?? '';
      await gotoReady(a, `${BASE}/admin/creators?status=APPROVED&q=${encodeURIComponent(shopCode)}`);
      const href = await a.locator(`a[href^="/admin/creators/"]:has-text("${shopName}")`).last().getAttribute('href').catch(() => null);
      r.ok('정지할 크리에이터 상세를 찾는다', Boolean(href), href ?? '');
      if (href) {
        await gotoReady(a, `${BASE}${href}`);
        const sform = a.locator('form:has(select[name=status])');
        await sform.locator('select[name=status]').selectOption('SUSPENDED');
        await sform.locator('textarea[name=reason]').fill('10차 점검 시뮬레이션 정지');
        await sform.locator('button[type=submit]').click();
        await acceptConfirm(a);
        await a.waitForTimeout(3000);
        r.ok('크리에이터 정지 처리', (await sform.locator('select[name=status]').inputValue()) === 'SUSPENDED');

        // 다른 샵의 장바구니에서 확인
        await gotoReady(d, `${BASE}/c/${otherCode}/cart`);
        const cart = await bodyText(d);
        r.ok('정지된 샵 상품은 장바구니에 구매 불가로 보인다', cart.includes('지금은 판매하지 않는 샵의 상품입니다'));
        const pay = d.locator('form:has(input[name=agree]) button[type=submit]').last();
        const disabled = await pay.isDisabled().catch(() => true);
        r.ok('정지된 샵 상품만 있으면 결제 버튼이 눌리지 않는다', disabled);

        // 정지 해제 → 다시 구매 가능
        await gotoReady(a, `${BASE}${href}`);
        await sform.locator('select[name=status]').selectOption('APPROVED');
        await sform.locator('button[type=submit]').click();
        await acceptConfirm(a);
        await a.waitForTimeout(3000);
        await gotoReady(d, `${BASE}/c/${otherCode}/cart`);
        r.ok('다시 승인하면 장바구니 상품을 다시 살 수 있다', !(await bodyText(d)).includes('지금은 판매하지 않는 샵의 상품입니다'));
      }
    }
    await actx.close();
    await dctx.close();
  }
  // ══════════════ 4. 찾을 수 없는 화면은 영어 404 대신 화면별 안내 (2026-12-03) ══════════════
  {
    const NOTICE = [
      ['/no-such-page', '페이지를 찾을 수 없어요'],
      ['/watch/AAAAAAAAAAA', '방송국 목록에서 내려간 영상이에요'],
      ['/watch/abc', '영상을 열 수 없어요'],
      ['/c/TOR-XXXX/cart', '지금 열 수 없는 크리에이터 샵이에요'],
      ['/c/TOR-8K2M/shop/nope', '지금 판매하지 않는 상품이에요'],
      ['/explore/zzz', '없는 목록이에요'],
      ['/vote/events/nope', '찾는 팬투표 정보가 없어요'],
      ['/play/ZZZZ', '참여할 수 없는 게임이에요'],
    ];
    for (const mobile of [false, true]) {
      const ctx = await b.newContext(mobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : { viewport: { width: 1440, height: 900 } });
      const p = await ctx.newPage();
      const errors = [];
      p.on('pageerror', (e) => errors.push(e.message));
      for (const [url, text] of NOTICE) {
        errors.length = 0;
        await p.goto(`${BASE}${url}`, { waitUntil: 'load' });
        await p.waitForTimeout(400);
        const t = await bodyText(p);
        r.ok(`${mobile ? '모바일' : 'PC'} ${url} → 안내 화면`, t.includes(text) && !t.includes('could not be found') && errors.length === 0, errors[0] ?? '');
      }
      await ctx.close();
    }
    const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
    const p = await ctx.newPage();
    await p.goto(`${BASE}/watch/AAAAAAAAAAA`, { waitUntil: 'load' });
    r.ok('내려간 영상 안내에 유튜브에서 보기 링크', (await p.locator('a:has-text("유튜브에서 보기")').getAttribute('href')) === 'https://www.youtube.com/watch?v=AAAAAAAAAAA');
    r.ok('내려간 영상 안내는 플레이어를 띄우지 않는다', (await p.locator('iframe').count()) === 0);
    await p.goto(`${BASE}/c/TOR-8K2M/shop/nope`, { waitUntil: 'load' });
    r.ok('상품 안내의 샵으로 돌아가기 주소', (await p.locator('a:has-text("샵으로 돌아가기")').getAttribute('href')) === '/c/TOR-8K2M');
    for (const [who, url] of [['donor', '/my/orders/nope'], ['creator1', '/studio/donations/nope'], ['admin', '/admin/creators/nope']]) {
      const c2 = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const p2 = await c2.newPage();
      if (who === 'admin') await loginAdmin(p2);
      else if (who === 'creator1') await loginCreator(p2);
      else await login(p2, ACCOUNTS.donor, { expectUrl: /\/(my)?$/ });
      await p2.goto(`${BASE}${url}`, { waitUntil: 'load' });
      // 메뉴 틀이 먼저 그려지고 안내는 뒤따라 들어온다. 바로 읽으면 서버가 바쁠 때 안내가 아직 없다 (11차 점검에서 간헐 실패)
      await p2.getByText('찾을 수 없어요').first().waitFor({ timeout: 8000 }).catch(() => {});
      const t = await bodyText(p2);
      r.ok(`${url} → 메뉴 틀 안에서 안내`, /찾을 수 없어요/.test(t) && !t.includes('could not be found'));
      await c2.close();
    }
    await ctx.close();
  }
} catch (e) {
  r.ok('스크립트가 끝까지 실행된다', false, String(e?.message ?? e).slice(0, 200));
} finally {
  await b.close();
}

r.finish();
