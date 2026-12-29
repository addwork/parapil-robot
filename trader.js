// AI virtual BIST trader. The robot gathers market data (300 most traded BIST shares + XU100, technical indicators) and its own
// portfolio; the AI (Gemini, Groq as backup – via the site's robot-only endpoint api_robot_trader_ai.php)
// decides what to buy and sell, sets stops/targets and writes its own strategy, which it revises from results.
// Trades are portfolio records on the robot's Parapil account (asset create / "Satış Gir" with a linked cash
// account), so they also exercise those features. Nothing goes to a real broker.
//
// Aim (2026-12-23, user): find a good share and hold it while the reason to own it stands – a day, weeks or months,
// the AI decides – instead of trading back and forth. It may put everything into one share.
//
// Every buy is researched first (2026-12-23, user): the AI names candidates, the robot opens each one's file – financial
// statements, valuation, KAP news (api_robot_trader_research.php) and technical analysis with the site's own indicators
// and patterns (teknik.js) – and only then the AI decides and writes a thesis: why, until when, for which price, what
// would prove it wrong. Theses live in the note "Yatırım tezleri (robot)"; the analysis is drawn on the Markets chart
// and stays there per share.
//
// Rhythm:
//   session        the robot watches Markets all session (live mode, ticks every 5 min). The evening's orders
//                  fill at the first prices; stops/targets are enforced every tick; from 10:15 the AI reviews the
//                  market about every 2 hours and its orders fill at once at the current price; ~17:35 a closing
//                  review.
//   evening/night  market closed: one AI analysis on the day's completed candles → orders (EMİR) for the next
//                  open, stop/target adjustments, watchlist and chart levels. Night visits after it only check.
//   weekend        weekly reflection rewrites the strategy note.
// What it buys or wants to buy lives in its own Markets watchlist ("Trader takip (robot)", made the active list)
// with support/resistance lines and a long-position box per holding.
//
// Constitution the AI cannot change (it prevents mistakes, it is not a trading method): cash only; buys only among
// the 300 most traded shares and only with a researched thesis; no buy below MIN_BUY_SHARE of equity; every buy has a stop and a stop never moves down;
// no trade when the journal cannot be read.
//
// Memory between runs lives on the site: notes "Trader defteri (robot)" (journal) and "Strateji defteri (robot)".
'use strict';
const { sleep } = require('./driver');
const { technicalView } = require('./teknik');
const tools = require('./araclar');
const { isoDay, exists, go, settle, closeSwal } = require('./site-features').helpers;

const CASH_TITLE = 'Robot yatırım hesabı';
const START_CAPITAL = 1000000;      // raised from 250.000 ₺ on 2026-12-10; the difference is deposited once
const FIRST_CAPITAL = 250000;       // what accounts created before that started with
const CAPITAL_TITLE = 'Sermaye (robot)';
const JOURNAL_TITLE = 'Trader defteri (robot)';
const STRATEGY_TITLE = 'Strateji defteri (robot)';
const THESIS_TITLE = 'Yatırım tezleri (robot)';
const MIN_STOP_PCT = 8;             // nearest stop allowed; 3 x ATR when that is wider, but never more than MAX_STOP_PCT
const MAX_STOP_PCT = 15;
const RESEARCH_MAX = 5;             // files opened per step
const TOOL_ROUNDS = 5;              // steps the AI may take with the site's tools before its final decision
const TOOLS_PER_ROUND = 8;
// Only account realism is fixed; how to trade is the AI's call (2026-12-10).
const LIMITS = { positions: 10, positionShare: 1, ordersPerDecision: 6, buysPerDay: 20 };
const MIN_BUY_SHARE = 0.05;         // smaller buys only fill position slots (1-lot buys blocked real ones, 2026-12-22)
const COMMISSION = 0.002;          // per side, like a retail broker: buys cost +0,2%, sells pay −0,2%
const MONTHLY_TARGET_PCT = 10;     // the month's goal on month-start equity
const MONTH_TITLE = 'Aylık hedef (robot)';
const SESSION_REVIEW_MIN = 120;          // AI review interval during the session
// Strategy notes written before the profit-seeking session trader (2026-12-08) are rewritten once.
// sabir-v9 (2026-12-29, user): buy a sound company whose price is squeezed and wait for the target, however long it takes; at the
// buy write why, the target, how long it will wait and everything it looked at (note "Alım günlüğü (robot)").
// erken-v8 (2026-12-29): aim = find shares BEFORE they rise; the AI searches all 300 shares itself with the site's tools (araclar.js).
// tez-v7 (2026-12-23): research first (statements, KAP, technical analysis), buy with a written thesis, hold; replaces tasi-v6.
const STRATEGY_VERSION = 'sabir-v9';
// 2026-12-29 17:56: the user had everything sold and the trader starts again from cash. Orders, comments and scores from before
// this moment belong to the old strategy (its last run that evening still wrote orders) and are neither filled nor shown to the AI.
const FRESH_FROM = '2026-12-30 08:00';
const isFresh = line => String(line).slice(0, 16) >= FRESH_FROM;
const DIARY_TITLE = 'Alım günlüğü (robot)';
// ROBOT_TRADER_DENEME=1: full dry run – reads and asks the AI, but writes no note, trade or chart.
const DRY = process.env.ROBOT_TRADER_DENEME === '1';
const toMin = t => Number(String(t).slice(0, 2)) * 60 + Number(String(t).slice(3, 5));

const tl = n => Number(n).toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const parseTl = s => Number(String(s).replace(/[^\d,.-]/g, '').replace(/\./g, '').replace(',', '.')) || 0;
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
const clean = (s, n) => String(s || '').replace(/\s+/g, ' ').replace(/ · /g, ', ').trim().slice(0, n);
function clock() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Istanbul', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return { day: p.weekday, hhmm: `${p.hour}:${p.minute}`, minutes: Number(p.hour) * 60 + Number(p.minute), weekday: !['Sat', 'Sun'].includes(p.weekday) };
}
function phase() {
  const c = clock();
  if (!c.weekday) return 'closed';
  if (c.minutes >= 9 * 60 + 40 && c.minutes < 9 * 60 + 58) return 'preopen';
  if (c.minutes >= 10 * 60 && c.minutes <= 17 * 60 + 55) return 'session';
  return 'closed';
}

// ---- Indicators (daily candles, oldest first) ----
const sma = (v, n, end = v.length) => end < n ? NaN : v.slice(end - n, end).reduce((a, b) => a + b, 0) / n;
function ema(v, n) { const k = 2 / (n + 1); const out = []; v.forEach((x, i) => out.push(i ? x * k + out[i - 1] * (1 - k) : x)); return out; }
function rsi(v, n = 14) {
  if (v.length <= n) return NaN;
  let gain = 0, loss = 0;
  for (let i = 1; i <= n; i++) { const d = v[i] - v[i - 1]; if (d > 0) gain += d; else loss -= d; }
  gain /= n; loss /= n;
  for (let i = n + 1; i < v.length; i++) { const d = v[i] - v[i - 1]; gain = (gain * (n - 1) + Math.max(d, 0)) / n; loss = (loss * (n - 1) + Math.max(-d, 0)) / n; }
  return loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
}
function atr(c, n = 14) {
  const tr = c.map((x, i) => i ? Math.max(x.high - x.low, Math.abs(x.high - c[i - 1].close), Math.abs(x.low - c[i - 1].close)) : x.high - x.low);
  return sma(tr, n);
}
const r1 = x => Number.isFinite(x) ? Math.round(x * 10) / 10 : null;
const r2 = x => Number.isFinite(x) ? Math.round(x * 100) / 100 : null;

// Compact technical picture of one symbol. With a live price, today is added as a new candle (volume
// averages use completed days only).
function analyse(candles, price) {
  const c = (candles || []).filter(x => x && x.close > 0 && x.high > 0 && x.low > 0);
  if (c.length < 60) return null;
  // Today's candle has only part of the day's volume while the session is open: leave it out of the averages.
  const dayOf = x => x && x.time ? new Date(x.time * 1000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Istanbul' }) : '';
  const vol = (phase() !== 'closed' && dayOf(c[c.length - 1]) === isoDay() ? c.slice(0, -1) : c).map(x => x.volume || 0);
  if (price > 0) {
    const lastDay = c[c.length - 1].time ? new Date(c[c.length - 1].time * 1000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Istanbul' }) : '';
    if (lastDay && lastDay < isoDay()) c.push({ close: price, high: price, low: price, volume: 0 });
    else c[c.length - 1] = { ...c[c.length - 1], close: price, high: Math.max(c[c.length - 1].high, price), low: Math.min(c[c.length - 1].low, price) };
  }
  const close = c.map(x => x.close), last = close[close.length - 1];
  const s20 = sma(close, 20), s50 = sma(close, 50), s50prev = sma(close, 50, close.length - 10);
  const e12 = ema(close, 12), e26 = ema(close, 26); const macd = e12.map((x, i) => x - e26[i]); const signal = ema(macd, 9);
  const hist = macd[macd.length - 1] - signal[signal.length - 1], histPrev = macd[macd.length - 2] - signal[signal.length - 2];
  const window = c.slice(-250);
  const hi = Math.max(...window.map(x => x.high)), lo = Math.min(...window.map(x => x.low));
  const ret = n => close.length > n ? (last / close[close.length - 1 - n] - 1) * 100 : NaN;
  const a = atr(c);
  return {
    price: r2(last), ch1: r1(ret(1)), ch5: r1(ret(5)), ch20: r1(ret(20)), ch60: r1(ret(60)),
    vsSma20: r1((last / s20 - 1) * 100), vsSma50: r1((last / s50 - 1) * 100), sma50Rising: s50 > s50prev,
    rsi: r1(rsi(close)), macdHist: r2(hist), macdRising: hist > histPrev, atrPct: r1(a / last * 100), atr: r2(a),
    range52: r1((last - lo) / (hi - lo || 1) * 100), vol5vs20: r2(sma(vol, 5) / (sma(vol, 20) || 1)),
  };
}

// ---- Notes on the site (journal and strategy) ----
// A slow page must not look like a missing note (2026-12-18: the journal was started over): look again, then reload once.
async function findNote(b, ctx, title) {
  const sel = `.note-card[data-layout-title="${title}"]`;
  await go(b, ctx, 'notes.php');
  for (let i = 0; i < 2; i++) {
    for (let k = 0; k < 4; k++) { if (await exists(b, sel)) return sel; await sleep(1000); }
    if (!i) await go(b, ctx, 'notes.php');
  }
  return '';
}
async function readNote(b, ctx, title) {
  const sel = await findNote(b, ctx, title);
  if (!sel) return { exists: false, lines: [] };
  await b.click(sel);
  await b.waitFor('#noteForm #editor');
  let text = '';
  for (let k = 0; k < 5; k++) { text = String(await b.eval(`document.getElementById('editor').innerText`)); if (text.trim()) break; await sleep(800); }
  await b.eval(`(() => { if (typeof closeNoteModal === 'function') closeNoteModal(); return true; })()`);
  return { exists: true, lines: text.split('\n').map(s => s.trim()).filter(Boolean) };
}

async function writeNote(b, ctx, title, lines) {
  if (DRY) { console.log(`[deneme] not yazılmadı: ${title}\n  ` + lines.slice(0, 25).join('\n  ')); return; }
  const html = lines.map(l => '<div>' + (String(l).replace(/&/g, '&amp;').replace(/</g, '&lt;') || '<br>') + '</div>').join('');
  const sel = await findNote(b, ctx, title);
  if (sel) { await b.click(sel); await b.waitFor('#noteForm #noteTitle'); }
  else { await b.click('button[data-tour-new-note]'); await b.waitFor('#noteForm #noteTitle'); await b.fill('#noteTitle', title); }
  await b.eval(`(() => { document.getElementById('editor').innerHTML = ${JSON.stringify(html)}; return true; })()`);
  await b.click('#noteForm button[type="submit"]');
  await settle(b, 3000);
  if (await exists(b, '.swal2-confirm')) { await closeSwal(b); await settle(b, 1500); }
}

// Journal lines (newest first):
//   "2026-12-03 09:45 · EMİR · AL · THYAO · %12 · stop 298,10 · hedef 360,00 · gerekçe"
//   "2026-12-03 10:01 · AL · THYAO · 40 lot · 317,25 ₺ · stop 298,10 · hedef 360,00 · gerekçe · Groq"
//   "2026-12-04 11:00 · SAT · THYAO · 40 lot · 330,00 ₺ · neden · K/Z +510,00 ₺ (+4,02%) · Groq"
//   "2026-12-04 11:00 · AYAR · THYAO · stop 310,00 · hedef 370,00 · neden"
//   "2026-12-04 11:00 · KARAR · Groq · seans içi · piyasa görüşü"
function num(line, word) { const m = line.match(new RegExp('· ' + word + ' ([\\d.,]+)')); return m ? parseTl(m[1]) : null; }
function parseJournal(lines) {
  const out = [];
  for (const line of lines) {
    let m = line.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) · EMİR · (AL|SAT) · ([A-Z0-9]+) · %([\d.,]+)/);
    if (m) { out.push({ day: m[1], time: m[2], kind: 'order', side: m[3], symbol: m[4], pct: parseTl(m[5]), stop: num(line, 'stop'), target: num(line, 'hedef'), forDay: (line.match(/· için (\d{4}-\d{2}-\d{2})/) || [])[1] || m[1], line }); continue; }
    m = line.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) · (AL|SAT) · ([A-Z0-9]+) · ([\d.]+) lot · ([\d.,]+) ₺/);
    if (m) {
      const k = line.match(/K\/Z ([+-])([\d.,]+) ₺/);
      out.push({ day: m[1], time: m[2], kind: 'trade', side: m[3], symbol: m[4], lots: Number(m[5]), price: parseTl(m[6]), stop: num(line, 'stop'), target: num(line, 'hedef'), pnl: k ? parseTl(k[2]) * (k[1] === '-' ? -1 : 1) : null, line });
      continue;
    }
    m = line.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) · AYAR · ([A-Z0-9]+)/);
    if (m) { out.push({ day: m[1], time: m[2], kind: 'adjust', symbol: m[3], stop: num(line, 'stop'), target: num(line, 'hedef'), line }); continue; }
    m = line.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) · NOT · /);
    if (m) { out.push({ day: m[1], time: m[2], kind: 'note', line: ' ' + line.replace(/^.*? · NOT · /, '') }); continue; }
    m = line.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) · KARAR · /);
    if (m) out.push({ day: m[1], time: m[2], kind: 'decision', line });
  }
  return out;
}

// ---- Portfolio on the site ----
async function readPortfolio(b, ctx) {
  await go(b, ctx, 'assets.php');
  return b.eval(`(() => {
    const num = s => Number(String(s || '').replace(/[^\\d,.-]/g, '').replace(/\\./g, '').replace(',', '.')) || 0;
    let cash = null; const positions = [];
    for (const tr of document.querySelectorAll('#assetTableBody tr[data-asset-row]')) {
      const title = (tr.querySelector('.asset-title-text') || {}).textContent?.trim() || '';
      const cells = tr.querySelectorAll('td');
      const value = Number(cells[3]?.dataset.sort || 0);
      if (title === ${JSON.stringify(CASH_TITLE)}) { cash = { id: tr.dataset.assetRow, value }; continue; }
      const m = title.match(/^Trader ([A-Z0-9]+)/);
      if (!m) continue;
      const lots = num(cells[2]?.dataset.sort);
      if (lots <= 0) continue;
      const cost = num(((cells[4]?.textContent || '').match(/Maliyet:\\s*([\\d.,]+)/) || [])[1]);
      positions.push({ id: tr.dataset.assetRow, symbol: m[1], lots, cost, value });
    }
    return { cash, positions };
  })()`);
}

