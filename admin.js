// Run separately from the game. Never forward credentials to a user-configured DB.
(() => {
  'use strict';
  const database = 'https://dice-rpg-6199f-default-rtdb.asia-southeast1.firebasedatabase.app';
  const signIn = 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword';
  // Only a sign-in alias. The authenticated UID must still be granted access by RTDB.
  const adminEmail = 'admin@dice-rpg-6199f.invalid';
  const el = id => document.getElementById(id);
  const status = (message, error=false) => {
    el('status').textContent = message;
    el('status').dataset.error = String(error);
  };
  if (self !== top || !window.isSecureContext) {
    status('신뢰할 수 있는 HTTPS 주소에서 관리자 화면을 직접 열어 주세요.', true);
    return;
  }

  let snapshot, expiry, session;
  let automaticKey = '', manualMode = false, keyLoad;
  const request = (url, options={}, controller=session) => fetch(url, {
    ...options, redirect:'error', cache:'no-store', credentials:'omit',
    signal:AbortSignal.any([controller.signal, AbortSignal.timeout(20000)])
  });

  function keyStatus(message, error=false) {
    el('keyStatus').textContent = message;
    el('keyStatus').dataset.error = String(error);
  }

  function updateControls() {
    el('toggleKey').disabled = !!session;
    el('retryKey').disabled = !!session || !!keyLoad;
    el('retryKey').hidden = manualMode;
    el('keyInput').hidden = !manualMode;
    el('apiKey').disabled = !manualMode || !!session;
    el('toggleKey').textContent = manualMode ? 'DB 키 자동 사용' : 'API 키 직접 입력';
    el('toggleKey').setAttribute('aria-expanded', String(manualMode));
    el('loginButton').disabled = !!session || (!manualMode && !automaticKey);
  }

  const validKey = key => typeof key === 'string' && /^[A-Za-z0-9_-]{20,128}$/.test(key);
  const loadedMessage = 'DB에서 웹 API 키를 불러왔습니다.';

  // This public configuration request is independent of the sign-in session.
  async function loadKey() {
    if (session || manualMode || keyLoad) return;
    const current = keyLoad = new AbortController();
    automaticKey = '';
    updateControls();
    keyStatus('DB에서 웹 API 키를 불러오는 중입니다…');
    try {
      const response = await request(database + '/dicePublic/webApiKey.json', {}, current);
      const value = response.ok ? await response.json() : null;
      if (current !== keyLoad) return;
      if (response.status === 401 || response.status === 403) {
        return keyStatus('웹 API 키 읽기 권한이 없습니다. DB 규칙을 확인하세요.', true);
      }
      if (!response.ok) return keyStatus('웹 API 키를 불러오지 못했습니다 (HTTP ' + response.status + ').', true);
      if (value === null) return keyStatus('DB에 웹 API 키가 등록되지 않았습니다. 직접 입력할 수도 있습니다.', true);
      const key = typeof value === 'string' ? value.trim() : '';
      if (!validKey(key)) return keyStatus('DB에 등록된 웹 API 키 형식이 올바르지 않습니다.', true);
      automaticKey = key;
      keyStatus(loadedMessage);
    } catch {
      if (current === keyLoad) keyStatus('웹 API 키를 읽지 못했습니다. 연결 상태를 확인하고 다시 불러오세요.', true);
    } finally {
      if (current === keyLoad) {
        keyLoad = null;
        updateControls();
      }
    }
  }

  function stopKeyLoad() {
    keyLoad?.abort();
    keyLoad = null;
  }

  el('retryKey').onclick = () => { status(''); loadKey(); };
  el('toggleKey').onclick = () => {
    if (session) return;
    stopKeyLoad();
    status('');
    manualMode = !manualMode;
    // A restored/autofilled field must never select manual mode.
    el('apiKey').value = '';
    updateControls();
    if (manualMode) {
      keyStatus('직접 입력한 웹 API 키를 사용합니다.');
      el('apiKey').focus();
    } else if (automaticKey) {
      keyStatus(loadedMessage);
    } else {
      loadKey();
    }
  };
  el('apiKey').oninput = () => {
    if (!manualMode || !automaticKey) return;
    const key = el('apiKey').value.trim();
    if (!validKey(key)) return keyStatus('직접 입력한 웹 API 키를 사용합니다.');
    keyStatus(key === automaticKey ? '입력한 키가 DB 키와 일치합니다.' : '입력한 키가 DB 키와 다릅니다. 직접 입력한 키를 사용합니다.');
  };

  // Only display known messages. Never echo upstream text, credentials or tokens.
  async function loginError(response) {
    const {error} = await response.json().catch(() => ({})) || {};
    const message = String(error?.message || '');
    const reason = Array.isArray(error?.details) && error.details.find(item => item?.reason)?.reason;
    const code = reason || message.split(/[ :]/)[0];
    if (response.status === 429 || code === 'TOO_MANY_ATTEMPTS_TRY_LATER') {
      return '로그인 시도가 너무 많습니다. 잠시 후 다시 시도하세요.';
    }
    if (['API_KEY_INVALID','INVALID_API_KEY','API_KEY_EXPIRED','API_KEY_NOT_FOUND'].includes(code) ||
        /^API key not valid/i.test(message)) {
      return '웹 API 키가 유효하지 않습니다. Firebase 프로젝트의 웹 앱 키를 확인하세요.';
    }
    if (code.startsWith('API_KEY_') && code.endsWith('_BLOCKED')) {
      return 'API 키 사용 제한으로 인증이 거부되었습니다. 허용된 사이트와 API 설정을 확인하세요.';
    }
    if (['INVALID_LOGIN_CREDENTIALS','INVALID_PASSWORD','EMAIL_NOT_FOUND','INVALID_EMAIL'].includes(code)) {
      return '아이디 또는 비밀번호가 올바르지 않습니다. 관리자 이메일로도 로그인할 수 있습니다.';
    }
    if (code === 'USER_DISABLED') return '사용 중지된 계정입니다. 프로젝트 관리자에게 문의하세요.';
    if (code === 'OPERATION_NOT_ALLOWED') return 'Firebase에서 이메일/비밀번호 로그인을 활성화하세요.';
    if (['CONFIGURATION_NOT_FOUND','PROJECT_NOT_FOUND','SERVICE_DISABLED'].includes(code)) {
      return 'Firebase 인증 설정을 찾을 수 없습니다. 웹 API 키의 프로젝트와 인증 설정을 확인하세요.';
    }
    return 'Firebase 로그인 요청을 처리하지 못했습니다 (HTTP ' + response.status + '). 잠시 후 다시 시도하세요.';
  }

  function finish(message, error=false) {
    clearTimeout(expiry);
    session?.abort();
    session = snapshot = null;
    el('password').value = el('confirmation').value = '';
    if (!el('review').hidden) {
      manualMode = false;
      el('apiKey').value = '';
      if (automaticKey) keyStatus(loadedMessage);
      else loadKey();
    }
    el('review').hidden = true;
    el('login').hidden = false;
    updateControls();
    el('reset').disabled = el('confirmation').disabled = true;
    status(message, error);
  }

  el('login').onsubmit = async event => {
    event.preventDefault();
    if (session) return;
    const id = el('email').value.trim();
    const email = id.toLowerCase() === 'admin' ? adminEmail : id;
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
      return finish('아이디 admin 또는 등록된 관리자 이메일을 입력하세요.', true);
    }
    const key = manualMode ? el('apiKey').value.trim() : automaticKey;
    if (!validKey(key)) {
      if (manualMode) status('직접 입력한 웹 API 키 형식을 확인하세요.', true);
      return;
    }
    const current = session = new AbortController();
    updateControls();
    let stage = '로그인';
    status('관리자 권한을 확인하고 있습니다…');
    const body = JSON.stringify({email, password:el('password').value, returnSecureToken:true});
    el('password').value = '';
    try {
      const login = await request(signIn + '?key=' + encodeURIComponent(key), {
        method:'POST', headers:{'Content-Type':'application/json'}, body
      });
      if (!login.ok) {
        const message = await loginError(login);
        if (session === current) finish(message, true);
        return;
      }
      const {idToken, localId, mfaPendingCredential} = await login.json();
      if (session !== current) return;
      if (mfaPendingCredential) return finish('이 계정은 추가 인증이 필요합니다. 프로젝트 관리자에게 문의하세요.', true);
      if (!idToken || !localId || /[.#$\[\]/]/.test(localId)) return finish('로그인 정보를 확인할 수 없습니다.', true);
      const auth = '?auth=' + encodeURIComponent(idToken);
      stage = '관리자 권한 확인';
      const grant = await request(database + '/admins/' + encodeURIComponent(localId) + '.json' + auth);
      const allowed = grant.ok && await grant.json();
      if (session !== current) return;
      if ([401,403].includes(grant.status)) return finish('관리자 권한 조회가 거부되었습니다. DB 규칙과 프로젝트를 확인하세요.', true);
      if (!grant.ok) return finish('관리자 권한 조회에 실패했습니다 (HTTP ' + grant.status + ').', true);
      if (allowed !== true) return finish('관리자 권한이 없습니다. 관리자 UID 등록을 확인하세요.', true);
      stage = '방 목록 조회';
      const url = database + '/rooms.json' + auth;
      const response = await request(url, {headers:{'X-Firebase-ETag':'true'}});
      if (session !== current) return;
      if ([401,403].includes(response.status)) return finish('방 목록 읽기 권한이 없습니다. DB 규칙을 확인하세요.', true);
      if (!response.ok) return finish('방 목록 조회에 실패했습니다 (HTTP ' + response.status + ').', true);
      const rooms = await response.json();
      if (session !== current) return;
      const etag = response.headers.get('ETag');
      if (rooms === null) return finish('이미 비어 있습니다. 삭제할 방이 없습니다.');
      if (!etag || etag === '*' || typeof rooms !== 'object') return finish('데이터 또는 버전 정보를 확인하지 못해 중단했습니다.', true);
      const entries = Object.values(rooms).filter(room => room !== null);
      if (!entries.length) return finish('삭제할 방이 없습니다.');
      const count = entries.length;
      const characters = entries.reduce((sum, room) => sum + Object.values(room.players || {}).filter(Boolean).length, 0);
      snapshot = {url, etag, rooms, count, phrase:'방 ' + count + '개 삭제'};
      el('summary').textContent = '방 ' + count + '개 · 등록 캐릭터 ' + characters + '명';
      el('phrase').textContent = snapshot.phrase;
      el('login').hidden = true;
      el('review').hidden = false;
      el('backup').disabled = el('cancel').disabled = false;
      status('등록된 캐릭터 수는 실제 접속 인원과 다를 수 있습니다. 5분 후 자동 로그아웃됩니다.');
      expiry = setTimeout(() => finish('확인 시간이 만료되었습니다. 다시 로그인하세요.'), 300000);
    } catch {
      if (session === current) finish(stage + ' 중 연결 또는 응답 오류가 발생했습니다. 잠시 후 다시 시도하세요.', true);
    }
  };

  el('backup').onclick = () => {
    if (!snapshot) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(snapshot.rooms)], {type:'application/json'}));
    a.download = 'dice-rpg-6199f-rooms-' + Date.now() + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    el('confirmation').disabled = false;
    el('confirmation').focus();
  };
  el('confirmation').oninput = () => {
    el('reset').disabled = !snapshot || el('confirmation').value !== snapshot.phrase;
  };
  el('cancel').onclick = () => finish('초기화를 취소했습니다.');
  el('reset').onclick = async () => {
    if (!snapshot || el('confirmation').disabled || el('confirmation').value !== snapshot.phrase) return;
    const {url, etag, count} = snapshot;
    snapshot = null;
    clearTimeout(expiry);
    for (const id of ['reset','confirmation','backup','cancel']) el(id).disabled = true;
    status('백업 시점과 일치하는 경우에만 삭제합니다…');
    try {
      const response = await request(url, {
        method:'PUT', headers:{'Content-Type':'application/json', 'If-Match':etag}, body:'null'
      });
      if (response.status === 412) return finish('백업 후 방이 변경되어 삭제하지 않았습니다. 다시 조회하고 백업하세요.', true);
      if ([401,403].includes(response.status)) return finish('관리자 권한을 확인할 수 없어 삭제가 거부되었습니다.', true);
      if (!response.ok || await response.json() !== null) throw new Error();
      finish('방 ' + count + '개를 초기화했습니다. 관리자와 다른 경로는 유지됩니다.');
    } catch {
      finish('삭제 결과를 확인할 수 없습니다. 재시도 전에 다시 로그인하여 방 목록을 확인하세요.', true);
    }
  };
  window.addEventListener('pagehide', () => {
    finish('');
    stopKeyLoad();
    manualMode = false;
    automaticKey = el('apiKey').value = '';
    updateControls();
  });
  window.addEventListener('pageshow', event => { if (event.persisted) loadKey(); });
  loadKey();
})();
