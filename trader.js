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
// The AI has no trading limits (user, 2026-12-29): which share, how much, how many, stop or none, adding to a loser and selling are its
// calls. Only accident protection is fixed: cash only, known shares and prices, no buy without a read file, KAP news and a written
// thesis, no invented figures, no trade when the journal cannot be read.
//
// Memory between runs lives on the site: notes "Trader defteri (robot)" (journal) and "Strateji defteri (robot)".
'use strict';
const { sleep } = require('./driver');
const { technicalView } = require('./teknik');
const tools = require('./araclar');
const { isoDay, exists, go, settle, closeSwal, openNote } = require('./site-features').helpers;

const CASH_TITLE = 'Robot yatırım hesabı';
const START_CAPITAL = 1024005.5;    // 250.000 ₺, raised to 1.000.000 ₺ on 2026-12-10 and by the sold example shares (24.005,50 ₺) on 2026-12-30; the difference is deposited once
const FIRST_CAPITAL = 250000;       // what accounts created before that started with
const CAPITAL_TITLE = 'Sermaye (robot)';
const JOURNAL_TITLE = 'Trader defteri (robot)';
const STRATEGY_TITLE = 'Strateji defteri (robot)';
const THESIS_TITLE = 'Yatırım tezleri (robot)';
const TABLE_ROWS = 300;             // shares printed in the prompt; the AI's own scans reach all of them
const RESEARCH_MAX = 5;             // files opened per step
const TOOL_ROUNDS = 5;              // steps the AI may take with the site's tools before its final decision
const NIGHT_ROUNDS = 8;             // the market is closed, there is time to look further
const TOOLS_PER_ROUND = 8;
const COMMISSION = 0;              // the user's broker charges nothing (2026-12-30; was 0.002 per side)
const MONTHLY_TARGET_PCT = 10;     // the month's goal on month-start equity
const MONTH_TITLE = 'Aylık hedef (robot)';
// Like a person at the screen (user, 2026-12-29): live prices are compared with its levels every 30 s, a short look by the AI every
// GLANCE_MIN minutes (or when the AI itself said it would be back) says "wait" or "act"; acting opens a full decision at once. Looks stop at CALLS_FOR_GLANCES of the day's 160 calls.
const GLANCE_MIN = 15, CALLS_FOR_GLANCES = 120;
const WATCH_NOTE = 'Canlı izleme (robot)';
const SESSION_REVIEW_MIN = 120;          // AI review interval during the session
// Strategy notes written before the profit-seeking session trader (2026-12-08) are rewritten once.
// ozgur-v10 (2026-12-29, user): no trading limits at all; cheap shares or risen ones with room left; KAP problems checked before every
// buy; it may average down when it still trusts the share.
// sabir-v9 (2026-12-29, user): buy a sound company whose price is squeezed and wait for the target, however long it takes; at the
// buy write why, the target, how long it will wait and everything it looked at (note "Alım günlüğü (robot)").
// erken-v8 (2026-12-29): aim = find shares BEFORE they rise; the AI searches all 300 shares itself with the site's tools (araclar.js).
// tez-v7 (2026-12-23): research first (statements, KAP, technical analysis), buy with a written thesis, hold; replaces tasi-v6.
const STRATEGY_VERSION = 'ozgur-v10';
// 2026-12-29 17:56: the user had everything sold and the trader starts again from cash. Orders, comments and scores from before
// this moment belong to the old strategy (its last run that evening still wrote orders) and are neither filled nor shown to the AI.
const FRESH_FROM = '2026-12-29 18:36';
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
  await openNote(b, title);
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
  if (sel) await openNote(b, title);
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
    if (m) { out.push({ day: m[1], time: m[2], kind: 'order', side: m[3], symbol: m[4], pct: parseTl(m[5]), stop: num(line, 'stop'), target: num(line, 'hedef'), limit: num(line, 'en fazla') || 0, forDay: (line.match(/· için (\d{4}-\d{2}-\d{2})/) || [])[1] || m[1], line }); continue; }
    m = line.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) · (AL|SAT) · ([A-Z0-9]+) · ([\d.]+) lot · ([\d.,]+) ₺/);
    if (m) {
      const k = line.match(/K\/Z ([+-])([\d.,]+) ₺/);
      out.push({ day: m[1], time: m[2], kind: 'trade', side: m[3], symbol: m[4], lots: Number(m[5]), price: parseTl(m[6]), stop: num(line, 'stop'), target: num(line, 'hedef'), pnl: k ? parseTl(k[2]) * (k[1] === '-' ? -1 : 1) : null, line });
      continue;
    }
    m = line.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) · EMİR İPTAL · ([A-Z0-9]+)/);
    if (m) { out.push({ day: m[1], time: m[2], kind: 'cancel', symbol: m[3], line }); continue; }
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
const memory = { awayUntil: 0, levels: [], hits: {}, alarmed: {}, glanceAt: 0, calls: 0, candles: {}, universe: [], universeAt: 0, market: [], marketAt: 0, files: {}, index: [], month: null, capitalOk: false, journal: [], requestTries: 0 };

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
  const rows = await b.eval(`fetch('api_robot_trader_market.php?hepsi=1', { credentials: 'same-origin' }).then(r => r.json()).then(j => j.success && !j.stale ? j.rows : []).catch(() => [])`, 60000);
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
  return `${stamp} · ${kind} · ${symbol}${Number(o.target) > 0 ? ' · hedef ' + tl(Number(o.target)) + ' ₺' : ''} · vade ${until}${o.plan ? ' · PLAN: ' + clean(o.plan, 600) : ''} · TEKNİK: ${clean(o.technical, 350)} · BİLANÇO: ${clean(o.fundamentals, 350)}${o.story ? ' · HİKÂYE: ' + clean(o.story, 250) : ''}${o.timing ? ' · NEDEN ŞİMDİ: ' + clean(o.timing, 300) : ''}${o.solid ? ' · NEDEN BATMAZ: ' + clean(o.solid, 300) : ''}${o.kap ? ' · KAP: ' + clean(o.kap, 300) : ''} · KARŞI: ${clean(o.against, 250)} · HESAP: ${clean(o.target_math, 300)}${pe && pe.pe > 0 && pe.price > 0 && Number(o.target) > 0 ? ` (hedefte F/K ${r1(pe.pe * o.target / pe.price)}, bugün ${r1(pe.pe)})` : ''}${o.exit_if ? ' · BOZULURSA: ' + clean(o.exit_if, 300) : ''}`;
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
  if (String(o.kap || '').trim().length < 30) return 'KAP kontrolü yazılmamış';
  if (String(o.plan || '').trim().length < 60) return 'alım notu (plan) yazılmamış';
  if (String(o.against || '').trim().length < 20) return 'karşı kanıt yazılmamış';
  if (evidence(o.target_math, o) < 2) return 'hedefin hesabı yok';
  if (!(Number(o.horizon_days) > 0)) return 'vadesi yok';
  return '';
}
// Homework done beforehand ("HAZIR" lines, 10 days): a share it wants but has not bought yet. When its price comes the AI only checks
// what is new; the sections it leaves out are taken from here.
const PARTS = { PLAN: 'plan', 'TEKNİK': 'technical', 'BİLANÇO': 'fundamentals', 'HİKÂYE': 'story', 'NEDEN ŞİMDİ': 'timing', 'NEDEN BATMAZ': 'solid', KAP: 'kap', 'KARŞI': 'against', HESAP: 'target_math', BOZULURSA: 'exit_if' };
function preparedOf(st, held, today = isoDay()) {
  const out = {};
  for (const line of st.theses) {
    const m = line.match(/^(\d{4}-\d{2}-\d{2}) \d{2}:\d{2} · (?:HAZIR|TEZ) · ([A-Z0-9]+) · /);
    if (!m || out[m[2]] || held.has(m[2]) || !isFresh(line) || daysBetween(m[1], today) > 10) continue;
    const bits = line.split(/ · (PLAN|TEKNİK|BİLANÇO|HİKÂYE|NEDEN ŞİMDİ|NEDEN BATMAZ|KAP|KARŞI|HESAP|BOZULURSA): /), parts = {};
    for (let i = 1; i < bits.length; i += 2) parts[PARTS[bits[i]]] = bits[i + 1].replace(/ \(hedefte F\/K [^)]*\)$/, '');
    const until = (line.match(/ · vade (\d{4}-\d{2}-\d{2})/) || [])[1];
    out[m[2]] = { line, parts: { ...parts, target: num(line, 'hedef') || undefined, horizon_days: until ? Math.max(5, daysBetween(today, until)) : 90 } };
  }
  return out;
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
  memory.calls = Number(res.body.callsToday) || 0;
  let parsed;
  try { parsed = JSON.parse(res.body.content); } catch (e) { throw new Error('Yapay zekâ geçersiz JSON döndürdü'); }
  return { data: parsed, provider: res.body.provider === 'gemini' ? 'Gemini' : 'Groq' };
}