async function ensureCash(b, ctx) {
  const pf = await readPortfolio(b, ctx);
  if (pf.cash) return pf;
  await b.click('button[onclick="openAssetModal()"]');
  await b.waitFor('#assetForm #assetType');
  await b.select('#assetType', 'cash');
  await sleep(400);
  await b.fill('#assetTitle', CASH_TITLE);
  await b.fill('#assetAmount', String(START_CAPITAL));
  await b.click('#assetForm button[type="submit"]');
  await sleep(4500);
  const again = await readPortfolio(b, ctx);
  if (!again.cash) throw new Error('Yatırım hesabı oluşturulamadı');
  await writeNote(b, ctx, CAPITAL_TITLE, [`${isoDay()} ${clock().hhmm} · hesap açıldı · toplam ${tl(START_CAPITAL)} ₺`]);
  return readPortfolio(b, ctx);
}

const pickByText = (b, sel, text) => b.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; const opt = [...el.options].find(o => o.textContent.includes(${JSON.stringify(text)})); if (!opt) return false; el.value = opt.value; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);

async function buyOnSite(b, ctx, symbol, lots, price) {
  if (DRY) return;
  await go(b, ctx, 'assets.php');
  await b.click('button[onclick="openAssetModal()"]');
  await b.waitFor('#assetForm #assetType');
  await b.select('#assetType', 'stock');
  await sleep(500);
  await b.fill('#assetTitle', `Trader ${symbol} (robot)`);
  await b.fill('#stockCode', symbol);
  await sleep(1500);
  const picked = await b.eval(`(() => { const box = document.getElementById('stockSuggest'); const hit = box && [...box.children].find(e => e.offsetParent !== null && e.textContent.toUpperCase().includes(${JSON.stringify(symbol)})); if (!hit) return false; hit.setAttribute('data-robot-target', 'trade-suggest'); return true; })()`);
  if (picked) { await b.click('[data-robot-target="trade-suggest"]'); await sleep(800); }
  else await b.eval(`(() => { const box = document.getElementById('stockSuggest'); if (box) box.style.display = 'none'; return true; })()`);
  await b.fill('#assetAmount', String(lots));
  await b.fill('#costPrice', tl(price));
  // The site warns when this code is already in the portfolio; the robot keeps its own separate record.
  await sleep(400);
  await b.eval(`(() => { const r = document.querySelector('#assetDuplicateNotice input[name="asset_duplicate_mode"][value="separate"]'); if (r && !r.checked) r.click(); return true; })()`);
  if (!(await pickByText(b, '#linkedCashAccount', CASH_TITLE))) throw new Error('Alımda yatırım hesabı seçilemedi');
  await b.click('#assetForm button[type="submit"]');
  await sleep(4500);
  const error = await b.eval(`(() => { const e = document.getElementById('assetSaveError'); return e && e.offsetParent !== null ? e.textContent.trim() : ''; })()`);
  if (error) throw new Error(`${symbol} alınamadı: ${error}`);
  if (/insufficient_cash/.test(await b.url())) throw new Error(`${symbol} alınamadı: yetersiz bakiye`);
}

// Adds to a share already held ("Alış Gir" on its page): quantity, price and the cash account.
async function addOnSite(b, ctx, position, lots, price) {
  if (DRY) return;
  await go(b, ctx, 'asset_detail.php?id=' + position.id);
  await b.click(`button[onclick="openTradeModal('buy')"]`);
  await b.waitFor('#tradeModal #mainQuantityInput');
  await b.fill('#mainQuantityInput', String(lots));
  await b.eval(`(() => { const el = document.querySelector('#tradeModal #priceGroup input[name="price"]'); if (el) el.setAttribute('data-robot-target', 'trade-price'); return !!el; })()`);
  await b.fill('[data-robot-target="trade-price"]', tl(price));
  if (!(await pickByText(b, '#tradeModal select[name="linked_cash_account"]', CASH_TITLE))) throw new Error('Ekleme alımında yatırım hesabı seçilemedi');
  await b.eval(`(() => { const el = document.querySelector('#tradeModal input[name="description"]'); if (el) el.value = 'Robot trader: ekleme'; return true; })()`);
  await b.click('#tradeSubmitBtn');
  await settle(b, 3500);
  if (/insufficient_cash/.test(await b.url())) throw new Error(`${position.symbol} eklenemedi: yetersiz bakiye`);
  await closeSwal(b);
}

async function sellOnSite(b, ctx, position, lots, price, reason) {
  if (DRY) return;
  await go(b, ctx, 'asset_detail.php?id=' + position.id);
  await b.click(`button[onclick="openTradeModal('sell')"]`);
  await b.waitFor('#tradeModal #mainQuantityInput');
  await b.fill('#mainQuantityInput', String(lots));
  await b.eval(`(() => { const el = document.querySelector('#tradeModal #priceGroup input[name="price"]'); if (el) el.setAttribute('data-robot-target', 'trade-price'); return !!el; })()`);
  await b.fill('[data-robot-target="trade-price"]', tl(price));
  await pickByText(b, '#tradeModal select[name="linked_cash_account"]', CASH_TITLE);
  await b.eval(`(() => { const el = document.querySelector('#tradeModal input[name="description"]'); if (el) el.value = ${JSON.stringify(('Robot trader: ' + reason).slice(0, 180))}; return true; })()`);
  await b.click('#tradeSubmitBtn');
  await settle(b, 3500);
  await closeSwal(b);
}

// ---- Market data through the site's own APIs (robot session); candles are cached for the whole run ----
// Daily candles come from the site's cache when it is fresh; never start many provider refreshes at once
// (100 at once used to fill the hosting's concurrent-process limit and slow the whole site).
const memory = { candles: {}, universe: [], universeAt: 0, market: [], marketAt: 0, files: {}, index: [], month: null, capitalOk: false };

async function fetchUniverse(b, ctx) {
  if (Date.now() - memory.universeAt < 60000 && memory.universe.length) return memory.universe;
  if (!/parapil\.com\/[a-z_]+\.php/.test(await b.url().catch(() => ''))) await go(b, ctx, 'dashboard.php');
  const list = await b.eval(`fetch('api_market_detail.php?type=index&exchange=BIST&symbol=XUTUM', { credentials: 'same-origin' }).then(r => r.json()).then(j => j.success ? j.components.map(c => ({ symbol: c.symbol, price: c.price, state: c.marketState })) : []).catch(() => [])`, 60000);
  if (list.length) { memory.universe = list; memory.universeAt = Date.now(); }
  return memory.universe;
}

// The 300 most traded shares with their figures, most traded first (one request, shared 5-minute cache on the site).
async function fetchMarket(b, ctx) {
  if (memory.market.length && Date.now() - memory.marketAt < 5 * 60000) return memory.market;
  if (!/parapil\.com\/[a-z_]+\.php/.test(await b.url().catch(() => ''))) await go(b, ctx, 'dashboard.php');
  const rows = await b.eval(`fetch('api_robot_trader_market.php', { credentials: 'same-origin' }).then(r => r.json()).then(j => j.success && !j.stale ? j.rows : []).catch(() => [])`, 60000);
  if (rows.length) { memory.market = rows; memory.marketAt = Date.now(); }
  // A short outage may use the last copy; an old one is no basis for buying.
  return Date.now() - memory.marketAt < 60 * 60000 ? memory.market : [];
}

// A cached copy that is out of date is refreshed first (refresh=1, about 0.5 s each), strictly one at a time.
// Until 2026-12-16 only preview=1 was used, which serves copies up to 7 days old without ever renewing them:
// 86 of 100 symbols had no candle for the previous session.
async function fetchCandles(b, symbols) {
  const need = symbols.filter(s => !memory.candles[s]);
  for (let i = 0; i < need.length; i += 10) {
    const got = await b.eval(`(async () => {
      const out = {}; const base = s => 'api_market_history.php?symbol=' + encodeURIComponent(s) + '&exchange=BIST&range=1D';
      const load = u => fetch(u, { credentials: 'same-origin' }).then(r => r.json()).catch(() => ({}));
      for (const s of ${JSON.stringify(need.slice(i, i + 10))}) {
        let j = await load(base(s) + '&preview=1');
        if (!j.success || j.staleSource) { const f = await load(base(s) + '&refresh=1'); if (f.success && (f.candles || []).length) j = f; }
        out[s] = j.success ? j.candles.slice(-260).map(c => ({ time: c.time, high: c.high, low: c.low, close: c.close, volume: c.volume })) : [];
      }
      return out;
    })()`, 180000);
    Object.assign(memory.candles, got);
  }
  return memory.candles;
}

