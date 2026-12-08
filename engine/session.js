// HEROS търговска сесия — реална (демо или реална) сметка в MetaTrader 5.
//  • Няма симулация: цени, спред, суап, маржин, позиции и история идват от
//    MT5 агента (engine/mt5.js ↔ mt5-agent.py на Windows компютъра).
//  • Непрекъснат loop на всеки ~3с: snapshot от MT5 → модел върху последните
//    WINDOW свещи (вкл. текущия бар) → решение вход/изход → команда към MT5.
//  • TP/SL се задават директно в ордера в MT5 (защита, ако връзката падне);
//    времевото затваряне и маржин нивото се правят от сървъра.
//  • Позициите на сесията се разпознават по `magic` номер; MT5 е източник на истината.
//  • Работи в българско време (TZ=Europe/Sofia, зададен в server.js).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const models = require('../models');
const db = require('../db');
const mt5 = require('./mt5');
const { normalizeParams, entryDecision } = require('./strategy');
const brainStore = require('../brain-store');
const isNN = (m) => m === 12 || m === 13;
const isCryptoSym = (s) => { const u = String(s || '').toUpperCase().trim(); return /(USDT|USDC|BUSD|FDUSD|TUSD)$/.test(u) || /^(BTC|ETH|SOL)(USD)?$/.test(u); };   // като isCrypto в Hermes
// Свещи при затворен пазар (събота/неделя за не-крипто) не влизат в обучението — като в Hermes.
const marketClosedBar = (sym) => isCryptoSym(sym) ? null : ((t) => { const d = new Date(t * 1000).getDay(); return d === 0 || d === 6; });   // 12 = невронна (сама решава), 13 = вероятност от невронна + общата логика

const IV_SEC = { '1m': 60, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400, '1d': 86400 };
const WINDOW = 3000;          // свещи за модела/ATR
const TICK_MS = 3000;         // период на непрекъснатата проверка
const RAW_SEC = 7200;         // последните 2 часа — всички точки (на ~3с)
const MID_SEC = 172800;       // до 2 дни — по една на 60с; по-старите — по една на 300с
const HIST_CAP = 90000;       // предпазен таван на точките в една серия
const RECENT_SEC = 900;       // колко назад праща живото състояние (SSE); останалото — през /history
const MARGIN_LEVEL_MIN = 50;  // под това ниво на маржина затваряме най-губещата позиция
const STALE_TICK_SEC = 300;   // по-стар тик → пазарът е затворен
const DATA_DIR = path.join(__dirname, '..', 'data');
const STORE_FILE = path.join(DATA_DIR, 'mt5-sessions.json');

const nowSec = () => Math.floor(Date.now() / 1000);
const startOfDay = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };
const startOfWeek = () => { const d = new Date(); const day = (d.getDay() + 6) % 7; d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - day); return d.getTime(); };
const startOfMonth = () => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(1); return d.getTime(); };

// Многостепенно разреждане на времева серия: нищо не се изхвърля — по-старите точки само
// се обединяват (последна стойност за интервала), така историята расте с ограничен размер.
function compactTiered(arr, tOf, now) {
  const out = [];
  let lastKey = null;
  for (const pt of arr) {
    const t = tOf(pt), age = now - t;
    const step = age <= RAW_SEC ? 0 : (age <= MID_SEC ? 60 : 300);
    if (step === 0) { out.push(pt); lastKey = null; continue; }
    const key = step + ':' + Math.floor(t / step);
    if (key === lastKey) out[out.length - 1] = pt; else { out.push(pt); lastKey = key; }
  }
  return out.length > HIST_CAP ? out.slice(out.length - HIST_CAP) : out;
}
function recentOf(arr, tOf, sec) {
  const lim = nowSec() - sec;
  let i = arr.length;
  while (i > 0 && tOf(arr[i - 1]) >= lim) i--;
  return arr.slice(i);
}
const r2 = (v) => Math.round(v * 100) / 100;

class Session {
  constructor(id, config) {
    config = config || {};
    this.id = id;
    this.ownerId = config.ownerId || null;
    this.agentId = config.agentId || null;
    // Имената са точно като в MT5 (чувствителни към главни/малки, напр. GER30.cash).
    this.symbols = (Array.isArray(config.symbols) ? config.symbols : [])
      .map(s => String(s).trim()).filter(Boolean).slice(0, 10);
    this.interval = IV_SEC[config.interval] ? config.interval : '1h';
    this.model = Number.isInteger(config.model) ? config.model : 1;
    this.contra = Array.isArray(config.contra) ? config.contra.slice(0, 6) : [];
    this.P = normalizeParams(config.params || config);
    this.magic = config.magic || (parseInt(String(id).slice(0, 7), 16) % 2000000000) + 1;
    this.status = 'running';
    this.error = null;
    this.createdAt = Date.now();
    this.startedAt = null;
    this.updatedAt = Date.now();
    this.state = {};
    for (const s of this.symbols) this.state[s] = { candles: [], lastBarTime: 0, error: null, prob: null, probTime: 0, info: null, cooldown: 0, hist: [] };
    this.account = null;            // последен snapshot на сметката
    this.connected = false;
    this.positions = new Map();     // ticket → позиция на сесията
    this.trades = [];               // затворени сделки (от историята на MT5)
    this.tradeIds = new Set();
    this.levels = new Map();        // ticket → {sl,tp} (историята на MT5 не ги пази за затворените)
    this.closeReasons = new Map();  // ticket → причина, зададена от нас
    this.holds = new Map();         // ticket → време на задържане (бара), избрано от невронната мрежа
    this.startBalance = null;
    this.realized = 0;
    this.peak = 0; this.maxDD = 0;
    this.equitySeries = [];
    this.timer = null;
    this.listeners = new Set();
    this._ticking = false;
    this._lastPersist = 0;
  }

  // Пред-история преди началото на „симулацията“ — като в Hermes: max(300, lookback, nnTrainBars).
  nnPre() { return Math.max(300, this.P.lookback || 0, this.P.nnTrainBars || 0); }

  window() { return this.P.lookback || WINDOW; }
  // Колко свещи се теглят/пазят. Като в HERMES при изключена „Само прозорец назад“:
  // max(3000, lookback) + lookback (допълнителна история пред прозореца за статистиката);
  // индикаторите се смятат върху цялата серия. При включена — само `lookback` (+ малък запас).
  histLen() {
    if (isNN(this.model)) return Math.min(40000, this.nnPre() + 400);   // невронна: свещи за обучение (като пред-историята в Hermes)
    const L = this.window();
    return this.P.strictWindow ? L : Math.min(40000, Math.max(3000, L) + L);
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit() { const st = this.getState(); for (const fn of this.listeners) { try { fn(st); } catch (e) {} } }

  start(preserveStartedAt) {
    if (!preserveStartedAt || !this.startedAt) this.startedAt = nowSec();
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => { this.tick().catch(e => console.error('[trade] tick:', e.message)); }, TICK_MS);
    this.tick().catch(() => {});
    this.emit();
  }

