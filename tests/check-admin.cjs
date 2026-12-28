const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { before, after, test } = require('node:test');
const { chromium } = require('playwright');

const origin = 'https://dice.test';
const identity = 'https://identitytoolkit.googleapis.com';
const database = 'https://dice-rpg-6199f-default-rtdb.asia-southeast1.firebasedatabase.app';
const apiKey = 'demo-dice-public-web-key';
const overrideKey = 'demo-dice-manual-web-key';
const email = 'admin@example.invalid';
const password = 'test-password';
const etag = '"two-rooms"';
const rooms = {
  'DICE-1001': { code: 'DICE-1001', rev: 7, players: [{ id: 'p1', name: '민수' }] },
  'DICE-1002': { code: 'DICE-1002', rev: 3, boss: { hp: 41 }, turn: 2 },
};
const confirmation = '방 2개 삭제';
let browser;

before(async () => {
  const executablePath = process.env.CHROMIUM ||
    (fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  browser = await chromium.launch({ executablePath, headless: true });
});

after(async () => { await browser?.close(); });

// Every request is fulfilled from disk or a fixture, or aborted. This suite
// must never send a login or a reset request to the configured database.
async function openPanel(t, { admin = true, data = rooms, tag = etag, stale = false,
  id = email, publicKey = apiKey, configStatus = 200, expectedKey = apiKey,
  loginError = null, autoLogin = true, holdConfig = false, grantStatus = 200, roomsStatus = 200 } = {}) {
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
  const calls = [];
  const errors = [];
  const config = { key: publicKey, status: configStatus };
  const gate = holdConfig ? Promise.withResolvers() : null;
  t.after(async () => {
    gate?.resolve();
    await context.close();
    assert.deepEqual(errors, [], 'Unexpected requests or uncaught browser errors');
  });
  await context.routeWebSocket('**/*', socket => {
    errors.push('Unexpected WebSocket');
    return socket.close();
  });
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    if (method === 'GET' && url.origin === origin && ['/admin.html', '/admin.js'].includes(url.pathname)) {
      return route.fulfill({ path: path.join(__dirname, '..', url.pathname.slice(1)) });
    }
    const headers = {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
      'access-control-allow-headers': 'Content-Type, X-Firebase-ETag, If-Match',
      'access-control-expose-headers': 'ETag',
    };
    if (method === 'OPTIONS' && [identity, database].includes(url.origin)) {
      return route.fulfill({ status: 204, headers });
    }
    if (method === 'GET' && url.href === database + '/dicePublic/webApiKey.json') {
      calls.push('web config');
      if (gate) await gate.promise;
      return route.fulfill({ status: config.status, headers, contentType: 'application/json',
        body: JSON.stringify(config.key) });
    }
    if (method === 'POST' && url.origin === identity && url.pathname === '/v1/accounts:signInWithPassword') {
      if (url.searchParams.get('key') !== expectedKey) errors.push('Incorrect sign-in key source');
      const body = request.postDataJSON();
      const expectedEmail = id === email ? email : 'admin@dice-rpg-6199f.invalid';
      if (body.email !== expectedEmail || body.password !== password) errors.push('Incorrect sign-in payload');
      calls.push('login');
      if (loginError) return route.fulfill({ status: loginError.code || 400, headers, json: { error: loginError } });
      return route.fulfill({ headers, json: { localId: 'test-admin', idToken: 'demo-token' } });
    }
    if (url.origin === database && url.searchParams.get('auth') === 'demo-token') {
      if (method === 'GET' && url.pathname === '/admins/test-admin.json') {
        calls.push('check admin');
        return route.fulfill({ headers, status:grantStatus, json: admin });
      }
      if (method === 'GET' && url.pathname === '/rooms.json') {
        calls.push('read rooms');
        if (request.headers()['x-firebase-etag'] !== 'true') errors.push('Missing ETag request');
        if (tag) headers.etag = tag;
        return route.fulfill({ headers, status:roomsStatus, contentType: 'application/json', body: JSON.stringify(data) });
      }
      if (method === 'PUT' && url.pathname === '/rooms.json') {
        calls.push({ method, match: request.headers()['if-match'], body: request.postData() });
        if (stale) {
          return route.fulfill({ status: 412, headers: { ...headers, etag: '"changed"' },
            json: { ...rooms, 'DICE-1003': { code: 'DICE-1003', rev: 1 } } });
        }
        return route.fulfill({ headers, contentType: 'application/json', body: 'null' });
      }
    }
    errors.push(`${method} ${url.origin}${url.pathname}`);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.stack));
  await Promise.all([
    page.waitForRequest(database + '/dicePublic/webApiKey.json'),
    page.goto(origin + '/admin.html', { waitUntil: 'domcontentloaded' }),
  ]);
  if (gate) {
    assert.ok(await page.isDisabled('#loginButton'));
    if (autoLogin) gate.resolve();
  }
  async function login() {
    await page.fill('#email', id);
    await page.fill('#password', password);
    await page.click('#loginButton');
  }
  if (autoLogin) {
    await keyStatus(page, '불러왔습니다');
    await login();
  }
  return { page, calls, config, login, releaseConfig: gate?.resolve };
}