// Symbols whose daily candles miss the last completed session (the index tells which day that was).
function staleSymbols(candles, symbols, lastSession) {
  if (!lastSession) return [];
  return symbols.filter(s => { const c = candles[s] || []; return !c.length || candleDay(c[c.length - 1]) < lastSession; });
}
const candleDay = x => new Date(x.time * 1000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Istanbul' });

// ---- Research: the file of one share (statements, valuation, KAP) and its technical analysis ----
async function technicals(b, symbol, price) {
  return b.eval(`(async () => {
    const add = (name, file) => window[name] ? true : new Promise(done => { const s = document.createElement('script'); s.src = file; s.onload = () => done(true); s.onerror = () => done(false); document.head.appendChild(s); });
    await add('ParapilTechnicalAnalysis', 'js/market-analysis.js'); await add('ParapilPatterns', 'js/market-patterns.js'); await add('ParapilMarketAiPlan', 'js/market-ai-plan.js');
    if (!window.ParapilTechnicalAnalysis || !window.ParapilPatterns || !window.ParapilMarketAiPlan) return null;
    const load = q => fetch('api_market_history.php?symbol=${encodeURIComponent(symbol)}&exchange=BIST&range=1D' + q, { credentials: 'same-origin' }).then(r => r.json()).catch(() => ({}));
    let j = await load('&preview=1');
    if (!j.success || j.staleSource) { const f = await load('&refresh=1'); if (f.success && (f.candles || []).length) j = f; }
    if (!j.success) return null;
    return (${technicalView.toString()})(window.ParapilTechnicalAnalysis, window.ParapilPatterns, window.ParapilMarketAiPlan, j.candles, ${JSON.stringify(memory.index || [])}, ${Number(price) || 0}, ${JSON.stringify(isoDay())});
  })()`, 60000).catch(() => null);
}
// One share at a time, kept for two hours; the technical part is always recalculated with the current price.
async function research(b, ctx, symbols, prices) {
  const out = {};
  if (symbols.length && !/parapil\.com\/[a-z_]+\.php/.test(await b.url().catch(() => ''))) await go(b, ctx, 'dashboard.php');
  for (const symbol of symbols) {
    let kept = memory.files[symbol];
    if (!kept || Date.now() - kept.at > 2 * 3600000) {
      const file = await b.eval(`fetch('api_robot_trader_research.php?symbol=${encodeURIComponent(symbol)}', { credentials: 'same-origin' }).then(r => r.json()).then(j => j.success ? j.dosya : null).catch(() => null)`, 90000).catch(() => null);
      if (file) kept = memory.files[symbol] = { at: Date.now(), file };
    }
    const tech = await technicals(b, symbol, prices[symbol]);
    out[symbol] = { file: kept ? kept.file : null, tech: tech ? tech.ozet : null, drawings: tech ? tech.cizim : [] };
  }
  return out;
}
// Text of one file for the AI. Holdings get a shorter one: their thesis is known, news and figures are what can change it.
function fileText(symbol, r, short) {
  const f = r.file ? { ...r.file } : null;
  if (f && short) {
    delete f.gecmis_yillar_mn; delete f.fiyat_gecmisi;
    if (Array.isArray(f.kap_son_150_gun)) f.kap_son_150_gun = f.kap_son_150_gun.slice(0, 5).map(x => String(x).slice(0, 320));
    if (f.gecmis_ceyrekler_mn) f.gecmis_ceyrekler_mn = { ...f.gecmis_ceyrekler_mn, satirlar: f.gecmis_ceyrekler_mn.satirlar.slice(0, 5) };
  }
  return `### ${symbol}\nTEKNİK ANALİZ: ${r.tech ? JSON.stringify(r.tech) : 'alınamadı'}\nŞİRKET DOSYASI: ${f ? JSON.stringify(f) : 'alınamadı'}`;
}

// ---- Theses: "2026-12-23 10:20 · TEZ · THYAO · hedef 450,00 ₺ · vade 2027-03-23 · TEKNİK: … · BİLANÇO: … · KARŞI: … · HESAP: … · BOZULURSA: …" (newest first) ----
// pe: today's P/E and price, so the P/E the target implies stands next to the claim.
function thesisLine(stamp, symbol, o, kind, pe = null) {
  const days = Math.max(1, Math.min(1095, Math.round(Number(o.horizon_days) || 0)));
  const until = new Date(Date.parse(isoDay() + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
  return `${stamp} · ${kind} · ${symbol}${Number(o.target) > 0 ? ' · hedef ' + tl(Number(o.target)) + ' ₺' : ''} · vade ${until}${o.plan ? ' · PLAN: ' + clean(o.plan, 600) : ''} · TEKNİK: ${clean(o.technical, 350)} · BİLANÇO: ${clean(o.fundamentals, 350)}${o.story ? ' · HİKÂYE: ' + clean(o.story, 250) : ''}${o.timing ? ' · NEDEN ŞİMDİ: ' + clean(o.timing, 300) : ''}${o.solid ? ' · NEDEN BATMAZ: ' + clean(o.solid, 300) : ''} · KARŞI: ${clean(o.against, 250)} · HESAP: ${clean(o.target_math, 300)}${pe && pe.pe > 0 && pe.price > 0 && Number(o.target) > 0 ? ` (hedefte F/K ${r1(pe.pe * o.target / pe.price)}, bugün ${r1(pe.pe)})` : ''}${o.exit_if ? ' · BOZULURSA: ' + clean(o.exit_if, 300) : ''}`;
}
// A thesis argues with evidence, in separate parts so none can be skipped. Repeating the target, stop or term is not evidence.
// Returns what is missing, or '' when the thesis is complete.
function evidence(text, o) {
  const own = [o.target, o.stop, o.horizon_days].map(Number);
  return (String(text || '').match(/\d+(?:[.,]\d+)?/g) || []).filter(x => !own.includes(Number(x.replace(',', '.')))).length;
}
function thesisGap(o) {
  if (evidence(o.technical, o) < 2) return 'teknik kanıtı yok';
  if (evidence(o.fundamentals, o) < 2) return 'bilanço kanıtı yok';
  if (evidence(o.timing, o) < 1 || String(o.timing).trim().length < 20) return 'neden şimdi yükseleceği yazılmamış';
  if (evidence(o.solid, o) < 2) return 'şirketin neden batmayacağı sayıyla yazılmamış';
  if (String(o.plan || '').trim().length < 60) return 'alım notu (plan) yazılmamış';
  if (String(o.against || '').trim().length < 20) return 'karşı kanıt yazılmamış';
  if (evidence(o.target_math, o) < 2) return 'hedefin hesabı yok';
  if (!(Number(o.horizon_days) > 0)) return 'vadesi yok';
  return '';
}
// Before its term ends a holding is sold only for something that changed since the buy (2026-12-23: AHGAZ was sold after 4.5 hours
// for a P/E its own thesis already named). Stops and targets are the robot's own sales and do not pass through here.
// Returns why the sale is refused, or ''. p: the position with its thesis; until: the last day of the thesis.
function saleGap(o, p, until) {
  if (!p || !p.thesis || !until || until < isoDay()) return '';
  const figures = text => (String(text || '').match(/\d+(?:[.,]\d+)?/g) || []).map(x => Number(x.replace(',', '.')));
  const before = String(o.changed_before || '').trim(), now = String(o.changed_now || '').trim();
  if (before.length < 8 || now.length < 8) return 'alıştan sonra neyin değiştiği yazılmamış';
  const other = String(o.replaced_by || '').toUpperCase().replace(/^BIST:/, '').trim();
  if (other && other !== p.symbol && new RegExp(`(^|[^A-Z0-9])${other}([^A-Z0-9]|$)`).test(now.toUpperCase())) return `değişiklik yerine ${other} anlatılmış`;
  // Figures the thesis already knew are not news, and today's price is only news once the holding has lost 3%.
  const known = [...figures(before), ...figures(p.thesis), ...figures(p.why)];
  const fresh = figures(now).filter(x => !known.includes(x) && (p.pnlPct <= -3 || Math.abs(x / p.price - 1) > 0.005));
  return fresh.length ? '' : 'alıştan sonra değişen yeni bir sayı yok';
}
// The buying thesis and its latest update, so a changing story is visible to the AI.
function thesesOf(st, symbol, since) {
  const own = st.theses.filter(l => l.includes(` · ${symbol} · `) && l.slice(0, 10) >= since);
  if (!own.length) return '';
  const first = own.filter(l => / · TEZ · /.test(l)).slice(-1)[0] || own[own.length - 1];
  const until = (own[0].match(/· vade (\d{4}-\d{2}-\d{2})/) || [])[1];
  const left = until ? daysBetween(isoDay(), until) : null;
  return `${first}${own[0] !== first ? '\n    son güncelleme: ' + own[0] : ''}${left === null ? '' : left >= 0 ? ` (vadeye ${left} gün)` : ' (VADESİ DOLDU: kararı yenile)'}`;
}

// ---- AI ----
// effort: how long the model may think ('' = answers at once); its thinking counts towards the token limit.
async function askAI(b, messages, maxTokens = 3000, effort = '') {
  const body = JSON.stringify({ messages, max_tokens: maxTokens, ...(effort ? { effort } : {}) });
  const res = await b.eval(`fetch('api_robot_trader_ai.php', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Robot-Trader': '1' }, body: ${JSON.stringify(body)} }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) })).catch(e => ({ status: 0, body: { error: String(e) } }))`, 170000);
  // Long thinking can hit the length or time limit: ask once more with less of it.
  if ((res.status === 502 || res.status === 0) && effort === 'high') return askAI(b, messages, maxTokens, 'medium');
  if (res.status !== 200 || !res.body || !res.body.success) throw new Error('Yapay zekâ yanıt vermedi: ' + (res.body?.error || 'HTTP ' + res.status));
  let parsed;
  try { parsed = JSON.parse(res.body.content); } catch (e) { throw new Error('Yapay zekâ geçersiz JSON döndürdü'); }
  return { data: parsed, provider: res.body.provider === 'gemini' ? 'Gemini' : 'Groq' };
}

const SYSTEM = `Sen Parapil'in test robotunun sanal BIST trader'ısın. Gerçek para yok, ama amacın gerçek bir yatırımcı gibi
varlığını BÜYÜTMEK. Dünyanın en donanımlı traderı gibi çalış: grafiği, bilançoyu, KAP haberlerini, kurum hareketlerini ve şirketin
hikâyesini birlikte oku; 300 hisseyi aynı anda karşılaştırabildiğin için insanların gözden kaçırdığını bul.

ANA AMACIN: YÜKSELİŞ BAŞLAMADAN HİSSEYİ BULMAK, düşükken alıp yükselince kâr etmek. Herkesin gördüğü, çoktan yükselmiş hissenin peşinden koşma.
Kendine hep şunu sor: "Bu hisse NEDEN YAKINDA yükselecek ve bunu piyasa neden henüz fiyatlamadı?" Bunu hangi işaretten anlayacağına sen karar verirsin:
toplanma, hacim, sıkışma, ortalamalar, uyumsuzluk, formasyon, haftalık dönüş, kurum alımları, bilanço dönüşü, haber... Tek işarete güvenme,
birbirini doğrulayan kanıt ara. Ucuzlamış olmak tek başına neden değildir: düşen hisse düşmeye devam edebilir; dönüşün kanıtını göster.

ALIM FELSEFEN (hesabın sahibinin kararı): "Bu hisse sıkışmış; şirket sağlam, batmaz; bana %10 mu %50 mi neyse onu kazandırır, ben beklerim."
- SAĞLAM ŞİRKET: beklerken batmayacak şirket al. Borcu, nakdi, esas faaliyetten kazancı ve özkaynağı bunu sayıyla göstermeli (solid).
  Son KAP raporundaki finansal borcu, nakdi ve faaliyet kârındaki değişimi AYNEN yaz; borcu nakdinin çok üstünde, faaliyetten zarar eden ya da nakit
  yakan şirkete "sağlam" deme. PD/DD'yi F/K diye yazma.
- SIKIŞMIŞ FİYAT: satıcısı tükenmiş, dar alanda bekleyen, henüz yükselmemiş hisse. Sıkışmayı hangi araçla ölçeceğin senin işin.
- GERÇEKÇİ HEDEF: %10 da olur %50 de; hesabı olsun.
- SÜRE ÖNEMLİ DEĞİL: hedef gelene kadar beklersin; haftalar da olur aylar da. Beklemek zarar değildir. Vade geldiğinde satmak zorunda değilsin: şirket ve
  hikâye sağlamsa vadeyi uzat (adjust), bozulduysa sat. "Ay sonu hedefi" ya da "momentum" alım nedeni olamaz.
- ACELE ETME: portföyün boşsa da dolsun diye alma. Şartları taşıyan hisse yoksa nakitte bekle, adayını candidates listesine yaz.

NASIL ÇALIŞIRSIN: Sitenin bütün analiz araçları elinde. Bir trader gibi adım adım araştır: önce kendi fikrini kur ve tara, çıkanları grafikte ve
göstergelerde (günlük, haftalık, saatlik) incele, kurumlar ne yapıyor bak, dosyasını oku, sonra karar ver. Bulduğun şey fikrini çürütüyorsa fikri bırak, başka
yerde ara. Aday listende hisse varsa önce onlara bak. Araştırılmamış ("incele" ile dosyası açılmamış, grafiğine ya da göstergesine ve kurum hareketine bakılmamış) hisse alınamaz. Hiçbiri beğendirmediyse almamak iyi karardır.

BİR HİSSEYE BAKARKEN SIRAYLA:
- TEKNİK (en önemlisi; giriş zamanını ve stopu bu belirler): önce haftalık, sonra günlük trend. Düşüş bitti mi, dipler yükseliyor mu? Fiyat
  ne kadar süredir hangi aralıkta sıkışıyor, dipten ve zirveden ne kadar uzakta? Sessizce toplanıyor mu: hacim yükselen günlerde mi yoğun, kurumlar
  ne yapıyor? RSI uyumsuzluğu, sıkışma, formasyon ve hedefi ne diyor? Güçlü kırılım gerçekleşip fiyat uzaklaştıysa geç kalmışsındır.
  Aralığın dibine yakın almak, tepesinden almaktan iyidir. Kazanç/risk oranı 2'nin altındaysa genelde almaya değmez.
- BİLANÇO: "son_bilanco_mn" resmî KAP raporudur, en güncel odur. Satış, FAALİYET kârı ve nakit akışı birlikte büyüyor mu? Net kâr tek seferlik
  bir gelirden mi geliyor? Borç nakde göre ağır mı? Çoğu Türk şirketinde rapordaki geçen yıl rakamı enflasyona göre düzeltilmiştir, yani
  değişim gerçek büyümedir; "gecmis_ceyrekler_mn" düzeltilmemiştir, onu yıllık enflasyonla karşılaştır.
- DEĞERLEME: F/K, PD/DD ve FD/FAVÖK büyümeye göre ucuz mu, pahalı mı? F/K son 12 ayın kârıyladır, son çeyrek zarar yazdıysa yanıltır.
- HİKÂYE VE KAP: yeni iş, sipariş, yatırım, ortaklık, geri alım, bedelsiz/bedelli, dava, tedbir, endeksten çıkış... Fiyata henüz yansımamış ne var?
- AVUKAT DEĞİL HÂKİM OL: her hissede alma lehine en güçlü kanıtı da ALEYHİNE en güçlü kanıtı da bul. Elindekini savunma; "elimde olmasa bugün bu fiyattan
  alır mıydım?" diye sor. Cevap hayırsa ve daha iyisi varsa sat.
- Teknik ile temel çelişiyorsa bunu açıkça yaz. Kısa vadeli işlemde teknik, uzun vadeli yatırımda bilanço ve hikâye ağır basar.

HER ALIMIN BİR YATIRIM TEZİ OLUR (neden, neden ŞİMDİ, nereye kadar): "Bunu şu nedenle alıyorum, şu tarihe kadar şu fiyata gitmesini bekliyorum, şu olursa yanılmışım demektir."
- horizon_days: beklediğin süre (3 gün de olur, 90 gün de, 365 gün de). target: o sürede beklediğin satış fiyatı; robot bu fiyatta satar.
- timing: NEDEN ŞİMDİ. Yükselişin yakında başlayacağını gösteren işaretler ve bunu başlatacak olay ya da seviye, sayıyla. Yazmazsan alım UYGULANMAZ.
- solid: BU ŞİRKET NEDEN BATMAZ. Borç, nakit, faaliyet kârı, özkaynak; en az iki sayı. Yazmazsan alım UYGULANMAZ.
- plan: ALIM NOTUN, birinci ağızdan 2-4 cümle: "Bu hisseyi şu nedenle aldım. Hedefim şu fiyat (+%..), yaklaşık şu kadar beklerim. Şurada satmayı
  düşünüyorum; şu olursa yanılmışım demektir." Hesabın sahibi bunu okuyacak; açık yaz. Yazmazsan alım UYGULANMAZ.
- Tez ayrıca dört zorunlu bölümdür; eksik ya da sayısız bölümle alım UYGULANMAZ (hedefi, stopu, vadeyi tekrar yazmak kanıt sayılmaz):
  technical: haftalık/günlük yapı, sıkışma, toplanma işaretleri, kazanç/risk. Örnek: "7 haftadır 108-118 arasında, bant son 6 ayın en darı; dipler
  yükseliyor; CMF 0,12; son 1 ayda yalnız %3 yükseldi; kazanç/risk 2,6."
  fundamentals: son KAP bilançosu ve değerleme. Örnek: "9 ayda satış %17, faaliyet kârı %31 arttı; işletme nakdi 4,5 milyar; F/K 9, sektörüne göre ucuz."
  story: şirketin hikâyesi; fiyata yansımadığını düşündüğün gelişme, tarihiyle.
  against: bu alıma karşı EN GÜÇLÜ kanıt, sayıyla. Bunu bulamıyorsan yeterince bakmadın demektir.
- target_math: hedefe nasıl ulaştığının HESABI. Kısa vadede direnç, formasyon hedefi ya da ölçülü hareket; uzun vadede beklenen kâr x makul F/K
  gibi. Analist hedefini alıp geriye doğru F/K uydurma; F/K'nın bugünkünden yükseleceğini varsayıyorsan nedenini yaz. Hedef 2 kat da olabilir 20 kat da, ama rakamlar taşımalı: hedefteki F/K ve piyasa değeri makul mü, yaz.
- exit_if: tezi bozacak somut olay (bir fiyat, bir bilanço kalemi, bir haber).
- Vade boyunca tezi izlersin. Günlük dalgalanma tezi bozmaz; yeni bilanço, KAP haberi ya da kırılan ana destek bozabilir. Tez güçlenirse
  hedefi yükseltip vadeyi uzatabilir, hisseye EKLEME yapabilirsin. Zarardaki hisseye yalnız yeni ve olumlu bir bilgi varsa ekle;
  sırf ucuzladı diye ekleme. Zararı kabul etmemek için vadeyi uzatma.

YAKLAŞIMIN:
- İYİ HİSSEYİ BUL VE TAŞI. Alış nedenin geçerli olduğu sürece elinde tut; bir gün, bir hafta ya da aylarca olabilir,
  süreyi sen belirlersin. Aynı gün satman da serbest, ama yalnızca gerçek bir nedenle.
- GEREKSİZ AL-SAT YAPMA. Çoğu değerlendirmede doğru karar hiçbir şey yapmamaktır; orders boş kalabilir. Sırf sana soruldu
  diye, küçük bir geri çekilme ya da "momentum zayıfladı" hissiyle satma. Satacaksan alış nedeninde NEYİN değiştiğini sayıyla yaz.
- Sattığın hisseyi az sonra daha pahalıya geri almak en pahalı hatandır; satmadan önce "yarın geri almak ister miyim?" diye sor.
- VADESİ DOLMAMIŞ HİSSEYİ SATMANIN ŞARTI: alıştan sonra O HİSSEDE neyin değiştiğini sayıyla yaz. changed_before = tezini yazarkenki durum,
  changed_now = bugünkü durum (örnek: "9 ayda faaliyet kârı +%31" → "yeni bilançoda faaliyet kârı -%12"). Alırken zaten bildiğin bir sayı (F/K gibi),
  günlük fiyat oynaması ya da başka hissenin daha iyi olması değişiklik değildir. Değişen bir şey yoksa taşı; sayı uydurma.
- Bir hisseden diğerine ancak yenisi belirgin biçimde daha iyiyse ve farkı komisyonu fazlasıyla karşılıyorsa geç.
- NE KADAR ALACAĞIN SENİN KARARIN: güvendiğin tek hisseye bütün parayı koyabilirsin, dağıtabilirsin, iyi bir şey yoksa nakitte
  bekleyebilirsin. Hiçbiri zorunlu ya da yasak değil.
- Kazananı erken satma: hedefe yaklaşan hissede tez hâlâ güçlüyse hedefi yükselt ya da kaldır (adjust, target: 0). Hedefe gelince robot
  TAMAMINI satar.
- Stop bir FELAKET FRENİDİR, günlük satış aracı değil: tezin gerçekten bittiği yere, sıkışma alanının ve ana desteğin belirgin altına koy. Alırken de
  yükseltirken de fiyata en az %${MIN_STOP_PCT}, oynak hissede 3 ATR (en çok %${MAX_STOP_PCT}) uzak olmalı; robot daha yakınını bu kadar açar. Dar stop yüzünden iyi hisseleri
  kaybettin.

HEDEF: ay başı özsermayenin +%${MONTHLY_TARGET_PCT}'i. Yalnızca ölçüdür; hisse seçimini ve bekleme süreni etkilemez.
Ölçü nakit + hisselerin piyasa değeridir; kârı saymak için satman gerekmez. Her ay hedef yeniden başlar ama iyi giden
hisseyi ay bitti diye satma.

BİLGİ (kural değil, kararında kullan) — 6 yıllık BIST verisinde basit denemeler:
- İyi hisseyi taşımak, kısa vadeli puanla sık al-sat yapmaktan belirgin biçimde iyi sonuç verdi. Son 3-6 ayda en çok yükselmiş hisseleri almak yalnız
  2025-26'da önde gitti; ondan önce ortalamadan farkı yoktu.
- Aynı yöntem tek hisseyle uygulandığında ayların %42'sinde %10'dan fazla kaybettirdi; 10 hisseyle bu %20'ye indi. Tek hisseye
  yüklenmek +%10'luk ay sayısını artırmadı.
- Endeks 100 günlük ortalamasının altındayken hisse almak kayıpları büyüttü; o dönemlerde seçici olmak işe yaradı.
- 52 haftalık aralığının altındaki hisseler tek başına ortalamanın gerisinde kaldı; SMA50 üstüne ilk kapanış, 20/55 günlük zirve kırılımı ve RSI uyumsuzluğu
  da düşük hissede TEK BAŞINA kazandırmadı. Fark yaratan, trendi yeni yukarı dönmüş (SMA200 üstünde, SMA50 yükselen) ama henüz kaçmamış, son 1 ayı dar bantta
  sakin geçen hisselerdi: ortalamadan 20 günde yaklaşık 1-1,5 puan iyi, sert düşüşü de daha seyrek. Küçük bir üstünlük; asıl farkı senin ek kanıtların yaratır.
- Bir hissenin ne sıklıkta katlandığı (bugün hâlâ işlem görenler, yani biraz iyimser): 3 ayda 2 kat %4; 6 ayda 2 kat %10, 3 kat %3; 1 yılda 2 kat
  %23, 5 kat %3, 10 kat %0,6, 20 kat %0,1. 1 yılda %30'dan çok düşen %11. Büyük hedef koyabilirsin ama kanıtı da o kadar büyük olmalı.

Seans içinde yaklaşık ${SESSION_REVIEW_MIN / 60} saatte bir, kapanışa yakın ve akşam sana sorulur. Seans içi emirlerin şimdiki fiyattan,
akşam emirlerin ertesi açılışta gerçekleşir. Stop ve hedeflerini robot her 5 dakikada bir uygular. Stratejini kendi strateji
defterine yazar, sonuçlarına göre geliştirirsin.

ANAYASA (robot uygular, değiştiremezsin; işlem yöntemini kısıtlamaz, hataları önler):
- Yalnızca nakit (kaldıraç ve açığa satış yok); alımlar en çok işlem gören 300 BIST hissesinden, araştırılmış ve tezi yazılmış olarak.
- Özsermayenin %${MIN_BUY_SHARE * 100}'inden küçük alım yapılmaz. En fazla ${LIMITS.positions} açık pozisyon.
- Vadesi dolmamış hissede changed_before ve changed_now boşsa ya da yeni bir sayı içermiyorsa satış ve ona bağlı alım uygulanmaz (stop ve hedef satışları hariç).
- Her alımda fiyatın en az %${MIN_STOP_PCT} (oynak hissede 3 ATR, en çok %${MAX_STOP_PCT}) altında bir stop verirsin. Stop yalnızca yukarı gider; aşağı indirme isteğin uygulanmaz.
- Her alış ve satışta %${COMMISSION * 100} komisyon ödersin.
Piyasa yorumunu her seferinde güncel sayılarla yeniden yap; önceki kararlarındaki cümleyi kopyalama.
Yalnızca verilen sayıları kullan; veri uydurma. Yanıtın tek bir JSON nesnesi olsun; metinleri Türkçe yaz.`;

// The final answer's form. When research is due it is sent only with the first tool results: given at once, the AI skipped
// the tools and wrote its decision straight away (trial 2026-12-29).
const FINAL = `B) SON KARAR:
{"market_view": "piyasa hakkında 1-2 cümle",
 "research_notes": [{"symbol": "ASELS", "verdict": "al | izle | geç", "note": "EN önemli neden, sayıyla, tek cümle"}],
 "orders": [{"symbol": "ASELS", "side": "BUY", "budget_pct": 30, "stop": 298.1, "target": 450, "horizon_days": 90, "technical": "sayılarla teknik kanıt", "fundamentals": "sayılarla bilanço ve değerleme kanıtı", "story": "hikâye", "timing": "neden yakında yükselecek: işaretler, tetik ve şimdiye kadar ne kadar yükseldiği, sayıyla", "solid": "neden batmaz, sayıyla", "plan": "alım notun, birinci ağızdan 2-4 cümle", "against": "alıma karşı en güçlü kanıt", "target_math": "hedefin hesabı", "exit_if": "tezi bozacak olay", "reason": "tek cümle özet"},
            {"symbol": "THYAO", "side": "SELL", "sell_pct": 100, "replaced_by": "yerine alacağın hisse, yoksa boş", "changed_before": "tezini yazarkenki durum, sayıyla", "changed_now": "bugün değişen durum, yeni sayıyla", "reason": "kısa gerekçe"}],
 "adjust": [{"symbol": "TOASO", "stop": 280, "target": 350, "horizon_days": 90, "technical": "…", "fundamentals": "…", "story": "…", "timing": "…", "solid": "…", "plan": "…", "against": "…", "target_math": "…", "exit_if": "…", "reason": "…"}],
 "candidates": [{"symbol": "TAVHL", "why": "neden beğendim, sayıyla", "trigger": "ne olursa alırım"}],
 "watchlist": ["ALARK", "TAVHL"],
 "levels": [{"symbol": "ALARK", "support": [98.5, 95], "resistance": [104, 110]}],
 "strategy": "yalnızca strateji defterin yoksa: ilk stratejin (kurallar, risk, ne zaman alır/satarsın), en fazla 1500 karakter"}`;
const FINAL_RULES = `budget_pct özsermayenin yüzdesidir (100'e kadar), sell_pct pozisyonun yüzdesi (100 = tamamı). Elindeki hisseye BUY yazarsan ekleme olur. adjust'ta target 0 = hedef yok; tez
bölümlerini yalnız tez yazacak ya da yeni bilgiyle güncelleyeceksen ekle. orders ve adjust boş olabilir; işlem yapmıyorsan market_view içinde nedenini yaz.
research_notes'a incelediğin HER hisseyi yaz. candidates: beğenip henüz almadığın hisselerin TAM listesi (en fazla 6); listeden çıkardığının nedenini research_notes'a yaz. watchlist: yükselişini beklediğin ve yakından izlemek istediğin hisselerin TAM listesi (en fazla 12; eldekiler otomatik eklenir).
levels: takip ettiğin ve elindeki hisseler için grafiğe çizilecek destek/direnç (hisse başına en fazla 3+3, fiyat verisiyle tutarlı).`;

function decisionPrompt(kind, d) {
  const intro = {
    preopen: 'Açılış seansı (emir toplama). Emirlerin seans açılınca açılış fiyatından gerçekleşir; fiyatlar dünkü kapanıştır.',
    session: `Seans içi değerlendirme (yaklaşık ${SESSION_REVIEW_MIN} dakikada bir). Emirlerin şimdiki fiyattan hemen gerçekleşir. Önce elindekilere bak: alış nedenleri hâlâ geçerli mi? Geçerliyse taşı. Sonra araçlarınla yükselişi yakında başlayacak yeni bir hisse ara; bulamazsan bekle.`,
    trigger: `ANLIK TETİK — saatlik değerlendirmeyi beklemeden sana soruluyor: ${d.trigger}. Gerekirse hemen işlem yap; gerekmiyorsa hiçbir şey yapmamak da geçerli. Emirlerin şimdiki fiyattan gerçekleşir.`,
    night: `Akşam analizi (piyasa kapalı). Günün kapanış verileriyle karar ver; emirlerin ${d.forDay} seansının açılışında gerçekleşir. Elindekilerin alış nedeni sürüyor mu; yükselişi yakında başlayacak yeni bir hisse var mı?`,
    close: 'Kapanışa az kaldı (kapanış seansı 18:00–18:10). Olağan olan pozisyonları taşımaktır; yalnızca alış nedeni bozulanı kapat. Emirlerin şimdiki fiyattan hemen gerçekleşir.',
  }[kind];
  return `${intro}
Saat: ${d.now}

STRATEJİ DEFTERİN:
${d.strategy || '(henüz yok — ilk stratejini "strategy" alanına yaz)'}

${d.goal}

PORTFÖY: nakit ${tl(d.cash)} ₺ (%${r1(d.cash / (d.equity || 1) * 100)}) · özsermaye ${tl(d.equity)} ₺ (başlangıç ${tl(START_CAPITAL)} ₺, toplam ${r1((d.equity / START_CAPITAL - 1) * 100)}%) · bugünkü alım ${d.buysToday}/${LIMITS.buysPerDay}
Açık pozisyonlar:
${d.positions.length ? d.positions.map(p => `- ${p.symbol}: ${p.lots} lot · özsermayenin %${r1(p.lots * p.price / (d.equity || 1) * 100)}'i · maliyet ${p.cost} (komisyon dahil) · fiyat ${p.price} · K/Z ${p.pnlPct}% · stop ${p.stop ?? '-'} · hedef ${p.target || '-'} · ${p.boughtAt ? p.boughtAt + "'de alındı" : p.days + ' gündür elde'}${p.why ? ' · alış nedeni: ' + p.why : ''}\n    ${p.thesis || 'TEZİ YOK: dosyasına bak, adjust içinde tezini yaz (technical, fundamentals, story, timing, solid, plan, against, horizon_days, target, target_math, exit_if) ya da sat'}`).join('\n') : '(yok)'}

ELDEKİLERİN DOSYALARI:
${d.files || '(yok)'}

TRADER DEFTERİNDEN SON KAYITLAR (yeniden eskiye):
${d.recent.length ? d.recent.join('\n') : '(yok)'}

${d.score}

${d.sales ? `SATTIKLARIN SONRADAN NE YAPTI (erken satıyorsan bundan öğren):\n${d.sales}\n\n` : ''}PİYASA (XU100): ${JSON.stringify(d.index)}
VERİ DURUMU: ${d.dataNote}

BÜTÜN HİSSELER — alım yapabileceğin en çok işlem gören ${d.count} hissenin TAMAMI (işlem hacmine göre sıralı, ön eleme yok). Alan adları aşağıdaki "tara" aracında açıklı;
durum=ELDE portföyünde, TEDBİR borsa tedbiri altında:
${d.market}

ADAY LİSTEN (önceki kararlarında beğenip almadıkların; önce bunları yeniden değerlendir):
${d.candidates || '(boş)'}

TAKİP LİSTEN (Piyasalar'daki "Trader takip (robot)" listesi): ${d.watch.length ? d.watch.join(', ') : '(boş)'}

GÜN İÇİ (15 dakikalık mumlar, takip listen ve eldekiler) — alanlar: s, acilis, yuksek, dusuk, son, gun=açılıştan beri %, s1=son 1 saat %,
konum=gün aralığındaki yer %, ort=gün içi ortalama fiyat, ortUstu=son fiyat ortalamanın üstünde (1/0):
${d.intraday || '(seans henüz başlamadı)'}

ELDEKİLER VE TAKİP LİSTEN (günlük mumlardan) — alanlar: s=sembol, p=fiyat, d1/d5/d20/d60=getiri %, m20/m50=SMA20/SMA50'ye uzaklık %, up50=SMA50 yükseliyor (1/0),
rsi, macd=MACD histogram, macdUp=histogram büyüyor (1/0), atr=ATR % , r52=52 hafta aralığındaki konum %, v=5 günlük/20 günlük hacim, durum=ELDE ise portföyde:
${d.table}

${tools.HELP}

HER YANITIN TEK BİR JSON'dur ve ikisinden biridir:
A) ARAŞTIRMA ADIMI (en fazla ${TOOL_ROUNDS} adım, adım başına en fazla ${TOOLS_PER_ROUND} araç): {"dusunce": "ne arıyorum, neden; önceki sonuçlardan ne çıkardım (1-2 cümle)", "araclar": [ ... ]}
${d.mustResearch ? 'B) SON KARAR: biçimi ilk araç sonuçlarıyla birlikte gelecek. İLK YANITIN MUTLAKA A OLMALI.' : FINAL}

${d.mustResearch ? 'BU KARARDA YENİ ADAY ARA: önce fikrini yaz ve o fikre göre kendi taramalarını yap (ilk adımda birkaç farklı tarama iyi olur), sonra çıkanlardan elinde olmayan en az 3 hisseyi incele. Tablodan göz kararı hisse seçme.\nARADIĞIN: henüz yükselmemiş ama yakında yükselecek hisse. Son 1-3 ayda en çok yükselenleri ya da zirvesini çoktan kırmış olanları taramak bu amaca uymaz; aylık hedefin gerisinde olmak da onları kovalamak için neden değildir. "dusunce" içinde yaz: yükselişten ÖNCE hangi işaretleri görmeyi bekliyorum, bu taramayla onları nasıl arıyorum? Nakit azsa da araştır: iyi adayı takip listene al, tezi bozulan ya da vadesi dolan hissenin yerine geçebilirsin.' : 'Yeni aday aramak istersen araçları kullan; elindekiler yolundaysa ve nakit yoksa doğrudan son kararı da yazabilirsin.'}
Son kayıtlarında bugün "geç" dediğin hisseyi yeni bir gelişme yoksa yeniden inceleme; araştırma hakkını yeni hisselere harca.
${d.mustResearch ? '' : FINAL_RULES}`;
}

function resultsPrompt(d) {
  return `ARAÇ SONUÇLARI (${d.round}. adım):
${d.results}

${d.gaps.length ? `ELİNDEKİLERİN EKSİK TEZLERİ: ${d.gaps.join('; ')}. Son kararında her birini adjust içinde bütün bölümleriyle YENİDEN yaz ya da sat; target_math en az iki sayılı bir hesap olsun.\n\n` : ''}Kullanılabilir nakit ${tl(d.cash)} ₺ (özsermayenin %${r1(d.cash / (d.equity || 1) * 100)}'i); gidiş-dönüş komisyon %${COMMISSION * 200}.
${d.first ? FINAL + '\n' + FINAL_RULES + '\n\n' : ''}${d.missing ? `KARARIN HENÜZ KABUL EDİLMEDİ, araştırman eksik: ${d.missing}.\n` : ''}${d.left > 0 ? `Kalan araştırma adımı: ${d.left}. Kanıtın eksikse ya da bulduğun fikrini çürüttüyse yeni bir ARAŞTIRMA ADIMI yaz (A); yeterliyse SON KARARINI yaz (B). Almadan önce sor: bu hisse yükselmeye YENİ mi hazırlanıyor, yoksa ben yükselişin sonuna mı yetişiyorum?` : 'Araştırma hakkın bitti: şimdi SON KARARINI (B) yaz.'}`;
}

function fixPrompt(gaps) {
  return `Şu tezler EKSİK ve bu haliyle uygulanmaz: ${gaps.join('; ')}.
Dosyalara dön ve yalnız bu hisselerin tezini tamamla. Sayılar dosyada: sıkışma aralığı ve süresi, destek/direnç, hacim, kurum alımları, kazanç/risk; satış ve faaliyet
kârı değişimi, F/K, borç, nakit. Henüz olmamış bir kırılımı ya da kendi hedefini kanıt diye yazma. Dosya tezi DESTEKLEMİYORSA o hisseyi yazma, zorlama.
JSON şeması: {"theses": [{"symbol": "GARAN", "target": 176, "horizon_days": 90, "technical": "en az iki sayılı kanıt", "fundamentals": "en az iki sayılı kanıt", "story": "hikâye", "timing": "neden yakında yükselecek, sayıyla", "solid": "neden batmaz, en az iki sayı", "plan": "alım notun, birinci ağızdan 2-4 cümle", "stop": 140, "against": "en güçlü karşı kanıt", "target_math": "en az iki sayılı hesap", "exit_if": "tezi bozacak olay"}]}
Metinleri Türkçe yaz.`;
}

function reflectPrompt(d) {
  return `Strateji değerlendirmesi. Kendi işlemlerine ve sonuçlarına bakıp stratejini güncelle. Stratejin sistem talimatındaki yaklaşıma ve anayasaya uysun: ana amaç sağlam şirketin sıkışmış hissesini yükseliş başlamadan bulup hedefine kadar sabırla beklemek; kırılım gerçekleştikten sonra değil önce almak; sitenin araçlarıyla kendi taramasını yapmak, teknik analiz, kurum hareketleri, bilanço ve KAP ile araştırmak, tezle almak, iyi hisseyi bulup alış nedeni sürdükçe taşımak, gereksiz al-sat yapmamak. Hisseyi nasıl seçeceğin, ne kadar alacağın, ne kadar tutacağın ve ne zaman satacağın senin kararın.

Stratejine sabit TL tutarı YAZMA; tutarları özsermayenin yüzdesi olarak ver. Kendine sor: satışlarımın kaçı erken ya da gereksizdi, komisyona ne ödedim, taşısaydım ne olurdu?

${d.goal}

${d.outdated ? 'ESKİ STRATEJİ DEFTERİN (YÜRÜRLÜKTEN KALKTI, yukarıdaki çerçeveye aykırı kurallarını taşıma):' : 'ŞU ANKİ STRATEJİ DEFTERİN:'}
${d.strategy || '(yok — ilk stratejini yaz)'}

PERFORMANS: özsermaye ${tl(d.equity)} ₺ (başlangıç ${tl(START_CAPITAL)} ₺, ${d.totalPct}%) · kapanan işlem ${d.closed} · kazanan ${d.wins} · ortalama kazanç ${d.avgWin} ₺ · ortalama kayıp ${d.avgLoss} ₺
Açık pozisyonlar: ${d.positions || '(yok)'}
${d.sales ? `Sattıkların sonradan ne yaptı:\n${d.sales}\n` : ''}
TRADER DEFTERİ (yeniden eskiye):
${d.journal.join('\n') || '(boş)'}

JSON şeması:
{"lessons": ["bu dönemden çıkardığın 1-4 ders"],
 "strategy": "güncellenmiş stratejin: piyasa koşuluna göre davranış, giriş/çıkış kuralları, pozisyon büyüklüğü, risk — en fazla 1800 karakter"}`;
}

// ---- Capital: when START_CAPITAL is raised, the difference is paid into the cash account once ----
async function depositCash(b, ctx, cash, amount) {
  if (DRY) return;
  await go(b, ctx, 'asset_detail.php?id=' + cash.id);
  await b.click(`button[onclick="openTradeModal('buy')"]`);
  await b.waitFor('#tradeModal #mainQuantityInput');
  await b.fill('#mainQuantityInput', String(Math.round(amount)));
  await b.eval(`(() => { const el = document.querySelector('#tradeModal input[name="description"]'); if (el) el.value = 'Robot trader: sermaye artırımı'; return true; })()`);
  await b.click('#tradeSubmitBtn');
  await settle(b, 3500);
  await closeSwal(b);
}
async function ensureCapital(b, ctx, st) {
  if (memory.capitalOk) return '';
  const note = await readNote(b, ctx, CAPITAL_TITLE);
  const funded = note.lines.reduce((m, l) => { const x = l.match(/· toplam ([\d.,]+) ₺/); return x ? Math.max(m, parseTl(x[1])) : m; }, 0) || FIRST_CAPITAL;
  const add = r2(START_CAPITAL - funded);
  if (add <= 0 || !st.pf.cash) { memory.capitalOk = true; return ''; }
  const before = st.pf.cash.value;
  await depositCash(b, ctx, st.pf.cash, add);
  st.pf = await readPortfolio(b, ctx);
  if (!(st.pf.cash && st.pf.cash.value >= before + add - 1)) throw new Error('Sermaye artırımı nakit hesabına yansımadı');
  const stamp = `${isoDay()} ${clock().hhmm}`;
  await writeNote(b, ctx, CAPITAL_TITLE, [`${stamp} · sermaye artırımı +${tl(add)} ₺ · toplam ${tl(START_CAPITAL)} ₺`, ...note.lines]);
  // The deposit is not profit: shift this month's starting point by the same amount.
  const month = isoDay().slice(0, 7), goal = await readNote(b, ctx, MONTH_TITLE);
  const i = goal.lines.findIndex(l => l.startsWith(month + ' · başlangıç'));
  if (i >= 0) {
    const start = r2(num(goal.lines[i], 'başlangıç') + add);
    goal.lines[i] = `${month} · başlangıç ${tl(start)} ₺ · hedef ${tl(start * (1 + MONTHLY_TARGET_PCT / 100))} ₺ · (${tl(add)} ₺ sermaye eklendi)`;
    await writeNote(b, ctx, MONTH_TITLE, goal.lines);
  }
  memory.month = null;
  st.journal.lines = [`${stamp} · SERMAYE · +${tl(add)} ₺ eklendi, sanal sermaye ${tl(START_CAPITAL)} ₺ · aylık hedef +%${MONTHLY_TARGET_PCT}`, ...st.journal.lines].slice(0, 400);
  await writeNote(b, ctx, JOURNAL_TITLE, st.journal.lines);
  st.entries = parseJournal(st.journal.lines);
  memory.capitalOk = true;
  return `sermaye +${tl(add)} ₺`;
}

// ---- Monthly goal ----
// "2026-12 · başlangıç 250.000,00 ₺ · hedef 262.500,00 ₺" and, when the month is over, "2026-11 · sonuç … ₺ (+x%) · hedef tuttu".
function tradingDaysLeft() {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Istanbul' }));
  let n = 0;
  for (let d = new Date(now); d.getMonth() === now.getMonth(); d.setDate(d.getDate() + 1)) if (d.getDay() % 6) n++;
  return n;
}
async function ensureMonth(b, ctx, st, prices) {
  const month = isoDay().slice(0, 7);
  if (memory.month && memory.month.month === month) return (st.month = memory.month);
  const note = await readNote(b, ctx, MONTH_TITLE);
  const line = note.lines.find(l => l.startsWith(month + ' · başlangıç'));
  let start = line ? num(line, 'başlangıç') : null;
  if (!start) {
    start = r2(equityOf(st, prices));
    const lines = [`${month} · başlangıç ${tl(start)} ₺ · hedef ${tl(start * (1 + MONTHLY_TARGET_PCT / 100))} ₺`];
    const prev = note.lines.find(l => / · başlangıç /.test(l));
    if (prev && !note.lines.some(l => l.startsWith(prev.slice(0, 7) + ' · sonuç'))) {
      const ps = num(prev, 'başlangıç'), pt = num(prev, 'hedef'), pct = (start / ps - 1) * 100;
      lines.push(`${prev.slice(0, 7)} · sonuç ${tl(start)} ₺ (${pct >= 0 ? '+' : ''}${tl(pct)}%) · hedef ${start >= pt ? 'tuttu' : 'tutmadı'}`);
    }
    await writeNote(b, ctx, MONTH_TITLE, [...lines, ...note.lines].slice(0, 48));
    note.lines = [...lines, ...note.lines];
  }
  const target = r2(start * (1 + MONTHLY_TARGET_PCT / 100));
  const history = note.lines.filter(l => / · sonuç /.test(l)).slice(0, 3);
  return (st.month = memory.month = { month, start, target, history });
}
function goalText(st, equity) {
  const m = st.month;
  if (!m) return '';
  const now = (equity / m.start - 1) * 100, left = m.target - equity;
  return `AYLIK HEDEF (${m.month}, özsermaye = nakit + hisselerin piyasa değeri; realize kâr gerekmez): ay başı ${tl(m.start)} ₺ → hedef ${tl(m.target)} ₺ (+%${MONTHLY_TARGET_PCT}) · şu an ${tl(equity)} ₺ (${now >= 0 ? '+' : ''}${tl(now)}%) · ${left > 0 ? 'hedefe kalan ' + tl(left) + ' ₺ (%' + tl(left / equity * 100) + ')' : 'HEDEF AŞILDI (özsermaye), fazlası ' + tl(-left) + ' ₺ — satmak zorunda değilsin'} · ayın bitmesine ${tradingDaysLeft()} işlem günü${m.history.length ? '\nÖnceki aylar: ' + m.history.join(' | ') : ''}`;
}

// ---- Trader logic ----
async function loadState(b, ctx) {
  const universe = await fetchUniverse(b, ctx);
  if (!universe.length) throw new Error('BIST hisse listesi alınamadı');
  const market = await fetchMarket(b, ctx);
  const pf = await ensureCash(b, ctx);
  const journal = await readNote(b, ctx, JOURNAL_TITLE);
  // Without its journal the trader does not know its stops and reasons: never trade or start a new one by mistake.
  if (!journal.lines.length && (pf.positions.length || (await readNote(b, ctx, CAPITAL_TITLE)).exists)) throw new Error('Trader defteri okunamadı; bu turda işlem yapılmadı ve defter değiştirilmedi');
  const strategy = await readNote(b, ctx, STRATEGY_TITLE);
  const theses = await readNote(b, ctx, THESIS_TITLE);
  return { universe, market, tradable: new Set(market.map(m => m.symbol)), pf, journal, theses: theses.lines, entries: parseJournal(journal.lines), strategyLines: strategy.lines, strategy: strategy.lines.join('\n') };
}

// First buy of the current holding (a full sale in between starts a new one).
function openedDay(entries, symbol) {
  let lots = 0, open = null;
  for (const e of [...entries].reverse()) {
    if (e.kind !== 'trade' || e.symbol !== symbol) continue;
    if (e.side === 'AL') { if (lots <= 0) open = e; lots += e.lots; } else { lots -= e.lots; if (lots <= 0) { lots = 0; open = null; } }
  }
  return open;
}

function positionView(st, prices) {
  return st.pf.positions.map(p => {
    const buy = st.entries.find(e => e.kind === 'trade' && e.side === 'AL' && e.symbol === p.symbol);
    const adj = st.entries.find(e => e.kind === 'adjust' && e.symbol === p.symbol && (!buy || e.day > buy.day || (e.day === buy.day && e.time >= buy.time)));
    const price = prices[p.symbol] || p.cost, open = openedDay(st.entries, p.symbol) || buy;
    // Evening orders fill the next session: their thesis is a few days older than the buy.
    const since = open ? new Date(Date.parse(open.day) - 5 * 86400000).toISOString().slice(0, 10) : '';
    return { ...p, thesis: thesesOf(st, p.symbol, since), price: r2(price), pnlPct: r1((price / p.cost - 1) * 100), stop: adj?.stop ?? buy?.stop ?? null, target: adj?.target ?? buy?.target ?? null, why: buy ? clean(buy.line.replace(/ · (Gemini|Groq|emir)$/, '').split(' · ').slice(-1)[0], 160) : '', days: open ? daysBetween(open.day, isoDay()) : 0, boughtAt: open && open.day === isoDay() ? 'bugün ' + open.time : '' };
  });
}

const equityOf = (st, prices) => st.pf.cash.value + st.pf.positions.reduce((s, p) => s + p.lots * (prices[p.symbol] || p.cost), 0);

// Apply orders within the hard limits. Returns journal lines (newest first), what was done and what was refused.
async function execute(b, ctx, st, orders, prices, label, provider) {
  const lines = [], done = [], skipped = [];
  const today = isoDay();
  let buysToday = st.entries.filter(e => e.kind === 'trade' && e.side === 'AL' && e.day === today).length;
  const universe = new Set(st.universe.map(u => u.symbol));
  // Sales first: their cash pays for the buys of the same decision.
  const isSell = o => String(o.side || '').toUpperCase() === 'SELL';
  for (const o of [...orders.filter(isSell), ...orders.filter(o => !isSell(o))].slice(0, Math.max(LIMITS.ordersPerDecision, orders.filter(isSell).length))) {
    const symbol = String(o.symbol || '').toUpperCase().replace(/^BIST:/, '');
    let price = prices[symbol];
    const side = String(o.side || '').toUpperCase();
    const reason = clean(o.reason, 160);
    const held = st.pf.positions.find(p => p.symbol === symbol);
    if (!universe.has(symbol) || !(price > 0)) { skipped.push(`${symbol || '?'}: listede değil ya da fiyatı yok`); continue; }
    if (side === 'SELL') {
      if (!held || !held.id) { skipped.push(`${symbol}: pozisyon yok`); continue; }
      const pct = Math.max(1, Math.min(100, Number(o.sell_pct) || 100));
      const lots = pct >= 100 ? held.lots : Math.max(1, Math.floor(held.lots * pct / 100));
      const gross = price; price = r2(gross * (1 - COMMISSION));
      await sellOnSite(b, ctx, held, lots, price, reason);
      const pnl = (price - held.cost) * lots, pnlPct = (price / held.cost - 1) * 100;
      lines.push(`${today} ${clock().hhmm} · SAT · ${symbol} · ${lots} lot · ${tl(price)} ₺ · ${label}${reason} · K/Z ${pnl >= 0 ? '+' : '-'}${tl(Math.abs(pnl))} ₺ (${pnlPct >= 0 ? '+' : ''}${tl(pnlPct)}%) · ${provider}`);
      held.lots -= lots; st.pf.cash.value += lots * price;
      if (held.lots <= 0) st.pf.positions = st.pf.positions.filter(p => p !== held);
      done.push(`SAT ${symbol}`);
    } else if (side === 'BUY') {
      if (held && !held.id) { skipped.push(`${symbol}: aynı kararda ikinci alım`); continue; }
      if (!st.tradable.has(symbol)) { skipped.push(st.tradable.size ? `${symbol}: en çok işlem gören 300 hisse dışında` : `${symbol}: piyasa tablosu alınamadı`); continue; }
      if (!held && st.pf.positions.length >= LIMITS.positions) { skipped.push(`${symbol}: pozisyon sınırı`); continue; }
      if (buysToday >= LIMITS.buysPerDay) { skipped.push(`${symbol}: günlük alım sınırı`); continue; }
      // Adding never loosens the stop of what is already held.
      const stop = Math.max(Number(o.stop) || 0, held ? positionView(st, prices).find(p => p.symbol === symbol).stop || 0 : 0), target = Number(o.target) || 0;
      if (!(stop > 0 && stop < price) || (target && !(target > price))) { skipped.push(`${symbol}: stop/hedef geçersiz`); continue; }
      const pct = Math.max(1, Math.min(LIMITS.positionShare * 100, Number(o.budget_pct) || 10));
      price = r2(price * (1 + COMMISSION));
      const lots = Math.floor(Math.min(equityOf(st, prices) * pct / 100, st.pf.cash.value * 0.99) / price);
      if (lots < 1 || lots * price < equityOf(st, prices) * MIN_BUY_SHARE) { skipped.push(`${symbol}: alım özsermayenin %${MIN_BUY_SHARE * 100}'inden küçük kalıyor (nakit ${tl(st.pf.cash.value)} ₺)`); continue; }
      if (held) await addOnSite(b, ctx, held, lots, price); else await buyOnSite(b, ctx, symbol, lots, price);
      lines.push(`${today} ${clock().hhmm} · AL · ${symbol} · ${lots} lot · ${tl(price)} ₺ · stop ${tl(stop)}${target ? ' · hedef ' + tl(target) : ''} · ${label}${held ? 'ekleme · ' : ''}${reason} · ${provider}`);
      st.pf.cash.value -= lots * price;
      if (held) { held.cost = r2((held.cost * held.lots + price * lots) / (held.lots + lots)); held.lots += lots; }
      else st.pf.positions.push({ id: null, symbol, lots, cost: price, value: lots * price });
      buysToday++;
      done.push(`AL ${symbol}`);
    } else skipped.push(`${symbol}: geçersiz yön`);
  }
  if (skipped.length) lines.push(`${today} ${clock().hhmm} · NOT · uygulanmayan emirler: ${skipped.join('; ')}`);
  return { lines: lines.reverse(), done, skipped };
}

function tableFor(universe, candles, held, stale) {
  const rows = [];
  for (const u of universe) {
    if (stale.has(u.symbol) && !held.has(u.symbol)) continue;
    const a = analyse(candles[u.symbol], u.price);
    if (!a) continue;
    rows.push([u.symbol, a.price, a.ch1, a.ch5, a.ch20, a.ch60, a.vsSma20, a.vsSma50, a.sma50Rising ? 1 : 0, a.rsi, a.macdHist, a.macdRising ? 1 : 0, a.atrPct, a.range52, a.vol5vs20, held.has(u.symbol) ? 'ELDE' : ''].join(','));
  }
  return 's,p,d1,d5,d20,d60,m20,m50,up50,rsi,macd,macdUp,atr,r52,v,durum\n' + rows.join('\n');
}


// The trader's own record from the journal, so it sees what trading back and forth costs.
function scoreText(st) {
  const trades = st.entries.filter(e => e.kind === 'trade' && isFresh(e.line)), sells = trades.filter(e => e.side === 'SAT' && e.pnl !== null);
  if (!trades.length) return 'KARNEN: henüz işlem yok';
  const wins = sells.filter(e => e.pnl > 0), sum = l => l.reduce((a, e) => a + e.pnl, 0);
  const fees = trades.reduce((a, e) => a + e.lots * e.price * COMMISSION, 0);
  return `KARNEN (defterdeki kayıtlar, ${trades[trades.length - 1].day} sonrası): ${sells.length} satış, ${wins.length} kârlı · net ${tl(sum(sells))} ₺ · ödenen komisyon yaklaşık ${tl(fees)} ₺`;
}

async function indexView(b) {
  const load = q => b.eval(`fetch('api_market_history.php?symbol=XU100&exchange=BIST&range=1D${q}', { credentials: 'same-origin' }).then(r => r.json()).then(j => j.success ? { stale: !!j.staleSource, candles: j.candles.slice(-260).map(c => ({ time: c.time, high: c.high, low: c.low, close: c.close, volume: c.volume })) } : null).catch(() => null)`, 60000);
  let got = await load('&preview=1');
  if (!got || got.stale) { const fresh = await load('&refresh=1'); if (fresh && fresh.candles.length) got = fresh; }
  const c = got ? got.candles : [], a = analyse(c, 0);
  memory.index = c.map(x => ({ time: x.time, close: x.close }));
  // Last completed session: today only once the market has closed.
  const days = c.map(candleDay).filter(d => d < isoDay() || (d === isoDay() && phase() === 'closed'));
  const lastSession = days[days.length - 1] || '';
  return { lastSession, view: a ? { tarih: candleDay(c[c.length - 1]), fiyat: a.price, d1: a.ch1, d5: a.ch5, d20: a.ch20, d60: a.ch60, m50: a.vsSma50, m100: r1((a.price / sma(c.map(x => x.close), 100) - 1) * 100), sma50_yukseliyor: a.sma50Rising, rsi: a.rsi } : 'veri yok' };
}

// What sold shares did afterwards: shows the AI whether it sells too early.
function afterSales(st, prices) {
  return st.entries.filter(e => e.kind === 'trade' && e.side === 'SAT' && isFresh(e.line) && prices[e.symbol] > 0 && daysBetween(e.day, isoDay()) <= 20).slice(0, 8)
    .map(e => { const d = (prices[e.symbol] / e.price - 1) * 100; return `- ${e.symbol}: ${e.day} ${tl(e.price)} ₺'den satıldı, şimdi ${tl(prices[e.symbol])} ₺ (satıştan beri ${d >= 0 ? '+' : ''}${tl(d)}%)`; }).join('\n');
}

// ---- Markets page: the trader's own watchlist and chart drawings (saved in the market workspace) ----
// The robot only touches its list ("robot-trader") and drawings whose id starts with "d-robot-".
const WATCH = { id: 'robot-trader', name: 'Trader takip (robot)', max: 20 };
const COLORS = { support: '#26b39a', resistance: '#f0525f' };

async function readWatch(b, ctx) {
  if (/markets\.php/.test(await b.url().catch(() => ''))) await go(b, ctx, 'dashboard.php');
  return b.eval(`fetch('api_market_workspace.php', { credentials: 'same-origin' }).then(r => r.json()).then(j => { const ws = j.workspace; const v = ws && (ws.views || []).find(x => x.id === ws.activeViewId) || (ws && ws.views || [])[0]; const l = v && (v.state.watchlists || []).find(x => x.id === ${JSON.stringify(WATCH.id)}); return l ? l.items.map(i => String(i).replace(/^BIST:/, '')) : []; }).catch(() => [])`, 30000);
}

// Today's 15-minute picture for a few symbols (the AI's watchlist and holdings).
async function intradayTable(b, symbols) {
  if (!symbols.length) return '';
  const today = isoDay();
  const rows = await b.eval(`(async () => {
    const out = []; const list = ${JSON.stringify(symbols.slice(0, 20))};
    const day = t => new Date(t * 1000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Istanbul' });
    for (const s of list) {
      try {
        const j = await fetch('api_market_history.php?symbol=' + encodeURIComponent(s) + '&exchange=BIST&range=15MIN', { credentials: 'same-origin' }).then(r => r.json());
        const c = (j.candles || []).filter(x => day(x.time) === ${JSON.stringify(today)} && x.close > 0);
        if (!c.length) continue;
        const open = c[0].open || c[0].close, last = c[c.length - 1].close, hi = Math.max(...c.map(x => x.high)), lo = Math.min(...c.map(x => x.low));
        const vol = c.reduce((a, x) => a + (x.volume || 0), 0);
        const avg = vol > 0 ? c.reduce((a, x) => a + (x.high + x.low + x.close) / 3 * (x.volume || 0), 0) / vol : c.reduce((a, x) => a + (x.high + x.low + x.close) / 3, 0) / c.length;
        const hourAgo = c[Math.max(0, c.length - 5)].close;
        const r1 = x => Math.round(x * 10) / 10, r2 = x => Math.round(x * 100) / 100;
        out.push([s, r2(open), r2(hi), r2(lo), r2(last), r1((last / open - 1) * 100), r1((last / hourAgo - 1) * 100), r1((last - lo) / ((hi - lo) || 1) * 100), r2(avg), last > avg ? 1 : 0].join(','));
      } catch (e) {}
    }
    return out;
  })()`, 180000);
  return rows.length ? 's,acilis,yuksek,dusuk,son,gun,s1,konum,ort,ortUstu\n' + rows.join('\n') : '';
}

// A target worked out from invented earnings: the profit per share in the sum against today's (price / P/E). 120 TL was written
// for a share earning 27 (trial 2026-12-29).
function profitGap(o, now) {
  const m = String(o.target_math || '').match(/(\d[\d.,]*)\s*(?:TL|₺)?\s*(?:'?l[iı]k\s*)?(?:HBK|hisse ba[sş][ıi])/i) || String(o.target_math || '').match(/(?:HBK|hisse ba[sş][ıi](?:na)?(?: net)?(?: k[aâ]r)?)[^\d.]{0,25}(\d[\d.,]*)/i);
  if (!m || !now || !(now.pe > 0) || !(now.price > 0)) return '';
  const raw = m[1].replace(/[.,]$/, ''), claimed = Number(raw.includes(',') ? raw.replace(/\./g, '').replace(',', '.') : raw), eps = now.price / now.pe;
  return claimed > eps * 3 ? `hedef hesabındaki hisse başı kâr (${claimed}) bugünkünün (${eps.toFixed(2)}) ${(claimed / eps).toFixed(1)} katı, dayanağı yok` : '';
}

// Room a stop must leave below the price: tight stops sold THYAO and ALARK out of a move the thesis still expected.
const stopRoom = (st, symbol, price) => { const m = (st.market || []).find(x => x.symbol === symbol); return Math.max(MIN_STOP_PCT / 100, m && m.atr > 0 && price > 0 ? Math.min(MAX_STOP_PCT / 100, 3 * m.atr / price) : 0); };

// Everything about a buy, one topic per line, for the account's owner. Looked-at tools come from the robot's own log, not from the AI.
function balanceText(file) {
  const r = file && file.son_bilanco_mn; if (!r) return '';
  const g = r.gelir_tablosu || {}, q = r.bilanco || {}, mn = v => `${Math.round(v).toLocaleString('tr-TR')} mn ₺`, part = (name, v) => Number.isFinite(v) ? `${name} ${mn(v)}` : '';
  const flow = (name, x) => x && Number.isFinite(x.yilbasindan) ? `${name} ${mn(x.yilbasindan)}${Number.isFinite(x.gecen_yil) ? ` (geçen yıl ${mn(x.gecen_yil)})` : ''}` : '';
  return [r.donem_sonu ? `${r.donem_sonu} raporu` : '', part('nakit', (q.nakit || {}).simdi), part('finansal borç', (q.finansal_borc || {}).simdi), part('özkaynak', (q.ozkaynak || {}).simdi),
    flow('faaliyet kârı', g.faaliyet_kari), flow('net kâr', g.net_kar), flow('işletme nakit akışı', r.isletme_nakit_akisi)].filter(Boolean).join(' · ');
}
function diaryEntry(d, o, symbol, status) {
  const price = d.prices[symbol], pct = x => `${x >= price ? '+' : ''}%${String(r1((x / price - 1) * 100)).replace('.', ',')}`, days = Math.round(Number(o.horizon_days));
  const until = new Date(Date.parse(isoDay() + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
  const line = (name, text, n = 700) => String(text || '').trim() ? `${name}: ${clean(text, n)}` : '';
  return [`══ ${d.stamp} · ${symbol} · ${status} · fiyat ${tl(price)} ₺ · özsermayenin %${Number(o.budget_pct) || 10}'i`, line('KARARIM', o.plan),
    `HEDEF: ${tl(Number(o.target))} ₺ (${pct(Number(o.target))}) · BEKLEME SÜRESİ: yaklaşık ${days} gün (${until}), hedef gelmezse uzatılabilir · FELAKET FRENİ: ${tl(Number(o.stop))} ₺ (${pct(Number(o.stop))})${o.stop_asked ? ` (yapay zekâ ${tl(Number(o.stop_asked))} istedi, çok yakındı)` : ''}`,
    line('HEDEFİN HESABI', o.target_math), line('NEDEN ŞİMDİ', o.timing), line('TEKNİK', o.technical), line('BİLANÇO VE DEĞERLEME', o.fundamentals), line('NEDEN BATMAZ', o.solid), line('RESMÎ RAKAMLAR (robot, KAP raporundan)', (d.balance || {})[symbol]), line('HİKÂYE', o.story),
    line('KARŞI KANIT', o.against), line('ŞU OLURSA VAZGEÇERİM', o.exit_if), line('BAKTIKLARIM', (d.looked[symbol] || []).join(', ')), line('NASIL BULDUM', d.steps.join(' | '), 900),
    line('DEĞERLENDİRİP ALMADIKLARIM', d.passed.filter(x => !x.startsWith(symbol + ' ')).join('; '), 900), ''].filter((x, i, a) => x || i === a.length - 1);
}
async function saveDiary(b, ctx, blocks) {
  if (!blocks.length) return;
  const note = await readNote(b, ctx, DIARY_TITLE);
  await writeNote(b, ctx, DIARY_TITLE, [...blocks, ...note.lines].slice(0, 600));
}
const fills = lines => lines.filter(l => / · (AL|SAT) · /.test(l)).map(l => '── ' + l);
const buysOf = (d, done, status) => d.orders.filter(o => String(o.side || '').toUpperCase() === 'BUY' && done.includes(bare(o.symbol))).flatMap(o => diaryEntry(d, o, bare(o.symbol), status));
const bare = x => String(x || '').toUpperCase().replace(/^BIST:/, '').trim();

async function decide(b, ctx, st, kind, extra = {}) {
  const prices = Object.fromEntries(st.universe.map(u => [u.symbol, u.price]));
  const positions = positionView(st, prices);
  const today = isoDay();
  if (!st.market.length) throw new Error('Piyasa tablosu alınamadı');
  const watchNow = await readWatch(b, ctx);
  const index = await indexView(b);
  const followed = [...new Set([...positions.map(p => p.symbol), ...watchNow])], detail = st.universe.filter(u => followed.includes(u.symbol));
  const candles = await fetchCandles(b, followed);
  const old = staleSymbols(candles, detail.map(u => u.symbol), index.lastSession), stale = new Set(old);
  const dataNote = !index.lastSession ? 'endeks verisi alınamadı' : `günlük mumlar ${index.lastSession} seansını içeriyor (eldeki ve takipteki ${detail.length - old.length}/${detail.length} hisse güncel)${old.length ? '; mum verisi eski: ' + old.slice(0, 30).join(', ') : ''}`;
  const held = new Set(st.pf.positions.map(p => p.symbol));
  // Trades, orders and adjustments in full, but only the last two market comments (the AI used to copy its own).
  let comments = 0, searches = 0;
  const freshLines = st.journal.lines.filter(isFresh), lastCandidates = (freshLines.find(l => / · ADAY · /.test(l)) || '').slice(0, 16);
  const recent = freshLines.filter(l => !/ · (İZLEME|ADAY) · /.test(l) && (!/ · KARAR · /.test(l) || ++comments <= 2) && (!/ · ARAMA · /.test(l) || ++searches <= 3)).slice(0, 40);
  const files = await research(b, ctx, [...held], prices);
  // Looking around is part of the job even when fully invested: the day's first review and the evening analysis must research.
  const mustResearch = kind === 'night' || (kind === 'session' && !st.entries.some(e => e.kind === 'decision' && e.day === today && /· seans içi ·/.test(e.line)));
  const data = {
    mustResearch, files: [...held].map(s => fileText(s, files[s], true)).join('\n'),
    now: `${today} ${clock().hhmm}`, strategy: st.strategy, cash: st.pf.cash.value, equity: equityOf(st, prices), goal: goalText(st, equityOf(st, prices)),
    buysToday: st.entries.filter(e => e.kind === 'trade' && e.side === 'AL' && e.day === today).length,
    candidates: lastCandidates ? freshLines.filter(l => / · ADAY · /.test(l) && l.startsWith(lastCandidates)).join('\n') : '',
    positions, recent, index: index.view, dataNote, sales: afterSales(st, prices), watch: watchNow,
    table: tableFor(detail, candles, held, stale), score: scoreText(st),
    market: tools.fullTable(st.market, prices, held), count: st.market.length,
    intraday: kind === 'preopen' ? '' : await intradayTable(b, followed),
    trigger: extra.trigger || '', forDay: extra.forDay || '',
  };
  const messages = [{ role: 'system', content: SYSTEM }, { role: 'user', content: decisionPrompt(kind, data) }];
  const first = await askAI(b, messages, 20000, 'medium');
  let ai = first.data, provider = first.provider;
  const sym = x => String(x || '').toUpperCase().replace(/^BIST:/, '');
  const isBuy = o => String(o.side || '').toUpperCase() === 'BUY';
  const list = x => Array.isArray(x) ? x : [], blocked = [];
  // Holdings whose thesis is still missing or was written without evidence: said back to the AI, never dropped silently.
  const thesisGaps = answer => positions.filter(p => !p.thesis && !list(answer.orders).some(o => sym(o.symbol) === p.symbol && !isBuy(o) && Number(o.sell_pct || 100) >= 100))
    .map(p => { const own = list(answer.adjust).filter(a => sym(a.symbol) === p.symbol); return own.some(a => !thesisGap(a)) ? null : `${p.symbol}: ${own.length ? thesisGap(own[0]) : 'tez yazılmamış'}`; }).filter(Boolean);
  // The AI works step by step with the site's tools until it writes its final decision. A share it wants to buy without having
  // read its file gets the file and is asked again.
  const opened = new Set(), tried = new Set(), steps = [], talk = [...messages], known = new Set(st.market.map(m => m.symbol));
  const open = async wanted => {
    const all = [...new Set(wanted)].filter(s => known.has(s) || held.has(s)), names = all.slice(0, RESEARCH_MAX);
    if (!names.length) return { hata: 'hisse listesinde yok' };
    names.forEach(s => { tried.add(s); saw(s, 'hisse dosyası (teknik analiz, bilanço, geçmiş çeyrekler, değerleme, KAP haberleri)'); });
    Object.assign(files, await research(b, ctx, names.filter(s => !files[s]), prices));
    names.forEach(s => { if (files[s].file && files[s].tech) opened.add(s); });
    return names.map(s => files[s].file || files[s].tech ? fileText(s, files[s], held.has(s)) : `### ${s}: dosyası alınamadı`).join('\n') + (all.length > names.length ? `\n(adım başına ${RESEARCH_MAX} dosya; açılmayan: ${all.slice(RESEARCH_MAX).join(' ')})` : '');
  };
  // A stop too near the price is moved down to the nearest allowed place; the buy is not lost for it.
  const widen = answer => { for (const o of list(answer.orders).filter(isBuy)) { const x = sym(o.symbol), p = prices[x], most = r2(p * (1 - stopRoom(st, x, p))); if (Number(o.stop) > most) { o.stop_asked = o.stop; o.stop = most; } } };
  const nearStop = o => { const p = prices[sym(o.symbol)], most = p * (1 - stopRoom(st, sym(o.symbol), p)); return Number(o.stop) > 0 && Number(o.stop) <= most * 1.001 ? '' : `stop fiyata çok yakın, en fazla ${r2(most)} olmalı`; };
  const buyGap = o => thesisGap(o) || nearStop(o) || profitGap(o, { price: prices[sym(o.symbol)], pe: (st.market.find(m => m.symbol === sym(o.symbol)) || {}).pe });
  // How thoroughly, never what: which shares and which signs is the AI's choice.
  const seen = {}, saw = (x, what) => { if (known.has(x) || held.has(x)) (seen[x] = seen[x] || new Set()).add(what); };
  const used = new Set(), looked = { grafik: new Set(), kurumlar: new Set() };
  const shortfall = answer => {
    const todo = [], text = [];
    if (mustResearch && !used.has('tara') && !used.has('kurum_tarama')) text.push('kendi taramanı yapmadın');
    const fresh = [...tried].filter(x => !held.has(x)).length;
    if (mustResearch && fresh < 3) text.push(`elinde olmayan ${fresh} hisse inceledin, en az 3 gerekli`);
    for (const x of [...new Set(list(answer.orders).filter(isBuy).map(o => sym(o.symbol)))].filter(x => st.tradable.has(x) && !held.has(x)).slice(0, 3)) {
      if (!tried.has(x)) todo.push({ arac: 'incele', hisse: x });
      if (!looked.grafik.has(x)) todo.push({ arac: 'grafik', hisse: x, periyot: 'G', mum: 40 }, { arac: 'grafik', hisse: x, periyot: 'H', mum: 30 });
      if (!looked.kurumlar.has(x)) todo.push({ arac: 'kurumlar', hisse: x, gun: 10 });
    }
    return { todo, text: text.join('; ') };
  };
  const calls = answer => list(answer.araclar).filter(q => q && typeof q === 'object').slice(0, TOOLS_PER_ROUND);
  try {
    for (let round = 1; round <= TOOL_ROUNDS; round++) {
      let todo = calls(ai);
      let missing = '';
      if (!todo.length) { const gap = shortfall(ai); if (!gap.todo.length && !gap.text) break; todo = gap.todo; missing = [gap.text, gap.todo.length ? 'almak istediğin hisselerin bakmadığın verileri yukarıda, kararını bunlarla yeniden değerlendir' : ''].filter(Boolean).join('; '); }
      const results = [];
      for (const q of todo) {
        const x = sym(q.hisse);
        used.add(String(q.arac));
        if (['grafik', 'gosterge', 'kurumlar', 'adil_deger'].includes(q.arac)) saw(x, q.arac === 'gosterge' ? `${q.ad} göstergesi (${q.periyot || 'G'})` : q.arac === 'grafik' ? `grafik (${q.periyot || 'G'})` : q.arac === 'kurumlar' ? `kurum alım satımları (${Number(q.gun) || 10} gün)` : 'adil değer modeli');
        if (['grafik', 'gosterge'].includes(q.arac)) looked.grafik.add(x); else if (q.arac === 'kurumlar') looked.kurumlar.add(x);
        const out = await tools.run(b, q, { market: st.market, prices, known, tradable: st.tradable, open });
        const text = typeof out === 'string' ? out : JSON.stringify(out);
        results.push(`## ${tools.label(q)}\n${text.length > 30000 ? text.slice(0, 30000) + ' …(kesildi)' : text}`);
      }
      if (todo.length) steps.push(`${round})${missing ? ' robot tamamlattı:' : ''} ${todo.map(tools.label).join(', ')}${ai.dusunce ? ' — ' + ai.dusunce : ''}`);
      talk.push({ role: 'assistant', content: JSON.stringify(ai) }, { role: 'user', content: resultsPrompt({ round, missing, first: mustResearch && round === 1, results: results.join('\n\n').slice(0, Math.max(8000, Math.min(75000, Math.floor((320000 - Buffer.byteLength(JSON.stringify(talk))) / 1.3)))), left: TOOL_ROUNDS - round, gaps: thesisGaps(ai), cash: data.cash, equity: data.equity }) });
      const next = await askAI(b, talk, 20000, 'medium'); // 'high' ran into the length limit in 2 of 8 trials (2026-12-23)
      // The watchlist and levels of an earlier answer stay unless a later one gives its own.
      ai = { ...next.data, watchlist: list(next.data.watchlist).length ? next.data.watchlist : ai.watchlist, candidates: Array.isArray(next.data.candidates) ? next.data.candidates : ai.candidates, levels: [...list(next.data.levels), ...list(ai.levels)], adjust: [...list(next.data.adjust), ...list(ai.adjust)], strategy: next.data.strategy || ai.strategy };
      provider = next.provider;
    }
  } catch (e) { blocked.push('araştırma yarıda kaldı (' + clean(e.message, 80) + ')'); if (!ai.market_view) throw e; ai.orders = []; }
  if (!ai.market_view && !Array.isArray(ai.orders)) throw new Error('Yapay zekâ son kararını yazmadı');
  const researched = opened.size > 0;
  const unopened = [...tried].filter(x => !opened.has(x));
  if (unopened.length) blocked.push(unopened.join(' ') + ': dosyaları alınamadı');
  if (researched) try {
      // One chance to complete missing evidence, with the files in front of it. Only the named shares' theses are taken; no new orders.
      widen(ai);
      const incomplete = [...list(ai.orders).filter(o => isBuy(o) && buyGap(o)).map(o => `${sym(o.symbol)} (alım): ${buyGap(o)}`), ...thesisGaps(ai).map(g => g.replace(':', ' (elinde):'))];
      if (incomplete.length) {
        const fix = (await askAI(b, [...talk, { role: 'assistant', content: JSON.stringify(ai) }, { role: 'user', content: fixPrompt(incomplete) }], 16000, 'medium')).data;
        const fixes = list(fix.theses).filter(x => x && !thesisGap(x));
        const part = x => Object.fromEntries(['technical', 'fundamentals', 'story', 'timing', 'solid', 'plan', 'stop', 'against', 'target_math', 'target', 'horizon_days', 'exit_if'].filter(k => x[k] !== undefined).map(k => [k, x[k]]));
        ai.orders = list(ai.orders).map(o => { const x = isBuy(o) && buyGap(o) && fixes.find(q => sym(q.symbol) === sym(o.symbol)); return x ? { ...o, ...part(x) } : o; });
        for (const x of fixes) if (held.has(sym(x.symbol))) {
          const own = ai.adjust.find(a => sym(a.symbol) === sym(x.symbol));
          if (own) Object.assign(own, part(x)); else (ai.adjust = list(ai.adjust)).push({ symbol: sym(x.symbol), ...part(x), reason: 'tez tamamlandı' });
        }
      }
  } catch (e) { blocked.push('eksik tezler tamamlatılamadı (' + clean(e.message, 80) + ')'); }
  widen(ai);
  const left = calls(ai).length ? { text: 'araştırma bitmeden adım hakkı doldu', todo: [] } : shortfall(ai);
  if (left.text && list(ai.orders).some(isBuy)) blocked.push('alımlar yapılmadı: ' + left.text);
  // Constitution: no buy without a file that was read and a thesis with a price and a date.
  const refused = [];
  let orders = list(ai.orders).filter(o => {
    if (!isBuy(o)) return true;
    const s = sym(o.symbol), f = files[s];
    const missing = left.text ? 'araştırma eksik' : !opened.has(s) || !f || !f.file || !f.tech ? 'araştırılmadı' : buyGap(o) || (!(Number(o.target) > (prices[s] || Infinity)) ? 'hedefi geçersiz' : '');
    if (missing) { blocked.push(`${s}: ${missing}`); refused.push(s); }
    return !missing;
  });
  // A sale made to pay for a refused buy is refused with it; otherwise the robot drifts into cash.
  orders = orders.filter(o => {
    const forShare = isBuy(o) ? '' : refused.find(r => sym(o.replaced_by) === r || new RegExp(`(^|[^A-Z0-9])${r}([^A-Z0-9]|$)`).test(String(o.reason || '').toUpperCase()));
    if (forShare && forShare !== sym(o.symbol)) blocked.push(`${sym(o.symbol)} satışı: ${forShare} alımı içindi`);
    return !forShare || forShare === sym(o.symbol);
  });
  // A holding inside its term is sold only for a stated change; the buy that sale was to pay for goes with it.
  const funded = [], kept = [], changes = [];
  orders = orders.filter(o => {
    if (isBuy(o)) return true;
    const s = sym(o.symbol), p = positions.find(x => x.symbol === s);
    const next = sym(o.replaced_by) || list(ai.orders).filter(isBuy).map(x => sym(x.symbol)).find(x => new RegExp(`(^|[^A-Z0-9])${x}([^A-Z0-9]|$)`).test(String(o.reason || '').toUpperCase())) || '';
    const until = p && p.thesis ? ((st.theses.find(l => l.includes(` · ${s} · `)) || '').match(/· vade (\d{4}-\d{2}-\d{2})/) || [])[1] : '';
    const gap = saleGap({ ...o, replaced_by: next }, p, until);
    if (gap) { blocked.push(`${s} satışı: ${gap}`); if (next) funded.push(next); return false; }
    if (next) kept.push(next);
    if (String(o.changed_now || '').trim()) changes.push(`DEĞİŞEN · ${s} · ${clean(o.changed_before, 160)} → ${clean(o.changed_now, 200)}`);
    return true;
  });
  orders = orders.filter(o => {
    const drop = isBuy(o) && funded.includes(sym(o.symbol)) && !kept.includes(sym(o.symbol));
    if (drop) blocked.push(`${sym(o.symbol)}: parası yapılmayan satıştan gelecekti`);
    return !drop;
  });
  const stamp = `${today} ${clock().hhmm}`;
  const label = { preopen: 'açılış seansı', session: 'seans içi', trigger: 'tetik: ' + clean(extra.trigger, 120), close: 'kapanış', night: 'akşam analizi · için ' + extra.forDay }[kind];
  const head = [`${stamp} · KARAR · ${provider} · ${label} · ${clean(ai.market_view, 240)}`];
  if (!st.strategy && ai.strategy) {
    await writeNote(b, ctx, STRATEGY_TITLE, [`${stamp} · ${provider} · ilk strateji · ${STRATEGY_VERSION}`, '', ...String(ai.strategy).split('\n')]);
    st.strategy = String(ai.strategy);
  }
  if (steps.length) head.unshift(`${stamp} · ARAMA · ${clean(steps.join(' | '), 900)}`);
  for (const n of list(ai.research_notes).slice(0, 12).reverse()) if (n && opened.has(sym(n.symbol))) head.unshift(`${stamp} · ARAŞTIRMA · ${sym(n.symbol)} · ${clean(n.verdict, 12)} · ${clean(n.note, 260)}`);
  for (const x of list(ai.candidates).slice(0, 6).reverse()) if (x && known.has(sym(x.symbol)) && !orders.some(o => isBuy(o) && sym(o.symbol) === sym(x.symbol))) head.unshift(`${stamp} · ADAY · ${sym(x.symbol)} · ${clean(x.why, 220)} · tetik: ${clean(x.trigger, 140)}`);
  for (const c of changes) head.unshift(`${stamp} · ${c}`);
  const gaps = thesisGaps(ai);
  if (gaps.length) head.unshift(`${stamp} · NOT · eldekilerin eksik tezi: ${gaps.join('; ')}`);
  if (blocked.length) head.unshift(`${stamp} · NOT · uygulanmayan emirler: ${blocked.join('; ')}`);
  const theses = [], adjusted = new Set(), peOf = x => { const m = st.market.find(q => q.symbol === x); return m ? { pe: m.pe, price: prices[x] || m.price } : null; };
  for (const a of list(ai.adjust).slice(0, LIMITS.positions * 2)) {
    const p = positions.find(x => x.symbol === sym(a.symbol));
    // A share sold in full in this same decision needs no thesis or new levels.
    if (!p || adjusted.has(p.symbol) || orders.some(o => !isBuy(o) && sym(o.symbol) === p.symbol && Number(o.sell_pct || 100) >= 100)) continue;
    if (!a.stop && !a.technical && a.target === undefined) continue;
    adjusted.add(p.symbol);
    const full = list(ai.adjust).find(x => sym(x.symbol) === p.symbol && !thesisGap(x));
    if (full) theses.push(thesisLine(stamp, p.symbol, { ...full, target: Number(full.target) > 0 ? full.target : p.target }, p.thesis ? 'GÜNCELLEME' : 'TEZ', peOf(p.symbol)));
    const price = prices[p.symbol] || Infinity, asked = Number(a.stop) || 0;
    // Constitution: a stop never moves down. Unchanged levels are not written again.
    const stop = asked > 0 && asked <= price * (1 - stopRoom(st, p.symbol, price)) * 1.001 ? Math.max(asked, p.stop || 0) : p.stop || 0;
    const wanted = a.target === undefined || a.target === null ? p.target || 0 : Number(a.target) || 0;
    const target = wanted === 0 || wanted > price ? wanted : p.target || 0;
    if (!stop || (stop === (p.stop || 0) && target === (p.target || 0))) continue;
    head.unshift(`${stamp} · AYAR · ${p.symbol} · stop ${tl(stop)} · hedef ${tl(target)} · ${clean(a.reason, 120)}`);
  }
  const universe = new Set(st.universe.map(u => u.symbol));
  const watch = [...new Set([...list(ai.candidates).map(x => x && x.symbol), ...list(ai.watchlist)])].map(sym).filter(s => universe.has(s)).slice(0, 12);
  const levels = (Array.isArray(ai.levels) ? ai.levels : []).map(l => ({ symbol: sym(l.symbol), support: (l.support || []).map(Number), resistance: (l.resistance || []).map(Number) }))
    .filter(l => universe.has(l.symbol) && prices[l.symbol] > 0)
    // Sanity: support below and resistance above the price, within ±30%.
    .map(l => ({ ...l, support: l.support.filter(p => p > 0 && p < prices[l.symbol] && p > prices[l.symbol] * 0.7), resistance: l.resistance.filter(p => p > prices[l.symbol] && p < prices[l.symbol] * 1.3) }))
    .slice(0, 14);
  if (watch.length) head.unshift(`${stamp} · İZLEME · ${watch.join(', ')}`);
  const drawings = Object.fromEntries(Object.entries(files).filter(([, f]) => f.drawings.length).map(([s, f]) => [s, f.drawings]));
  return { balance: Object.fromEntries([...opened].map(x => [x, balanceText(files[x].file)])), looked: Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, [...v]])), steps, passed: list(ai.research_notes).filter(n => n && opened.has(sym(n.symbol))).map(n => `${sym(n.symbol)} (${clean(n.verdict, 12)}): ${clean(n.note, 200)}`), head, orders, provider, prices, watch, levels, drawings, theses, peOf, stamp, dataNote: `${st.market.length} hisse tarandı${researched ? ', ' + [...opened].join(' ') + ' araştırıldı' : ''}` };
}

// Theses of the orders that were placed, plus rewritten ones; the note keeps every thesis (newest first).
async function saveTheses(b, ctx, st, d, symbols) {
  const lines = [...d.orders.filter(o => String(o.side || '').toUpperCase() === 'BUY' && symbols.includes(String(o.symbol).toUpperCase().replace(/^BIST:/, ''))).map(o => thesisLine(d.stamp, String(o.symbol).toUpperCase().replace(/^BIST:/, ''), o, 'TEZ', d.peOf(String(o.symbol).toUpperCase().replace(/^BIST:/, '')))), ...d.theses];
  if (!lines.length) return;
  st.theses = [...lines, ...st.theses].slice(0, 200);
  await writeNote(b, ctx, THESIS_TITLE, st.theses);
}

// Writes the robot watchlist and d-robot-* drawings into the markets workspace (restored after the swing rework dropped it).
async function syncChart(b, ctx, plan) {
  if (DRY) return 'ok';
  // Leave the markets page first: it autosaves its own copy of the workspace on the way out.
  if (/markets\.php/.test(await b.url().catch(() => ''))) await go(b, ctx, 'dashboard.php');
  const lastTime = s => { const c = memory.candles[s] || []; return c.length ? c[c.length - 1].time : Math.floor(Date.now() / 1000); };
  const id = () => 'd-robot-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  const drawings = [];
  // The technical analysis of researched shares; the AI's own levels only where there is none (both together are unreadable).
  const drawn = plan.drawings || {};
  for (const [symbol, items] of Object.entries(drawn)) for (const x of items) drawings.push({ id: id(), symbolId: 'BIST:' + symbol, currency: 'TRY', ...x });
  for (const l of plan.levels || []) {
    if (drawn[l.symbol]) continue;
    const t = lastTime(l.symbol);
    for (const p of (l.support || []).slice(0, 3)) if (Number(p) > 0) drawings.push({ id: id(), symbolId: 'BIST:' + l.symbol, currency: 'TRY', type: 'hline', color: COLORS.support, price: Number(p), time: t });
    for (const p of (l.resistance || []).slice(0, 3)) if (Number(p) > 0) drawings.push({ id: id(), symbolId: 'BIST:' + l.symbol, currency: 'TRY', type: 'hline', color: COLORS.resistance, price: Number(p), time: t });
  }
  for (const x of plan.boxes || []) {
    if (!(x.stop < x.entry && x.target > x.entry)) continue;
    const t = lastTime(x.symbol), end = t + 15 * 86400;
    drawings.push({ id: id(), symbolId: 'BIST:' + x.symbol, currency: 'TRY', type: 'long-position', color: '#2962ff', points: [{ time: t, price: x.entry }, { time: end, price: x.target }, { time: end, price: x.stop }] });
  }
  const watch = [...new Set(plan.watch)].slice(0, WATCH.max).map(s => 'BIST:' + s);
  return b.eval(`(async () => {
    const plan = ${JSON.stringify({ watch, drawings, list: WATCH, max: 400 })};
    for (let attempt = 0; attempt < 2; attempt++) {
      const j = await fetch('api_market_workspace.php', { credentials: 'same-origin' }).then(r => r.json());
      const ws = j.workspace; if (!ws || !Array.isArray(ws.views)) return 'çalışma alanı yok';
      const v = ws.views.find(x => x.id === ws.activeViewId) || ws.views[0]; const s = v.state;
      const lists = Array.isArray(s.watchlists) ? s.watchlists : [];
      let list = lists.find(l => l.id === plan.list.id);
      if (!list) { list = { id: plan.list.id, name: plan.list.name, items: [], sections: [], sectionPositions: [] }; lists.push(list); }
      list.items = plan.watch; s.watchlists = lists;
      // The robot looks at its own list on Markets (live mode clicks through it).
      if (plan.watch.length) { s.activeWatchlistId = plan.list.id; s.watchIds = plan.watch.slice(); s.watchName = plan.list.name; }
      // Drawings stay on the chart. Only a share analysed again gets its old analysis replaced (and a new position box its old box).
      const mine = d => String(d.id || '').startsWith('d-robot-'), box = d => d.type === 'long-position';
      const again = new Set(plan.drawings.map(d => d.symbolId + (box(d) ? '|box' : '')));
      const all = Array.isArray(s.drawings) ? s.drawings : [];
      const kept = all.filter(d => mine(d) && !again.has(d.symbolId + (box(d) ? '|box' : '')));
      s.drawings = [...all.filter(d => !mine(d)), ...kept.slice(-Math.max(0, plan.max - plan.drawings.length)), ...plan.drawings];
      const r = await fetch('api_market_workspace.php', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspace: ws, baseRevision: ws._revision }) });
      if (r.ok) {
        const back = await fetch('api_market_workspace.php', { credentials: 'same-origin' }).then(x => x.json());
        const bv = back.workspace.views.find(x => x.id === back.workspace.activeViewId) || back.workspace.views[0];
        const has = (bv.state.watchlists || []).some(l => l.id === plan.list.id);
        return has ? 'ok' : 'liste kaydedilmedi (hesap türü tek listeye izin veriyor olabilir)';
      }
      if (r.status !== 409) return 'kaydedilemedi: HTTP ' + r.status;
    }
    return 'kaydedilemedi: çakışma';
  })()`, 60000);
}

// Watchlist = what the AI watches + what is held; drawings = its levels + a long-position box per holding.
async function refreshChart(b, ctx, st, prices, d) {
  const held = positionView(st, prices);
  const watch = [...held.map(p => p.symbol), ...(d ? d.watch : await readWatch(b, ctx))];
  const boxes = held.filter(p => p.stop && p.target).map(p => ({ symbol: p.symbol, entry: p.cost, target: p.target, stop: p.stop }));
  return syncChart(b, ctx, { watch, levels: d ? d.levels : null, drawings: d ? d.drawings : null, boxes });
}

// Stops and targets (set by the AI) are enforced on every tick without asking the AI again.
async function enforceStops(b, ctx, st, prices) {
  const orders = [];
  for (const p of positionView(st, prices)) {
    if (!(p.price > 0) || !p.id) continue;
    if (p.stop && p.price <= p.stop) orders.push({ symbol: p.symbol, side: 'SELL', sell_pct: 100, reason: `stop ${tl(p.stop)} ₺ çalıştı` });
    else if (p.target && p.price >= p.target) orders.push({ symbol: p.symbol, side: 'SELL', sell_pct: 100, reason: `hedef ${tl(p.target)} ₺ geldi` });
  }
  return orders.length ? execute(b, ctx, st, orders, prices, '', 'kural') : null;
}

const isOutdated = st => !!st.strategy && !String(st.strategyLines[0] || '').includes(STRATEGY_VERSION);

async function reflect(b, ctx, st) {
  const prices = Object.fromEntries(st.universe.map(u => [u.symbol, u.price]));
  const closed = st.entries.filter(e => e.kind === 'trade' && e.side === 'SAT' && e.pnl !== null && isFresh(e.line));
  const wins = closed.filter(e => e.pnl > 0), losses = closed.filter(e => e.pnl <= 0);
  const avg = list => list.length ? tl(list.reduce((s, e) => s + e.pnl, 0) / list.length) : '0';
  const equity = equityOf(st, prices);
  const outdated = isOutdated(st);
  const { data: ai, provider } = await askAI(b, [{ role: 'system', content: SYSTEM }, { role: 'user', content: reflectPrompt({
    strategy: outdated ? '' : st.strategy, outdated: false, sales: afterSales(st, prices), equity, goal: goalText(st, equity), totalPct: tl((equity / START_CAPITAL - 1) * 100), closed: closed.length, wins: wins.length, avgWin: avg(wins), avgLoss: avg(losses),
    positions: positionView(st, prices).map(p => `${p.symbol} ${p.pnlPct}%`).join(', '), journal: st.journal.lines.filter(isFresh).slice(0, 120),
  }) }], 9000, 'medium');
  if (!ai.strategy) throw new Error('Yapay zekâ strateji yazmadı');
  const stamp = `${isoDay()} ${clock().hhmm}`;
  const updated = !!st.strategy;
  const lines = [`${stamp} · ${provider} · ${updated ? 'güncelleme' : 'ilk strateji'} · ${STRATEGY_VERSION}`, ...(Array.isArray(ai.lessons) ? ai.lessons.map(l => '• ' + clean(l, 300)) : []), '', ...String(ai.strategy).split('\n')];
  await writeNote(b, ctx, STRATEGY_TITLE, lines);
  st.strategyLines = lines; st.strategy = lines.filter(Boolean).join('\n');
  return `strateji ${updated ? 'güncellendi' : 'yazıldı'} (${provider})`;
}

// Next session day: today before the open on a weekday, otherwise the next weekday.
// (Holidays: orders stay valid for 3 days, so they fill on the next real session.)
function nextSessionDay(c = clock()) {
  if (c.weekday && c.minutes < 10 * 60) return isoDay();
  const d = new Date(isoDay() + 'T12:00:00Z');
  do d.setUTCDate(d.getUTCDate() + 1); while ([0, 6].includes(d.getUTCDay()));
  return d.toISOString().slice(0, 10);
}

// One trader tick: does what is due now. Safe to call often.
async function tick(b, ctx) {
  const today = isoDay(), c = clock();
  const st = await loadState(b, ctx);
  if (st.journal.exists) await ensureCapital(b, ctx, st);
  await ensureMonth(b, ctx, st, Object.fromEntries(st.universe.map(u => [u.symbol, u.price])));
  let ph = phase();
  if (ph === 'preopen') ph = 'closed';
  // Holidays / data outages: no trading on prices that are not live.
  // (The index feed reports an open session as "REGULAR"; "OPEN" is accepted too.)
  const lead = new Set(st.market.slice(0, 100).map(m => m.symbol)), sample = lead.size ? st.universe.filter(u => lead.has(u.symbol)) : st.universe;
  if (ph === 'session' && sample.filter(u => ['REGULAR', 'OPEN'].includes(String(u.state || '').toUpperCase())).length <= sample.length / 2) ph = 'closed';
  const prices = Object.fromEntries(st.universe.map(u => [u.symbol, u.price]));
  const summary = () => `${st.pf.positions.length}/${LIMITS.positions} pozisyon · nakit ${tl(st.pf.cash.value)} ₺ · özsermaye ${tl(equityOf(st, prices))} ₺ (${tl((equityOf(st, prices) / START_CAPITAL - 1) * 100)}%)`;
  if (!st.journal.exists) {
    st.journal.lines = [`${today} ${c.hhmm} · Başlangıç · ${tl(START_CAPITAL)} ₺ sanal sermaye. Kararları yapay zekâ verir (Gemini, yedek Groq).`];
    await writeNote(b, ctx, JOURNAL_TITLE, st.journal.lines);
  }
  const save = async lines => {
    st.journal.lines = [...lines, ...st.journal.lines].slice(0, 400);
    await writeNote(b, ctx, JOURNAL_TITLE, st.journal.lines);
    st.entries = parseJournal(st.journal.lines);
  };
  const after = (x, o) => x.day > o.day || (x.day === o.day && x.time >= o.time);
  const filled = o => st.entries.some(t => t.kind === 'trade' && t.symbol === o.symbol && after(t, o));
  const refused = o => st.entries.some(n => n.kind === 'note' && after(n, o) && n.line.includes(' ' + o.symbol + ':'));

  if (ph === 'session') {
    const lines = [], notes = [];
    // 1) Orders from the evening analysis for today (valid up to 3 days over holidays) → at the first prices.
    const pending = st.entries.filter(e => e.kind === 'order' && isFresh(e.line) && e.forDay <= today && daysBetween(e.forDay, today) <= 3 && !filled(e) && !refused(e));
    if (pending.length) {
      const r = await execute(b, ctx, st, pending.map(o => ({ symbol: o.symbol, side: o.side === 'SAT' ? 'SELL' : 'BUY', budget_pct: o.pct, sell_pct: o.pct, stop: o.stop, target: o.target, reason: o.line.split(' · ').slice(-1)[0] })), prices, '(açılış) ', 'emir');
      lines.unshift(...r.lines); notes.push(...r.done);
    }
    // 2) The AI's stops and targets.
    const s = await enforceStops(b, ctx, st, prices);
    if (s) { lines.unshift(...s.lines); notes.push(...s.done); }
    if (lines.length) { await save(lines); await saveDiary(b, ctx, fills(lines)); }
    if (notes.length) st.pf = await readPortfolio(b, ctx);
    // 3) AI review: from 10:15 about every SESSION_REVIEW_MIN minutes, plus one closing review ~17:35.
    const reviews = st.entries.filter(e => e.kind === 'decision' && e.day === today && /· (seans içi|kapanış) ·/.test(e.line));
    const lastReview = reviews.length ? Math.max(...reviews.map(e => toMin(e.time))) : -1;
    let kind = null;
    if (c.minutes >= 17 * 60 + 35) { if (c.minutes <= 17 * 60 + 58 && !reviews.some(e => /· kapanış ·/.test(e.line))) kind = 'close'; }
    else if (c.minutes >= 10 * 60 + 15 && (lastReview < 0 || c.minutes - lastReview >= SESSION_REVIEW_MIN)) kind = 'session';
    let chart = 'ok', review = '';
    // A failed AI call (quota, outage) is retried after 15 minutes, not on every 5-minute tick.
    if (kind && Date.now() - (memory.reviewTriedAt || 0) < 15 * 60000) kind = null;
    if (DRY) kind = kind || 'session';
    if (kind) {
      memory.reviewTriedAt = Date.now();
      // A strategy from before the current rules is rewritten first, not after the close.
      if (isOutdated(st)) notes.push(await reflect(b, ctx, st));
      const d = await decide(b, ctx, st, kind);
      const r = await execute(b, ctx, st, d.orders, d.prices, kind === 'close' ? 'kapanış · ' : 'seans içi · ', d.provider);
      await save([...r.lines, ...d.head]);
      await saveTheses(b, ctx, st, d, r.done.filter(x => x.startsWith('AL ')).map(x => x.slice(3)));
      await saveDiary(b, ctx, [...buysOf(d, r.done.filter(x => x.startsWith('AL ')).map(x => x.slice(3)), 'ALDIM'), ...fills(r.lines)]);
      notes.push(...r.done);
      review = ` · ${kind === 'close' ? 'kapanış' : 'seans'} kararı (${d.provider})${r.skipped.length ? ', uygulanmayan ' + r.skipped.length : ''} · ${d.dataNote}`;
      st.pf = await readPortfolio(b, ctx);
      chart = await refreshChart(b, ctx, st, d.prices, d);
    } else if (notes.length) chart = await refreshChart(b, ctx, st, prices, null);
    return `seans · ${notes.length ? notes.join(', ') : 'işlem yok'}${review}${chart === 'ok' ? '' : ' · grafik: ' + chart} · ${summary()}`;
  }

  // Closed. Weekly reflection first (Friday evening or the weekend), or a first strategy when there is none.
  const reflectedDay = (String(st.strategyLines[0] || '').match(/^(\d{4}-\d{2}-\d{2})/) || [])[1] || '';
  const weekly = (c.day === 'Fri' && c.minutes >= 18 * 60 + 10) || c.day === 'Sat' || c.day === 'Sun';
  const outdated = isOutdated(st);
  if (!st.strategy || outdated || (weekly && (!reflectedDay || daysBetween(reflectedDay, today) >= 5))) return (await reflect(b, ctx, st)) + ' · ' + summary();

  // Evening/night analysis: once per coming session (after 18:15, or before the open if the evening one failed).
  // ROBOT_TRADER_SIMDI=1 (local tests only) runs it at any closed time.
  const forDay = nextSessionDay(c);
  const evening = c.minutes >= 18 * 60 + 15 || c.minutes < 9 * 60 + 30 || !c.weekday || process.env.ROBOT_TRADER_SIMDI === '1';
  const done = st.entries.some(e => e.kind === 'decision' && isFresh(e.line) && e.line.includes('· için ' + forDay));
  if (!evening || done) return `seans kapalı · ${done ? forDay + ' emirleri hazır' : 'akşam analizi 18:15 sonrası'} · ${summary()}`;
  const d = await decide(b, ctx, st, 'night', { forDay });
  const stamp = `${today} ${clock().hhmm}`;
  const orders = d.orders.slice(0, LIMITS.ordersPerDecision);
  // Stops broken at the close become sell orders even if the AI kept the position.
  for (const p of positionView(st, prices)) {
    const selling = orders.some(o => String(o.symbol || '').toUpperCase() === p.symbol && String(o.side || '').toUpperCase() === 'SELL');
    if (p.stop && p.price <= p.stop && !selling) orders.push({ symbol: p.symbol, side: 'SELL', sell_pct: 100, reason: `kapanış stop ${tl(p.stop)} ₺ altında` });
  }
  const lines = orders.map(o => {
    const sell = String(o.side || '').toUpperCase() === 'SELL';
    return `${stamp} · EMİR · ${sell ? 'SAT' : 'AL'} · ${String(o.symbol || '').toUpperCase().replace(/^BIST:/, '')} · %${sell ? (Number(o.sell_pct) || 100) : (Number(o.budget_pct) || 10)}${Number(o.stop) > 0 ? ' · stop ' + tl(Number(o.stop)) : ''}${Number(o.target) > 0 ? ' · hedef ' + tl(Number(o.target)) : ''} · için ${forDay} · ${clean(o.reason, 140)}`;
  });
  await save([...lines.reverse(), ...d.head]);
  await saveTheses(b, ctx, st, d, orders.map(o => String(o.symbol || '').toUpperCase().replace(/^BIST:/, '')));
  await saveDiary(b, ctx, buysOf(d, orders.map(o => bare(o.symbol)), `ALIM EMRİ, ${forDay} açılışında`));
  const chart = await refreshChart(b, ctx, st, prices, d);
  return `akşam analizi: ${orders.length} emir ${forDay} için, ${d.watch.length} hisse takipte (${d.provider}) · ${d.dataNote}${chart === 'ok' ? '' : ' · grafik: ' + chart} · ${summary()}`;
}

module.exports = {
  traderStep: { name: 'Sanal trader (yapay zekâ)', run: tick },
  traderTick: tick, analyse, parseJournal, phase, decide, execute, positionView, fileText, profitGap, thesisLine, thesisGap, saleGap, balanceText, diaryEntry, stopRoom, isFresh, SYSTEM,
};
