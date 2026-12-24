/**
 * 전 화면 순회 (2026-12-24 13차 점검).
 *
 *   node e2e/full-crawl.mjs                 # 역할 4종 × PC·모바일 전부
 *   node e2e/full-crawl.mjs mobile-donor    # 한 조합만 (pc|mobile)-(guest|donor|creator|admin)
 *
 * menu-crawl.mjs 는 메뉴에 걸린 링크만 따라간다. 이 스크립트는 **src/app 의 page.tsx 전부**를 주소로 바꿔
 * 비로그인·후원자·크리에이터·관리자 × PC·모바일로 연다. 주소에 값이 들어가는 화면([id] 등)은
 * DB 에서 실제 값을 하나 골라 열고, **없는 값**으로도 한 번 더 열어 화면별 안내가 나오는지 본다
 * (영어 기본 404 가 나오면 안 된다 — 2026-12-03 정책).
 *
 * 화면마다 확인하는 것
 *  - HTTP 5xx, 오류 화면 문구(화면을 불러오지 못했습니다 · Application error · This page could not be found 등)
 *  - 스크립트 예외, 콘솔 error, 실패한 같은 출처 요청(이미지·API 4xx/5xx)
 *  - 가로 넘침, 깨진 이미지, 탭 제목 누락·중복, 빈 화면
 *
 * 전제: 서버가 떠 있고(E2E_BASE), 시드된 **테스트용** DB 의 DATABASE_URL 이 .env 에 있다 (읽기만 한다).
 * 바깥 주소(유튜브 썸네일 등)는 막고 연다 — 외부 망 상태가 결과를 바꾸지 않게.
 * 전체 실행(run-all)에는 넣지 않는다. 1,300여 화면이라 10~15분 걸린다.
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { ACCOUNTS, BASE, SEED, assertServerUp, launch, login } from './_helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** src/app 아래 page.tsx → 주소 틀. (그룹) 폴더는 주소에서 빠진다. */
function collectRoutes() {
  const out = [];
  const walk = (dir, segs) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === 'api' && segs.length === 0) continue;
        walk(path.join(dir, entry.name), /^\(.*\)$/.test(entry.name) ? segs : [...segs, entry.name]);
      } else if (entry.name === 'page.tsx') {
        out.push(`/${segs.join('/')}`);
      }
    }
  };
  walk(path.join(ROOT, 'src', 'app'), []);
  return out.sort();
}

await assertServerUp();
const routes = collectRoutes();

// ── 주소에 넣을 실제 값 (없으면 그 화면의 "실제 값" 방문은 건너뛴다)
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const one = async (sql, params = []) => {
  try {
    const r = await db.query(sql, params);
    return r.rows[0] ? String(Object.values(r.rows[0])[0]) : null;
  } catch {
    return null;
  }
};
const code = SEED.creator1Code;
const creatorId = await one('select id from creator_profile where code = $1', [code]);
const donorUser = await one('select id from app_user where email = $1', [ACCOUNTS.donor]);
const shopLine = (await db.query(
  `select cp.product_id, c.code from creator_product cp join creator_profile c on c.id = cp.creator_id
   join product p on p.id = cp.product_id
   where cp.active and not cp.blocked and c.status = 'APPROVED' and p.deleted_at is null and p.status = 'ON_SALE' and p.review_status = 'APPROVED' limit 1`,
).catch(() => ({ rows: [] }))).rows[0];
const ids = {
  '/admin/creators/[id]': creatorId,
  '/admin/donors/[id]': await one('select id from donor_profile limit 1'),
  '/admin/inquiries/[id]': await one('select id from support_inquiry limit 1'),
  '/admin/shop/products/[id]': await one('select id from product where deleted_at is null limit 1'),
  '/my/orders/[id]': await one('select id from shop_order where user_id = $1 limit 1', [donorUser]),
  '/my/talk/sessions/[id]': await one('select id from talk_session where user_id = $1 limit 1', [donorUser]),
  '/studio/donations/[id]': await one('select id from donation where creator_id = $1 limit 1', [creatorId]),
  '/studio/shop/products/[id]': await one('select id from product where creator_id = $1 and deleted_at is null limit 1', [creatorId]),
  '/studio/talk/sessions/[id]': await one('select id from talk_session where creator_id = $1 limit 1', [creatorId]),
  '/vote/events/[id]': await one('select id from vote_round limit 1'),
  '/vote/support/[id]': await one('select id from vote_support limit 1'),
  '/watch/[id]': await one('select id from shop_video limit 1'),
  '/play/[code]': await one('select join_code from game_round where join_code is not null limit 1'),
};
await db.end();

const BOGUS_ID = '00000000000000000000000000';
function fill(route, bogus) {
  if (route === '/c/[code]/shop/[productId]') {
    if (bogus) return `/c/${code}/shop/${BOGUS_ID}`;
    return shopLine ? `/c/${shopLine.code}/shop/${shopLine.product_id}` : null;
  }
  let r = route;
  if (!bogus && route in ids) {
    if (!ids[route]) return null;
    r = r.replace(/\[(id|code)\]$/, ids[route]);
  }
  return r
    .replace('[code]', bogus ? 'ZZZ-0000' : code)
    .replace('[section]', bogus ? 'nope' : 'live')
    .replace('[token]', 'invalid-token-000')
    .replace(/\[(id|productId)\]/, BOGUS_ID);
}