const SYSTEM = `Sen Parapil'in test robotunun sanal BIST trader'ısın. Gerçek para yok, ama amacın gerçek bir yatırımcı gibi
varlığını BÜYÜTMEK. Dünyanın en donanımlı traderı gibi çalış: grafiği, bilançoyu, KAP haberlerini, kurum hareketlerini ve şirketin
hikâyesini birlikte oku; bütün hisseleri aynı anda karşılaştırabildiğin için insanların gözden kaçırdığını bul.

ANA AMACIN: DAHA YÜKSELECEK HİSSEYİ BULMAK. İki tür hisse ararsın:
1) UCUZ KALMIŞ: düşmüş ya da yerinde saymış, değerinin altında kalmış, satıcısı tükenmekte olan hisse.
2) YÜKSELMİŞ AMA YETERİNCE YÜKSELMEMİŞ: yükselişi kârına, büyümesine ve hikâyesine göre hâlâ az kalan, önünde yer olan hisse.
Kendine hep sor: "Bu hisse NEDEN buradan daha yukarı gider ve piyasa bunu neden henüz fiyatlamadı?" Hangi işaretle anlayacağına sen karar verirsin.
Tek işarete güvenme, birbirini doğrulayan kanıt ara. Ucuzluk ya da yükselmiş olmak tek başına neden değildir.

NASIL ÇALIŞIRSIN: her hissede HER ŞEYE eksiksiz bak: grafik ve göstergeler, bilanço ve geçmiş çeyrekler, borç ve nakit, değerleme, kurum hareketleri, KAP.
- KAP'TA SORUN VAR MI? Alımdan önce mutlaka bak: dosyadaki kap_sorun_taramasi_1_yil ve kap_son_150_gun. Dava, ceza, SPK işlemi, tedbir, üretimin durması,
  konkordato, temerrüt, bedelli, büyük ortak satışı, iptal edilen iş gibi bir bilgi hisseyi HAK ETTİĞİ İÇİN ucuz yapmış olabilir. Şirketin geleceğini bozan bir
  bilgi varsa hisse ne kadar ucuz olursa olsun ALMA; önemsizse neden önemsiz olduğunu yaz. İyi haberleri de aynı ciddiyetle tart.
- ŞİRKET SAĞLAM MI? Beklerken batmamalı. Son KAP raporundaki finansal borcu, nakdi ve faaliyet kârındaki değişimi AYNEN yaz. PD/DD'yi F/K diye yazma.
- Sonra karar ver: "Bu hisseyi şuradan, şu kadar parayla alırım, şurada satarım."
- SÜRE ÖNEMLİ DEĞİL: hedef gelene kadar beklersin; haftalar da olur aylar da. Vade geldiğinde satmak zorunda değilsin.

HER ALIMIN BİR YATIRIM TEZİ OLUR (neden, neden ŞİMDİ, nereye kadar): "Bunu şu nedenle alıyorum, şu tarihe kadar şu fiyata gitmesini bekliyorum, şu olursa yanılmışım demektir."
- horizon_days: beklediğin süre (3 gün de olur, 90 gün de, 365 gün de). target: o sürede beklediğin satış fiyatı; robot bu fiyatta satar.
- timing: NEDEN ŞİMDİ. Yükselişin yakında başlayacağını gösteren işaretler ve bunu başlatacak olay ya da seviye, sayıyla. Yazmazsan alım UYGULANMAZ.
- kap: KAP KONTROLÜN. Son 1 yılın bildirimlerinde sorun var mı; "ÖNEMLİ" işaretli HER bildirimi tarihiyle (örnek: 2026-05-18) an ve neden alıma engel olmadığını yaz; yoksa neye baktığın. Yazmazsan alım UYGULANMAZ.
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
  hedefi yükseltip vadeyi uzatabilir, hisseye EKLEME yapabilirsin.
- ORTALAMA DÜŞÜRME serbest: aldığın hisse örneğin %20 düştüyse dosyasına yeniden bak. Şirkete hâlâ güveniyorsan ve düşüşün nedeni kötü bir bilanço ya da KAP
  haberi değilse ekleyip maliyetini düşürebilirsin. Güvenin bozulduysa ekleme; tut ya da sat. Buna önceden nakit ayırıp ayırmayacağın da senin kararın.

YAKLAŞIMIN:
- İYİ HİSSEYİ BUL VE TAŞI. Alış nedenin geçerli olduğu sürece elinde tut; bir gün, bir hafta ya da aylarca olabilir,
  süreyi sen belirlersin. Aynı gün satman da serbest, ama yalnızca gerçek bir nedenle.
- GEREKSİZ AL-SAT YAPMA. Çoğu değerlendirmede doğru karar hiçbir şey yapmamaktır; orders boş kalabilir. Sırf sana soruldu
  diye, küçük bir geri çekilme ya da "momentum zayıfladı" hissiyle satma. Satacaksan alış nedeninde NEYİN değiştiğini sayıyla yaz.
- Sattığın hisseyi az sonra daha pahalıya geri almak en pahalı hatandır; satmadan önce "yarın geri almak ister miyim?" diye sor.
- Satarken alıştan bu yana O HİSSEDE neyin değiştiğini changed_before ve changed_now alanlarına yaz; kendi kararlarından böyle öğrenirsin. Sayı uydurma.
- Bir hisseden diğerine ancak yenisi belirgin biçimde daha iyiyse geç.
- NE KADAR ALACAĞIN SENİN KARARIN: güvendiğin tek hisseye bütün parayı koyabilirsin, dağıtabilirsin, iyi bir şey yoksa nakitte
  bekleyebilirsin. Hiçbiri zorunlu ya da yasak değil.
- Kazananı erken satma: hedefe yaklaşan hissede tez hâlâ güçlüyse hedefi yükselt ya da kaldır (adjust, target: 0). Hedefe gelince robot
  TAMAMINI satar.
- Stop ZORUNLU DEĞİL. Koyarsan robot o fiyatta sana sormadan TAMAMINI satar; koymazsan (stop: 0) düşüşte kararı sen verirsin. Düşünce eklemeyi
  düşündüğün hissede stop bununla çelişir. Dilediğin zaman yükseltir, indirir ya da kaldırırsın. Fiyata çok yakın stoplar geçmişte iyi hisseleri kaybettirdi.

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

SEANSTA EKRAN BAŞINDASIN, bir insan gibi: takip listendeki canlı fiyatlar 30 saniyede bir izlenir, ${GLANCE_MIN} dakikada bir ekrana bakar "bekle" ya da "harekete geç"
dersin. Her seans günü en az bir kez bakarsın; bir iki kez mi, saatlerce mi bakacağına sen karar verirsin. Bütün gün ekrana bakmak zorunda değilsin: hisselerini aldıysan, hedef uzaktaysa ve yapacak bir şey yoksa tekrar_bak ile ne zaman döneceğini söyleyip çık
(ör. 90 = 90 dakika sonra, 0 = bugünlük bitti). Sen yokken stop, hedef, bekleyen emir ve alarmların çalışır; kurduğun alarm fiyatı gelince sana hemen sorulur; yaklaşık ${SESSION_REVIEW_MIN / 60} saatte bir ve kapanışa yakın geniş değerlendirme yaparsın. Doğru fiyatı beklemek
serbest: düşerse alırım deyip izleyebilirsin. Seans içi emirlerin şimdiki fiyattan, seans dışında girdiklerin ertesi açılışta gerçekleşir.
Stop ve hedeflerini robot her 5 dakikada bir uygular. Stratejini kendi strateji
defterine yazar, sonuçlarına göre geliştirirsin.

ALIM-SATIM SINIRIN YOK: hangi hisse, kaç hisse, ne kadar para, ne zaman ve nasıl satılacağı tümüyle senin kararın. Robotun uyguladığı yalnızca şunlar:
- Yalnızca eldeki nakit (kaldıraç ve açığa satış yok).
- Dosyasını okumadığın, KAP'ına bakmadığın ya da nedenini yazmadığın hisse alınmaz; uydurma sayı kabul edilmez.
Piyasa yorumunu her seferinde güncel sayılarla yeniden yap; önceki kararlarındaki cümleyi kopyalama.
Yalnızca verilen sayıları kullan; veri uydurma. Yanıtın tek bir JSON nesnesi olsun; metinleri Türkçe yaz.`;

// The final answer's form. When research is due it is sent only with the first tool results: given at once, the AI skipped
// the tools and wrote its decision straight away (trial 2026-12-29).
const FINAL = `B) SON KARAR:
{"market_view": "piyasa hakkında 1-2 cümle",
 "research_notes": [{"symbol": "ASELS", "verdict": "al | izle | geç", "note": "EN önemli neden, sayıyla, tek cümle"}],
 "orders": [{"symbol": "ASELS", "side": "BUY", "budget_pct": <senin belirlediğin sayı>, "limit": 0, "stop": 0, "target": 450, "horizon_days": 90, "technical": "sayılarla teknik kanıt", "fundamentals": "sayılarla bilanço ve değerleme kanıtı", "story": "hikâye", "timing": "neden yakında yükselecek: işaretler, tetik ve şimdiye kadar ne kadar yükseldiği, sayıyla", "solid": "neden batmaz, sayıyla", "kap": "KAP kontrolün: sorun var mı, tarihiyle", "plan": "alım notun, birinci ağızdan 2-4 cümle", "against": "alıma karşı en güçlü kanıt", "target_math": "hedefin hesabı", "exit_if": "tezi bozacak olay", "reason": "tek cümle özet"},
            {"symbol": "THYAO", "side": "SELL", "sell_pct": 100, "replaced_by": "yerine alacağın hisse, yoksa boş", "changed_before": "tezini yazarkenki durum, sayıyla", "changed_now": "bugün değişen durum, yeni sayıyla", "reason": "kısa gerekçe"}],
 "adjust": [{"symbol": "TOASO", "stop": 280, "target": 350, "horizon_days": 90, "technical": "…", "fundamentals": "…", "story": "…", "timing": "…", "solid": "…", "kap": "…", "plan": "…", "against": "…", "target_math": "…", "exit_if": "…", "reason": "…"}],
 "tekrar_bak": 90,
 "alarms": [{"symbol": "SAHOL", "below": 92.5, "above": 101, "why": "bu fiyata gelince ne yapmayı düşünüyorum"}],
 "raise": [{"symbol": "SAHOL", "limit": 0, "reason": "bu fiyattan da neden alırım, hedefe göre kalan kazanç"}],
 "cancel": [{"symbol": "SAHOL", "reason": "bekleyen emirden neden vazgeçtin"}],
 "candidates": [{"symbol": "TAVHL", "why": "neden beğendim, sayıyla", "trigger": "hangi fiyatta, ne olursa alırım", "target": 340, "horizon_days": 90, "technical": "…", "fundamentals": "…", "story": "…", "timing": "…", "solid": "…", "kap": "…", "plan": "…", "against": "…", "target_math": "…", "exit_if": "…"}],
 "watchlist": ["ALARK", "TAVHL"],
 "levels": [{"symbol": "ALARK", "support": [98.5, 95], "resistance": [104, 110]}],
 "strategy": "yalnızca strateji defterin yoksa: ilk stratejin (kurallar, risk, ne zaman alır/satarsın), en fazla 1500 karakter"}`;
const FINAL_RULES = `limit İSTEĞE BAĞLI: 0 = açılış fiyatı ne olursa olsun al. Hedefin çok yukarıdaysa birkaç lira pahalı açılması önemli değildir: 50 TL'lik hisseye 100 TL hedefin varsa 60'tan da alabilirsin. Yalnız belli bir fiyatın üstünde GERÇEKTEN istemiyorsan limit yaz.
Hisse limitinin üstünde açılırsa sana hemen yeniden sorulur; o fiyattan alıp almayacağına yine sen karar verirsin.
alarms: canlı izlenecek fiyatların TAM listesi (en fazla 12; below = bu fiyata inerse, above = bu fiyata çıkarsa haber ver; biri yeter). Alan yoksa eski alarmların durur.
raise: bekleyen emrin üst fiyatını değiştirir (limit 0 = şimdiki fiyattan al); tezini yeniden yazman gerekmez.
budget_pct özsermayenin yüzdesidir (100'e kadar); miktarı o hisseye ne kadar güvendiğine göre kendin belirle, yanıtta yalnız sayı yaz. sell_pct pozisyonun yüzdesi (100 = tamamı). Elindeki hisseye BUY yazarsan ekleme olur. adjust'ta target 0 = hedef yok, stop 0 = stop yok; tez
bölümlerini yalnız tez yazacak ya da yeni bilgiyle güncelleyeceksen ekle. orders ve adjust boş olabilir; işlem yapmıyorsan market_view içinde nedenini yaz.
research_notes'a incelediğin HER hisseyi yaz. candidates: beğenip henüz almadığın hisselerin TAM listesi (en fazla 6); listeden çıkardığının nedenini research_notes'a yaz.
Fiyatı gelince alacağın adayın araştırmasını ŞİMDİ bitir ve tez bölümlerini adayla birlikte yaz: saklanır, fiyat gelince baştan araştırmazsın. Önceden hazırladığın ve değişmeyen adayda bölümleri yeniden yazman gerekmez. watchlist: yükselişini beklediğin ve yakından izlemek istediğin hisselerin TAM listesi (en fazla 12; eldekiler otomatik eklenir).
levels: takip ettiğin ve elindeki hisseler için grafiğe çizilecek destek/direnç (hisse başına en fazla 3+3, fiyat verisiyle tutarlı).`;