const readCalls = ['web config', 'login', 'check admin', 'read rooms'];
const writeCalls = [...readCalls, { method: 'PUT', match: etag, body: 'null' }];

async function keyStatus(page, text) {
  await page.locator('#keyStatus').filter({ hasText: text }).waitFor();
  assert.ok(await page.isDisabled('#apiKey'));
  assert.ok(await page.isHidden('#apiKey'));
  assert.equal(await page.isDisabled('#loginButton'), text !== '불러왔습니다');
}

async function manual(page) {
  await page.click('#toggleKey');
  await page.fill('#apiKey', overrideKey);
}

async function unavailable(page, selector) {
  const button = page.locator(selector);
  assert.ok(await button.isHidden() || await button.isDisabled(), selector + ' must be unavailable');
}

async function downloadBackup(page) {
  const [file] = await Promise.all([page.waitForEvent('download'), page.locator('#backup').click()]);
  assert.deepEqual(JSON.parse(await fs.promises.readFile(await file.path(), 'utf8')), rooms);
}

async function finished(page, phrase) {
  await page.waitForFunction(text =>
    document.querySelector('#status').textContent.includes(text) &&
    !document.querySelector('#loginButton').disabled, phrase);
  await unavailable(page, '#reset');
}

test('admin ID resolves through Firebase Auth and retains the UID authorization check', async t => {
  const {page,calls} = await openPanel(t, { id:'admin', holdConfig:true });
  await page.locator('#backup:enabled').waitFor();
  assert.deepEqual(calls, readCalls);
  assert.equal(await page.inputValue('#password'), '');
  assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0,0]);
  await page.locator('#cancel').click();
  await finished(page, '취소');
});

test('the admin alias alone cannot grant a Firebase user permission', async t => {
  const {page,calls} = await openPanel(t, { id:'admin', admin:false });
  await finished(page, '관리자 권한');
  assert.deepEqual(calls, ['web config','login','check admin']);
});

test('a denied UID lookup is distinct from being denied access to rooms', async t => {
  const grant = await openPanel(t, { grantStatus:403 });
  await finished(grant.page, '관리자 권한 조회가 거부');
  assert.deepEqual(grant.calls, ['web config','login','check admin']);
  const rooms = await openPanel(t, { roomsStatus:403 });
  await finished(rooms.page, '방 목록 읽기 권한');
  assert.deepEqual(rooms.calls, readCalls);
});

test('a delayed automatic load cannot override explicit manual mode', async t => {
  const {page,calls,login,releaseConfig} = await openPanel(t, {
    holdConfig:true, autoLogin:false, expectedKey:overrideKey
  });
  await manual(page);
  releaseConfig();
  await login();
  await page.locator('#backup:enabled').waitFor();
  assert.deepEqual(calls, readCalls);
});

test('a stale autofilled value in the hidden field cannot replace the automatic key', async t => {
  const {page,calls,login} = await openPanel(t, { autoLogin:false });
  await keyStatus(page, '불러왔습니다');
  assert.equal(await page.locator('#login input:visible').count(), 2);
  await page.locator('#apiKey').evaluate((field, key) => { field.value = key; }, overrideKey);
  await login();
  await page.locator('#backup:enabled').waitFor();
  assert.deepEqual(calls, readCalls);
});

test('switching back to the database key clears the manual override without another GET', async t => {
  const {page,calls,login} = await openPanel(t, { autoLogin:false });
  await keyStatus(page, '불러왔습니다');
  await manual(page);
  assert.match(await page.textContent('#keyStatus'), /다릅니다/);
  await page.fill('#apiKey', apiKey);
  assert.match(await page.textContent('#keyStatus'), /일치합니다/);
  await page.click('#toggleKey');
  await keyStatus(page, '불러왔습니다');
  assert.equal(await page.inputValue('#apiKey'), '');
  await login();
  await page.locator('#backup:enabled').waitFor();
  assert.deepEqual(calls, readCalls);
});

test('a malformed manual key cannot submit credentials or fall back to the automatic key', async t => {
  const {page,calls} = await openPanel(t, { autoLogin:false });
  await keyStatus(page, '불러왔습니다');
  await page.click('#toggleKey');
  await page.fill('#apiKey', 'invalid key');
  await page.fill('#email', email);
  await page.fill('#password', password);
  if (await page.isEnabled('#loginButton')) await page.click('#loginButton');
  await page.waitForLoadState('networkidle');
  assert.deepEqual(calls, ['web config']);
  await unavailable(page, '#backup');
});

