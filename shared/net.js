/*
  Net: room-based multiplayer on top of Firebase Realtime Database.
  Two drivers share one API:
    - "firebase": used when window.FIREBASE_CONFIG is set (and the URL has no ?local)
    - "local":    BroadcastChannel between tabs of the same browser, for testing

  Database layout (rooms/{code}/...):
    meta    { game, createdAt, started }
    players { [uid]: { name, color, joinedAt } }
    state   game-defined shared state (host usually writes it)
    events  pushed messages { type, data, from, t }
    live    { [uid]: high-frequency per-player data (positions etc.) }
*/
(function () {
  const COLORS = ['#ff4d5e', '#3d7bff', '#ffb020', '#1fbf8f', '#a35cff', '#ff7ac8', '#2ec5e8', '#8c6a4f', '#5b6573', '#c9d53a'];
  const FB_VER = '10.12.2';

  function loadScript(src) {
    return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('load ' + src)); document.head.appendChild(s); });
  }
  const clone = v => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
  const split = p => p.split('/').filter(Boolean);

  // ---------------- local driver ----------------
  function normalize(v) {
    // mimic Firebase: empty objects/arrays disappear, undefined -> null
    if (v === undefined || v === null) return null;
    if (Array.isArray(v)) { const a = v.map(normalize); return a.length && a.some(x => x !== null) ? a : null; }
    if (typeof v === 'object') { const o = {}; let any = false; for (const k in v) { const n = normalize(v[k]); if (n !== null) { o[k] = n; any = true; } } return any ? o : null; }
    return v;
  }
  function makeLocal() {
    const ch = new BroadcastChannel('netmock-v1');
    let tree = {};
    const valueL = new Set(); const childL = new Set();
    const onDisc = [];
    const getAt = (path) => { let n = tree; for (const k of split(path)) { if (n == null || typeof n !== 'object') return null; n = n[k]; } return n === undefined ? null : n; };
    const setAt = (path, val) => {
      const ks = split(path); val = normalize(clone(val));
      if (!ks.length) { tree = val || {}; return; }
      let n = tree; const stack = [];
      for (let i = 0; i < ks.length - 1; i++) { if (n[ks[i]] == null || typeof n[ks[i]] !== 'object') { if (val === null) return; n[ks[i]] = {}; } stack.push([n, ks[i]]); n = n[ks[i]]; }
      const last = ks[ks.length - 1];
      if (val === null) delete n[last]; else n[last] = val;
      // prune empty parents
      for (let i = stack.length - 1; i >= 0; i--) { const [p, k] = stack[i]; if (p[k] && typeof p[k] === 'object' && !Object.keys(p[k]).length) delete p[k]; }
    };
    const related = (a, b) => { const A = split(a), B = split(b); const m = Math.min(A.length, B.length); for (let i = 0; i < m; i++) if (A[i] !== B[i]) return false; return true; };
    function fire(paths) {
      for (const l of valueL) if (paths.some(p => related(p, l.path))) l.cb(clone(getAt(l.path)));
      for (const l of childL) if (paths.some(p => related(p, l.path))) {
        const v = getAt(l.path) || {};
        for (const k of Object.keys(v)) if (!l.seen.has(k)) { l.seen.add(k); l.cb(clone(v[k]), k); }
        for (const k of [...l.seen]) if (!(k in v)) l.seen.delete(k);
      }
    }
    function apply(op) {
      if (op.op === 'set') { setAt(op.path, op.val); fire([op.path]); }
      else if (op.op === 'update') { const ps = []; for (const k in op.val) { const p = op.path + '/' + k; setAt(p, op.val[k]); ps.push(p); } fire(ps); }
    }
    function local(op) { apply(op); ch.postMessage(op); }
    ch.onmessage = (e) => {
      const op = e.data;
      if (op.op === 'hello') ch.postMessage({ op: 'snapshot', tree });
      else if (op.op === 'snapshot') { if (!Object.keys(tree).length && op.tree) { tree = op.tree; fire(['']); } }
      else apply(op);
    };
    window.addEventListener('pagehide', () => { for (const p of onDisc) local({ op: 'set', path: p, val: null }); });
    let pushN = 0;
    return {
      driver: 'local',
      async init() { ch.postMessage({ op: 'hello' }); await new Promise(r => setTimeout(r, 200)); this.uid = 'u' + Math.random().toString(36).slice(2, 10); },
      now: () => Date.now(),
      async get(path) { return clone(getAt(path)); },
      set(path, val) { local({ op: 'set', path, val: clone(val) }); return Promise.resolve(); },
      update(path, obj) { local({ op: 'update', path, val: clone(obj) }); return Promise.resolve(); },
      remove(path) { return this.set(path, null); },
      push(path, val) { const key = Date.now().toString(36) + (pushN++).toString(36).padStart(3, '0') + Math.random().toString(36).slice(2, 5); this.set(path + '/' + key, val); return key; },
      on(path, cb) { const l = { path, cb }; valueL.add(l); cb(clone(getAt(path))); return () => valueL.delete(l); },
      onChildAdded(path, cb) { const l = { path, cb, seen: new Set() }; childL.add(l); fire([path]); return () => childL.delete(l); },
      onDisconnectRemove(path) { onDisc.push(path); },
    };
  }

  // ---------------- firebase driver ----------------
  function makeFirebase(cfg) {
    let db, offset = 0;
    return {
      driver: 'firebase',
      async init() {
        const base = `https://www.gstatic.com/firebasejs/${FB_VER}/`;
        await loadScript(base + 'firebase-app-compat.js');
        await Promise.all([loadScript(base + 'firebase-auth-compat.js'), loadScript(base + 'firebase-database-compat.js')]);
        if (!firebase.apps.length) firebase.initializeApp(cfg);
        // per-tab identity, so two tabs (or a shared iPad) count as separate players
        const auth = firebase.auth();
        // every page load is its own player (kept in memory only), so tabs never share an identity
        await auth.setPersistence(firebase.auth.Auth.Persistence.NONE);
        await new Promise(r => { const off = auth.onAuthStateChanged(() => { off(); r(); }); });
        if (auth.currentUser) await auth.signOut();
        const cred = await auth.signInAnonymously();
        this.uid = cred.user.uid;
        db = firebase.database();
        db.ref('.info/serverTimeOffset').on('value', s => { offset = s.val() || 0; });
      },
      now: () => Date.now() + offset,
      async get(path) { return (await db.ref(path).get()).val(); },
      set: (path, val) => db.ref(path).set(val === undefined ? null : val),
      update: (path, obj) => db.ref(path).update(obj),
      remove: (path) => db.ref(path).remove(),
      push: (path, val) => { const r = db.ref(path).push(); r.set(val); return r.key; },
      on(path, cb) { const r = db.ref(path); const h = s => cb(s.val()); r.on('value', h); return () => r.off('value', h); },
      onChildAdded(path, cb) { const r = db.ref(path); const h = s => cb(s.val(), s.key); r.on('child_added', h); return () => r.off('child_added', h); },
      onDisconnectRemove(path) { db.ref(path).onDisconnect().remove(); },
    };
  }

  // ---------------- room ----------------
  class Room {
    constructor(d, code) {
      this.d = d; this.code = code; this.uid = d.uid; this.base = `rooms/${code}`;
      this.players = {}; this.hostUid = null; this.state = null; this.meta = null; this.live = {};
      this._subs = []; this._pl = new Set(); this._sl = new Set(); this._ll = new Set(); this._ml = new Set();
    }
    _start() {
      this._subs.push(this.d.on(this.base + '/players', v => {
        this.players = v || {};
        const ids = Object.keys(this.players).sort((a, b) => (this.players[a].joinedAt - this.players[b].joinedAt) || (a < b ? -1 : 1));
        this.hostUid = ids[0] || null;
        for (const cb of this._pl) cb(this.players, this.hostUid);
      }));
      this._subs.push(this.d.on(this.base + '/state', v => { this.state = v; for (const cb of this._sl) cb(v); }));
      this._subs.push(this.d.on(this.base + '/meta', v => { this.meta = v; for (const cb of this._ml) cb(v); }));
    }
    isHost() { return this.hostUid === this.uid; }
    playerIds() { return Object.keys(this.players).sort((a, b) => this.players[a].joinedAt - this.players[b].joinedAt); }
    me() { return this.players[this.uid]; }
    now() { return this.d.now(); }
    onPlayers(cb) { this._pl.add(cb); cb(this.players, this.hostUid); return () => this._pl.delete(cb); }
    onState(cb) { this._sl.add(cb); cb(this.state); return () => this._sl.delete(cb); }
    onMeta(cb) { this._ml.add(cb); cb(this.meta); return () => this._ml.delete(cb); }
    setState(v) { return this.d.set(this.base + '/state', v); }
    updateState(patch) { return this.d.update(this.base + '/state', patch); }
    updateMeta(patch) { return this.d.update(this.base + '/meta', patch); }
    updatePlayer(patch) { return this.d.update(`${this.base}/players/${this.uid}`, patch); }
    send(type, data = null) { return this.d.push(this.base + '/events', { type, data, from: this.uid, t: this.d.now() }); }
    onEvent(cb) { const off = this.d.onChildAdded(this.base + '/events', (v, k) => v && cb(v, k)); this._subs.push(off); return off; }
    removeEvent(key) { return this.d.remove(`${this.base}/events/${key}`); }
    clearEvents() { return this.d.remove(this.base + '/events'); }
    setLive(v) { return this.d.set(`${this.base}/live/${this.uid}`, v); }
    onLive(cb) { const off = this.d.on(this.base + '/live', v => { this.live = v || {}; cb(this.live); }); this._subs.push(off); return off; }
    async leave() {
      for (const off of this._subs) off();
      await this.d.remove(`${this.base}/live/${this.uid}`);
      await this.d.remove(`${this.base}/players/${this.uid}`);
      const left = await this.d.get(this.base + '/players');
      if (!left) await this.d.remove(this.base);
    }
  }

  async function enter(d, code, name, exclude) {
    const taken = Object.values((await d.get(`rooms/${code}/players`)) || {}).map(p => p.color);
    const color = COLORS.find(c => !taken.includes(c)) || COLORS[0];
    const room = new Room(d, code);
    d.onDisconnectRemove(`rooms/${code}/players/${d.uid}`);
    d.onDisconnectRemove(`rooms/${code}/live/${d.uid}`);
    const joinedAt = d.now();
    await d.set(`rooms/${code}/players/${d.uid}`, { name: String(name).slice(0, 12), color, joinedAt });
    // two players joining at the same moment can pick the same color: the later one re-picks
    await new Promise(r => setTimeout(r, 250));
    const all = (await d.get(`rooms/${code}/players`)) || {};
    const clash = Object.entries(all).some(([id, p]) => id !== d.uid && p.color === color && (p.joinedAt < joinedAt || (p.joinedAt === joinedAt && id < d.uid)));
    if (clash) {
      const used = Object.entries(all).filter(([id]) => id !== d.uid).map(([, p]) => p.color);
      const free = COLORS.find(c => !used.includes(c));
      if (free) await d.update(`rooms/${code}/players/${d.uid}`, { color: free });
    }
    room._start();
    return room;
  }

  const Net = {
    COLORS,
    async connect() {
      const cfg = window.FIREBASE_CONFIG;
      const useLocal = !cfg || /[?&]local\b/.test(location.search);
      const d = useLocal ? makeLocal() : makeFirebase(cfg);
      await d.init();
      return {
        driver: d.driver, uid: d.uid, now: () => d.now(),
        async createRoom(game, name) {
          let code;
          for (let i = 0; i < 20; i++) {
            code = String(Math.floor(1000 + Math.random() * 9000));
            const m = await d.get(`rooms/${code}/meta`);
            const stale = m && (d.now() - (m.createdAt || 0) > 6 * 3600e3);
            if (!m || stale) { if (stale) await d.remove(`rooms/${code}`); break; }
          }
          await d.set(`rooms/${code}/meta`, { game, createdAt: d.now(), started: false });
          return enter(d, code, name);
        },
        async joinRoom(game, code, name, { max = 99, allowStarted = false } = {}) {
          code = String(code).trim();
          if (!/^\d{4}$/.test(code)) throw new Error('部屋番号は 4 けたの数字です');
          const m = await d.get(`rooms/${code}/meta`);
          if (!m) throw new Error('その番号の部屋は見つかりません');
          if (m.game !== game) throw new Error('その部屋は別のゲームの部屋です');
          if (m.started && !allowStarted) throw new Error('その部屋はもうゲームが始まっています');
          const ps = (await d.get(`rooms/${code}/players`)) || {};
          if (Object.keys(ps).length >= max) throw new Error('その部屋は満員です');
          return enter(d, code, name);
        },
      };
    },
  };
  window.Net = Net;
})();