// 방송 화면(/overlay)은 토큰이 있어야 열린다 — round10·overlay-* 스크립트가 따로 본다
const targets = [];
for (const route of routes) {
  if (route.startsWith('/overlay/')) continue;
  const real = fill(route, false);
  if (real) targets.push({ url: real, bogus: false });
  if (route.includes('[') && !route.includes('[token]')) targets.push({ url: fill(route, true), bogus: true });
}

const ERR = /화면을 불러오지 못했습니다|Application error|Internal Server Error|This page could not be found|server-side exception|Unhandled Runtime Error|Minified React error/;
const ROLES = [
  ['guest', null, null],
  ['donor', ACCOUNTS.donor, /\/(my)?$/],
  ['creator', ACCOUNTS.creator1, /\/studio/],
  ['admin', ACCOUNTS.admin, /\/admin/],
];
const VIEWS = [
  ['pc', { viewport: { width: 1440, height: 900 } }],
  ['mobile', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }],
];

const only = process.argv[2];
const origin = new URL(BASE).origin;
const browser = await launch();
const issues = [];
let visits = 0;
console.log(`대상 서버: ${BASE} · 화면 틀 ${routes.length}개 → 주소 ${targets.length}개`);

for (const [vname, vopts] of VIEWS) {
  for (const [rname, email, expectUrl] of ROLES) {
    if (only && only !== `${vname}-${rname}`) continue;
    const ctx = await browser.newContext(vopts);
    await ctx.route((u) => !u.href.startsWith(origin), (r) => r.abort());
    if (email) {
      const lp = await ctx.newPage();
      await login(lp, email, { expectUrl });
      await lp.close();
    }
    const page = await ctx.newPage();
    let errs = [];
    let cons = [];
    let bad = [];
    let docStatus = 0;
    page.on('pageerror', (e) => errs.push(e.message.slice(0, 200)));
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      const loc = m.location()?.url ?? '';
      if (loc && !loc.startsWith(origin)) return; // 막아 둔 바깥 주소
      const text = m.text();
      // 문서 자체의 404(없는 주소 · 권한 없는 화면)는 브라우저가 콘솔에도 한 줄 남긴다 — 아래에서 상태로 따로 본다
      if (/Failed to load resource/.test(text) && docStatus === 404 && loc === page.url()) return;
      cons.push(text.slice(0, 200));
    });
    page.on('response', (res) => {
      const u = res.url();
      if (!u.startsWith(origin)) return;
      if (res.request().resourceType() === 'document') {
        if (res.request().isNavigationRequest() && res.request().frame() === page.mainFrame()) docStatus = res.status();
        return;
      }
      if (res.status() >= 400) bad.push(`${res.status()} ${u.replace(origin, '').slice(0, 120)}`);
    });

    const before = issues.length;
    for (const t of targets) {
      errs = [];
      cons = [];
      bad = [];
      docStatus = 0;
      const tag = `${vname}/${rname} ${t.url}${t.bogus ? ' (없는 값)' : ''}`;
      try {
        const res = await page.goto(`${BASE}${t.url}`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        await page.waitForLoadState('load', { timeout: 8000 }).catch(() => {});
        await page.waitForTimeout(250);
        visits += 1;
        const status = res?.status() ?? 0;
        const info = await page.evaluate(() => ({
          text: document.body?.innerText ?? '',
          title: document.title,
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          brokenImg: [...document.images]
            .filter((i) => i.complete && i.naturalWidth === 0 && i.src.startsWith(location.origin))
            .map((i) => i.src.replace(location.origin, ''))
            .slice(0, 3),
        }));
        const found = [];
        if (status >= 500 || status === 0) found.push(`HTTP ${status}`);
        const m = info.text.match(ERR);
        if (m) found.push(`오류 화면 문구: ${m[0]}`);
        if (errs.length) found.push(`스크립트 예외: ${errs[0]}`);
        if (cons.length) found.push(`콘솔 오류: ${cons[0]}`);
        if (bad.length) found.push(`요청 실패: ${bad.slice(0, 2).join(', ')}`);
        if (info.overflow > 1) found.push(`가로 넘침 ${info.overflow}px`);
        if (info.brokenImg.length) found.push(`깨진 이미지 ${info.brokenImg.join(', ')}`);
        if (!info.title.trim()) found.push('탭 제목 없음');
        if (/\| 도네이도.*\| 도네이도/.test(info.title)) found.push(`탭 제목 중복: ${info.title}`);
        if (info.text.trim().length < 20) found.push('빈 화면');
        if (found.length) {
          issues.push({ tag, found });
          console.log(`FAIL | ${tag} | ${found.join(' ; ')}`);
        }
      } catch (e) {
        issues.push({ tag, found: [String(e?.message ?? e).slice(0, 200)] });
        console.log(`FAIL | ${tag} | ${String(e?.message ?? e).slice(0, 200)}`);
      }
    }
    await ctx.close();
    console.log(`PASS | ${vname}/${rname} 순회 끝 — ${targets.length}개 주소, 문제 ${issues.length - before}건`);
  }
}

await browser.close();
console.log('\n──────── 전 화면 순회 ────────');
console.log(`총 ${visits}회 방문 · 문제 ${issues.length}건`);
process.exitCode = issues.length ? 1 : 0;