  // ── Данни от MT5 ──────────────────────────────────────────
  async fetchSnapshot() {
    const iv = IV_SEC[this.interval];
    const now = nowSec();
    const req = this.symbols.map(name => {
      const st = this.state[name];
      const last = st.candles.length ? st.candles[st.candles.length - 1].time : 0;
      const gap = last > 0 && (now - last) > 4 * iv;      // дупка → тегли отначало
      return { name, interval: this.interval, count: this.histLen(), from: (last > 0 && !gap && st.candles.length >= 30) ? last : 0 };
    });
    return mt5.call(this.agentId, 'snapshot', {
      symbols: req, magic: this.magic, historyFrom: Math.max(0, (this.startedAt || now) - 3600),
      pnlFrom: Math.floor(Math.min(startOfMonth(), startOfWeek(), startOfDay()) / 1000) - 3600
    }, this.histLen() > 5000 ? 60000 : undefined);
  }

  ingest(snap) {
    this.account = snap.account || null;
    if (Array.isArray(snap.pnl_deals)) this.pnlDeals = snap.pnl_deals;   // всички сделки по сметката от началото на месеца
    this.connected = !!this.account;
    if (this.account) {
      if (this.startBalance == null && this.account.balance > 0) this.startBalance = this.account.balance;
    }
    for (const name of this.symbols) {
      const st = this.state[name];
      const d = snap.symbols && snap.symbols[name];
      if (!d) { st.error = 'Няма данни от MT5 за ' + name; continue; }
      if (d.error) { st.error = d.error; continue; }
      st.error = null;
      st.info = {
        bid: d.bid, ask: d.ask, spread: Math.max(0, d.ask - d.bid), point: d.point, digits: d.digits,
        contract: d.contract, vmin: d.vmin, vmax: d.vmax, vstep: d.vstep,
        tickValue: d.tick_value, tickSize: d.tick_size, swapLong: d.swap_long, swapShort: d.swap_short,
        swapMode: d.swap_mode, margin1: d.margin_1lot, tradeAllowed: d.trade_allowed !== false,
        tickAge: d.tick_age, stopsLevel: d.stops_level || 0
      };
      if (Array.isArray(d.candles) && d.candles.length) {
        const add = d.candles.map(c => ({ time: c[0], open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5] || 0 }));
        const first = add[0].time;
        let keep = st.candles.filter(c => c.time < first);
        if (d.candles_full) keep = [];
        st.candles = keep.concat(add).slice(-((isNN(this.model) ? 40000 : this.histLen()) + 50));   // невронна: серията не се реже, за да остане началото ѝ (контекстът) постоянно
        const iv = IV_SEC[this.interval];
        const arr = st.candles, last = arr[arr.length - 1];
        const closed = (last.time + iv) <= nowSec() ? last : (arr[arr.length - 2] || last);
        st.lastBarTime = closed ? closed.time : 0;
      }
    }
    // Позиции на сесията (по magic)
    const mine = new Map();
    for (const p of (snap.positions || [])) {
      if (p.magic !== this.magic) continue;
      mine.set(p.ticket, {
        ticket: p.ticket, symbol: p.symbol, dir: p.type, lots: p.volume, entry: p.price_open,
        sl: p.sl, tp: p.tp, profit: p.profit, swap: p.swap, commission: p.commission || 0,
        openTime: p.time, price: p.price_current,
        prob: (this.positions.get(p.ticket) || {}).prob || null,
        buyPct: (this.positions.get(p.ticket) || {}).buyPct != null ? (this.positions.get(p.ticket) || {}).buyPct : null,
        sellPct: (this.positions.get(p.ticket) || {}).sellPct != null ? (this.positions.get(p.ticket) || {}).sellPct : null
      });
    }
    for (const p of mine.values()) {
      const lv = this.levels.get(p.ticket);
      const inf = (this.state[p.symbol] || {}).info;
      // спредът (ask−bid) при първото виждане на позицията ≈ спредът при отварянето
      this.levels.set(p.ticket, { sl: p.sl, tp: p.tp, buyPct: p.buyPct, sellPct: p.sellPct, spreadPx: lv && lv.spreadPx != null ? lv.spreadPx : (inf ? inf.spread : null) });
      p.spreadPx = this.levels.get(p.ticket).spreadPx;
    }
    this.positions = mine;
    // Затворени сделки от историята
    for (const t of (snap.deals || [])) {
      if (this.tradeIds.has(t.ticket)) continue;
      this.tradeIds.add(t.ticket);
      const reason = this.closeReasons.get(t.ticket) || ({ TP: 'TP', SL: 'SL', SO: 'Маржин' }[t.reason] || 'Ръчно/MT5');
      this.trades.push({
        id: this.trades.length + 1, ticket: t.ticket, symbol: t.symbol, dir: t.type, lots: t.volume,
        entry: t.price_open, exit: t.price_close, openedAt: t.time_open, closedAt: t.time_close,
        pnl: (t.profit || 0) + (t.swap || 0) + (t.commission || 0), swap: t.swap || 0, commission: t.commission || 0,
        reason, spread: (() => { const inf = (this.state[t.symbol] || {}).info, lv = this.levels.get(t.ticket) || {}; return inf && lv.spreadPx > 0 && inf.contract > 0 && inf.tickSize > 0 ? lv.spreadPx * t.volume * inf.contract * ((inf.tickValue / inf.tickSize) / inf.contract) : 0; })(), spreadPx: (this.levels.get(t.ticket) || {}).spreadPx || null, sl: (this.levels.get(t.ticket) || {}).sl || null, tp: (this.levels.get(t.ticket) || {}).tp || null,
        buyPct: (this.levels.get(t.ticket) || {}).buyPct != null ? this.levels.get(t.ticket).buyPct : null, sellPct: (this.levels.get(t.ticket) || {}).sellPct != null ? this.levels.get(t.ticket).sellPct : null
      });
      this.levels.delete(t.ticket); this.holds.delete(t.ticket);
    }
    this.trades.sort((a, b) => a.closedAt - b.closedAt);
    this.realized = this.trades.reduce((s, t) => s + t.pnl, 0);
  }

  // Плаваща печалба: от РЕАЛНАТА MT5 сметка (account.profit — всички позиции), а не от сбор по сесията.
  floatingTotal() {
    if (this.account && this.account.profit != null) return this.account.profit;
    let f = 0;
    for (const p of this.positions.values()) f += (p.profit || 0) + (p.swap || 0) + (p.commission || 0);
    return f;
  }
  // Капитал/баланс — директно от MT5 сметката; резервно (без данни) — изчислени по сесията.
  sessionEquity() {
    if (this.account && this.account.equity != null) return this.account.equity;
    return (this.startBalance || 0) + this.realized + this.floatingTotal();
  }
  sessionBalance() {
    if (this.account && this.account.balance != null) return this.account.balance;
    return (this.startBalance || 0) + this.realized;
  }

  async tick() {
    if (this._ticking || this.status === 'stopped') return;
    this._ticking = true;
    try {
      let snap;
      try {
        snap = await this.fetchSnapshot();
        this.error = null;
      } catch (e) {
        this.connected = false;
        this.error = e.message;
        this.emit();
        return;
      }
      this.ingest(snap);
      await this.manage();
      this.trackDrawdown();
      this.sampleEquity();
      this.compactHistory();
      this.updatedAt = Date.now();
      if (Date.now() - this._lastPersist > 20000) { saveAll(); this._lastPersist = Date.now(); }
      this.emit();
    } finally {
      this._ticking = false;
    }
  }

  trackDrawdown() {
    const eq = this.sessionEquity();
    if (eq > this.peak) this.peak = eq;
    const dd = this.peak > 0 ? (this.peak - eq) / this.peak * 100 : 0;
    if (dd > this.maxDD) this.maxDD = dd;
  }

  async manage() {
    // Маржин ниво — затваря най-губещата позиция на сесията.
    const a = this.account;
    if (a && a.margin > 0 && a.margin_level > 0 && a.margin_level < MARGIN_LEVEL_MIN && this.positions.size) {
      let worst = null, wl = Infinity;
      for (const p of this.positions.values()) { const f = p.profit + p.swap; if (f < wl) { wl = f; worst = p; } }
      if (worst) await this.closeTicket(worst, 'Маржин');
    }
    for (const s of this.symbols) {
      const st = this.state[s];
      if (!st.candles.length || !st.info) { st.why = { level: 'block', text: st.error || 'Още няма данни от MT5 за символа', time: nowSec() }; continue; }
      await this.processSymbol(s, st);
    }
  }

  // ── Невронна мрежа (модели 12/13) ─────────────────────────
  // Мрежата се държи само в паметта на текущата сесия (учи отначало при всеки старт, както HERMES при всяко пускане);
  // във файла brain/nn/<СИМВОЛ>_<интервал>.json се пазят само настройките.
  nnState(symbol, st) {
    if (!st.nn) st.nn = { brain: null, loaded: false, training: false, snap: null, ctxKey: '', c: null, msg: 'Зареждане на паметта на мрежата...', lastTry: 0 };
    return st.nn;
  }

  // Ходом напред като в HERMES (`nnWalkForward`): учи се отначало при старта на сесията върху свещите ПРЕДИ нея
  // (първо обучение: 3 кандидата, поколение 1), после преобучение на всеки `nnEvery` бара (2 кандидата, само със
  // затворени свещи до началото на сегмента). Вероятността се смята ВЕДНЪЖ на затворена свещ (не на всеки tick).
  nnEnsure(symbol, st) {
    const nn = this.nnState(symbol, st);
    const mode = this.P.nnMode;
    const iv = IV_SEC[this.interval];
    if (!nn.loaded) {
      nn.loaded = true;
      nn.brain = models.nnPrepareBrain(null, mode, symbol, this.interval);   // без снимки от файла — като Hermes
      nn.snap = null; nn.segTime = 0; nn.learns = 0; nn.probKey = ''; nn.prob = null;
    }
    let arr = st.candles;
    const closedCount = (a) => (a.length && a[a.length - 1].time + iv <= nowSec()) ? a.length : a.length - 1;   // затворените свещи
    // Серията започва от постоянно начало (baseTime = пред-историята преди старта), като в Hermes — индикаторите и контекстът не „се плъзгат“.
    if (nn.baseTime) { const o = arr.findIndex(c => c.time >= nn.baseTime); if (o > 0) arr = arr.slice(o); }
    let closedN = closedCount(arr);
    if (closedN < 700) { nn.msg = 'Малко свещи за обучение (' + closedN + ', трябват ≥ 700)'; return nn; }
    if (!nn.segTime) {   // началото на „симулацията“ = първата свещ след последната затворена при старт
      nn.segTime = arr[closedN - 1].time + iv;
      const bi = Math.max(0, closedN - this.nnPre());
      nn.baseTime = arr[bi].time;
      if (bi > 0) { arr = arr.slice(bi); closedN = closedCount(arr); }
    }
    const lastClosedT = arr[closedN - 1].time;
    let segIdx = arr.findIndex(c => c.time >= nn.segTime);
    if (segIdx < 0) segIdx = arr.length;
    const every = this.P.nnEvery;
    let trainEnd = 0;
    if (!nn.snap) trainEnd = Math.min(segIdx, closedN);
    else if (every > 0 && closedN >= segIdx + every && !nn.training) { trainEnd = segIdx + every; }
    if (trainEnd >= 700 && !nn.training && Date.now() - (nn.lastTry || 0) > (nn.snap ? 0 : 60000)) {
      nn.training = true; nn.lastTry = Date.now();
      nn.msg = 'Невронната мрежа се обучава върху ' + trainEnd + ' свещи от MT5...';
      const candles = arr.slice(0, trainEnd);
      const nextSegTime = trainEnd < arr.length ? arr[trainEnd].time : lastClosedT + iv;
      (async () => {
        try {
          const c = models.nnContext(candles);
          const r = await models.nnRecordLearn(candles, c, candles.length, nn.brain, { trainBars: this.P.nnTrainBars, skipBar: marketClosedBar(symbol), mutations: nn.learns === 0 ? 2 : 1, yieldFn: () => new Promise(res => setImmediate(res)) });
          if (r.snap) { nn.snap = r.snap; nn.learns++; nn.segTime = nextSegTime; nn.probKey = ''; nn.msg = ''; }
          else nn.msg = 'Обучението не успя: ' + (r.reason || '?');
        } catch (e) { nn.msg = 'Грешка при обучението: ' + e.message; console.error('[nn]', e); }
        nn.training = false;
      })();
    }
    if (!nn.snap) { nn.msg = nn.training ? 'Невронната мрежа се обучава (първо обучение)...' : (nn.msg || 'Няма обучена мрежа'); return nn; }
    // Вероятност за последната затворена свещ — веднъж на свещ (и след ново обучение).
    const key = closedN + '|' + lastClosedT + '|' + nn.snap.gen;
    if (nn.probKey !== key) {
      try {
        const cs = arr.slice(0, closedN);
        const c = models.nnContext(cs);
        const o = models.nnApply(cs, c, nn.snap, closedN - 1);
        nn.prob = o ? { time: lastClosedT, buyPct: this.model === 13 ? o.calBuyPct : o.buyPct, plan: o.plan } : null;   // 13 = копие на 12 с реална вероятност
        nn.probKey = key; nn.msg = o ? '' : 'Мрежата няма показатели за последната свещ';
      } catch (e) { nn.msg = 'Грешка в мрежата: ' + e.message; nn.prob = null; nn.probKey = key; }
    }
    return nn;
  }

  // Вероятност (и план за модел 12) от последната затворена свещ; кешира се, не се смята на tick.
  nnProb(symbol, st) {
    const nn = this.nnEnsure(symbol, st);
    return nn.snap && nn.prob ? nn.prob : null;
  }

  async processSymbol(symbol, st) {
    const arr = st.candles;
    const bar = arr[arr.length - 1];
    const iv = IV_SEC[this.interval];

    let prob = null, plan = null;
    if (isNN(this.model)) {
      const r = this.nnProb(symbol, st);
      if (r) { prob = { time: r.time, buyPct: r.buyPct, sellPct: 100 - r.buyPct }; plan = r.plan; }
    } else if (arr.length >= 30) {
      try {
        // Като в HERMES: при изключена „Само прозорец назад“ — обикновеното причинно изчисление
        // върху цялата серия (lookback ограничава статистиката); при включена — само последните
        // `lookback` свещи (индикаторите — от началото им).
        const W = Math.max(30, this.window());
        const win = (this.P.strictWindow && arr.length > W) ? arr.slice(arr.length - W) : arr;
        // Тежките модели (5 Средна, 6 Фурие: ~секунди върху цялата серия) — веднъж на бар, останалите — при промяна на цената.
        const heavy = this.model === 5 || this.model === 6;
        const key = win.length + '|' + win[0].time + '|' + bar.time + (heavy ? '' : '|' + bar.close + '|' + bar.high + '|' + bar.low);
        let vals;
        if (st._pk === key) vals = st._pv;
        else {
          vals = models.computeModelProbCore(win, this.model, { invert: this.contra, intervalSec: iv, lookback: W, onlyLast: true, tpMult: this.P.tpMult * this.P.alpha, slMult: this.P.slMult * this.P.alpha });
          st._pk = key; st._pv = vals;
        }
        const v = vals ? vals[vals.length - 1] : null;
        prob = v != null ? { time: bar.time, buyPct: v, sellPct: 100 - v } : null;
      } catch (e) { prob = null; }
    }
    if (prob && prob.buyPct) {
      st.prob = prob.buyPct; st.probTime = bar.time; st.probAt = nowSec();
      // История на вероятностите, каквито алгоритъмът реално ги е виждал (за лентата под графиката).
      st.hist.push([nowSec(), Math.round(prob.buyPct * 10) / 10]);
    }

    // 1) Изход по време (TP/SL са в MT5 и се изпълняват от брокера)
    for (const pos of [...this.positions.values()]) {
      if (pos.symbol !== symbol) continue;
      const held = Math.max(0, Math.floor((nowSec() - pos.openTime) / iv));
      if (held >= (this.holds.get(pos.ticket) || this.P.holdBars)) { await this.closeTicket(pos, 'Време'); continue; }
      // Процентно затваряне: вероятност срещу позицията × плаваща загуба ≥ лимит
      if (this.P.pctClose && prob && st.info) {
        const i = st.info;
        const fx = (i.contract > 0 && i.tickSize > 0) ? (i.tickValue / i.tickSize) / i.contract : 1;
        const units = pos.lots * (i.contract || 1);
        const loss = Math.max(0, -((pos.profit || 0) + (pos.swap || 0) + (pos.commission || 0)));
        const slLoss = Math.abs(pos.entry - pos.sl) * units * fx;
        const limit = this.P.pctCloseLimit > 0 ? this.P.pctCloseLimit : slLoss;
        const pOpp = (pos.dir === 'BUY' ? prob.sellPct : prob.buyPct) / 100;
        if (limit > 0 && loss > 0 && pOpp * loss >= limit - 1e-9) await this.closeTicket(pos, 'Процентно');
      }
    }

    // 2) Вход — при всеки отказ записваме ПРИЧИНАТА в st.why (показва се в UI).
    const why = (level, text) => { st.why = { level, text, time: nowSec() }; };
    let probTxt = (prob && prob.buyPct) ? ' (Buy ' + prob.buyPct.toFixed(1) + '% / Sell ' + prob.sellPct.toFixed(1) + '%)' : '';
    if (this.status !== 'running') { why('block', 'Сесията е на пауза'); return; }
    if (Date.now() < st.cooldown) { why('block', 'Пауза ' + Math.ceil((st.cooldown - Date.now()) / 1000) + 'с след отказана поръчка — ' + (st.error || '')); return; }
    // „Реверс“: при отворена позиция по символа чакаме обратен сигнал; тогава първо затваряме
    // старата (при хеджинг обратен ордер иначе би направил втора, срещуположна позиция), после отваряме новата.
    const existing = [...this.positions.values()].filter(p => p.symbol === symbol);
    const reversing = !!this.P.reversal && existing.length > 0;
    if (existing.length && !reversing) { why('info', 'Има отворена позиция по този символ — нов вход не се прави'); return; }
    if (this.positions.size - (reversing ? existing.length : 0) >= this.P.maxPositions) { why('block', 'Достигнат лимит „Макс. позиции“ (' + this.P.maxPositions + ')'); return; }
    const info = st.info;
    if (!info.tradeAllowed) { why('block', 'Търговията по символа е забранена в MT5 (режимът не е „пълен“)'); return; }
    if (!(info.tickAge < STALE_TICK_SEC)) { why('block', 'Пазарът е затворен — последният тик е отпреди ' + Math.round(info.tickAge / 60) + ' мин'); return; }
    if (!this.account || !this.account.trade_allowed) { why('block', 'В MT5 е изключена алгоритмичната търговия („Algo Trading“) или сметката е само за четене'); return; }
    if (isNN(this.model) && (!prob || !prob.buyPct)) { why('block', (st.nn && st.nn.msg) || 'Невронната мрежа още не е готова'); return; }
    if (!prob || !prob.buyPct) { why('block', 'Няма вероятност — малко свещи (' + arr.length + ', трябват ≥ 30)'); return; }
    if (!(info.contract > 0) || !(info.tickValue > 0) || !(info.tickSize > 0)) { why('block', 'MT5 не дава contract size / tick value за символа'); return; }

    // „Реверс“: проверява се веднъж на всеки час, независимо от избрания период на свещта.
    // При период ≤ 1ч — върху затворените свещи; при период > 1ч (няма затворена свещ на всеки час) —
    // върху серията с формиращата се свещ. Нормалният вход (без отворена позиция) остава на всеки tick.
    let calcArr = arr;
    if (reversing) {
      const hourKey = Math.floor(nowSec() / 3600);
      if (st.revHour === hourKey) { why('info', 'Реверс: проверява се веднъж на час — следваща проверка в началото на следващия час'); return; }
      const closedT = st.lastBarTime;
      calcArr = iv > 3600 ? arr : arr.filter(c => c.time <= closedT);
      if (calcArr.length < 30) { why('block', 'Реверс: малко затворени свещи'); return; }
      if (isNN(this.model)) {
        const r = this.nnProb(symbol, st);
        prob = r ? { time: r.time, buyPct: r.buyPct, sellPct: 100 - r.buyPct } : null;
        plan = r ? r.plan : null;
      } else try {
        const W = Math.max(30, this.window());
        const win = (this.P.strictWindow && calcArr.length > W) ? calcArr.slice(calcArr.length - W) : calcArr;
        const vals = models.computeModelProbCore(win, this.model, { invert: this.contra, intervalSec: iv, lookback: W, onlyLast: true, tpMult: this.P.tpMult * this.P.alpha, slMult: this.P.slMult * this.P.alpha });
        const v = vals ? vals[vals.length - 1] : null;
        prob = v != null ? { time: calcArr[calcArr.length - 1].time, buyPct: v, sellPct: 100 - v } : null;
      } catch (e) { prob = null; }
      if (!prob || !prob.buyPct) { why('block', 'Реверс: няма вероятност върху затворените свещи'); return; }
      st.revHour = hourKey;
      probTxt = ' (часова проверка, Buy ' + prob.buyPct.toFixed(1) + '% / Sell ' + prob.sellPct.toFixed(1) + '%)';
    }
    if (isNN(this.model) && !plan) { why('wait', 'Невронната мрежа не вижда достатъчно сигурен шанс (под прага или непозната ситуация)' + probTxt); return; }
    const atrArr = models.computeATR(calcArr, 14);
    const atr = atrArr[atrArr.length - 1];
    const mid = (info.bid + info.ask) / 2;
    const fx = (info.tickValue / info.tickSize) / info.contract;     // валута на сметката за 1 единица от цената
    let equity = this.account.equity || 0;
    if (this.P.budget > 0) equity = Math.min(equity, this.P.budget);
    let freeMargin = this.account.margin_free || 0;
    // При реверс маржинът на старата позиция ще се освободи — оразмеряваме сякаш вече е затворена.
    if (reversing) for (const p of existing) freeMargin += (info.margin1 || 0) * (p.lots || 0);
    const spec = {
      contract: info.contract, min: info.vmin, step: info.vstep, max: info.vmax,
      spread: info.spread, marginPerUnit: info.margin1 > 0 ? info.margin1 / info.contract : 0
    };
    const w = {};
    const dec = entryDecision(prob, atr, mid, equity, freeMargin, this.P, symbol, fx, spec, w, isNN(this.model) ? plan : null);
    if (!dec) {
      const weak = /^Сигналът е слаб/.test(w.reason || '');
      why(weak ? 'wait' : 'block', w.reason || 'Няма решение за вход');
      return;
    }

    if (reversing && existing.some(p => p.dir === dec.dir)) { why('info', 'Има отворена ' + dec.dir + ' позиция — реверс се прави само при обратен сигнал'); return; }

    // Суап: по избор не отваряме при отрицателен суап за посоката.
    const swap = dec.dir === 'BUY' ? info.swapLong : info.swapShort;
    if (this.P.skipNegSwap && swap < 0) { why('block', 'Сигнал ' + dec.dir + ', но суапът е отрицателен (' + swap + ') и е включено „Не отваряй при отрицателен суап“'); return; }

    // Лимити на агента (max_volume / max_positions / allowed_symbols): подравняваме обема
    // към тях, вместо агентът да откаже поръчката.
    const lim = mt5.limits(this.agentId);
    if (lim) {
      if (Array.isArray(lim.allowed_symbols) && lim.allowed_symbols.length && !lim.allowed_symbols.includes(symbol)) {
        why('block', symbol + ' не е в allowed_symbols на агента (mt5-agent.config.json)'); return;
      }
      if (lim.max_volume > 0 && dec.lots > lim.max_volume + 1e-9) {
        const step = info.vstep > 0 ? info.vstep : 0.01;
        let cl = Math.floor(lim.max_volume / step + 1e-9) * step;
        cl = Math.round(cl * 1e8) / 1e8;
        if (cl < info.vmin) { why('block', 'Лимитът max_volume на агента (' + lim.max_volume + ') е под минималния обем на символа (' + info.vmin + ')'); return; }
        dec.clampedFrom = dec.lots; dec.lots = cl;
      }
    }
    // Минимално разстояние на SL/TP от цената (stops level на брокера).
    const minDist = (info.stopsLevel || 0) * (info.point || 0) + info.spread;
    if (minDist > 0 && Math.min(dec.tpDist, dec.slDist) < minDist) {
      why('block', 'TP/SL (' + Math.min(dec.tpDist, dec.slDist).toPrecision(3) + ') са по-близо от минимума на брокера (' + minDist.toPrecision(3) + ') — увеличи TP/SL множителите или интервала'); return;
    }

    // Реалният вход е ask (BUY) / bid (SELL); нивата са от него.
    const fill = dec.dir === 'BUY' ? info.ask : info.bid;
    const tp = dec.dir === 'BUY' ? fill + dec.tpDist : fill - dec.tpDist;
    const sl = dec.dir === 'BUY' ? fill - dec.slDist : fill + dec.slDist;
    const baseTxt = ' · капитал ' + equity.toFixed(2) + ', свободен маржин ' + freeMargin.toFixed(2) + ' ' + ((this.account && this.account.currency) || '');
    why('ok', 'Сигнал ' + dec.dir + probTxt + ' — изпращам поръчка за ' + dec.lots + ' лота' + (dec.clampedFrom ? ' (намален от ' + dec.clampedFrom + ' заради max_volume на агента)' : '') + (dec.forcedMin ? ' (минималният обем е над риска по Кели)' : '') + baseTxt);
    if (reversing) {
      for (const p of existing) await this.closeTicket(p, 'Реверс');
      if ([...this.positions.values()].some(p => p.symbol === symbol)) { why('block', 'Реверс: старата позиция не се затвори — новата не се отваря (' + (st.error || '') + ')'); return; }
    }
    try {
      const r = await mt5.call(this.agentId, 'order_open', {
        symbol, side: dec.dir, volume: dec.lots, sl, tp, magic: this.magic, comment: 'HEROS'
      }, 30000);
      if (dec.hold > 0) this.holds.set(r.ticket, dec.hold);
      this.positions.set(r.ticket, {
        ticket: r.ticket, symbol, dir: dec.dir, lots: r.volume || dec.lots, entry: r.price || fill, sl, tp,
        profit: 0, swap: 0, commission: 0, openTime: nowSec(), price: r.price || fill, prob: dec.prob, buyPct: prob ? prob.buyPct : null, sellPct: prob ? prob.sellPct : null
      });
      st.error = null;
    } catch (e) {
      st.error = 'Поръчка: ' + e.message;
      st.cooldown = Date.now() + 30000;
      why('block', 'Поръчката ' + dec.dir + ' ' + dec.lots + ' лота е отказана: ' + e.message);
    }
  }

  async closeTicket(pos, reason) {
    try {
      this.closeReasons.set(pos.ticket, reason);
      await mt5.call(this.agentId, 'order_close', { ticket: pos.ticket, symbol: pos.symbol, magic: this.magic, comment: 'HEROS ' + reason }, 30000);
      this.positions.delete(pos.ticket);
    } catch (e) {
      this.closeReasons.delete(pos.ticket);
      const st = this.state[pos.symbol];
      if (st) st.error = 'Затваряне: ' + e.message;
    }
  }

  sampleEquity() {
    if (!this.connected || this.startBalance == null) return;
    const eq = this.sessionEquity();
    this.equitySeries.push({ t: nowSec(), equity: eq, balance: this.sessionBalance(), floating: this.floatingTotal() });
  }

  // Периодично (на ~60с) обединява старите точки — нищо не се губи, само се разрежда.
  compactHistory() {
    if (Date.now() - (this._lastCompact || 0) < 60000) return;
    this._lastCompact = Date.now();
    const now = nowSec();
    this.equitySeries = compactTiered(this.equitySeries, p => p.t, now);
    for (const x of this.symbols) this.state[x].hist = compactTiered(this.state[x].hist, p => p[0], now);
  }

  // Серии след момент `since` (unix сек) — за зареждане на цялата история от клиента.
  history(since) {
    since = Number(since) || 0;
    const prob = {};
    for (const x of this.symbols) prob[x] = this.state[x].hist.filter(p => p[0] > since);
    return {
      equity: this.equitySeries.filter(p => p.t > since).map(p => [p.t, r2(p.equity)]),
      prob, now: nowSec()
    };
  }

  pause() { if (this.status === 'running') { this.status = 'paused'; this.persistStatus(); saveAll(); this.emit(); } }
  resume() { if (this.status === 'paused') { this.status = 'running'; this.persistStatus(); saveAll(); this.emit(); } }

  // keepPositions=true → спира алгоритъма, но оставя отворените позиции в MT5 (с техните SL/TP).
  async stop(keepPositions) {
    if (this.status === 'stopped') return;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (!keepPositions) {
      for (const pos of [...this.positions.values()]) await this.closeTicket(pos, 'Край');
    }
    this.status = 'stopped';
    this.persistStatus();
    saveAll();
    this.emit();
  }

  destroy() { if (this.timer) clearInterval(this.timer); this.timer = null; this.listeners.clear(); }

  // Печалба за период по ЦЯЛАТА сметка (не само сесията): нетни сделки от историята на MT5 от
  // началото на периода + текущата плаваща (equity − balance). Ако агентът е стар → резервен метод.
  accountPeriodPnl(ms) {
    if (!Array.isArray(this.pnlDeals) || !this.account) return null;
    const from = Math.floor(ms / 1000);
    let sum = 0;
    for (const [t, v] of this.pnlDeals) if (t >= from) sum += v;
    return sum + ((this.account.equity || 0) - (this.account.balance || 0));
  }

  periodPnl(ms, equityNow) {
    const a = this.accountPeriodPnl(ms);
    if (a != null) return a;
    const s = this.equitySeries;
    let base = this.startBalance || equityNow;
    for (let i = s.length - 1; i >= 0; i--) {
      if (s[i].t * 1000 < ms) { base = s[i].equity; break; }
    }
    return equityNow - base;
  }

  stats() {
    const start = this.startBalance || 0;
    const equity = this.sessionEquity();
    const floating = this.floatingTotal();
    const wins = this.trades.filter(t => t.pnl > 0).length;
    return {
      initial: start, balance: this.sessionBalance(), equity, floating,
      accountEquity: this.account ? this.account.equity : null, accountBalance: this.account ? this.account.balance : null,
      totalPnl: equity - start, totalPct: start > 0 ? (equity - start) / start * 100 : 0,
      trades: this.trades.length, wins,
      winRate: this.trades.length ? wins / this.trades.length * 100 : 0,
      buyTrades: this.trades.filter(t => t.dir === 'BUY').length, sellTrades: this.trades.filter(t => t.dir === 'SELL').length,
      openCount: this.positions.size, maxDD: this.maxDD || 0,
      dayPnl: this.periodPnl(startOfDay(), equity),
      weekPnl: this.periodPnl(startOfWeek(), equity),
      monthPnl: this.periodPnl(startOfMonth(), equity)
    };
  }

  markers(sym) {
    const iv = IV_SEC[this.interval];
    const bar = t => t;   // точното време; клиентът го закръгля до свещта на избрания интервал
    const out = [];
    const mk = (p, t, o) => ({ time: bar(t), position: o.position, color: o.color, shape: o.shape, text: o.text,
      d: { ticket: p.ticket, dir: p.dir, lots: p.lots, entry: p.entry, sl: p.sl || null, tp: p.tp || null, openedAt: p.openedAt || p.openTime, closedAt: p.closedAt || null, exit: p.exit != null ? p.exit : null, pnl: p.pnl != null ? p.pnl : null, swap: p.swap || 0, commission: p.commission || 0, buyPct: p.buyPct != null ? p.buyPct : null, sellPct: p.sellPct != null ? p.sellPct : null, spreadPx: p.spreadPx != null ? p.spreadPx : null, spreadCost: p.spread || 0, reason: p.reason || null } });
    const open = (p, t) => out.push(mk(p, t, { position: p.dir === 'BUY' ? 'belowBar' : 'aboveBar', color: p.dir === 'BUY' ? '#00ff66' : '#ff0055', shape: p.dir === 'BUY' ? 'arrowUp' : 'arrowDown', text: p.dir + ' ' + p.lots + 'л' + (p.buyPct != null ? ' · ' + Math.round(p.buyPct) + '/' + Math.round(p.sellPct) : '') }));
    for (const t of this.trades) {
      if (t.symbol !== sym) continue;
      open(t, t.openedAt);
      out.push(mk(t, t.closedAt, { position: t.dir === 'BUY' ? 'aboveBar' : 'belowBar', color: t.pnl >= 0 ? '#00ff66' : '#ff0055', shape: 'circle', text: t.reason + (t.pnl >= 0 ? ' +' : ' ') + t.pnl.toFixed(2) }));
    }
    for (const p of this.positions.values()) if (p.symbol === sym) open(p, p.openTime);
    out.sort((a, b) => a.time - b.time);
    return out;
  }

  // Цялата история на сесията (всички сделки и маркери) — за преглед назад.
  fullHistory() {
    const markers = {};
    for (const sym of this.symbols) markers[sym] = this.markers(sym);
    return { trades: this.trades, markers, nTrades: this.trades.length, nOpen: this.positions.size };
  }

  getState() {
    const symbols = {};
    for (const sym of this.symbols) {
      const st = this.state[sym];
      const i = st.info || {};
      symbols[sym] = {
        source: 'MT5', error: st.error, why: st.why || null, contract: i.contract || null,
        vmin: i.vmin, vstep: i.vstep, vmax: i.vmax, contract: i.contract,
        minMargin: (i.margin1 > 0 && i.vmin > 0) ? i.margin1 * i.vmin : null,
        minNotional: (i.contract > 0 && i.vmin > 0 && i.bid > 0 && i.tickSize > 0) ? i.vmin * i.contract * i.bid * ((i.tickValue / i.tickSize) / i.contract) : null,
        minSpreadCost: (i.contract > 0 && i.vmin > 0 && i.tickSize > 0) ? i.spread * i.vmin * i.contract * ((i.tickValue / i.tickSize) / i.contract) : null,
        digits: i.digits, point: i.point, bid: i.bid, ask: i.ask, spread: i.spread, swapLong: i.swapLong, swapShort: i.swapShort,
        marketOpen: !!(st.info && i.tradeAllowed && i.tickAge < STALE_TICK_SEC),
        nn: st.nn ? { training: st.nn.training, msg: st.nn.msg, trainFrom: st.nn.snap ? st.nn.snap.from : null, samples: st.nn.snap ? st.nn.snap.samples : null, cfg: st.nn.snap ? st.nn.snap.cfg : null, proven: st.nn.snap ? !!st.nn.snap.proven : null, settingsFrom: this.nnSettingsFrom || null, trainedTo: st.nn.snap ? st.nn.snap.trainedTo : null, gen: st.nn.snap ? st.nn.snap.gen : null, edge: st.nn.snap && st.nn.snap.test ? st.nn.snap.test.edge : null, mode: this.P.nnMode } : null,
        lastBarTime: st.lastBarTime, prob: st.prob, probTime: st.probTime, probAt: st.probAt || 0, probHist: recentOf(st.hist, p => p[0], RECENT_SEC),
        candles: st.candles.slice(-800).map(c => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close })),
        markers: this.markers(sym).slice(-300)
      };
    }
    const openPositions = [...this.positions.values()].map(p => {
      const i = (this.state[p.symbol] || {}).info || {};
      const fx = i.contract > 0 && i.tickSize > 0 ? (i.tickValue / i.tickSize) / i.contract : 1;
      const units = p.lots * (i.contract || 1);
      return {
        ticket: p.ticket, symbol: p.symbol, dir: p.dir, entry: p.entry, lots: p.lots, contract: i.contract,
        units, notional: units * p.entry * fx, margin: i.margin1 ? i.margin1 * p.lots : null, tp: p.tp, sl: p.sl,
        openTime: p.openTime, prob: p.prob, buyPct: p.buyPct, sellPct: p.sellPct, spread: (p.spreadPx != null ? p.spreadPx : i.spread) ? (p.spreadPx != null ? p.spreadPx : i.spread) * units * fx : 0, fx,
        swap: p.swap, commission: p.commission || 0, gross: p.profit || 0, price: p.price, spreadPx: p.spreadPx != null ? p.spreadPx : null, floating: (p.profit || 0) + (p.swap || 0) + (p.commission || 0)
      };
    });
    const a = this.account;
    const account = {
      mode: 'mt5', broker: a ? a.company || a.server : null, server: a ? a.server : null, login: a ? a.login : null,
      demo: a ? a.demo : null, currency: a ? a.currency : null, leverage: a ? a.leverage : null,
      marginMode: a ? a.margin_mode : null,
      balance: a ? a.balance : null, equity: a ? a.equity : null, margin: a ? a.margin : null,
      available: a ? a.margin_free : null, marginLevel: a ? a.margin_level : null,
      unrealized: a ? a.profit : null, initial: this.startBalance,
      connected: this.connected, agentOnline: mt5.isOnline(this.agentId)
    };
    return {
      id: this.id, status: this.status, error: this.error, mode: 'mt5',
      createdAt: this.createdAt, startedAt: this.startedAt, updatedAt: this.updatedAt,
      agentId: this.agentId, magic: this.magic,
      config: { symbols: this.symbols, interval: this.interval, model: this.model, contra: this.contra, params: this.P, agentId: this.agentId },
      stats: this.stats(), account, openPositions,
      trades: this.trades.slice(-100),
      symbols, equityRecent: recentOf(this.equitySeries, p => p.t, RECENT_SEC).map(p => ({ t: p.t, equity: r2(p.equity) }))
    };
  }

  serialize() {
    return {
      id: this.id, ownerId: this.ownerId, agentId: this.agentId, magic: this.magic,
      symbols: this.symbols, interval: this.interval, model: this.model, contra: this.contra, P: this.P,
      status: this.status, createdAt: this.createdAt, startedAt: this.startedAt, updatedAt: this.updatedAt,
      startBalance: this.startBalance, peak: this.peak, maxDD: this.maxDD,
      holds: [...this.holds.entries()],
      trades: this.trades,
      hist: Object.fromEntries(this.symbols.map(x => [x, this.state[x].hist])),
      equitySeries: this.equitySeries.map(p => [p.t, r2(p.equity), r2(p.balance), r2(p.floating)])
    };
  }

  async persistStatus() {
    if (!db.isEnabled()) return;
    try {
      await db.query(`UPDATE sessions SET status=$2, updated_at=now(), config=$3 WHERE id=$1`,
        [this.id, this.status, JSON.stringify({ symbols: this.symbols, interval: this.interval, model: this.model, contra: this.contra, params: this.P, mode: 'mt5', agentId: this.agentId })]);
    } catch (e) { /* ignore */ }
  }
}

