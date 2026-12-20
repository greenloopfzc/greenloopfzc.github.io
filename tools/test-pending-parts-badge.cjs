'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const script = read('js/part-notifications.js');
const config = read('js/config.js');
const navigation = config.slice(config.indexOf('// One shared sidebar'), config.indexOf('// A single logout'));
assert(navigation.includes('pending-for-parts.html'));
assert.equal(script, read('part-notifications.js'), 'Published script mirrors match');
for (const file of fs.readdirSync(root).filter(file => file.endsWith('.html'))) {
  const html = read(file);
  if (html.includes('js/part-notifications.js')) {
    assert(html.includes('js/part-notifications.js?v=20261220-pending-parts-badge-2'), file + ' refreshes the script cache');
  }
}
const badgeSelector = '[data-workflow-badge="pending_for_parts"]';
const fixtureHTML = read('pending-for-parts.html')
  .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
  .replace(/<link\b[^>]*>/gi, '')
  .replace(/<img\b[^>]*>/gi, '');

function setup({allowed, count, aggregateError, holdError}) {
  window.__allowed = allowed;
  window.__count = count;
  window.__aggregateError = aggregateError;
  window.__holdError = holdError;
  window.__calls = [];
  window.__authCallbacks = [];
  window.__user = 'synthetic-user';
  window.__delay = false;
  window.__release = [];
  window.__malformed = null;
  window.__labCount = 9;
  window.GREENLOOP_CONFIG = {supabaseUrl: 'https://fixture.invalid', supabaseAnonKey: 'synthetic'};
  window.supabase = {};
  window.GREENLOOP_ACCESS_READY = Promise.resolve();
  window.GREENLOOP_PAGE_ACCESS = {pageKey: 'lab_glass'};
  window.GREENLOOP_CAN = (capability, page) => page !== 'lab_glass' || __allowed;
  window.GREENLOOP_STORAGE = {label: value => value + ' GB'};
  window.GREENLOOP_SUPPLIER_RECEIPT_LABEL = () => 'SUP-TEST-(200)';
  window.GREENLOOP_BATCH_LABEL = () => 'BATCH-TEST-(200)';
  const auth = {
    getSession: async () => ({data: {session: __user ? {user: {id: __user}} : null}}),
    onAuthStateChange: callback => __authCallbacks.push(callback)
  };
  window.__response = () => ({
    offset: 0, total: __count, as_of: '2026-12-20T16:00:00Z',
    rows: Array.from({length: Math.min(50, Math.max(0, __count))}, (_, i) => ({
      id: 'synthetic-hold-' + i, imei: String(399900000000000 + i), model: 'Synthetic phone',
      storage_gb: 128, supplier_code: 'SUP-TEST', received_quantity: 200, batch_number: 'BATCH-TEST',
      technician_name: 'Test Technician', revision: 1, held_at: '2026-12-20T15:00:00Z',
      technician_active: true, return_pending: false, missing_parts: []
    }))
  });
  window.GREENLOOP_GET_CLIENT = () => ({auth, rpc: async (name, args) => {
    __calls.push({name, args});
    if (name === 'get_sidebar_notification_counts_v1') {
      return __aggregateError ? {error: {message: 'Synthetic aggregate unavailable'}} : {data: {lab_glass: __labCount, parts: 4}};
    }
    if (name === 'get_lab_parts_holds_v1') {
      const data = __malformed || __response(), fail = __holdError;
      if (__delay) await new Promise(resolve => __release.push(resolve));
      return fail ? {error: {message: 'Synthetic hold read unavailable'}} : {data};
    }
    if (name === 'issue_back_lab_parts_hold_v1') {
      __count--;
      return {data: {issued: true, hold_id: args.p_hold_id}};
    }
    throw new Error('Unexpected RPC ' + name);
  }});
}