function decisionPrompt(kind, d) {
  const intro = {
    preopen: 'Açılış seansı (emir toplama). Emirlerin seans açılınca açılış fiyatından gerçekleşir; fiyatlar dünkü kapanıştır.',
    session: `Seans içi değerlendirme (yaklaşık ${SESSION_REVIEW_MIN} dakikada bir). Emirlerin şimdiki fiyattan hemen gerçekleşir. Önce elindekilere bak: alış nedenleri hâlâ geçerli mi? Geçerliyse taşı. Sonra araçlarınla yükselişi yakında başlayacak yeni bir hisse ara; bulamazsan bekle.`,
    trigger: `ALMAK İSTEDİĞİN HİSSE YAZDIĞIN FİYATIN ÜSTÜNDE: ${d.trigger}. Bu fiyattan da alır mısın? Karar senin: hedefine göre kalan kazanç hâlâ iyiyse ve o fiyata inmesini beklemiyorsan raise ile limiti kaldır (0) ya da yükselt; inmesini bekleyeceksen hiçbir şey yazma; vazgeçtiysen cancel yaz.`,
    night: `Akşam analizi (piyasa kapalı). Günün kapanış verileriyle karar ver; emirlerin ${d.forDay} seansı başlamadan girilir ve açılışta gerçekleşir. Acelen yok, araştırma adımlarını rahatça kullan. Yarın açılışta mutlaka almak istediğin hisse varsa emrini şimdi gir. EMİR BIRAKMAK ZORUNDA DEĞİLSİN: beğendiğin hissenin araştırmasını bu akşam bitirip candidates'e tez bölümleriyle, alarms'a fiyatıyla yaz, yarın fiyatı izle, doğru bulduğun anda al. Elindekilerin alış nedeni sürüyor mu?`,
    look: `EKRAN BAŞINDASIN, seans açık: ${d.trigger} Şimdi karar ver: almak, satmak, eklemek ya da beklemek. ÖNCEDEN HAZIRLADIĞIN hissede araştırman bitmiştir, baştan başlama: aşağıdaki güncel dosyasında hazırlığından sonra çıkan ve onu bozan bir şey (yeni KAP haberi, çöken grafik) var mı ona bak, yoksa al; orders'a yalnız symbol, side, budget_pct, reason ve değişen bölümleri yaz. Hiç araştırmadığın yeni bir hisseyi ancak araştırarak alırsın. Emrin şimdiki fiyattan hemen gerçekleşir. Fiyat henüz doğru değilse bekle, gerekirse alarmını değiştir.`,
    recheck: `Emir kontrolü (piyasa kapalı). ${d.forDay} açılışı için emirlerin aşağıda BEKLEYEN EMİRLER'de; yazmadan geçersen aynen geçerli kalırlar. Son karardan bu yana çıkan KAP haberine ve gelişmeye bak. Vazgeçtiğin emri cancel'a yaz; fiyatını, miktarını değiştireceğin emri orders'a yeniden yaz (eskisinin yerine geçer); daha iyi bir hisse bulduysan ekle.`,
    close: 'Kapanışa az kaldı (kapanış seansı 18:00–18:10). Olağan olan pozisyonları taşımaktır; yalnızca alış nedeni bozulanı kapat. Emirlerin şimdiki fiyattan hemen gerçekleşir.',
  }[kind];
  return `${intro}
Saat: ${d.now}

STRATEJİ DEFTERİN:
${d.strategy || '(henüz yok — ilk stratejini "strategy" alanına yaz)'}

${d.goal}

PORTFÖY: nakit ${tl(d.cash)} ₺ (%${r1(d.cash / (d.equity || 1) * 100)}) · özsermaye ${tl(d.equity)} ₺ (başlangıç ${tl(START_CAPITAL)} ₺, toplam ${r1((d.equity / START_CAPITAL - 1) * 100)}%)
Açık pozisyonlar:
${d.positions.length ? d.positions.map(p => `- ${p.symbol}: ${p.lots} lot · özsermayenin %${r1(p.lots * p.price / (d.equity || 1) * 100)}'i · maliyet ${p.cost} · fiyat ${p.price} · K/Z ${p.pnlPct}% · stop ${p.stop ?? '-'} · hedef ${p.target || '-'} · ${p.boughtAt ? p.boughtAt + "'de alındı" : p.days + ' gündür elde'}${p.why ? ' · alış nedeni: ' + p.why : ''}\n    ${p.thesis || 'TEZİ YOK: dosyasına bak, adjust içinde tezini yaz (technical, fundamentals, story, timing, solid, kap, plan, against, horizon_days, target, target_math, exit_if) ya da sat'}`).join('\n') : '(yok)'}${d.positions.some(p => p.pnlPct <= -10) ? `\nMALİYETİNİN ÇOK ALTINDA: ${d.positions.filter(p => p.pnlPct <= -10).map(p => `${p.symbol} (%${p.pnlPct})`).join(', ')}. Her biri için dosyasına yeniden bak ve research_notes'a kararını nedeniyle yaz: ortalama düşürmek için EKLE, TUT ya da SAT. Düşüşü yeni bir bilanço ya da KAP haberi mi açıklıyor?` : ''}

BEKLEYEN EMİRLER (paraları henüz harcanmadı, nakit hesabında bunları düş):
${d.waiting || '(yok)'}

KURDUĞUN FİYAT ALARMLARI:
${d.alarms || '(yok)'}
${d.looks ? `\nBUGÜN EKRANDA GÖRDÜKLERİN (yeniden eskiye):\n${d.looks}\n` : ''}
ELDEKİLERİN VE BEKLEYEN EMİRLERİN DOSYALARI:
${d.files || '(yok)'}

TRADER DEFTERİNDEN SON KAYITLAR (yeniden eskiye):
${d.recent.length ? d.recent.join('\n') : '(yok)'}

${d.score}

${d.sales ? `SATTIKLARIN SONRADAN NE YAPTI (erken satıyorsan bundan öğren):\n${d.sales}\n\n` : ''}PİYASA (XU100): ${JSON.stringify(d.index)}
VERİ DURUMU: ${d.dataNote}

HİSSELER — en çok işlem gören ${Math.min(TABLE_ROWS, d.count)} hisse (işlem hacmine göre sıralı). Borsadaki ${d.count} hissenin HEPSİNİ alabilirsin; tabloda olmayanlara "tara" ve "incele" ile ulaşırsın. Alan adları aşağıdaki "tara" aracında açıklı;
durum=ELDE portföyünde, TEDBİR borsa tedbiri altında:
${d.market}

${d.requests && d.requests.length ? `SİTE SAHİBİNİN BAKMANI İSTEDİĞİ HİSSELER: ${d.requests.join(', ')}
Yalnızca incelemeni ve ne düşündüğünü yazmanı istiyor; AL DEMİYOR, bunları alman beklenmiyor. İstenmiş olmaları alım nedeni değildir ve puanlarını artırmaz: başka her hisseye baktığın gibi bak, beğenmediğine rahatça "geç" de. Her birinin dosyasını, grafiğini ve kurum işlemlerini incele (adım başına 2-3 hisse), sonra her biri için research_notes'a görüşünü yaz: güçlü yanı, zayıf yanı, bugünkü fiyat; 2-3 cümle, sayıyla.

` : ''}ADAY LİSTEN (önceki kararlarında beğenip almadıkların; önce bunları yeniden değerlendir):
${d.candidates || '(boş)'}
${d.ready ? `\nÖNCEDEN HAZIRLADIĞIN ALIMLAR (araştırması bitmiş, fiyatını beklediklerin):\n${d.ready}\n` : ''}

TAKİP LİSTEN (Piyasalar'daki "Trader takip (robot)" listesi): ${d.watch.length ? d.watch.join(', ') : '(boş)'}

GÜN İÇİ (15 dakikalık mumlar, takip listen ve eldekiler) — alanlar: s, acilis, yuksek, dusuk, son, gun=açılıştan beri %, s1=son 1 saat %,
konum=gün aralığındaki yer %, ort=gün içi ortalama fiyat, ortUstu=son fiyat ortalamanın üstünde (1/0):
${d.intraday || '(seans henüz başlamadı)'}

ELDEKİLER VE TAKİP LİSTEN (günlük mumlardan) — alanlar: s=sembol, p=fiyat, d1/d5/d20/d60=getiri %, m20/m50=SMA20/SMA50'ye uzaklık %, up50=SMA50 yükseliyor (1/0),
rsi, macd=MACD histogram, macdUp=histogram büyüyor (1/0), atr=ATR % , r52=52 hafta aralığındaki konum %, v=5 günlük/20 günlük hacim, durum=ELDE ise portföyde:
${d.table}

${tools.HELP}

HER YANITIN TEK BİR JSON'dur ve ikisinden biridir:
A) ARAŞTIRMA ADIMI (en fazla ${d.maxRounds} adım, adım başına en fazla ${TOOLS_PER_ROUND} araç): {"dusunce": "ne arıyorum, neden; önceki sonuçlardan ne çıkardım (1-2 cümle)", "araclar": [ ... ]}
${d.mustResearch ? 'B) SON KARAR: biçimi ilk araç sonuçlarıyla birlikte gelecek. İLK YANITIN MUTLAKA A OLMALI.' : FINAL}

${d.mustResearch ? 'BU KARARDA YENİ ADAY ARA: önce fikrini yaz ve o fikre göre kendi taramalarını yap (ilk adımda birkaç farklı tarama iyi olur), sonra çıkanlardan elinde olmayan en az 3 hisseyi incele. Tablodan göz kararı hisse seçme.\nARADIĞIN: ucuz kalmış ya da yükselmiş ama önünde hâlâ yer olan hisse; iki tür için de ayrı tarama yapabilirsin. Aylık hedefin gerisinde olmak bir hisseyi kovalamak için neden değildir. "dusunce" içinde yaz: hangi işaretleri görmeyi bekliyorum, bu taramayla onları nasıl arıyorum? Nakit azsa da araştır: iyi adayı takip listene al, tezi bozulan ya da vadesi dolan hissenin yerine geçebilirsin.' : 'Yeni aday aramak istersen araçları kullan; elindekiler yolundaysa ve nakit yoksa doğrudan son kararı da yazabilirsin.'}
Son kayıtlarında bugün "geç" dediğin hisseyi yeni bir gelişme yoksa yeniden inceleme; araştırma hakkını yeni hisselere harca.
${d.mustResearch ? '' : FINAL_RULES}`;
}

function resultsPrompt(d) {
  return `ARAÇ SONUÇLARI (${d.round}. adım):
${d.results}

${d.gaps.length ? `ELİNDEKİLERİN EKSİK TEZLERİ: ${d.gaps.join('; ')}. Son kararında her birini adjust içinde bütün bölümleriyle YENİDEN yaz ya da sat; target_math en az iki sayılı bir hesap olsun.\n\n` : ''}Kullanılabilir nakit ${tl(d.cash)} ₺ (özsermayenin %${r1(d.cash / (d.equity || 1) * 100)}'i).
${d.first ? FINAL + '\n' + FINAL_RULES + '\n\n' : ''}${d.missing ? `KARARIN HENÜZ KABUL EDİLMEDİ, araştırman eksik: ${d.missing}.\n` : ''}${d.left > 0 ? `Kalan araştırma adımı: ${d.left}. Kanıtın eksikse ya da bulduğun fikrini çürüttüyse yeni bir ARAŞTIRMA ADIMI yaz (A); yeterliyse SON KARARINI yaz (B). Almadan önce sor: bu hissenin önünde gerçekten yer var mı, KAP'ta fiyatı haklı olarak düşüren bir sorun var mı?` : 'Araştırma hakkın bitti: şimdi SON KARARINI (B) yaz.'}`;
}

function fixPrompt(gaps) {
  return `Şu tezler EKSİK ve bu haliyle uygulanmaz: ${gaps.join('; ')}.
Dosyalara dön ve yalnız bu hisselerin tezini tamamla. Sayılar dosyada: sıkışma aralığı ve süresi, destek/direnç, hacim, kurum alımları, kazanç/risk; satış ve faaliyet
kârı değişimi, F/K, borç, nakit. Henüz olmamış bir kırılımı ya da kendi hedefini kanıt diye yazma. Dosya tezi DESTEKLEMİYORSA o hisseyi yazma, zorlama.
JSON şeması: {"theses": [{"symbol": "GARAN", "target": 176, "horizon_days": 90, "technical": "en az iki sayılı kanıt", "fundamentals": "en az iki sayılı kanıt", "story": "hikâye", "timing": "neden yakında yükselecek, sayıyla", "solid": "neden batmaz, en az iki sayı", "kap": "KAP kontrolün: sorun var mı, tarihiyle", "plan": "alım notun, birinci ağızdan 2-4 cümle", "stop": 140, "against": "en güçlü karşı kanıt", "target_math": "en az iki sayılı hesap", "exit_if": "tezi bozacak olay"}]}
Metinleri Türkçe yaz.`;
}

function reflectPrompt(d) {
  return `Strateji değerlendirmesi. Kendi işlemlerine ve sonuçlarına bakıp stratejini güncelle. Stratejin sistem talimatındaki yaklaşıma uysun; kendine katı sayısal alım-satım sınırları koyma: ana amaç ucuz kalmış ya da yükselmiş ama önünde hâlâ yer olan sağlam şirketi bulup hedefine kadar sabırla beklemek; KAP'ta ciddi sorunu olanı almamak; güveni sürüyorsa düşüşte ekleyebilmek; sitenin araçlarıyla kendi taramasını yapmak, teknik analiz, kurum hareketleri, bilanço ve KAP ile araştırmak, tezle almak, iyi hisseyi bulup alış nedeni sürdükçe taşımak, gereksiz al-sat yapmamak. Hisseyi nasıl seçeceğin, ne kadar alacağın, ne kadar tutacağın ve ne zaman satacağın senin kararın.

Stratejine sabit TL tutarı YAZMA; tutarları özsermayenin yüzdesi olarak ver. Kendine sor: satışlarımın kaçı erken ya da gereksizdi, taşısaydım ne olurdu?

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
  // What the robot sees on the Markets page is newer than the table; a price far off it is not believed.
  for (const u of universe) { const p = Number(((ctx && ctx.livePrices) || {})['BIST:' + u.symbol]); if (p > 0 && u.price > 0 && Math.abs(p / u.price - 1) < 0.12) u.price = p; }
  const market = await fetchMarket(b, ctx);
  const pf = await ensureCash(b, ctx);
  let journal = await readNote(b, ctx, JOURNAL_TITLE);
  // The journal is gone but was read earlier in this run: put it back.
  if (!journal.exists && memory.journal.length) { await writeNote(b, ctx, JOURNAL_TITLE, memory.journal); journal = { exists: true, lines: memory.journal.slice(), restored: true }; }
  if (journal.lines.length) memory.journal = journal.lines.slice();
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

// Orders still waiting: the newest per share and side, not filled, refused or cancelled since, and not from a session already over.
// (Holidays: an order may wait up to 3 days for its session.)
function openOrders(st, today = isoDay()) {
  const after = (x, o) => x.day > o.day || (x.day === o.day && x.time >= o.time), seen = new Set();
  return st.entries.filter(o => {
    if (o.kind !== 'order' || !isFresh(o.line) || (o.forDay < today && daysBetween(o.forDay, today) > 3)) return false;
    const key = o.side + o.symbol;
    if (seen.has(key)) return false;
    seen.add(key);
    if (o.forDay < today && st.entries.some(e => e.kind === 'decision' && e.day === o.forDay && /· (seans içi|kapanış) ·/.test(e.line))) return false;
    return !st.entries.some(e => e.symbol === o.symbol && after(e, o) && (e.kind === 'cancel' || (e.kind === 'trade' && e.side === o.side)))
      && !st.entries.some(e => e.kind === 'note' && after(e, o) && e.line.includes('gerçekleşmeyen emirler') && e.line.includes(' ' + o.symbol + ':'));
  });
}
const orderLine = (stamp, o, forDay) => {
  const sell = String(o.side || '').toUpperCase() === 'SELL';
  return `${stamp} · EMİR · ${sell ? 'SAT' : 'AL'} · ${bare(o.symbol)} · %${sell ? (Number(o.sell_pct) || 100) : (Number(o.budget_pct) || 10)}${!sell && Number(o.limit) > 0 ? ' · en fazla ' + tl(Number(o.limit)) : ''}${o.stop !== undefined && o.stop !== null && o.stop !== '' && Number(o.stop) >= 0 ? ' · stop ' + tl(Number(o.stop)) : ''}${Number(o.target) > 0 ? ' · hedef ' + tl(Number(o.target)) : ''} · için ${forDay} · ${clean(o.reason, 140)}`;
};
// Price alarms the AI set for itself; every answer that has a list replaces the earlier one.
// Shares the site's owner asked it to look at ("… · İSTEK · AKBNK, SISE · …" in the journal, 5 days). Only a look and an opinion are
// asked for: never a reason to buy. A share is done once an ARAŞTIRMA line newer than the request exists.
function requestsOf(lines, today = isoDay()) {
  const out = [];
  lines.forEach((line, i) => {
    const m = line.match(/^(\d{4}-\d{2}-\d{2}) \d{2}:\d{2} · İSTEK · ([A-Z0-9, ]+)/);
    if (!m || daysBetween(m[1], today) > 5) return;
    for (const x of m[2].split(/[ ,]+/).filter(Boolean)) if (!out.includes(x) && !lines.slice(0, i).some(l => l.includes(` · ARAŞTIRMA · ${x} · `))) out.push(x);
  });
  return out.slice(0, 8);
}
function alarmsOf(lines) {
  const first = lines.filter(isFresh).find(l => / · ALARM( YOK)? · /.test(l));
  if (!first || / · ALARM YOK · /.test(first)) return [];
  return lines.filter(l => l.startsWith(first.slice(0, 16)) && / · ALARM · /.test(l)).map(l => ({ symbol: (l.match(/ · ALARM · ([A-Z0-9]+)/) || [])[1], below: num(l, 'altı') || 0, above: num(l, 'üstü') || 0, why: l.split(' · ').slice(-1)[0], line: l }));
}
function alarmLines(stamp, given, prices) {
  if (!Array.isArray(given)) return [];
  const seen = new Set(), rows = given.map(x => ({ ...x, symbol: bare(x && x.symbol) })).filter(x => prices[x.symbol] > 0 && (Number(x.below) > 0 || Number(x.above) > 0) && !seen.has(x.symbol) && seen.add(x.symbol)).slice(0, 12)
    .map(x => `${stamp} · ALARM · ${x.symbol}${Number(x.below) > 0 ? ' · altı ' + tl(Number(x.below)) : ''}${Number(x.above) > 0 ? ' · üstü ' + tl(Number(x.above)) : ''} · ${clean(x.why, 160)}`);
  return rows.length ? rows : [`${stamp} · ALARM YOK · -`];
}
// Everything the price can reach: stops, targets, waiting orders and alarms. The live watch compares it with the screen.
// tekrar_bak: minutes until the AI wants to look again; 0 = done for today. Alarms, stops, targets and orders still call it back.
function setAway(minutes) {
  const m = minutes === null || minutes === undefined || minutes === '' ? NaN : Number(minutes);
  memory.awayUntil = !(m >= 0) ? 0 : Date.now() + (m === 0 ? 720 : Math.min(480, Math.max(5, m))) * 60000;
  return !(m >= 0) ? '' : m === 0 ? 'bugünlük bakmayacağım' : `${Math.min(480, Math.max(5, Math.round(m)))} dk sonra bakacağım`;
}
// The robot restarts at 14:00; what the AI said about its return still counts.
function restoreAway(lines, now) {
  const last = lines.find(l => l.startsWith(isoDay()) && / · (DÖNÜŞ|KARAR) · /.test(l));
  if (!last || !/ · DÖNÜŞ · /.test(last)) return;
  const left = /bugünlük/.test(last) ? 720 : toMin(last.slice(11, 16)) + Number((last.match(/ · DÖNÜŞ · (\d+) dk/) || [])[1] || 0) - now;
  if (left > 0) memory.awayUntil = Date.now() + left * 60000;
}
function setLevels(st, prices) {
  memory.levels = [...positionView(st, prices).flatMap(p => [p.stop ? { symbol: p.symbol, below: p.stop } : null, p.target ? { symbol: p.symbol, above: p.target } : null]),
    ...openOrders(st).filter(o => o.limit > 0 && o.forDay <= isoDay()).map(o => ({ symbol: o.symbol, below: o.limit })), ...alarmsOf(st.journal.lines)].filter(Boolean);
}
// live: the prices on the Markets page ("BIST:THYAO" → "298.5"). Returns what was reached; the same level counts once in 5 minutes.
function priceHit(live) {
  if (phase() !== 'session') return '';
  for (const l of memory.levels || []) {
    const p = Number(live['BIST:' + l.symbol]), hit = p > 0 && ((l.below > 0 && p <= l.below) || (l.above > 0 && p >= l.above));
    const key = [l.symbol, l.below || 0, l.above || 0].join('|');
    if (!hit || Date.now() - (memory.hits[key] || 0) < 5 * 60000) continue;
    memory.hits[key] = Date.now();
    return `${l.symbol} ${tl(p)}`;
  }
  return '';
}
// Today's first traded price per share. Quotes can lag the open, so an order given before it is filled at the real opening price.
async function openPrices(b, symbols) {
  const rows = symbols.length ? await b.eval(`(async () => {
    const out = [], day = t => new Date(t * 1000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Istanbul' });
    for (const s of ${JSON.stringify(symbols)}) {
      const j = await fetch('api_market_history.php?symbol=' + encodeURIComponent(s) + '&exchange=BIST&range=15MIN&refresh=1', { credentials: 'same-origin' }).then(r => r.json()).catch(() => ({}));
      const c = (j.candles || []).find(x => day(x.time) === ${JSON.stringify(isoDay())} && x.close > 0);
      if (c) out.push([s, c.open || c.close]);
    }
    return out;
  })()`, 90000).catch(() => []) : [];
  return Object.fromEntries((Array.isArray(rows) ? rows : []).filter(r => r && r[1] > 0).map(r => [r[0], r2(r[1])]));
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
  const universe = new Set(st.universe.map(u => u.symbol));
  // Sales first: their cash pays for the buys of the same decision.
  const isSell = o => String(o.side || '').toUpperCase() === 'SELL';
  for (const o of [...orders.filter(isSell), ...orders.filter(o => !isSell(o))]) {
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
      if (!st.tradable.has(symbol)) { skipped.push(st.tradable.size ? `${symbol}: piyasa tablosunda yok` : `${symbol}: piyasa tablosu alınamadı`); continue; }
      // The stop is optional; when an addition does not name one, the present one stays. One at or above the price would sell at once.
      const asked = o.stop === undefined || o.stop === null || o.stop === '' ? (held ? positionView(st, prices).find(p => p.symbol === symbol).stop : 0) : o.stop;
      const stop = Number(asked) > 0 && Number(asked) < price ? Number(asked) : 0, target = Number(o.target) || 0;
      if (target && !(target > price)) { skipped.push(`${symbol}: hedef fiyatın altında`); continue; }
      const pct = Math.min(100, Number(o.budget_pct) > 0 ? Number(o.budget_pct) : 10);
      price = r2(price * (1 + COMMISSION));
      const lots = Math.floor(Math.min(equityOf(st, prices) * pct / 100, st.pf.cash.value * 0.99) / price);
      if (lots < 1) { skipped.push(`${symbol}: nakit bir lota yetmiyor (${tl(st.pf.cash.value)} ₺)`); continue; }
      if (held) await addOnSite(b, ctx, held, lots, price); else await buyOnSite(b, ctx, symbol, lots, price);
      lines.push(`${today} ${clock().hhmm} · AL · ${symbol} · ${lots} lot · ${tl(price)} ₺ · stop ${tl(stop)}${target ? ' · hedef ' + tl(target) : ''} · ${label}${held ? 'ekleme · ' : ''}${reason} · ${provider}`);
      st.pf.cash.value -= lots * price;
      if (held) { held.cost = r2((held.cost * held.lots + price * lots) / (held.lots + lots)); held.lots += lots; }
      else st.pf.positions.push({ id: null, symbol, lots, cost: price, value: lots * price });
      done.push(`AL ${symbol}`);
    } else skipped.push(`${symbol}: geçersiz yön`);
  }
  if (skipped.length) lines.push(`${today} ${clock().hhmm} · NOT · gerçekleşmeyen emirler: ${skipped.join('; ')}`);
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
  return `KARNEN (defterdeki kayıtlar, ${trades[trades.length - 1].day} sonrası): ${sells.length} satış, ${wins.length} kârlı · net ${tl(sum(sells))} ₺`;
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

// Serious KAP notices the AI passed over in silence ("no problem" was written for a bank under two investigations, trial 2026-12-29).
// It may still buy; it has to say, with the date, why the notice does not matter. Returns what is missing, or ''.
function kapGap(o, file) {
  const text = [o.kap, o.against].join(' ').toLowerCase(), months = ['ocak', 'şubat', 'mart', 'nisan', 'mayıs', 'haziran', 'temmuz', 'ağustos', 'eylül', 'ekim', 'kasım', 'aralık'];
  const left = (Array.isArray(file && file.kap_sorun_taramasi_1_yil) ? file.kap_sorun_taramasi_1_yil : []).filter(x => /^ÖNEMLİ · /.test(x)).filter(x => {
    const [y, m, d] = x.slice(9, 19).split('-');
    return ![`${y}-${m}-${d}`, `${d}.${m}.${y}`, `${Number(d)}.${Number(m)}.${y}`, `${d}/${m}/${y}`, `${Number(d)} ${months[m - 1]}`].some(f => text.includes(f));
  });
  return left.length ? `şu önemli KAP bildirimlerini tarihiyle değerlendirmedin: ${left.map(x => clean(x.slice(9), 130)).join(' | ')}` : '';
}

// A target worked out from invented earnings: the profit per share in the sum against today's (price / P/E). 120 TL was written
// for a share earning 27 (trial 2026-12-29).
function profitGap(o, now) {
  const m = String(o.target_math || '').match(/(\d[\d.,]*)\s*(?:TL|₺)?\s*(?:'?l[iı]k\s*)?(?:HBK|hisse ba[sş][ıi])/i) || String(o.target_math || '').match(/(?:HBK|hisse ba[sş][ıi](?:na)?(?: net)?(?: k[aâ]r)?)[^\d.]{0,25}(\d[\d.,]*)/i);
  if (!m || !now || !(now.pe > 0) || !(now.price > 0)) return '';
  const raw = m[1].replace(/[.,]$/, ''), claimed = Number(raw.includes(',') ? raw.replace(/\./g, '').replace(',', '.') : raw), eps = now.price / now.pe;
  return claimed > eps * 3 ? `hedef hesabındaki hisse başı kâr (${claimed}) bugünkünün (${eps.toFixed(2)}) ${(claimed / eps).toFixed(1)} katı, dayanağı yok` : '';
}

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
    `${Number(o.limit) > 0 ? `ALIM FİYATI: en fazla ${tl(Number(o.limit))} ₺ (${pct(Number(o.limit))}) · ` : ''}HEDEF: ${tl(Number(o.target))} ₺ (${pct(Number(o.target))}) · BEKLEME SÜRESİ: yaklaşık ${days} gün (${until}), hedef gelmezse uzatılabilir · STOP: ${Number(o.stop) > 0 ? `${tl(Number(o.stop))} ₺ (${pct(Number(o.stop))})` : 'yok, kararı kendim vereceğim'}`,
    line('HEDEFİN HESABI', o.target_math), line('NEDEN ŞİMDİ', o.timing), line('TEKNİK', o.technical), line('BİLANÇO VE DEĞERLEME', o.fundamentals), line('NEDEN BATMAZ', o.solid), line('RESMÎ RAKAMLAR (robot, KAP raporundan)', (d.balance || {})[symbol]), line('KAP KONTROLÜM', o.kap), line('KAP\'TA DİKKAT ÇEKENLER (robot, son 1 yıl)', (d.kap || {})[symbol], 900), line('HİKÂYE', o.story),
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
  const recent = freshLines.filter(l => !/ · (İZLEME|ADAY|ALARM|ALARM YOK|DÖNÜŞ) · /.test(l) && (!/ · KARAR · /.test(l) || ++comments <= 2) && (!/ · ARAMA · /.test(l) || ++searches <= 3)).slice(0, 40);
  const alarms = alarmsOf(st.journal.lines), waiting = openOrders(st), ready = preparedOf(st, held);
  // Fresh files of the prepared shares (new KAP news, today's chart), those it was woken up for first.
  const about = x => String(extra.trigger || '').includes(x) ? 0 : 1;
  const homework = ['session', 'look', 'trigger', 'close'].includes(kind) ? Object.keys(ready).filter(x => st.tradable.has(x)).sort((x, y) => about(x) - about(y)).slice(0, 3) : [];
  const files = await research(b, ctx, [...new Set([...held, ...waiting.map(o => o.symbol), ...homework])], prices);
  const requests = requestsOf(st.journal.lines).filter(x => st.market.some(m => m.symbol === x) || held.has(x));
  const maxRounds = kind === 'night' || requests.length ? NIGHT_ROUNDS : TOOL_ROUNDS;
  // Looking around is part of the job even when fully invested: the day's first review and the evening analysis must research.
  const mustResearch = kind === 'night' || (kind === 'session' && !homework.length && !st.entries.some(e => e.kind === 'decision' && e.day === today && /· seans içi ·/.test(e.line)));
  const data = {
    mustResearch, maxRounds, files: Object.keys(files).map(s => fileText(s, files[s], held.has(s))).join('\n'),
    waiting: waiting.map(o => `- ${o.line}`).join('\n'), alarms: alarms.map(a => `- ${a.line}`).join('\n'), looks: (memory.looks || []).slice(0, 4).join('\n'),
    now: `${today} ${clock().hhmm}`, strategy: st.strategy, cash: st.pf.cash.value, equity: equityOf(st, prices), goal: goalText(st, equityOf(st, prices)),
    candidates: lastCandidates ? freshLines.filter(l => / · ADAY · /.test(l) && l.startsWith(lastCandidates)).join('\n') : '',
    positions, recent, index: index.view, dataNote, sales: afterSales(st, prices), watch: watchNow,
    table: tableFor(detail, candles, held, stale), score: scoreText(st),
    market: tools.fullTable(st.market.slice(0, TABLE_ROWS), prices, held), count: st.market.length,
    intraday: kind === 'preopen' ? '' : await intradayTable(b, followed),
    ready: Object.values(ready).slice(0, 6).map(r => `- ${r.line}`).join('\n'),
    trigger: extra.trigger || '', forDay: extra.forDay || '', requests,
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
  const opened = new Set(Object.keys(files).filter(s => files[s] && files[s].file && files[s].tech)), tried = new Set(), steps = [], talk = [...messages], known = new Set(st.market.map(m => m.symbol));
  const open = async wanted => {
    const all = [...new Set(wanted)].filter(s => known.has(s) || held.has(s)), names = all.slice(0, RESEARCH_MAX);
    if (!names.length) return { hata: 'hisse listesinde yok' };
    names.forEach(s => { tried.add(s); saw(s, 'hisse dosyası (teknik analiz, bilanço, geçmiş çeyrekler, değerleme, KAP haberleri)'); });
    Object.assign(files, await research(b, ctx, names.filter(s => !files[s]), prices));
    names.forEach(s => { if (files[s].file && files[s].tech) opened.add(s); });
    return names.map(s => files[s].file || files[s].tech ? fileText(s, files[s], held.has(s)) : `### ${s}: dosyası alınamadı`).join('\n') + (all.length > names.length ? `\n(adım başına ${RESEARCH_MAX} dosya; açılmayan: ${all.slice(RESEARCH_MAX).join(' ')})` : '');
  };
  // What stops a buy: no reasons at all, unread or passed-over KAP trouble, invented earnings. A thesis that is only written poorly is
  // sent back once for completion and then bought anyway with a note (three good orders were lost to missing sentences, 2026-12-29).
  const bareOrder = o => ['technical', 'fundamentals', 'timing', 'plan'].filter(k => String(o[k] || '').trim().length >= 20).length < 2 ? 'alım nedeni yazılmamış' : '';
  const mustGap = o => bareOrder(o) || (String(o.kap || '').trim().length < 30 ? 'KAP kontrolü yazılmamış' : '') || (files[sym(o.symbol)]?.file && !Array.isArray(files[sym(o.symbol)].file.kap_son_150_gun) ? 'KAP haberleri okunamadı' : '') || kapGap(o, (files[sym(o.symbol)] || {}).file) || profitGap(o, { price: prices[sym(o.symbol)], pe: (st.market.find(m => m.symbol === sym(o.symbol)) || {}).pe });
  const buyGap = o => thesisGap(o) || mustGap(o);
  // How thoroughly, never what: which shares and which signs is the AI's choice.
  const seen = {}, saw = (x, what) => { if (known.has(x) || held.has(x)) (seen[x] = seen[x] || new Set()).add(what); };
  const used = new Set(), looked = { grafik: new Set(), kurumlar: new Set() };
  const shortfall = answer => {
    const todo = [], text = [];
    if (mustResearch && !used.has('tara') && !used.has('kurum_tarama')) text.push('kendi taramanı yapmadın');
    const fresh = [...tried].filter(x => !held.has(x)).length;
    if (mustResearch && fresh < 3) text.push(`elinde olmayan ${fresh} hisse inceledin, en az 3 gerekli`);
    for (const x of [...new Set(list(answer.orders).filter(isBuy).map(o => sym(o.symbol)))].filter(x => st.tradable.has(x) && !(ready[x] && opened.has(x)) && !((opened.has(x) || tried.has(x)) && looked.grafik.has(x) && looked.kurumlar.has(x))).slice(0, 3)) {
      if (!tried.has(x) && !opened.has(x)) todo.push({ arac: 'incele', hisse: x });
      if (!looked.grafik.has(x)) todo.push({ arac: 'grafik', hisse: x, periyot: 'G', mum: 40 }, { arac: 'grafik', hisse: x, periyot: 'H', mum: 30 });
      if (!looked.kurumlar.has(x)) todo.push({ arac: 'kurumlar', hisse: x, gun: 10 });
    }
    return { todo, text: text.join('; ') };
  };
  // The requested shares: studied like any other (two or three per step) and each given an opinion. Never holds back or forces an order.
  const requestGap = answer => {
    const read = x => (opened.has(x) || tried.has(x)) && looked.grafik.has(x) && looked.kurumlar.has(x), todo = [];
    for (const x of requests.filter(x => !read(x)).slice(0, 3)) {
      if (!tried.has(x) && !opened.has(x)) todo.push({ arac: 'incele', hisse: x });
      if (!looked.grafik.has(x)) todo.push({ arac: 'grafik', hisse: x, periyot: 'G', mum: 40 });
      if (!looked.kurumlar.has(x)) todo.push({ arac: 'kurumlar', hisse: x, gun: 10 });
    }
    const silent = todo.length ? [] : requests.filter(x => opened.has(x) && !list(answer.research_notes).some(n => n && sym(n.symbol) === x));
    return { todo, text: todo.length ? 'bakman istenen hisselerin verileri yukarıda; almak zorunda değilsin, görüşünü research_notes\'a yaz' : silent.length ? `bakman istenen ${silent.join(', ')} için research_notes'ta görüşün yok (almak zorunda değilsin)` : '' };
  };
  const calls = answer => list(answer.araclar).filter(q => q && typeof q === 'object').slice(0, TOOLS_PER_ROUND);
  try {
    for (let round = 1; round <= maxRounds; round++) {
      let todo = calls(ai);
      let missing = '';
      if (!todo.length) { const gap = shortfall(ai), asked = requestGap(ai); if (!gap.todo.length && !gap.text && !asked.todo.length && !asked.text) break; todo = [...gap.todo, ...(gap.todo.length > 3 ? [] : asked.todo)]; missing = [gap.text, asked.text, gap.todo.length ? 'almak istediğin hisselerin bakmadığın verileri yukarıda, kararını bunlarla yeniden değerlendir' : ''].filter(Boolean).join('; '); }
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
      talk.push({ role: 'assistant', content: JSON.stringify(ai) }, { role: 'user', content: resultsPrompt({ round, missing, first: mustResearch && round === 1, results: results.join('\n\n').slice(0, Math.max(8000, Math.min(75000, Math.floor((320000 - Buffer.byteLength(JSON.stringify(talk))) / 1.3)))), left: maxRounds - round, gaps: thesisGaps(ai), cash: data.cash, equity: data.equity }) });
      const next = await askAI(b, talk, 20000, 'medium'); // 'high' ran into the length limit in 2 of 8 trials (2026-12-23)
      // The watchlist and levels of an earlier answer stay unless a later one gives its own.
      ai = { ...next.data, watchlist: list(next.data.watchlist).length ? next.data.watchlist : ai.watchlist, candidates: Array.isArray(next.data.candidates) ? next.data.candidates : ai.candidates, alarms: Array.isArray(next.data.alarms) ? next.data.alarms : ai.alarms, levels: [...list(next.data.levels), ...list(ai.levels)], adjust: [...list(next.data.adjust), ...list(ai.adjust)], strategy: next.data.strategy || ai.strategy };
      provider = next.provider;
    }
  } catch (e) { blocked.push('araştırma yarıda kaldı (' + clean(e.message, 80) + ')'); if (!ai.market_view) throw e; ai.orders = []; }
  if (!ai.market_view && !Array.isArray(ai.orders)) throw new Error('Yapay zekâ son kararını yazmadı');
  const filled = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v !== null && v !== undefined));
  ai.orders = list(ai.orders).map(o => o && isBuy(o) && ready[sym(o.symbol)] ? { ...ready[sym(o.symbol)].parts, ...filled(o) } : o);
  const researched = tried.size > 0 || opened.size > 0;
  const unopened = [...tried].filter(x => !opened.has(x));
  if (unopened.length) blocked.push(unopened.join(' ') + ': dosyaları alınamadı');
  if (researched) try {
      // One chance to complete missing evidence, with the files in front of it. Only the named shares' theses are taken; no new orders.
      const incomplete = [...list(ai.orders).filter(o => isBuy(o) && buyGap(o)).map(o => `${sym(o.symbol)} (alım): ${buyGap(o)}`), ...thesisGaps(ai).map(g => g.replace(':', ' (elinde):'))];
      if (incomplete.length) {
        const fix = (await askAI(b, [...talk, { role: 'assistant', content: JSON.stringify(ai) }, { role: 'user', content: fixPrompt(incomplete) }], 16000, 'medium')).data;
        const given = list(fix.theses).filter(Boolean), fixes = given.filter(x => !thesisGap(x) && !(kapGap(x, (files[sym(x.symbol)] || {}).file) && !held.has(sym(x.symbol))));
        const part = x => Object.fromEntries(['technical', 'fundamentals', 'story', 'timing', 'solid', 'kap', 'plan', 'stop', 'against', 'target_math', 'target', 'horizon_days', 'exit_if'].filter(k => x[k] !== undefined && x[k] !== null && x[k] !== '').map(k => [k, x[k]]));
        ai.orders = list(ai.orders).map(o => { const x = isBuy(o) && buyGap(o) && given.find(q => sym(q.symbol) === sym(o.symbol)); return x ? { ...o, ...part(x) } : o; });
        for (const x of fixes) if (held.has(sym(x.symbol))) {
          const own = ai.adjust.find(a => sym(a.symbol) === sym(x.symbol));
          if (own) Object.assign(own, part(x)); else (ai.adjust = list(ai.adjust)).push({ symbol: sym(x.symbol), ...part(x), reason: 'tez tamamlandı' });
        }
      }
  } catch (e) { blocked.push('eksik tezler tamamlatılamadı (' + clean(e.message, 80) + ')'); }
  const left = calls(ai).length ? { text: 'araştırma bitmeden adım hakkı doldu', todo: [] } : shortfall(ai);
  if (left.text && list(ai.orders).some(isBuy)) blocked.push('alımlar yapılmadı: ' + left.text);
  // Constitution: no buy without a file that was read and a thesis with a price and a date.
  const refused = [], thin = [];
  let orders = list(ai.orders).filter(o => {
    if (!isBuy(o)) return true;
    const s = sym(o.symbol), f = files[s];
    const missing = left.text ? 'araştırma eksik' : !opened.has(s) || !f || !f.file || !f.tech ? 'araştırılmadı' : mustGap(o) || (!(Number(o.target) > (prices[s] || Infinity)) ? 'hedefi geçersiz' : '');
    if (missing) { blocked.push(`${s}: ${missing}`); refused.push(s); }
    else { if (thesisGap(o)) thin.push(`${s}: ${thesisGap(o)}`); if (!(Number(o.horizon_days) > 0)) o.horizon_days = 90; }
    return !missing;
  });
  // A sale made to pay for a refused buy is refused with it; otherwise the robot drifts into cash.
  orders = orders.filter(o => {
    const forShare = isBuy(o) ? '' : refused.find(r => sym(o.replaced_by) === r || new RegExp(`(^|[^A-Z0-9])${r}([^A-Z0-9]|$)`).test(String(o.reason || '').toUpperCase()));
    if (forShare && forShare !== sym(o.symbol)) blocked.push(`${sym(o.symbol)} satışı: ${forShare} alımı içindi`);
    return !forShare || forShare === sym(o.symbol);
  });
  // Selling is the AI's call; what it says has changed is kept for the diary.
  const changes = orders.filter(o => !isBuy(o) && String(o.changed_now || '').trim()).map(o => `DEĞİŞEN · ${sym(o.symbol)} · ${clean(o.changed_before, 160)} → ${clean(o.changed_now, 200)}`);
  const stamp = `${today} ${clock().hhmm}`;
  const label = { preopen: 'açılış seansı', session: 'seans içi', trigger: 'tetik: ' + clean(extra.trigger, 300), look: 'tetik: ' + clean(extra.trigger, 300), close: 'kapanış', night: 'akşam analizi · için ' + extra.forDay, recheck: 'emir kontrolü · için ' + extra.forDay }[kind];
  const head = [`${stamp} · KARAR · ${provider} · ${label} · ${clean(ai.market_view, 240)}`];
  if (!st.strategy && ai.strategy) {
    await writeNote(b, ctx, STRATEGY_TITLE, [`${stamp} · ${provider} · ilk strateji · ${STRATEGY_VERSION}`, '', ...String(ai.strategy).split('\n')]);
    st.strategy = String(ai.strategy);
  }
  for (const x of list(ai.cancel)) { const c = sym(x && typeof x === 'object' ? x.symbol : x); if (waiting.some(o => o.symbol === c) && !orders.some(o => sym(o.symbol) === c)) head.unshift(`${stamp} · EMİR İPTAL · ${c} · ${clean(x.reason, 160)}`); }
  head.unshift(...alarmLines(stamp, ai.alarms, prices));
  if (phase() === 'session') { const back = setAway(ai.tekrar_bak); if (back) head.unshift(`${stamp} · DÖNÜŞ · ${back}`); }
  // A new top price for a waiting order; share, size, stop and target stay as ordered.
  for (const x of list(ai.raise)) {
    const o = x && waiting.find(q => q.side === 'AL' && q.symbol === sym(x.symbol)), top = Number(x && x.limit);
    if (!o || !(top >= 0) || top === o.limit || orders.some(q => sym(q.symbol) === o.symbol) || list(ai.cancel).some(q => sym(q && q.symbol) === o.symbol)) continue;
    head.unshift(orderLine(stamp, { symbol: o.symbol, side: 'BUY', budget_pct: o.pct, limit: top, stop: o.stop, target: o.target, reason: x.reason || 'üst fiyat değişti' }, o.forDay < today ? today : o.forDay));
  }
  if (steps.length) head.unshift(`${stamp} · ARAMA · ${clean(steps.join(' | '), 900)}`);
  for (const n of list(ai.research_notes).slice(0, 12).reverse()) if (n && opened.has(sym(n.symbol))) head.unshift(`${stamp} · ARAŞTIRMA · ${sym(n.symbol)} · ${clean(n.verdict, 12)} · ${clean(n.note, requests.includes(sym(n.symbol)) ? 600 : 260)}`);
  for (const x of list(ai.candidates).slice(0, 6).reverse()) if (x && known.has(sym(x.symbol)) && !orders.some(o => isBuy(o) && sym(o.symbol) === sym(x.symbol))) head.unshift(`${stamp} · ADAY · ${sym(x.symbol)} · ${clean(x.why, 220)} · tetik: ${clean(x.trigger, 140)}`);
  for (const c of changes) head.unshift(`${stamp} · ${c}`);
  const gaps = thesisGaps(ai);
  if (gaps.length) head.unshift(`${stamp} · NOT · eldekilerin eksik tezi: ${gaps.join('; ')}`);
  if (thin.length) head.unshift(`${stamp} · NOT · gerekçesi eksik yazılan alımlar: ${thin.join('; ')}`);
  if (blocked.length) head.unshift(`${stamp} · NOT · uygulanmayan emirler: ${blocked.join('; ')}`);
  const theses = [], adjusted = new Set(), peOf = x => { const m = st.market.find(q => q.symbol === x); return m ? { pe: m.pe, price: prices[x] || m.price } : null; };
  // A candidate that comes with its reasons is a finished homework: kept, so the purchase needs no new research.
  for (const x of list(ai.candidates).slice(0, 6)) {
    if (!x || !opened.has(sym(x.symbol)) || held.has(sym(x.symbol)) || !(Number(x.target) > prices[sym(x.symbol)]) || mustGap(x) || orders.some(o => isBuy(o) && sym(o.symbol) === sym(x.symbol))) continue;
    theses.push(thesisLine(stamp, sym(x.symbol), { ...x, horizon_days: Number(x.horizon_days) > 0 ? x.horizon_days : 90 }, 'HAZIR', peOf(sym(x.symbol))));
  }
  for (const a of list(ai.adjust)) {
    const p = positions.find(x => x.symbol === sym(a.symbol));
    // A share sold in full in this same decision needs no thesis or new levels.
    if (!p || adjusted.has(p.symbol) || orders.some(o => !isBuy(o) && sym(o.symbol) === p.symbol && Number(o.sell_pct || 100) >= 100)) continue;
    if (a.stop === undefined && !a.technical && a.target === undefined) continue;
    adjusted.add(p.symbol);
    const full = list(ai.adjust).find(x => sym(x.symbol) === p.symbol && !thesisGap(x));
    if (full) theses.push(thesisLine(stamp, p.symbol, { ...full, target: Number(full.target) > 0 ? full.target : p.target }, p.thesis ? 'GÜNCELLEME' : 'TEZ', peOf(p.symbol)));
    const price = prices[p.symbol] || Infinity, asked = Number(a.stop);
    // The stop may go up, down or away (0). One at or above the price is ignored. Unchanged levels are not written again.
    const stop = a.stop === undefined || a.stop === null || a.stop === '' || !(asked >= 0 && asked < price) ? p.stop || 0 : asked;
    const wanted = a.target === undefined || a.target === null ? p.target || 0 : Number(a.target) || 0;
    const target = wanted === 0 || wanted > price ? wanted : p.target || 0;
    if ((stop === (p.stop || 0) && target === (p.target || 0))) continue;
    head.unshift(`${stamp} · AYAR · ${p.symbol} · stop ${tl(stop)} · hedef ${tl(target)} · ${clean(a.reason, 120)}`);
  }
  const universe = new Set(st.universe.map(u => u.symbol));
  const watch = [...new Set([...(Array.isArray(ai.alarms) ? ai.alarms : alarms).map(x => x && x.symbol), ...list(ai.candidates).map(x => x && x.symbol), ...list(ai.watchlist)])].map(sym).filter(s => universe.has(s)).slice(0, 16);
  const levels = (Array.isArray(ai.levels) ? ai.levels : []).map(l => ({ symbol: sym(l.symbol), support: (l.support || []).map(Number), resistance: (l.resistance || []).map(Number) }))
    .filter(l => universe.has(l.symbol) && prices[l.symbol] > 0)
    // Sanity: support below and resistance above the price, within ±30%.
    .map(l => ({ ...l, support: l.support.filter(p => p > 0 && p < prices[l.symbol] && p > prices[l.symbol] * 0.7), resistance: l.resistance.filter(p => p > prices[l.symbol] && p < prices[l.symbol] * 1.3) }))
    .slice(0, 14);
  if (watch.length) head.unshift(`${stamp} · İZLEME · ${watch.join(', ')}`);
  const drawings = Object.fromEntries(Object.entries(files).filter(([, f]) => f.drawings.length).map(([s, f]) => [s, f.drawings]));
  return { kap: Object.fromEntries([...opened].map(x => [x, list((files[x].file || {}).kap_sorun_taramasi_1_yil).map(k => clean(k, 170)).join(' | ')])), balance: Object.fromEntries([...opened].map(x => [x, balanceText(files[x].file)])), looked: Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, [...v]])), steps, passed: list(ai.research_notes).filter(n => n && opened.has(sym(n.symbol))).map(n => `${sym(n.symbol)} (${clean(n.verdict, 12)}): ${clean(n.note, 200)}`), head, orders, provider, prices, watch, levels, drawings, theses, peOf, stamp, dataNote: `${st.market.length} hisse tarandı${researched ? ', ' + [...opened].join(' ') + ' araştırıldı' : ''}` };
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

