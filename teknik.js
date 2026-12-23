// Technical analysis of one share with the site's OWN modules (js/market-analysis.js indicators, js/market-patterns.js
// chart patterns and trend lines, js/market-ai-plan.js support/resistance plan): the trader sees the same figures and
// draws the same levels a member gets on the Markets chart.
// technicalView runs inside the browser page (its source is sent there), so it must not use anything from outside.
'use strict';

function technicalView(TA, P, L, daily, index, price, today) {
  const fin = v => typeof v === 'number' && Number.isFinite(v);
  const r = (v, d = 2) => fin(v) ? Math.round(v * 10 ** d) / 10 ** d : null;
  const pct = (a, b) => fin(a) && fin(b) && b > 0 ? r((a / b - 1) * 100, 1) : null;
  const dayOf = t => new Date(t * 1000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Istanbul' });
  const last = a => a && a.length ? a[a.length - 1] : null;
  let c = (daily || []).filter(x => x && x.close > 0 && x.high > 0 && x.low > 0).slice(-500).map(x => ({ time: x.time, open: x.open > 0 ? x.open : x.close, high: x.high, low: x.low, close: x.close, volume: x.volume || 0 }));
  if (c.length < 60) return null;
  // Today's unfinished candle gets the live price; volume figures use completed days only.
  let done = c;
  if (price > 0) {
    const l = last(c), day = dayOf(l.time);
    if (day === today) { done = c.slice(0, -1); c = [...done, { ...l, close: price, high: Math.max(l.high, price), low: Math.min(l.low, price) }]; }
    else if (day < today && Math.abs(price / l.close - 1) > 0.0005) c = [...c, { time: l.time + 86400, open: price, high: price, low: price, close: price, volume: 0 }];
  }
  const n = c.length, now = c[n - 1].close, close = c.map(x => x.close), ctx = { interval: '1d', timeZone: 'Europe/Istanbul', exchange: 'BIST', type: 'stock' };
  const safe = f => { try { return f(); } catch (e) { return null; } };

  // Weekly candles from the daily ones: the bigger picture a trader checks first.
  const weeks = [];
  for (const x of c) {
    const monday = Math.floor((x.time / 86400 + 3) / 7), w = last(weeks);
    if (w && w.key === monday) { w.high = Math.max(w.high, x.high); w.low = Math.min(w.low, x.low); w.close = x.close; w.volume += x.volume; }
    else weeks.push({ key: monday, time: x.time, open: x.open, high: x.high, low: x.low, close: x.close, volume: x.volume });
  }
  const frame = (list, interval) => {
    const s = safe(() => TA.technicalsSummary(list, { ...ctx, interval })), rsi = safe(() => TA.rsi(list, 14)), st = safe(() => TA.supertrend(list, 10, 3));
    return { genel: s && s.ready ? `${s.summary.label} (${s.summary.buy} al, ${s.summary.sell} sat, ${s.summary.neutral} nötr)` : null, ortalamalar: s && s.movingAverages ? s.movingAverages.label : null, osilatorler: s && s.oscillators ? s.oscillators.label : null, rsi: r(last(rsi), 1), supertrend: st ? (last(st.trend) === 1 ? 'yukarı' : 'aşağı') : null };
  };
  const day = frame(c, '1d'), week = weeks.length >= 30 ? frame(weeks, '1wk') : null;
  if (week) { const wc = weeks.map(x => x.close); week.sma10_uzaklik = pct(now, wc.slice(-10).reduce((a, b) => a + b, 0) / Math.min(10, wc.length)); if (wc.length >= 40) week.sma40_uzaklik = pct(now, wc.slice(-40).reduce((a, b) => a + b, 0) / 40); }

  const adx = safe(() => TA.adx(c, 14)), macd = safe(() => TA.macd(c)), hist = macd && (macd.histogram || macd.hist) || null;
  const mfi = safe(() => TA.mfi(done, 14)), cmf = safe(() => TA.cmf(done, 20)), atr = safe(() => TA.atr(c, 14)), rsi = safe(() => TA.rsi(c, 14)) || [];
  const bb = safe(() => TA.bands(c, 20, 2, 'bollinger')), width = i => bb && fin(bb.upper[i]) && fin(bb.lower[i]) ? (bb.upper[i] - bb.lower[i]) / close[i] * 100 : null;
  const widths = []; for (let i = Math.max(20, n - 120); i < n; i++) { const w = width(i); if (w !== null) widths.push(w); }
  const rank = widths.length > 40 ? Math.round(widths.filter(w => w < last(widths)).length / widths.length * 100) : null;

  // Swing points (5 days on each side): market structure and RSI divergence.
  const swings = key => { const out = []; for (let i = Math.max(5, n - 160); i < n - 5; i++) { let ok = true; for (let k = 1; k <= 5 && ok; k++) ok = key === 'high' ? c[i].high >= c[i + k].high && c[i].high > c[i - k].high : c[i].low <= c[i + k].low && c[i].low < c[i - k].low; if (ok) out.push(i); } return out; };
  const hs = swings('high').slice(-2), ls = swings('low').slice(-2);
  const upH = hs.length === 2 ? c[hs[1]].high > c[hs[0]].high : null, upL = ls.length === 2 ? c[ls[1]].low > c[ls[0]].low : null;
  const yapi = upH === null || upL === null ? 'belirsiz' : upH && upL ? 'yükselen tepeler ve dipler (yükseliş yapısı)' : !upH && !upL ? 'alçalan tepeler ve dipler (düşüş yapısı)' : upL ? 'alçalan tepe, yükselen dip (sıkışma)' : 'yükselen tepe, alçalan dip (genişleme)';
  let uyumsuzluk = 'yok';
  if (hs.length === 2 && n - 1 - hs[1] <= 40 && upH && rsi[hs[1]] < rsi[hs[0]] - 2) uyumsuzluk = 'olumsuz: fiyat yeni tepe yaptı, RSI yapmadı';
  if (ls.length === 2 && n - 1 - ls[1] <= 40 && upL === false && rsi[ls[1]] > rsi[ls[0]] + 2) uyumsuzluk = 'olumlu: fiyat yeni dip yaptı, RSI yapmadı';

  // Breakouts: when did the close last go above the highest high of the previous N days, and with how much volume?
  const volAvg = i => { const v = c.slice(Math.max(0, i - 20), i).map(x => x.volume).filter(x => x > 0); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; };
  const kirilim = {};
  for (const len of [20, 55, 250]) {
    if (n <= len + 1) continue;
    const top = i => Math.max(...c.slice(i - len, i).map(x => x.high));
    let text = `son ${len} günün zirvesine uzaklık %${pct(top(n - 1), now)}`;
    // Start of the current move above the old high, looked up in the last 15 days.
    for (let i = n - 1; i >= Math.max(len, n - 15); i--) if (close[i] > top(i) && !(i - 1 >= len && close[i - 1] > top(i - 1))) {
      const level = top(i), va = volAvg(i);
      text = `${n - 1 - i} gün önce ${r(level)} üstüne kırdı (${c[i].volume > 0 && va ? 'hacim ortalamanın ' + r(c[i].volume / va, 1) + ' katı' : 'gün bitmedi, hacim belli değil'}); şu an ${now >= level ? 'üstünde' : 'YENİDEN ALTINDA'}`; break;
    }
    kirilim[len + '_gun'] = text;
  }
  // Who is stronger on volume: up days or down days.
  let up = 0, down = 0;
  for (let i = Math.max(1, done.length - 50); i < done.length; i++) { if (done[i].close > done[i - 1].close) up += done[i].volume; else if (done[i].close < done[i - 1].close) down += done[i].volume; }
  const dv = last(done), dvAvg = (() => { const v = done.slice(-21, -1).map(x => x.volume).filter(x => x > 0); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; })();

  const at = (list, d) => { const x = list.filter(y => dayOf(y.time) <= d); return x.length ? last(x).close : null; };
  const rel = back => { if (n <= back || !index || index.length < 30) return null; const from = dayOf(c[n - 1 - back].time), i0 = at(index, from), i1 = last(index).close; return i0 ? r(((now / close[n - 1 - back]) / (i1 / i0) - 1) * 100, 1) : null; };
  const profile = safe(() => TA.volumeProfile(done.slice(-120))), poc = profile && profile.bins ? profile.bins.reduce((a, b) => b.totalVolume > a.totalVolume ? b : a) : null;

  const found = safe(() => P.compute(c, ctx, {}, ['chart_all', 'cdl_all', 'auto_trendlines', 'auto_fib_retracement'], TA)) || {};
  const nowT = c[n - 1].time, bars = t => Math.max(0, n - 1 - c.findIndex(x => x.time >= t));
  const patterns = ((found.chart_all || {}).patterns || []).filter(p => bars(p.endTime) <= 40).slice(-3);
  const candles = ((found.cdl_all || {}).markers || []).filter(m => bars(m.time) <= 2).map(m => `${m.text} (${bars(m.time)} gün önce)`).slice(-4);
  const fib = ((found.auto_fib_retracement || {}).segments || []).map(s => s.label).filter(l => /^0\.(382|5|618)/.test(l || ''));
  const strategies = (TA.strategyCatalogExtra || []).map(s => ({ name: s.name.replace(/ \(.*/, ''), res: safe(() => TA.strategy(s.id, c, ctx)) })).filter(s => s.res && s.res.ready !== false);
  const plan = safe(() => L.build(c, { bistTicks: true }));
  const target = plan && plan.up && plan.up[0] ? plan.up[0].price : null, risk = plan && plan.sell ? now - plan.sell.price : null;

  const ozet = {
    fiyat: r(now), gunluk: day, haftalik: week, yapi,
    trend_gucu: adx ? `ADX ${r(last(adx.adx), 0)} (${last(adx.plusDI) > last(adx.minusDI) ? 'alıcılar' : 'satıcılar'} baskın${last(adx.adx) < 20 ? ', trend zayıf' : ''})` : null,
    macd: hist && fin(last(hist)) ? `${last(hist) > 0 ? 'pozitif' : 'negatif'}, ${last(hist) > hist[hist.length - 2] ? 'güçleniyor' : 'zayıflıyor'}` : null,
    rsi_uyumsuzlugu: uyumsuzluk, kirilim,
    sikisma: rank === null ? null : rank <= 15 ? `bant genişliği son 6 ayın en dar %${rank}'lik bölümünde (sert hareket yaklaşıyor olabilir)` : `yok (bant genişliği %${rank}. dilimde)`,
    hacim: { son_tam_gun_ortalamaya_gore: dvAvg ? r(dv.volume / dvAvg, 1) : null, yukselen_gun_hacmi_dusen_gune_gore_50g: down > 0 ? r(up / down) : null, para_girisi_cmf: r(last(cmf)), mfi: r(last(mfi), 0), en_cok_islem_goren_fiyat_120g: poc ? r(poc.price) : null },
    endekse_gore_guc: { '1ay_%': rel(21), '3ay_%': rel(63), '6ay_%': rel(126) },
    oynaklik_atr: `${r(last(atr))} ₺ (günlük %${r(last(atr) / now * 100, 1)})`,
    formasyonlar: patterns.length ? patterns.map(p => `${p.name} (${p.tone === 'bull' ? 'yükseliş' : p.tone === 'bear' ? 'düşüş' : 'nötr'}), ${p.breakoutTime ? bars(p.breakoutTime) + ' gün önce ' + (p.direction > 0 ? 'yukarı' : 'aşağı') + ' kırıldı' + (fin(p.target) ? ', ölçülü hedef ' + r(p.target) : '') : 'henüz kırılmadı'}`) : 'yok',
    mum_formasyonu: candles.length ? candles : 'yok', fibonacci: fib,
    stratejiler: strategies.some(s => s.res.score) ? { al: strategies.filter(s => s.res.score > 0).map(s => s.name), sat: strategies.filter(s => s.res.score < 0).map(s => s.name) } : undefined,
    seviyeler: plan ? { direnc: plan.resistance && `${plan.resistance.from}-${plan.resistance.to} (${plan.resistance.touches} dokunuş)`, destek: plan.support && `${plan.support.from}-${plan.support.to} (${plan.support.touches} dokunuş)`, alim_teyidi: plan.buy && plan.buy.price, satis_uyarisi: plan.sell && plan.sell.price, yukari_hedefler: plan.up.map(t => t.price), asagi_hedefler: plan.down.map(t => t.price) } : null,
    kazanc_risk_orani: fin(target) && risk > 0 ? r((target - now) / risk, 1) : null,
  };

  // Drawings for the Markets chart (the caller adds id and symbol).
  const cizim = [], step = 86400, UP = '#26b39a', DOWN = '#f0525f', names = { resistance: 'Direnç bölgesi', support: 'Destek bölgesi', buy: 'Alım teyidi', sell: 'Satış uyarısı', up: 'Olası hedef', down: 'Alt seviye' };
  for (const x of plan ? L.items(plan).filter(i => i.key !== 'wait') : []) {
    const color = ['support', 'buy', 'up'].includes(x.key) ? UP : DOWN;
    if (x.kind === 'zone') cizim.push({ type: 'rectangle', color, points: [{ time: c[Math.max(0, x.start)].time, price: x.to }, { time: nowT + 10 * step, price: x.from }], settings: { width: 1, opacity: 1, background: true, fillOpacity: .16, dash: 'solid', text: names[x.key], textPosition: 'inside-left', fontSize: 11 } });
    else cizim.push({ type: 'hline', color, price: x.price, time: nowT, settings: { width: x.key === 'buy' || x.key === 'sell' ? 2 : 1, dash: x.key === 'buy' || x.key === 'sell' ? 'solid' : 'dashed', opacity: 1, priceLabels: true, text: names[x.key] } });
  }
  for (const s of ((found.auto_trendlines || {}).segments || []).slice(0, 2)) cizim.push({ type: s.extendRight ? 'ray' : 'trend', color: '#2962ff', points: [{ time: s.t1, price: r(s.p1) }, { time: s.t2, price: r(s.p2) }] });
  const newest = last(patterns);
  if (newest) for (const s of ((found.chart_all || {}).segments || []).filter(s => s.dash === 'solid' && s.t1 >= newest.startTime && s.t2 <= Math.max(newest.endTime, newest.breakoutTime || 0)).slice(0, 6)) cizim.push({ type: 'trend', color: s.color, points: [{ time: s.t1, price: r(s.p1) }, { time: s.t2, price: r(s.p2) }] });
  return { ozet, cizim: cizim.filter(d => (d.points || [d]).every(p => p.price > 0 && p.time > 0)) };
}

module.exports = { technicalView };
