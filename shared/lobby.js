/*
  Lobby: entry screen (name, create / join by 4-digit code) and waiting room.

  const lobby = Lobby.mount({
    el: document.getElementById('lobby'),   // container to render into
    game: 'quiz', title: '早押しクイズバトル', lead: '説明文', rules: ['...'],
    min: 2, max: 8,
    async setup(room) {},   // host only, right before the game starts: write initial room state
    onStart(room, lobby) {},// everyone: game begins (lobby is hidden)
    onStop(room) {},        // everyone: host returned to the waiting room
  });
  lobby.endGame()  // host: go back to the waiting room for everyone
  lobby.toast(text)
*/
(function () {
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let toastEl, toastT;
  function toast(text) {
    if (!toastEl) { toastEl = document.createElement('div'); toastEl.className = 'toast'; toastEl.setAttribute('role', 'status'); document.body.appendChild(toastEl); }
    toastEl.textContent = text; toastEl.classList.add('show');
    clearTimeout(toastT); toastT = setTimeout(() => toastEl.classList.remove('show'), 2200);
  }
  function getName() { try { return localStorage.getItem('waiwai-name') || ''; } catch { return ''; } }
  function setName(n) { try { localStorage.setItem('waiwai-name', n); } catch {} }

  function mount(opts) {
    const el = opts.el;
    const params = new URLSearchParams(location.search);
    const presetCode = (params.get('room') || '').replace(/\D/g, '').slice(0, 4);
    let net = null, room = null, inGame = false;
    const api = { room: null, net: null, toast, endGame, show: () => { el.hidden = false; }, hide: () => { el.hidden = true; } };

    el.innerHTML = `
      <div class="card" id="lb-entry">
        <div style="display:grid;gap:8px">
          <h1>${esc(opts.title)}</h1>
          <p class="muted">${esc(opts.lead || '')}</p>
        </div>
        ${opts.rules ? `<ul class="rules">${opts.rules.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
        <p class="small muted">${opts.min}〜${opts.max} 人で遊べます。それぞれ自分の端末から同じ部屋に入ります。</p>
        <label>あなたの名前<input type="text" id="lb-name" maxlength="12" autocomplete="nickname" placeholder="ニックネーム"></label>
        <div class="split">
          <div style="display:grid;gap:8px;align-content:start">
            <h3>部屋を作る</h3>
            <p class="small muted">部屋番号ができるので、友だちに伝えてください。</p>
            <div><button class="btn" id="lb-create" type="button">部屋を作る</button></div>
          </div>
          <div style="display:grid;gap:8px;align-content:start">
            <h3>部屋に入る</h3>
            <div class="row"><input type="tel" inputmode="numeric" id="lb-code" class="code-input" maxlength="4" placeholder="0000" aria-label="部屋番号"><button class="btn ghost" id="lb-join" type="button">入る</button></div>
          </div>
        </div>
        <div class="error" id="lb-err" role="alert"></div>
        <div class="local-note" id="lb-local" hidden>ローカル試験モードです。この状態では、同じブラウザで開いたタブ同士でだけつながります（オンライン設定前）。</div>
      </div>
      <div class="card" id="lb-room" hidden>
        <div class="row" style="justify-content:space-between">
          <div style="display:grid;gap:4px">
            <span class="small muted">部屋番号</span>
            <span class="room-code" id="lb-roomcode">0000</span>
          </div>
          <button class="btn ghost" id="lb-copy" type="button">招待リンクをコピー</button>
        </div>
        <p class="small muted">友だちは同じゲームを開いて、この番号で「部屋に入る」を押せば参加できます。</p>
        <div style="display:grid;gap:8px">
          <h3 id="lb-count">参加者</h3>
          <div class="players" id="lb-players"></div>
        </div>
        <div class="row">
          <button class="btn big" id="lb-start" type="button">ゲームを始める</button>
          <span class="muted small" id="lb-wait"></span>
        </div>
        <div><button class="btn ghost" id="lb-leave" type="button">部屋を出る</button></div>
      </div>`;
    const $ = id => el.querySelector('#' + id);
    $('lb-name').value = getName();
    $('lb-code').value = presetCode;

    async function ensureNet() {
      if (net) return net;
      net = await Net.connect(); api.net = net;
      $('lb-local').hidden = net.driver !== 'local';
      return net;
    }
    ensureNet().catch(e => { $('lb-err').textContent = 'サーバーにつながりませんでした。通信を確認して、ページを読み込み直してください。'; console.error(e); });

    function nameOk() {
      const n = $('lb-name').value.trim();
      if (!n) { $('lb-err').textContent = '名前を入れてください'; $('lb-name').focus(); return null; }
      setName(n); return n;
    }
    async function go(fn) {
      $('lb-err').textContent = '';
      const n = nameOk(); if (!n) return;
      $('lb-create').disabled = $('lb-join').disabled = true;
      try { await ensureNet(); room = await fn(n); api.room = room; enterRoom(); }
      catch (e) { $('lb-err').textContent = e.message || String(e); console.error(e); }
      finally { $('lb-create').disabled = $('lb-join').disabled = false; }
    }
    $('lb-create').addEventListener('click', () => go(n => net.createRoom(opts.game, n)));
    $('lb-join').addEventListener('click', () => go(n => net.joinRoom(opts.game, $('lb-code').value, n, { max: opts.max })));
    $('lb-code').addEventListener('keydown', e => { if (e.key === 'Enter') $('lb-join').click(); });

    function inviteUrl() { const u = new URL(location.href); u.search = ''; u.searchParams.set('room', room.code); if (net.driver === 'local' && /[?&]local\b/.test(location.search)) u.searchParams.set('local', ''); return u.toString(); }
    $('lb-copy').addEventListener('click', async () => {
      const url = inviteUrl();
      try { await navigator.clipboard.writeText(url); toast('招待リンクをコピーしました'); }
      catch { toast(url); }
    });
    $('lb-leave').addEventListener('click', async () => { await room.leave(); room = null; api.room = null; $('lb-room').hidden = true; $('lb-entry').hidden = false; history.replaceState(null, '', location.pathname); });
    $('lb-start').addEventListener('click', async () => {
      if (!room.isHost()) return;
      const n = room.playerIds().length;
      if (n < opts.min) { toast(`あと ${opts.min - n} 人必要です`); return; }
      $('lb-start').disabled = true;
      try { if (opts.setup) await opts.setup(room); await room.updateMeta({ started: true }); }
      finally { $('lb-start').disabled = false; }
    });

    function renderPlayers() {
      const ids = room.playerIds();
      $('lb-count').textContent = `参加者 ${ids.length} / ${opts.max} 人`;
      $('lb-players').innerHTML = ids.map(id => { const p = room.players[id]; return `<span class="chip ${id === room.uid ? 'me' : ''}"><i style="background:${p.color}"></i>${esc(p.name)}${id === room.hostUid ? '<span class="crown">ホスト</span>' : ''}</span>`; }).join('');
      const host = room.isHost();
      $('lb-start').hidden = !host;
      $('lb-wait').textContent = host ? (ids.length < opts.min ? `あと ${opts.min - ids.length} 人そろうと始められます` : '全員そろったら始めましょう') : 'ホストがゲームを始めるのを待っています';
      $('lb-start').disabled = !host || ids.length < opts.min || ids.length > opts.max;
    }
    function enterRoom() {
      $('lb-entry').hidden = true; $('lb-room').hidden = false;
      $('lb-roomcode').textContent = room.code;
      history.replaceState(null, '', location.pathname + '?room=' + room.code + (/[?&]local\b/.test(location.search) ? '&local' : ''));
      let prevHost = null;
      room.onPlayers((ps, host) => {
        if (!room) return;
        renderPlayers();
        if (prevHost && host && prevHost !== host && host === room.uid) toast('あなたがホストになりました');
        prevHost = host;
      });
      room.onMeta(m => {
        if (!room) return;
        if (m && m.started && !inGame) { inGame = true; el.hidden = true; opts.onStart && opts.onStart(room, api); }
        else if (m && !m.started && inGame) { inGame = false; el.hidden = false; opts.onStop && opts.onStop(room); renderPlayers(); }
      });
    }
    async function endGame() { if (room && room.isHost()) { await room.clearEvents(); await room.updateMeta({ started: false }); } }
    return api;
  }
  window.Lobby = { mount, toast, esc };
})();