// ─── Мениджър на сесиите ───────────────────────────────────────────
const sessions = new Map();

let loaded = false;   // докато не е прочетен файлът, не го презаписваме (иначе празна карта би го изтрила)

// Атомичен запис: първо във временен файл, после преименуване — прекъсване по средата
// не може да остави недовършен файл. Предишната пълна версия се пази като .bak.
function writeAtomic(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text);
  try { if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak'); } catch (e) { /* ignore */ }
  fs.renameSync(tmp, file);
}

function readStore() {
  for (const f of [STORE_FILE, STORE_FILE + '.bak']) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (j && Array.isArray(j.sessions)) { if (f !== STORE_FILE) console.error('[trade] основният файл е повреден — прочетен ' + path.basename(f)); return j; }
    } catch (e) { /* пробваме следващия */ }
  }
  return null;
}

function saveAll() {
  if (!loaded) return;
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    writeAtomic(STORE_FILE, JSON.stringify({ savedAt: Date.now(), sessions: [...sessions.values()].map(s => s.serialize()) }));
  } catch (e) { console.error('[trade] запис:', e.message); }
}

function restoreSession(obj) {
  const s = new Session(obj.id, {
    ownerId: obj.ownerId, agentId: obj.agentId, magic: obj.magic, symbols: obj.symbols, interval: obj.interval,
    model: obj.model, contra: obj.contra, params: obj.P
  });
  s.status = obj.status || 'running';
  s.createdAt = obj.createdAt || Date.now();
  s.startedAt = obj.startedAt || nowSec();
  s.updatedAt = obj.updatedAt || Date.now();
  s.startBalance = obj.startBalance != null ? obj.startBalance : null;
  if (Array.isArray(obj.holds)) s.holds = new Map(obj.holds);
  s.peak = obj.peak || 0;
  s.maxDD = obj.maxDD || 0;
  s.equitySeries = (Array.isArray(obj.equitySeries) ? obj.equitySeries : []).map(p => Array.isArray(p) ? { t: p[0], equity: p[1], balance: p[2], floating: p[3] } : p);
  for (const x of s.symbols) if (obj.hist && Array.isArray(obj.hist[x])) s.state[x].hist = obj.hist[x];
  if (Array.isArray(obj.trades)) {
    s.trades = obj.trades;
    for (const t of s.trades) s.tradeIds.add(t.ticket);
    s.realized = s.trades.reduce((a, t) => a + t.pnl, 0);
  }
  return s;
}

