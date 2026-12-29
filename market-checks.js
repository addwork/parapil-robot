// Market-aware checks: live session watch (trading hours) and closed-market check.
'use strict';
const { sleep } = require('./driver');

// Istanbul wall clock (Turkey has no DST). BIST continuous session: 10:00–18:00 on weekdays.
function istanbulNow() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Istanbul', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date()).map(p => [p.type, p.value]));
  return { day: parts.weekday, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}
const inSession = () => { const t = istanbulNow(); return !['Sat', 'Sun'].includes(t.day) && t.minutes >= 10 * 60 + 5 && t.minutes <= 17 * 60 + 55; };

// One look at the markets page: state of the selected symbol, watchlist prices, memory and DOM size.
const SNAPSHOT = `(() => {
  const status = document.querySelector('.market-chart-feed-status');
  const state = status ? ([...status.classList].find(c => c.startsWith('is-')) || '').slice(3) : '';
  const prices = {};
  document.querySelectorAll('.market-watch-item[data-symbol-id^="BIST:"]').forEach(el => { prices[el.dataset.symbolId] = el.dataset.price; });
  const heap = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null;
  return { state, statusText: status ? status.getAttribute('aria-label') : '', price: (document.getElementById('selectedPrice') || {}).textContent || '', prices, heap, nodes: document.getElementsByTagName('*').length };
})()`;
const marketSnapshot = b => b.eval(SNAPSHOT);

async function openMarkets(b, ctx, symbol = 'BIST:THYAO') {
  await b.goto(ctx.base + 'markets.php');
  if (/auth\.php/.test(await b.url())) throw new Error('Oturum düştü, giriş sayfasına yönlendirildi');
  await b.waitFor('#marketChart canvas', 30000);
  await sleep(2500);
  const sel = '.market-watch-item[data-symbol-id="' + symbol + '"]';
  if (await b.eval('!!document.querySelector(' + JSON.stringify(sel) + ')')) { await b.click(sel).catch(() => {}); await sleep(2500); }
}

async function clickRange(b, range) {
  const ok = await b.eval(`(() => { const el = [...document.querySelectorAll('[data-range="${range}"]')].find(e => e.getBoundingClientRect().width > 0); document.querySelectorAll('[data-robot-target]').forEach(e => e.removeAttribute('data-robot-target')); if (el) el.setAttribute('data-robot-target', 'range'); return !!el; })()`);
  if (ok) await b.click('[data-robot-target="range"]').catch(() => {});
}

