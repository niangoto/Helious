// Диагностика на Логистична 2 (модел 8): чувствителност към „поглед назад“ L и статистика на маските.
// Употреба: node scratch/diag_logistic2.js [СИМВОЛ=BTCUSDT] [интервал=15m] [свещи=40000] [месеци=8]
// Не е търговска симулация: оценява качеството на СИГНАЛА с виртуални сделки (TP/SL 1.5/1.5 ATR, до 50 бара),
// без спред/комисиона. Мярка = средна печалба на сделка в R (win +1.5, loss −1.5 → R = ±1.5 ATR; тук се дава в ATR).
const models = require('../models.js');
const dp = require('../data-provider.js');

const SYMBOL = process.argv[2] || 'BTCUSDT';
const INTERVAL = process.argv[3] || '15m';
const LIMIT = parseInt(process.argv[4], 10) || 40000;
const MONTHS = parseInt(process.argv[5], 10) || 8;
const LS = [200, 300, 500, 750, 1000, 1500, 2000, 3000];
const TP = 1.5, SL = 1.5, MAXB = 50, BUY_TH = 55, SELL_TH = 45;

function spearman(a, b) {
  const rank = v => { const idx = v.map((x, i) => [x, i]).sort((p, q) => p[0] - q[0]); const r = new Array(v.length); idx.forEach((p, k) => r[p[1]] = k); return r; };
  const ra = rank(a), rb = rank(b), n = a.length;
  let d2 = 0; for (let i = 0; i < n; i++) d2 += (ra[i] - rb[i]) ** 2;
  return 1 - 6 * d2 / (n * (n * n - 1));
}
const pad = (s, w) => String(s).padStart(w);