async function init() {
  const data = readStore();
  if (!data) {
    // няма файл (първо пускане) → празно; ако файл съществува, но е нечетим, не го презаписваме
    loaded = !fs.existsSync(STORE_FILE) && !fs.existsSync(STORE_FILE + '.bak');
    if (!loaded) console.error('[trade] файлът със сесиите е нечетим — не го презаписвам (виж data/mt5-sessions.json*).');
    return 0;
  }
  let n = 0;
  for (const obj of data.sessions) {
    try {
      const s = restoreSession(obj);
      sessions.set(s.id, s);
      if (s.status === 'running' || s.status === 'paused') s.start(true);
      n++;
    } catch (e) { console.error('[trade] restore fail:', e.message); }
  }
  loaded = true;
  if (n) console.log(`[trade] възстановени ${n} MT5 сесии от диска.`);
  return n;
}

async function createSession(config) {
  if (!config.agentId || !mt5.owns(config.ownerId, config.agentId)) throw new Error('Избери MT5 агент (връзка) от профила си.');
  if (!mt5.isOnline(config.agentId)) throw new Error('MT5 агентът е офлайн — стартирай mt5-agent.py на Windows компютъра.');
  loaded = true;
  const id = crypto.randomBytes(6).toString('hex');
  let nnFrom = null;
  if (config.model === 12 || config.model === 13) {
    // Запазените в HERMES настройки за символа/интервала се прилагат автоматично при старт.
    try {
      const sym0 = (Array.isArray(config.symbols) ? config.symbols[0] : '') || '';
      const b = brainStore.load(String(sym0).trim(), config.interval);
      const st = b && b.settings && b.settings.hermes;
      if (st && st.params) {
        const keep = ['budget', 'maxPositions', 'maxSpreadFrac', 'skipNegSwap', 'leverage'];
        const base = config.params || {};
        const over = Object.assign({}, st.params, st.nn || {});
        config = Object.assign({}, config, { params: Object.assign({}, base, over, Object.fromEntries(keep.filter(k => k in base).map(k => [k, base[k]]))) });
        nnFrom = st.savedAt || true;
      }
    } catch (e) { /* без настройки */ }
  }
  const s = new Session(id, config);
  s.nnSettingsFrom = nnFrom;
  if (!s.symbols.length) throw new Error('Въведи поне един MT5 символ.');
  // Проверка, че символите съществуват в MT5 и сметката е готова за търговия.
  const snap = await s.fetchSnapshot();
  s.ingest(snap);
  if (!s.account) throw new Error('Няма данни за MT5 сметката.');
  if (!s.account.trade_allowed) throw new Error('В MT5 е изключена алгоритмичната търговия (бутон „Algo Trading“) или сметката е само за четене.');
  const bad = s.symbols.filter(x => s.state[x].error);
  if (bad.length) throw new Error('Проблем със символи: ' + bad.map(x => x + ' — ' + s.state[x].error).join('; '));
  sessions.set(id, s);
  s.start();
  saveAll();
  if (db.isEnabled()) {
    try {
      await db.query(
        `INSERT INTO sessions(id, status, symbol, timeframe, model, config)
         VALUES($1,$2,$3,$4,$5,$6)
         ON CONFLICT (id) DO UPDATE SET status=$2, updated_at=now(), config=$6`,
        [s.id, s.status, s.symbols[0] || null, s.interval, s.model,
         JSON.stringify({ symbols: s.symbols, interval: s.interval, model: s.model, contra: s.contra, params: s.P, mode: 'mt5', agentId: s.agentId })]);
    } catch (e) { /* ignore */ }
  }
  return s;
}