for (const [publicKey, phrase] of [[apiKey, '불러왔습니다'], [null, '등록되지']]) {
  test('explicit manual key works with ' + (publicKey ? 'present' : 'missing') + ' configuration', async t => {
    const {page,calls,login} = await openPanel(t, { publicKey, expectedKey:overrideKey, autoLogin:false });
    await keyStatus(page, phrase);
    await manual(page);
    await login();
    await page.locator('#backup:enabled').waitFor();
    assert.deepEqual(calls, readCalls);
  });
}

for (const [configStatus, publicKey, phrase] of [
  [401, null, '읽기 권한'], [403, null, '읽기 권한'], [200, 'invalid key', '형식'],
]) {
  test(`failed key load (${configStatus}) blocks login until an explicit retry succeeds`, async t => {
    const {page,calls,config,login} = await openPanel(t, { autoLogin:false, publicKey, configStatus });
    await keyStatus(page, phrase);
    assert.deepEqual(calls, ['web config']);
    config.status = 200;
    config.key = apiKey;
    await page.click('#retryKey');
    await keyStatus(page, '불러왔습니다');
    await login();
    await page.locator('#backup:enabled').waitFor();
    assert.deepEqual(calls, ['web config', ...readCalls]);
  });
}

const serverText = 'server-only ' + [email, password, apiKey, 'demo-token'].join(' ');
for (const [reason, phrase, nested] of [
  ['INVALID_LOGIN_CREDENTIALS', '아이디 또는 비밀번호'],
  ['INVALID_PASSWORD', '아이디 또는 비밀번호'],
  ['EMAIL_NOT_FOUND', '아이디 또는 비밀번호'],
  ['API_KEY_INVALID', 'API 키가 유효하지'],
  ['API_KEY_INVALID', 'API 키가 유효하지', true],
  ['API_KEY_HTTP_REFERRER_BLOCKED', '제한', true],
  ['TOO_MANY_ATTEMPTS_TRY_LATER', '너무 많'],
  ['OPERATION_NOT_ALLOWED', '이메일/비밀번호'],
  ['UNEXPECTED_AUTH_ERROR', null, true],
]) {
  test(`sign-in failure ${nested ? 'details: ' : ''}${reason} stops before the UID lookup`, async t => {
    const loginError = nested ? {
      code: reason === 'API_KEY_HTTP_REFERRER_BLOCKED' ? 403 : 400,
      message: serverText, details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason }],
    } : { message: reason };
    const {page,calls} = await openPanel(t, { id:'admin', loginError });
    await page.locator('#status[data-error="true"]').waitFor();
    const message = await page.textContent('#status');
    assert.ok(message.trim() && (!phrase || message.includes(phrase)), 'Expected a specific sign-in error');
    const shown = message + await page.textContent('#keyStatus');
    for (const value of [reason, 'server-only', email, password, apiKey, 'demo-token']) {
      assert.ok(!shown.includes(value), 'Status must not expose raw server details or credentials');
    }
    assert.equal(await page.inputValue('#password'), '');
    assert.deepEqual(calls, ['web config', 'login']);
  });
}

test('reset requires the exact room count and a downloaded backup, then clears only that version', async t => {
  const { page, calls } = await openPanel(t);
  await page.locator('#backup:enabled').waitFor();
  const input = page.locator('#confirmation');
  if (await input.isVisible() && await input.isEnabled()) await input.fill(confirmation);
  await unavailable(page, '#reset');
  await downloadBackup(page);
  await input.fill('방 1개 삭제');
  await unavailable(page, '#reset');
  assert.deepEqual(calls, readCalls);
  await input.fill(confirmation);
  await page.locator('#reset').click();
  await finished(page, '초기화했습니다');
  assert.deepEqual(calls, writeCalls);
});

test('non-admin sign-in cannot read rooms or start a reset', async t => {
  const { page, calls } = await openPanel(t, { admin: false });
  await finished(page, '관리자 권한');
  await unavailable(page, '#backup');
  assert.deepEqual(calls, ['web config', 'login', 'check admin']);
});

test('cancel after backup and confirmation sends no write', async t => {
  const { page, calls } = await openPanel(t);
  await downloadBackup(page);
  await page.locator('#confirmation').fill(confirmation);
  await page.locator('#reset:enabled').waitFor();
  await page.locator('#cancel').click();
  await finished(page, '취소');
  assert.deepEqual(calls, readCalls);
});

test('a changed snapshot returns 412 and cannot be retried with a newer ETag', async t => {
  const { page, calls } = await openPanel(t, { stale: true });
  await downloadBackup(page);
  await page.locator('#confirmation').fill(confirmation);
  await page.locator('#reset').click();
  await finished(page, '변경');
  assert.deepEqual(calls, writeCalls);
});

test('a missing ETag prevents an unconditional reset', async t => {
  const { page, calls } = await openPanel(t, { tag: null });
  await finished(page, '버전');
  assert.deepEqual(calls, readCalls);
});

test('a null rooms snapshot leaves nothing to delete', async t => {
  const { page, calls } = await openPanel(t, { data: null, tag: '"null_etag"' });
  await finished(page, '비어');
  assert.deepEqual(calls, readCalls);
});