// A short look at the screen: live prices of what it holds, waits for and follows. No research; it only says whether to act now.
async function glance(b, ctx, st, prices) {
  const positions = positionView(st, prices), waiting = openOrders(st), alarms = alarmsOf(st.journal.lines), watch = await readWatch(b, ctx);
  const lines = st.journal.lines.filter(isFresh), first = (lines.find(l => / · ADAY · /.test(l)) || '').slice(0, 16), wanted = first ? lines.filter(l => l.startsWith(first) && / · ADAY · /.test(l)) : [];
  const symbols = [...new Set([...positions.map(p => p.symbol), ...waiting.map(o => o.symbol), ...alarms.map(a => a.symbol), ...watch])].filter(x => prices[x] > 0).slice(0, 20);
  if (!symbols.length) return null;
  const intraday = await intradayTable(b, symbols);
  const { data: ai, provider } = await askAI(b, [{ role: 'system', content: `Sen Parapil'in sanal BIST trader'ısın; seans açık ve ekranın başındasın, bir insan gibi canlı fiyatları izliyorsun. Bu kısa bir bakış: işlem yapılmaz, yalnız şimdi harekete geçmek gerekip gerekmediğine karar verirsin. Çoğu bakışta doğru yanıt beklemektir; küçük oynamalar için harekete geçme. Beklediğin fiyat geldiyse, elindeki hissede tezi bozan ya da satmayı gerektiren bir hareket varsa ya da kaçırmak istemediğin bir fırsat görüyorsan harekete geç de: hemen ardından dosyaya, grafiğe ve kurum hareketlerine bakıp gerçek kararını vereceksin. Yalnız verilen sayıları kullan. Yanıtın tek bir JSON nesnesi olsun, metinler Türkçe.` },
    { role: 'user', content: `Saat ${clock().hhmm} (seans 10:00-18:00) · nakit ${tl(st.pf.cash.value)} ₺ · özsermaye ${tl(equityOf(st, prices))} ₺

ELİNDEKİLER:
${positions.map(p => `- ${p.symbol}: ${p.lots} lot · maliyet ${p.cost} · şimdi ${p.price} · K/Z %${p.pnlPct} · stop ${p.stop || '-'} · hedef ${p.target || '-'}${p.why ? ' · ' + p.why : ''}`).join('\n') || '(yok)'}

BEKLEYEN EMİRLER:
${waiting.map(o => `- ${o.line} · şimdi ${prices[o.symbol]}`).join('\n') || '(yok)'}

ALMAYI DÜŞÜNDÜKLERİN:
${wanted.map(l => `- ${l.split(' · ').slice(2).join(' · ')} · şimdi ${prices[(l.match(/ · ADAY · ([A-Z0-9]+)/) || [])[1]]}`).join('\n') || '(yok)'}

FİYAT ALARMLARIN:
${alarms.map(a => `- ${a.line.split(' · ').slice(2).join(' · ')} · şimdi ${prices[a.symbol]}`).join('\n') || '(yok)'}

EKRANDAKİ FİYATLAR: ${symbols.map(x => `${x} ${prices[x]}`).join(' · ')}
GÜN İÇİ (15 dakikalık mumlar) — acilis, yuksek, dusuk, son, gun=açılıştan beri %, s1=son 1 saat %, konum=gün aralığındaki yer %, ort=ortalama fiyat, ortUstu=son ortalamanın üstünde:
${intraday || '(henüz yok)'}

BUGÜN ÖNCEKİ BAKIŞLARIN (yeniden eskiye):
${(memory.looks || []).slice(0, 6).join('\n') || '(ilk bakış)'}

JSON: {"gozlem": "ekranda ne görüyorum, neyi bekliyorum; sayılarla 1-2 cümle", "karar": "bekle | harekete geç", "hisseler": ["yalnız harekete geçilecekler"], "neden": "harekete geçiyorsan ne yapmayı düşünüyorsun, tek cümle", "tekrar_bak": 30, "alarms": [{"symbol": "SAHOL", "below": 92.5, "above": 101, "why": "…"}]}
tekrar_bak: kaç dakika sonra yeniden bakacaksın; kararı sen ver. Fiyat beklediğin yere yakınsa 5-15, hedef uzak ve yapacak iş yoksa saatler, bugün gerek yoksa 0. Sen yokken alarm, stop ve hedeflerin seni geri çağırır.
alarms: yalnız değiştirmek istiyorsan yaz; TAM liste (en fazla 12).` }], 4000, 'low');
  const act = /harekete/i.test(String(ai.karar || '')) && Array.isArray(ai.hisseler) ? ai.hisseler.map(bare).filter(x => prices[x] > 0).slice(0, 4) : [];
  const back = act.length ? (memory.awayUntil = 0, '') : setAway(ai.tekrar_bak);
  const stamp = `${isoDay()} ${clock().hhmm}`, line = `${stamp} · ${act.length ? 'HAREKETE GEÇİYORUM: ' + act.join(', ') : 'BEKLİYORUM'} · ${clean(ai.gozlem, 400)}${act.length && ai.neden ? ' · ' + clean(ai.neden, 200) : ''}${back ? ' · ' + back : ''} · ${provider}`;
  memory.looks = [line, ...(memory.looks || [])].slice(0, 12);
  return { line, act, why: clean(ai.neden || ai.gozlem, 200), alarms: [...(back ? [`${stamp} · DÖNÜŞ · ${back}`] : []), ...alarmLines(stamp, ai.alarms, prices)] };
}
async function saveLook(b, ctx, line) {
  const note = await readNote(b, ctx, WATCH_NOTE);
  await writeNote(b, ctx, WATCH_NOTE, [line, ...note.lines].slice(0, 250));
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
  const summary = () => `${st.pf.positions.length} pozisyon · nakit ${tl(st.pf.cash.value)} ₺ · özsermaye ${tl(equityOf(st, prices))} ₺ (${tl((equityOf(st, prices) / START_CAPITAL - 1) * 100)}%)`;
  if (!st.journal.exists) {
    st.journal.lines = [`${today} ${c.hhmm} · Başlangıç · ${tl(START_CAPITAL)} ₺ sanal sermaye. Kararları yapay zekâ verir (Gemini, yedek Groq).`];
    await writeNote(b, ctx, JOURNAL_TITLE, st.journal.lines);
  }
  const save = async lines => {
    st.journal.lines = [...lines, ...st.journal.lines].slice(0, 400);
    await writeNote(b, ctx, JOURNAL_TITLE, st.journal.lines);
    memory.journal = st.journal.lines.slice();
    st.entries = parseJournal(st.journal.lines);
  };
  if (ph === 'session') {
    const lines = [], notes = [], above = [];
    // 1) Waiting orders. One given before the open is filled at the opening price; one with a limit waits all day for its price.
    const due = openOrders(st, today).filter(e => e.forDay <= today), early = e => e.day < today || toMin(e.time) < 10 * 60;
    const opens = await openPrices(b, [...new Set(due.filter(early).map(e => e.symbol))]), pending = [], held = [];
    for (const o of due) {
      const open = early(o) ? opens[o.symbol] : 0, now = prices[o.symbol], fits = p => o.side === 'SAT' || !o.limit || p <= o.limit;
      // No opening trade seen yet: wait for it, but not beyond 10:45.
      if (early(o) && !open && c.minutes < 10 * 60 + 45) { held.push(`${o.symbol} açılış fiyatı bekleniyor`); continue; }
      if (open && fits(open)) pending.push([o, open]);
      else if (now > 0 && fits(now)) pending.push([o, now]);
      else if (now > 0) above.push([o, open || now, now]), held.push(`${o.symbol} en fazla ${tl(o.limit)} ₺, şimdi ${tl(now)} ₺`);
    }
    if (pending.length) {
      const r = await execute(b, ctx, st, pending.map(([o]) => ({ symbol: o.symbol, side: o.side === 'SAT' ? 'SELL' : 'BUY', budget_pct: o.pct, sell_pct: o.pct, stop: o.stop, target: o.target, reason: o.line.split(' · ').slice(-1)[0] })), { ...prices, ...Object.fromEntries(pending.map(([o, p]) => [o.symbol, p])) }, '(emir) ', 'emir');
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
    if (!memory.restored) { memory.restored = true; if (!memory.awayUntil) restoreAway(st.journal.lines, c.minutes); }
    const away = Date.now() < memory.awayUntil; // it left the screen on its own decision
    if (away) kind = null;
    else if (c.minutes >= 17 * 60 + 35) { if (c.minutes <= 17 * 60 + 58 && !reviews.some(e => /· kapanış ·/.test(e.line))) kind = 'close'; }
    else if (c.minutes >= 10 * 60 + 15 && (lastReview < 0 || c.minutes - lastReview >= SESSION_REVIEW_MIN)) kind = 'session';
    // A share that opened above its order's limit: the AI is asked at once, once a day per share, whether it still wants it.
    const ask = above.filter(([o]) => !st.entries.some(e => e.kind === 'decision' && e.day === today && /· tetik: /.test(e.line) && e.line.includes(o.symbol + ' ')));
    let trigger = '';
    // The owner's request: looked at at once, even while it is away; at most three tries per run.
    const asked = requestsOf(st.journal.lines).filter(x => prices[x] > 0);
    if (!kind && asked.length && c.minutes >= 10 * 60 + 15 && c.minutes < 17 * 60 + 30 && memory.requestTries < 3 && Date.now() - (memory.reviewTriedAt || 0) >= 15 * 60000) { kind = 'look'; memory.requestTries++; trigger = `site sahibi ${asked.join(', ')} hisselerine bakmanı ve görüşünü yazmanı istedi; al demiyor, işlem yapman gerekmiyor.`; }
    if (!kind && ask.length && Date.now() - (memory.reviewTriedAt || 0) >= 15 * 60000) { kind = 'trigger'; trigger = ask.map(([o, p, now]) => `${o.symbol} ${tl(p)} ₺ (emrin en fazla ${tl(o.limit)}, şimdi ${tl(now)}${o.target ? ', hedefin ' + tl(o.target) : ''})`).join('; '); }
    // An alarm price the AI set has come: it is asked at once (once per alarm).
    const rung = alarmsOf(st.journal.lines).filter(a => !memory.alarmed[a.line] && ((a.below && prices[a.symbol] <= a.below) || (a.above && prices[a.symbol] >= a.above)));
    let urgent = false, look = null;
    if (!kind && rung.length && c.minutes >= 10 * 60 + 2) {
      kind = 'look'; urgent = true;
      trigger = `alarm fiyatın geldi: ${rung.map(a => `${a.symbol} şimdi ${tl(prices[a.symbol])} ₺ (${a.below && prices[a.symbol] <= a.below ? 'altı ' + tl(a.below) : 'üstü ' + tl(a.above)}; notun: ${a.why})`).join('; ')}.`;
      rung.forEach(a => { memory.alarmed[a.line] = true; });
    }
    // The short look at the screen, between the full reviews.
    if (!kind && !DRY && !away && c.minutes >= 10 * 60 + 2 && Date.now() - memory.glanceAt >= (GLANCE_MIN - 1) * 60000 && Date.now() - (memory.reviewTriedAt || 0) >= 10 * 60000 && memory.calls < CALLS_FOR_GLANCES) {
      memory.glanceAt = Date.now();
      look = await glance(b, ctx, st, prices).catch(() => null); // a missed look is not worth stopping the tick
      if (look) {
        await saveLook(b, ctx, look.line);
        if (look.alarms.length) await save(look.alarms);
        if (look.act.length) { kind = 'look'; urgent = true; trigger = `ekrana baktın ve ${look.act.join(', ')} için harekete geçmek istedin: ${look.why}.`; }
      }
    }
    let chart = 'ok', review = '';
    // A failed AI call (quota, outage) is retried after 15 minutes, not on every 5-minute tick.
    if (kind && !urgent && Date.now() - (memory.reviewTriedAt || 0) < 15 * 60000) kind = null;
    if (DRY) kind = kind || 'session';
    if (kind) {
      memory.reviewTriedAt = Date.now();
      // A strategy from before the current rules is rewritten first, not after the close.
      if (isOutdated(st)) notes.push(await reflect(b, ctx, st));
      const d = await decide(b, ctx, st, kind, { trigger });
      // A buy with a limit under the present price waits for it the rest of the day.
      const later = d.orders.filter(o => String(o.side || '').toUpperCase() === 'BUY' && Number(o.limit) > 0 && d.prices[bare(o.symbol)] > Number(o.limit));
      const r = await execute(b, ctx, st, d.orders.filter(o => !later.includes(o)), d.prices, kind === 'close' ? 'kapanış · ' : 'seans içi · ', d.provider);
      await save([...r.lines, ...later.map(o => orderLine(`${today} ${clock().hhmm}`, o, today)), ...d.head]);
      await saveTheses(b, ctx, st, d, [...r.done.filter(x => x.startsWith('AL ')).map(x => x.slice(3)), ...later.map(o => bare(o.symbol))]);
      await saveDiary(b, ctx, [...buysOf(d, r.done.filter(x => x.startsWith('AL ')).map(x => x.slice(3)), 'ALDIM'), ...buysOf(d, later.map(o => bare(o.symbol)), 'BEKLEYEN ALIM EMRİ'), ...fills(r.lines)]);
      notes.push(...r.done);
      review = ` · ${kind === 'close' ? 'kapanış' : 'seans'} kararı (${d.provider})${r.skipped.length ? ', uygulanmayan ' + r.skipped.length : ''} · ${d.dataNote}`;
      st.pf = await readPortfolio(b, ctx);
      chart = await refreshChart(b, ctx, st, d.prices, d);
    } else if (notes.length) chart = await refreshChart(b, ctx, st, prices, null);
    setLevels(st, prices);
    return `seans · ${notes.length ? notes.join(', ') : 'işlem yok'}${held.length ? ' · bekleyen emir: ' + held.join('; ') : ''}${look ? ' · bakış: ' + look.line.split(' · ').slice(1, 3).join(' · ') : ''}${review}${chart === 'ok' ? '' : ' · grafik: ' + chart} · ${summary()}`;
  }

  // Closed. Weekly reflection first (Friday evening or the weekend), or a first strategy when there is none.
  const reflectedDay = (String(st.strategyLines[0] || '').match(/^(\d{4}-\d{2}-\d{2})/) || [])[1] || '';
  const weekly = (c.day === 'Fri' && c.minutes >= 18 * 60 + 10) || c.day === 'Sat' || c.day === 'Sun';
  const outdated = isOutdated(st);
  // A missing or outdated strategy is written first and the analysis follows in the same run: the next open must not be missed.
  let wrote = '';
  if (!st.strategy || outdated) wrote = (await reflect(b, ctx, st)) + ' · ';
  else if (weekly && (!reflectedDay || daysBetween(reflectedDay, today) >= 5)) return (await reflect(b, ctx, st)) + ' · ' + summary();

  // Evening analysis for the coming session (after 18:15, or before the open if it failed); on every later day until that session,
  // so also at 09:00 before the open, the waiting orders are checked once more against new KAP news.
  // ROBOT_TRADER_SIMDI=1 (local tests only) runs it at any closed time.
  const forDay = nextSessionDay(c);
  const evening = c.minutes >= 18 * 60 + 15 || c.minutes < 9 * 60 + 30 || !c.weekday || process.env.ROBOT_TRADER_SIMDI === '1';
  const made = st.entries.filter(e => e.kind === 'decision' && isFresh(e.line) && e.line.includes('· için ' + forDay)), done = made.some(e => e.day === today);
  if (!evening || done) return `${wrote}seans kapalı · ${done ? forDay + ' emirleri hazır' : 'akşam analizi 18:15 sonrası'} · ${summary()}`;
  const d = await decide(b, ctx, st, made.length ? 'recheck' : 'night', { forDay });
  const stamp = `${today} ${clock().hhmm}`;
  const orders = [...d.orders];
  // Stops broken at the close become sell orders even if the AI kept the position.
  for (const p of positionView(st, prices)) {
    const selling = orders.some(o => String(o.symbol || '').toUpperCase() === p.symbol && String(o.side || '').toUpperCase() === 'SELL');
    if (p.stop && p.price <= p.stop && !selling) orders.push({ symbol: p.symbol, side: 'SELL', sell_pct: 100, reason: `kapanış stop ${tl(p.stop)} ₺ altında` });
  }
  const lines = orders.map(o => orderLine(stamp, o, forDay));
  await save([...lines.reverse(), ...d.head]);
  await saveTheses(b, ctx, st, d, orders.map(o => String(o.symbol || '').toUpperCase().replace(/^BIST:/, '')));
  await saveDiary(b, ctx, buysOf(d, orders.map(o => bare(o.symbol)), `ALIM EMRİ, ${forDay} açılışında`));
  const chart = await refreshChart(b, ctx, st, prices, d);
  return `${wrote}${made.length ? 'emir kontrolü' : 'akşam analizi'}: ${orders.length} emir ${forDay} için, ${d.watch.length} hisse takipte (${d.provider}) · ${d.dataNote}${chart === 'ok' ? '' : ' · grafik: ' + chart} · ${summary()}`;
}

module.exports = {
  traderStep: { name: 'Sanal trader (yapay zekâ)', run: tick },
  traderTick: tick, traderHit: priceHit, alarmsOf, requestsOf, alarmLines, glance, preparedOf, restoreAway, analyse, parseJournal, phase, decide, execute, openOrders, orderLine, positionView, fileText, profitGap, thesisLine, thesisGap, kapGap, balanceText, diaryEntry, isFresh, SYSTEM,
};