function getSession(id) { return sessions.get(id); }
function owns(id, ownerId) {
  const s = sessions.get(id);
  return !!s && !!ownerId && s.ownerId === ownerId;
}
function listSessions(ownerId) {
  return [...sessions.values()]
    .filter(s => s.ownerId === ownerId)
    .map(s => ({
      id: s.id, status: s.status, mode: 'mt5', agentId: s.agentId, symbols: s.symbols, interval: s.interval,
      model: s.model, contra: s.contra, params: s.P,
      createdAt: s.createdAt, startedAt: s.startedAt, updatedAt: s.updatedAt,
      equity: s.sessionEquity(), balance: s.startBalance != null ? s.sessionBalance() : null,
      initial: s.startBalance, currency: s.account ? s.account.currency : null,
      trades: s.trades.length,
      lastBars: Object.fromEntries(s.symbols.map(x => [x, s.state[x].lastBarTime || 0])),
      errors: (s.error ? [s.error] : []).concat(s.symbols.filter(x => s.state[x].error).map(x => x + ': ' + s.state[x].error))
    }))
    .sort((a, b) => (b.startedAt || b.createdAt || 0) - (a.startedAt || a.createdAt || 0));
}
function activeSessions(ownerId) {
  return listSessions(ownerId).filter(s => s.status === 'running' || s.status === 'paused');
}
function removeSession(id) {
  const s = sessions.get(id);
  if (s) { s.destroy(); sessions.delete(id); saveAll(); }
}

let _sigHooked = false;
function hookSignals() {
  if (_sigHooked) return;
  _sigHooked = true;
  const bye = () => { try { saveAll(); } catch (e) {} process.exit(0); };
  process.on('SIGTERM', bye);
  process.on('SIGINT', bye);
}
hookSignals();

module.exports = { compactTiered, Session, createSession, getSession, listSessions, activeSessions, owns, removeSession, init, saveAll, IV_SEC, WINDOW, TICK_MS };