(async () => {
  const browser = await chromium.launch({headless: true,
    ...(process.env.CHROME_BIN ? {executablePath: process.env.CHROME_BIN} : {})});
  const errors = [];
  async function fixture(options = {}) {
    const context = await browser.newContext({viewport: {width: options.width || 1400, height: 1000}});
    // All browser traffic is intercepted. No live API, account or database is used.
    await context.route('**/*', route => route.request().url() === 'https://greenloop.test/pending-for-parts.html'
      ? route.fulfill({contentType: 'text/html', body: fixtureHTML}) : route.abort());
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('https://greenloop.test/pending-for-parts.html');
    await page.addStyleTag({content: read('css/styles.css') + '\n' + read('css/appearance.css')});
    await page.evaluate(setup, {allowed: true, count: 135, aggregateError: false, holdError: false, ...options});
    await page.evaluate(mode => {
      document.documentElement.dataset.mode = mode;
      document.documentElement.dataset.design = 'neumorphism';
      document.querySelector('.sidebar').classList.add('is-open');
    }, options.mode || 'light');
    await page.addScriptTag({content: navigation});
    await page.addScriptTag({content: script});
    await page.waitForFunction(() => __calls.some(call => call.name === 'get_sidebar_notification_counts_v1'));
    return {context, page, badge: page.locator(badgeSelector)};
  }
  async function countIs(page, value) {
    await page.waitForFunction(({selector, value}) => {
      const badge = document.querySelector(selector);
      return badge?.dataset.countState === 'ready' && badge.textContent === String(value) && badge.hidden === false;
    }, {selector: badgeSelector, value});
  }
  const refresh = async page => page.getByRole('button', {name: 'Refresh sidebar counts', exact: true}).click();
  const change = async (page, value) => page.evaluate(value => {
    __count = value;
    document.dispatchEvent(new Event('greenloop:notifications-changed'));
  }, value);
  try {
    for (const width of [1400, 390]) for (const mode of ['light', 'dark']) {
      const {page, context, badge} = await fixture({width, mode});
      await countIs(page, 135);
      assert.equal(await badge.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(220, 47, 37)');
      assert.equal(await badge.getAttribute('aria-label'), '135 phones pending for parts');
      assert.equal(await badge.evaluate(el => el.parentElement.getAttribute('href')), 'pending-for-parts.html');
      assert.deepEqual(await page.evaluate(() => __calls.filter(call => call.name === 'get_lab_parts_holds_v1').map(call => call.args)), [{p_offset: 0}]);
      await page.addScriptTag({content: script});
      assert.equal(await badge.count(), 1, 'Loading both published mirrors never duplicates the badge');
      await page.evaluate(() => { __count = 0; });
      await refresh(page); await countIs(page, 0);
      await change(page, 2); await countIs(page, 2);
      const before = await page.evaluate(() => __calls.length);
      await page.evaluate(() => {
        for (const name of ['focus', 'online', 'storage', 'greenloop:workflow-committed']) window.dispatchEvent(new Event(name));
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.waitForTimeout(150);
      assert.equal(await page.evaluate(() => __calls.length), before, 'No passive count refresh');
      if (process.env.BADGE_EVIDENCE_DIR) {
        fs.mkdirSync(process.env.BADGE_EVIDENCE_DIR, {recursive: true});
        await page.locator('.sidebar-nav a[href="pending-for-parts.html"]').scrollIntoViewIfNeeded();
        await page.locator('.sidebar').screenshot({path: path.join(process.env.BADGE_EVIDENCE_DIR, `sidebar-${width}-${mode}.png`)});
      }
      console.log('PASS', width, mode, 'red styling, exact 135 total beyond page size, verified zero visible, local save refresh, same link, one badge and no passive reads');
      await context.close();
    }

    {
      const {page, context} = await fixture(); await countIs(page, 135);
      for (const data of [{total: -1}, {total: '12'}, {total: 0, rows: null},
        {total: 2, rows: [{id: 'duplicate'}, {id: 'duplicate'}]}, {total: 2, rows: [{id: 'short'}]}]) {
        await page.evaluate(data => {__malformed = {...__response(), ...data};}, data);
        await refresh(page);
        await page.waitForFunction(selector => document.querySelector(selector)?.dataset.countState === 'stale', badgeSelector);
        assert.equal(await page.locator(badgeSelector).innerText(), '135');
      }
      await page.evaluate(() => {__malformed = null; __holdError = true; __labCount = 11;});
      await refresh(page);
      await page.waitForFunction(() => document.querySelector('[data-workflow-badge="lab_glass"]').textContent === '11');
      assert.equal(await page.locator(badgeSelector).innerText(), '135');
      await page.evaluate(() => {__holdError = false; __aggregateError = true; __count = 8;});
      await refresh(page); await countIs(page, 8);
      console.log('PASS malformed/duplicate/short responses retain a stale verified count; independent hold/aggregate failures and manual recovery');
      await context.close();
    }
    {
      const {page, context} = await fixture(); await countIs(page, 135);
      await page.evaluate(() => {__delay = true; __count = 71;}); await refresh(page);
      await page.waitForFunction(() => __release.length === 1);
      await change(page, 72); await change(page, 73);
      await page.evaluate(() => __release.shift()());
      await page.waitForFunction(() => __release.length === 1);
      assert.equal(await page.locator(badgeSelector).innerText(), '135', 'A pre-save response cannot replace the verified count');
      await page.evaluate(() => {__delay = false; __release.shift()();}); await countIs(page, 73);
      assert.equal(await page.evaluate(() => __calls.filter(call => call.name === 'get_lab_parts_holds_v1').length), 3);
      console.log('PASS in-flight local saves discard the stale reply and coalesce into one fresh read');
      await context.close();
    }
    for (const event of ['greenloop:permissions-changed', 'greenloop:office-locked', 'greenloop:signed-out', 'pagehide', 'auth-signout', 'auth-user-change']) {
      const {page, context} = await fixture(); await countIs(page, 135);
      await page.evaluate(() => {__delay = true; __count = 77;}); await refresh(page);
      await page.waitForFunction(() => __release.length === 1);
      await page.evaluate(event => {
        if (event === 'greenloop:permissions-changed') __allowed = false;
        if (event.startsWith('auth-')) {
          __user = event === 'auth-signout' ? null : 'other-synthetic-user';
          __authCallbacks.forEach(callback => callback(event === 'auth-signout' ? 'SIGNED_OUT' : 'SIGNED_IN', __user ? {user: {id: __user}} : null));
        } else window.dispatchEvent(new Event(event));
        __delay = false; __release.shift()();
      }, event);
      await page.waitForTimeout(50);
      assert(await page.locator(badgeSelector).evaluate(el => el.hidden && !el.textContent), event + ' clears the badge and rejects a late reply');
      console.log('PASS', event, 'clears private counts and rejects late responses');
      await context.close();
    }
    {
      const {page, context} = await fixture({allowed: false});
      await refresh(page);
      assert.equal(await page.evaluate(() => __calls.filter(call => call.name === 'get_lab_parts_holds_v1').length), 0);
      assert(await page.locator(badgeSelector).evaluate(el => el.hidden));
      console.log('PASS no Laboratory view permission means no hold-count read or visible count');
      await context.close();
    }
    {
      const {page, context} = await fixture({holdError: true});
      await page.waitForTimeout(30);
      assert(await page.locator(badgeSelector).evaluate(el => el.hidden && !el.textContent));
      console.log('PASS initial read failure does not invent a zero or a count');
      await context.close();
    }
    {
      const {page, context} = await fixture({count: 2}); await countIs(page, 2);
      await page.addScriptTag({content: read('js/pending-for-parts.js')});
      await page.waitForSelector('[data-issue-hold]');
      page.on('dialog', dialog => dialog.accept());
      await page.locator('[data-issue-hold]').first().click(); await countIs(page, 1);
      assert.equal(await page.evaluate(() => __calls.filter(call => call.name === 'issue_back_lab_parts_hold_v1').length), 1);
      console.log('PASS actual Pending for Parts page Issue Back flow refreshes the badge after its confirmed mocked save');
      await context.close();
    }
    assert.deepEqual(errors, [], 'No browser script errors');
    console.log('PASS browser regression suite; only mocked RPCs, no live database or deployment');
  } finally { await browser.close(); }
})().catch(error => {console.error(error.stack); process.exitCode = 1;});