// Long session on the markets page during trading hours. Samples every 30 s, acts like a trader every ~5 min,
// and every hour runs ctx.hourlyTour (the whole-site tour) before returning. Problems go to ctx.report at once.
async function liveWatch(b, ctx) {
  const untilMinutes = ctx.untilMinutes || 18 * 60 + 10;
  const started = Date.now();
  const reported = new Set();
  const report = async (key, message) => { if (reported.has(key)) return; reported.add(key); await ctx.report([{ k: 'error', l: 'Robot · canlı izleme: ' + message.slice(0, 120), x: message }]); };
  await openMarkets(b, ctx);
  const first = await marketSnapshot(b);
  const heapStart = first.heap; let heapMax = first.heap || 0; const nodesStart = first.nodes; let nodesMax = first.nodes;
  let lastPrices = first.prices, lastPriceChange = Date.now(), priceUpdates = 0, samples = 0, liveSamples = 0, badStateSamples = 0;
  let lastAction = Date.now(), lastTour = Date.now(), tours = 0, lastTrader = 0, lastTraderNote = '';
  const traderNotes = [];
  const symbols = Object.keys(first.prices).slice(0, 8);
  while (istanbulNow().minutes < untilMinutes && Date.now() - started < 345 * 60000) {
    await sleep(30000);
    let snap;
    try { snap = await marketSnapshot(b); }
    catch (error) { await report('eval', 'Sayfa yanıt vermiyor: ' + error.message); await openMarkets(b, ctx).catch(() => {}); continue; }
    samples++;
    if (snap.state === 'live') liveSamples++;
    const moved = Object.keys(snap.prices).filter(id => lastPrices[id] !== undefined && snap.prices[id] !== lastPrices[id]).length;
    if (moved) { priceUpdates += moved; lastPriceChange = Date.now(); }
    lastPrices = snap.prices;
    if (!inSession()) lastPriceChange = Date.now(); // started before the open: silence is normal until then
    if (inSession()) {
      if (['closed', 'stale', 'unavailable'].includes(snap.state)) badStateSamples++;
      if (Date.now() - lastPriceChange > 10 * 60000) await report('frozen', 'Seans saatinde 10 dakikadır hiçbir BIST fiyatı değişmedi (durum: ' + (snap.statusText || snap.state || 'bilinmiyor') + '). Canlı veri akışı durmuş olabilir; resmi tatil değilse kontrol edin.');
      if (badStateSamples === 20) await report('closed', 'Seans saatinde sayfa 10 dakikadır "' + (snap.statusText || snap.state) + '" gösteriyor. Resmi tatil değilse canlı bağlantı kopmuş olabilir.');
    }
    if (snap.heap) {
      heapMax = Math.max(heapMax, snap.heap);
      if (heapStart && snap.heap > heapStart * 2.5 && snap.heap - heapStart > 150) await report('heap', 'Piyasalar sayfasının belleği ' + heapStart + ' MB → ' + snap.heap + ' MB büyüdü (bellek sızıntısı olabilir).');
    }
    nodesMax = Math.max(nodesMax, snap.nodes);
    if (snap.nodes > nodesStart * 2 && snap.nodes - nodesStart > 5000) await report('nodes', 'Piyasalar sayfasındaki öğe sayısı ' + nodesStart + ' → ' + snap.nodes + ' arttı (güncellemelerde öğe birikiyor olabilir).');
    if (Date.now() - lastAction > 5 * 60000 && symbols.length) {
      lastAction = Date.now();
      // The active list is the trader's own once it has one: look at what it holds or wants to buy.
      const pool = Object.keys(lastPrices).slice(0, 12).length ? Object.keys(lastPrices).slice(0, 12) : symbols;
      const id = pool[Math.floor(Math.random() * pool.length)];
      await b.click('.market-watch-item[data-symbol-id="' + id + '"]').catch(() => {});
      if (Math.random() < 0.4) await clickRange(b, ['1D', '1W', '1M', '1D'][Math.floor(Math.random() * 4)]);
    }
    // Virtual trader: pre-open orders, fills, stops and hourly AI reviews (it decides what is due itself).
    // It watches the live prices like a person: a level it set (alarm, order price, stop, target) wakes it at once.
    ctx.livePrices = snap.state === 'live' ? snap.prices : {};
    const reached = ctx.traderHit && snap.state === 'live' ? ctx.traderHit(snap.prices) : '';
    if (ctx.traderTick && (reached || Date.now() - lastTrader > 5 * 60000)) {
      lastTrader = Date.now();
      const note = await ctx.traderTick(b, ctx).catch(error => { report('trader:' + error.message.slice(0, 40), 'Sanal trader: ' + error.message); return ''; });
      if (note && note !== lastTraderNote) { traderNotes.push(note); lastTraderNote = note; }
      await openMarkets(b, ctx).catch(error => report('reopen', 'Piyasalar yeniden açılamadı: ' + error.message));
    }
    if (ctx.hourlyTour && Date.now() - lastTour > 60 * 60000) {
      lastTour = Date.now(); tours++;
      await ctx.hourlyTour(b, report).catch(error => report('tour', 'Ara tur yarım kaldı: ' + error.message));
      await openMarkets(b, ctx).catch(error => report('reopen', 'Piyasalar yeniden açılamadı: ' + error.message));
    }
  }
  const minutes = Math.round((Date.now() - started) / 60000);
  const livePct = samples ? Math.round(liveSamples / samples * 100) : 0;
  return `${minutes} dk izlendi · ${priceUpdates} fiyat güncellemesi · canlı durum %${livePct} · bellek ${heapStart ?? '?'}→${heapMax || '?'} MB · öğe ${nodesStart}→${nodesMax} · ${tours} ara tur${traderNotes.length ? ' · trader: ' + traderNotes.slice(-4).join(' | ') : ''}`;
}

// Outside trading hours the BIST symbol should show "market closed" with a last price.
async function closedMarketCheck(b, ctx) {
  await openMarkets(b, ctx);
  await sleep(4000);
  const snap = await marketSnapshot(b);
  const notes = ['durum: ' + (snap.statusText || snap.state || 'okunamadı')];
  if (!snap.price.trim() || snap.price.trim() === '—') throw new Error('Piyasa kapalıyken seçili hissenin son fiyatı görünmüyor (' + notes[0] + ')');
  if (!inSession() && snap.state === 'live') throw new Error('Seans dışında BIST hissesi "canlı" görünüyor: ' + snap.statusText);
  const empty = Object.values(snap.prices).filter(p => !(Number(p) > 0)).length;
  if (empty) notes.push(empty + ' izleme listesi satırında fiyat yok');
  return notes.join(' · ') + ' · son fiyat ' + snap.price.trim();
}

module.exports = { istanbulNow, inSession, liveWatch, closedMarketCheck, openMarkets };