(async () => {
  const r = await dp.fetchData(SYMBOL, INTERVAL, LIMIT);
  const candles = r.candles;
  console.log('Символ', SYMBOL, INTERVAL, 'свещи', candles.length, 'източник', r.source);
  console.log('От', new Date(candles[0].time * 1000).toISOString().slice(0, 10), 'до', new Date(candles[candles.length - 1].time * 1000).toISOString().slice(0, 10));
  const atrV = models.computeATR(candles, 14);
  const n = candles.length;

  // Резултат на виртуалната сделка за всеки бар и посока: +TP / −SL (в ATR), null = неразрешена.
  const outBuy = new Array(n).fill(null), outSell = new Array(n).fill(null);
  for (let j = 30; j < n - 1; j++) {
    const a = atrV[j] || 1;
    const rb = models.resolveTrade(candles, j, a, TP, SL, MAXB); if (rb) outBuy[j] = rb.win ? TP : -SL;
    const rs = models.resolveTradeShort(candles, j, a, TP, SL, MAXB); if (rs) outSell[j] = rs.win ? TP : -SL;
  }

  // Календарни месеци (последните MONTHS пълни).
  const monthOf = t => { const d = new Date(t * 1000); return d.getUTCFullYear() * 12 + d.getUTCMonth(); };
  const mAll = [...new Set(candles.map(c => monthOf(c.time)))].sort((a, b) => a - b);
  const months = mAll.slice(-MONTHS - 1, -1);   // без последния (непълен)
  const lbl = m => Math.floor(m / 12) + '-' + String(m % 12 + 1).padStart(2, '0');

  // ── 1) Чувствителност към L ──
  const table = {};   // L → месец → {sum, cnt}
  for (const L of LS) {
    const p = models.computeModelProbCore(candles, 8, { lookback: L, virtTp: TP, virtSl: SL });
    table[L] = {};
    for (const m of months) table[L][m] = { sum: 0, cnt: 0 };
    for (let i = 31; i < n - 1; i++) {
      const m = monthOf(candles[i].time); const cell = table[L][m]; if (!cell || p[i] == null) continue;
      let v = null;
      if (p[i] >= BUY_TH) v = outBuy[i]; else if (p[i] <= SELL_TH) v = outSell[i];
      if (v != null) { cell.sum += v; cell.cnt++; }
    }
  }
  console.log('\n=== 1) Средна печалба на сигнал (в ATR) по месец и L; в скоби брой сигнали ===');
  console.log(pad('L', 6) + months.map(m => pad(lbl(m), 14)).join('') + pad('средно', 10));
  const per = {};
  for (const L of LS) {
    per[L] = months.map(m => table[L][m].cnt ? table[L][m].sum / table[L][m].cnt : 0);
    const avg = per[L].reduce((a, b) => a + b, 0) / months.length;
    console.log(pad(L, 6) + months.map((m, k) => pad(per[L][k].toFixed(3) + '(' + table[L][m].cnt + ')', 14)).join('') + pad(avg.toFixed(3), 10));
  }
  console.log('\nНай-добро L по месец:');
  const best = months.map((m, k) => { let bl = LS[0]; for (const L of LS) if (per[L][k] > per[bl][k]) bl = L; return bl; });
  console.log(months.map((m, k) => lbl(m) + ': L=' + best[k] + ' (' + per[best[k]][k].toFixed(3) + ')').join('\n'));
  // Стабилност: Spearman между подредбите на L в съседни месеци (1 = същият ред, 0 = случаен).
  const rho = [];
  for (let k = 1; k < months.length; k++) rho.push(spearman(LS.map(L => per[L][k - 1]), LS.map(L => per[L][k])));
  console.log('\nSpearman на подредбата на L между съседни месеци:', rho.map(x => x.toFixed(2)).join(' '), ' средно', (rho.reduce((a, b) => a + b, 0) / rho.length).toFixed(2));
  // Колко от „най-доброто L на месец k“ запазва резултат в месец k+1 (спрямо средното за всички L).
  let kept = 0, tot = 0;
  for (let k = 0; k + 1 < months.length; k++) {
    const nextAvg = LS.reduce((a, L) => a + per[L][k + 1], 0) / LS.length;
    console.log(lbl(months[k]) + ' най-добро L=' + best[k] + ' → следващия месец ' + per[best[k]][k + 1].toFixed(3) + ' (средно за всички L ' + nextAvg.toFixed(3) + ')');
    tot++; if (per[best[k]][k + 1] > nextAvg) kept++;
  }
  console.log('Най-доброто L бие средното за следващия месец в ' + kept + ' от ' + tot + ' случая (при случайност ≈ ' + (tot / 2).toFixed(1) + ').');

  // ── 2) Статистика на маските ──
  const prices = candles.map(c => c.close);
  const rsiV = models.computeRSI(candles, 14), ema20 = models.computeEMA(prices, 20), ema50 = models.computeEMA(prices, 50), ema200 = models.computeEMA(prices, 200);
  const macd = models.computeMACD(prices), adxR = models.computeADX(candles, 14);
  const volV = candles.map(c => c.volume || 0);
  console.log('\n=== 2) Статистика на маските (виртуални BUY, прозорец L) ===');
  console.log(pad('L', 6) + pad('маски/прозор.', 15) + pad('сделки/маска мед.', 19) + pad('% бара с маска <30 сд.', 24) + pad('% бара без маска', 18) + pad('% значими (z>2)', 17));
  for (const L of LS) {
    const meanAtr = models.rollingMean(atrV, L), meanVol = models.rollingMean(volV, L);
    const masks = new Array(n).fill(-1);
    for (let j = 30; j < n; j++) masks[j] = models.signalMask(j, models.rsiAt(rsiV, j, 14), ema20[j], ema50[j], ema200[j], macd.macdLine[j], macd.signal[j], macd.histogram[j], atrV[j], adxR.adx[j], volV[j], meanAtr[j], meanVol[j]);
    // resolved: closeIdx → списък от (маска, win)
    const resAt = new Array(n).fill(null).map(() => []);
    for (let j = 30; j < n - 1; j++) { const rr = models.resolveTrade(candles, j, atrV[j] || 1, TP, SL, MAXB); if (rr) resAt[rr.closeIdx].push([masks[j], rr.win]); }
    const combos = new Map(); let tw = 0, tt = 0; const q = [];
    let samples = 0, mcount = 0, medSum = 0, lowShare = 0, noneShare = 0, sigShare = 0, sigDen = 0;
    for (let i = 30; i < n; i++) {
      for (const [mk, w] of resAt[i]) { tt++; tw += w; const c = combos.get(mk) || { t: 0, w: 0 }; c.t++; c.w += w; combos.set(mk, c); q.push([i, mk, w]); }
      while (q.length && q[0][0] < i - (L - 1)) { const [, mk, w] = q.shift(); tt--; tw -= w; const c = combos.get(mk); c.t--; c.w -= w; if (c.t <= 0) combos.delete(mk); }
      if (i >= L + 30 && (i - L) % 250 === 0) {
        samples++;
        const ts = [...combos.values()].map(c => c.t).sort((a, b) => a - b);
        mcount += ts.length; medSum += ts[Math.floor(ts.length / 2)] || 0;
        const c = combos.get(masks[i]);
        if (!c) noneShare++; else if (c.t < 30) lowShare++;
        // значимост: z = (w/t − base)/sqrt(base(1−base)/t) за маски с ≥30 сделки
        const base = tt ? tw / tt : 0.5;
        for (const cc of combos.values()) if (cc.t >= 30) { sigDen++; if (Math.abs(cc.w / cc.t - base) / Math.sqrt(base * (1 - base) / cc.t) > 2) sigShare++; }
      }
    }
    if (!samples) { console.log(pad(L, 6) + '  (малко данни)'); continue; }
    console.log(pad(L, 6) + pad((mcount / samples).toFixed(0), 15) + pad((medSum / samples).toFixed(1), 19) + pad((lowShare / samples * 100).toFixed(0) + '%', 24) + pad((noneShare / samples * 100).toFixed(0) + '%', 18) + pad(sigDen ? (sigShare / sigDen * 100).toFixed(0) + '%' : '—', 17));
  }
  console.log('\nПояснение: при шум се очакват ~5% „значими“ маски (z>2). Много по-висок дял значи реална информация в маските; близо до 5% — шум.');
})().catch(e => { console.error('Грешка:', e && e.message || e); process.exit(1); });
