// AI virtual BIST trader. The robot gathers market data (BIST 100 + XU100, technical indicators) and its own
// portfolio; the AI (Gemini, Groq as backup – via the site's robot-only endpoint api_robot_trader_ai.php)
// decides what to buy and sell, sets stops/targets and writes its own strategy, which it revises from results.
// Trades are portfolio records on the robot's Parapil account (asset create / "Satış Gir" with a linked cash
// account), so they also exercise those features. Nothing goes to a real broker.
//
// Day:
//   09:40–09:57  pre-open: one AI decision on completed daily candles → orders (EMİR) in the journal
//   10:00–17:55  session: pre-open orders fill at the first prices; stops/targets are checked every tick;
//                a new AI review at most once an hour
//   closed       weekly (Friday evening / weekend, or when there is no strategy yet): AI reflection rewrites
//                the strategy note
//
// Hard limits the AI cannot change: cash only (no leverage or short selling), ≤ 8 positions, ≤ 25% of equity
// per position, ≤ 4 orders per decision, ≤ 6 buys a day, BIST 100 symbols with a price only.
//
// Memory between runs lives on the site: notes "Trader defteri (robot)" (journal) and "Strateji defteri (robot)".
'use strict';
const { sleep } = require('./driver');
const { isoDay, exists, go, settle, closeSwal } = require('./site-features').helpers;

const CASH_TITLE = 'Robot yatırım hesabı';
const START_CAPITAL = 250000;
const JOURNAL_TITLE = 'Trader defteri (robot)';
const STRATEGY_TITLE = 'Strateji defteri (robot)';
const LIMITS = { positions: 8, positionShare: 0.25, ordersPerDecision: 4, buysPerDay: 6 };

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
  const vol = c.map(x => x.volume || 0);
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
async function readNote(b, ctx, title) {
  await go(b, ctx, 'notes.php');
  const sel = `.note-card[data-layout-title="${title}"]`;
  if (!(await exists(b, sel))) return { exists: false, lines: [] };
  await b.click(sel);
  await b.waitFor('#noteForm #editor');
  const text = await b.eval(`document.getElementById('editor').innerText`);
  await b.eval(`(() => { if (typeof closeNoteModal === 'function') closeNoteModal(); return true; })()`);
  return { exists: true, lines: String(text).split('\n').map(s => s.trim()).filter(Boolean) };
}

async function writeNote(b, ctx, title, lines) {
  const html = lines.map(l => '<div>' + (String(l).replace(/&/g, '&amp;').replace(/</g, '&lt;') || '<br>') + '</div>').join('');
  await go(b, ctx, 'notes.php');
  const sel = `.note-card[data-layout-title="${title}"]`;
  if (await exists(b, sel)) { await b.click(sel); await b.waitFor('#noteForm #noteTitle'); }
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
    if (m) { out.push({ day: m[1], time: m[2], kind: 'order', side: m[3], symbol: m[4], pct: parseTl(m[5]), stop: num(line, 'stop'), target: num(line, 'hedef'), line }); continue; }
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
  return again;
}

const pickByText = (b, sel, text) => b.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; const opt = [...el.options].find(o => o.textContent.includes(${JSON.stringify(text)})); if (!opt) return false; el.value = opt.value; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);

async function buyOnSite(b, ctx, symbol, lots, price) {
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

async function sellOnSite(b, ctx, position, lots, price, reason) {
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
// Daily candles use preview=1: served from the site's cache without starting a background provider refresh
// (100 refreshes at once used to fill the hosting's concurrent-process limit and slow the whole site).
const memory = { candles: {}, universe: [], universeAt: 0, lastPrices: {}, decisionPrices: {} };

async function fetchUniverse(b, ctx) {
  if (Date.now() - memory.universeAt < 60000 && memory.universe.length) return memory.universe;
  if (!/parapil\.com\/[a-z_]+\.php/.test(await b.url().catch(() => ''))) await go(b, ctx, 'dashboard.php');
  const list = await b.eval(`fetch('api_market_detail.php?type=index&exchange=BIST&symbol=XU100', { credentials: 'same-origin' }).then(r => r.json()).then(j => j.success ? j.components.map(c => ({ symbol: c.symbol, price: c.price, state: c.marketState })) : []).catch(() => [])`, 60000);
  if (list.length) { memory.universe = list; memory.universeAt = Date.now(); }
  return memory.universe;
}

async function fetchCandles(b, symbols) {
  const need = symbols.filter(s => !memory.candles[s]);
  if (need.length) {
    const got = await b.eval(`(async () => {
      const out = {}; const list = ${JSON.stringify(need)};
      const one = async s => { try { const j = await fetch('api_market_history.php?symbol=' + encodeURIComponent(s) + '&exchange=BIST&range=1D&preview=1', { credentials: 'same-origin' }).then(r => r.json()); out[s] = j.success ? j.candles.slice(-260).map(c => ({ time: c.time, high: c.high, low: c.low, close: c.close, volume: c.volume })) : []; } catch (e) { out[s] = []; } };
      for (let i = 0; i < list.length; i += 2) await Promise.all(list.slice(i, i + 2).map(one));
      return out;
    })()`, 300000);
    Object.assign(memory.candles, got);
  }
  return memory.candles;
}

// ---- AI ----
async function askAI(b, messages, maxTokens = 3000) {
  const body = JSON.stringify({ messages, max_tokens: maxTokens });
  const res = await b.eval(`fetch('api_robot_trader_ai.php', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Robot-Trader': '1' }, body: ${JSON.stringify(body)} }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) })).catch(e => ({ status: 0, body: { error: String(e) } }))`, 120000);
  if (res.status !== 200 || !res.body || !res.body.success) throw new Error('Yapay zekâ yanıt vermedi: ' + (res.body?.error || 'HTTP ' + res.status));
  let parsed;
  try { parsed = JSON.parse(res.body.content); } catch (e) { throw new Error('Yapay zekâ geçersiz JSON döndürdü'); }
  return { data: parsed, provider: res.body.provider === 'gemini' ? 'Gemini' : 'Groq' };
}

const SYSTEM = `Sen Parapil'in test robotunun sanal BIST hisse trader'ısın. Gerçek para yok; kararların robotun Parapil
hesabında sanal portföy kaydı olarak uygulanır. Disiplinli, risk yöneten bir swing trader gibi davran.
Kendi stratejini kendin belirlersin ve strateji defterinde yazılı olanı uygularsın; sonuçlara göre geliştirirsin.

Değiştiremeyeceğin sınırlar (aşan emirler uygulanmaz):
- Yalnızca verilen BIST 100 listesindeki hisseler; yalnızca nakit (kaldıraç ve açığa satış yok).
- En fazla ${LIMITS.positions} açık pozisyon; bir pozisyon özsermayenin en fazla %${LIMITS.positionShare * 100}'i.
- Bir kararda en fazla ${LIMITS.ordersPerDecision} emir; günde en fazla ${LIMITS.buysPerDay} alım.
- Her alımda fiyatın altında bir stop ve üstünde bir hedef ver. Hiç işlem yapmamak da geçerli bir karardır.
Yalnızca verilen sayıları kullan; veri uydurma. Yanıtın tek bir JSON nesnesi olsun; metinleri Türkçe yaz.`;

function decisionPrompt(kind, d) {
  const intro = {
    preopen: 'Açılış seansı (emir toplama). Emirlerin seans açılınca açılış fiyatından gerçekleşir; fiyatlar dünkü kapanıştır.',
    session: 'Seans içi saatlik değerlendirme. Emirlerin şimdiki fiyattan gerçekleşir.',
    trigger: `ANLIK TETİK — saatlik değerlendirmeyi beklemeden sana soruluyor: ${d.trigger}. Gerekirse hemen işlem yap; gerekmiyorsa hiçbir şey yapmamak da geçerli. Emirlerin şimdiki fiyattan gerçekleşir.`,
    close: 'Kapanışa az kaldı (kapanış seansı 18:00–18:10). Hangi pozisyonları yarına taşıyacağına, hangilerini bugün kapatacağına karar ver. Emirlerin şimdiki fiyattan gerçekleşir.',
  }[kind];
  return `${intro}
Saat: ${d.now}

STRATEJİ DEFTERİN:
${d.strategy || '(henüz yok — ilk stratejini "strategy" alanına yaz)'}

PORTFÖY: nakit ${tl(d.cash)} ₺ · özsermaye ${tl(d.equity)} ₺ (başlangıç ${tl(START_CAPITAL)} ₺) · bugünkü alım ${d.buysToday}/${LIMITS.buysPerDay}
Açık pozisyonlar:
${d.positions.length ? d.positions.map(p => `- ${p.symbol}: ${p.lots} lot · maliyet ${p.cost} · fiyat ${p.price} · K/Z ${p.pnlPct}% · stop ${p.stop ?? '-'} · hedef ${p.target ?? '-'} · ${p.days} gündür elde`).join('\n') : '(yok)'}

TRADER DEFTERİNDEN SON KAYITLAR (yeniden eskiye):
${d.recent.length ? d.recent.join('\n') : '(yok)'}

PİYASA (XU100): ${JSON.stringify(d.index)}

TAKİP LİSTEN (Piyasalar'daki "Trader takip (robot)" listesi): ${d.watch.length ? d.watch.join(', ') : '(boş)'}

GÜN İÇİ (15 dakikalık mumlar, takip listen ve eldekiler) — alanlar: s, acilis, yuksek, dusuk, son, gun=açılıştan beri %, s1=son 1 saat %,
konum=gün aralığındaki yer %, ort=gün içi ortalama fiyat, ortUstu=son fiyat ortalamanın üstünde (1/0):
${d.intraday || '(seans henüz başlamadı)'}

BIST 100 — alanlar: s=sembol, p=fiyat, d1/d5/d20/d60=getiri %, m20/m50=SMA20/SMA50'ye uzaklık %, up50=SMA50 yükseliyor (1/0),
rsi, macd=MACD histogram, macdUp=histogram büyüyor (1/0), atr=ATR % , r52=52 hafta aralığındaki konum %, v=5 günlük/20 günlük hacim, durum=ELDE ise portföyde:
${d.table}

JSON şeması:
{"market_view": "piyasa hakkında 1-2 cümle",
 "orders": [{"symbol": "THYAO", "side": "BUY", "budget_pct": 12, "stop": 298.1, "target": 360, "reason": "kısa gerekçe"},
            {"symbol": "ASELS", "side": "SELL", "sell_pct": 100, "reason": "kısa gerekçe"}],
 "adjust": [{"symbol": "EREGL", "stop": 30.5, "target": 40, "reason": "stop yukarı çekildi"}],
 "watchlist": ["ALARK", "TAVHL"],
 "levels": [{"symbol": "ALARK", "support": [98.5, 95], "resistance": [104, 110]}],
 "strategy": "yalnızca strateji defterin yoksa: ilk stratejin (kurallar, risk, ne zaman alır/satarsın), en fazla 1500 karakter"}
budget_pct özsermayenin yüzdesidir; SELL için sell_pct pozisyonun yüzdesidir (100 = tamamı). orders ve adjust boş olabilir.
watchlist: almayı düşündüğün ve yakından izlemek istediğin hisselerin TAM listesi (en fazla 12; eldekiler otomatik eklenir).
levels: takip ettiğin ve elindeki hisseler için grafiğe çizilecek destek/direnç seviyeleri (hisse başına en fazla 3+3, fiyat verisiyle tutarlı).`;
}

function reflectPrompt(d) {
  return `Haftalık değerlendirme. Kendi işlemlerine ve sonuçlarına bakıp stratejini güncelle.

ŞU ANKİ STRATEJİ DEFTERİN:
${d.strategy || '(yok — ilk stratejini yaz)'}

PERFORMANS: özsermaye ${tl(d.equity)} ₺ (başlangıç ${tl(START_CAPITAL)} ₺, ${d.totalPct}%) · kapanan işlem ${d.closed} · kazanan ${d.wins} · ortalama kazanç ${d.avgWin} ₺ · ortalama kayıp ${d.avgLoss} ₺
Açık pozisyonlar: ${d.positions || '(yok)'}

TRADER DEFTERİ (yeniden eskiye):
${d.journal.join('\n') || '(boş)'}

JSON şeması:
{"lessons": ["bu dönemden çıkardığın 1-4 ders"],
 "strategy": "güncellenmiş stratejin: piyasa koşuluna göre davranış, giriş/çıkış kuralları, pozisyon büyüklüğü, risk — en fazla 1800 karakter"}`;
}

// ---- Trader logic ----
async function loadState(b, ctx) {
  const universe = await fetchUniverse(b, ctx);
  if (!universe.length) throw new Error('BIST 100 listesi alınamadı');
  const pf = await ensureCash(b, ctx);
  const journal = await readNote(b, ctx, JOURNAL_TITLE);
  const strategy = await readNote(b, ctx, STRATEGY_TITLE);
  return { universe, pf, journal, entries: parseJournal(journal.lines), strategyLines: strategy.lines, strategy: strategy.lines.join('\n') };
}

function positionView(st, prices) {
  return st.pf.positions.map(p => {
    const buy = st.entries.find(e => e.kind === 'trade' && e.side === 'AL' && e.symbol === p.symbol);
    const adj = st.entries.find(e => e.kind === 'adjust' && e.symbol === p.symbol && (!buy || e.day > buy.day || (e.day === buy.day && e.time >= buy.time)));
    const price = prices[p.symbol] || p.cost;
    return { ...p, price: r2(price), pnlPct: r1((price / p.cost - 1) * 100), stop: adj?.stop ?? buy?.stop ?? null, target: adj?.target ?? buy?.target ?? null, days: buy ? daysBetween(buy.day, isoDay()) : 0 };
  });
}

const equityOf = (st, prices) => st.pf.cash.value + st.pf.positions.reduce((s, p) => s + p.lots * (prices[p.symbol] || p.cost), 0);

// Apply orders within the hard limits. Returns journal lines (newest first), what was done and what was refused.
async function execute(b, ctx, st, orders, prices, label, provider) {
  const lines = [], done = [], skipped = [];
  const today = isoDay();
  let buysToday = st.entries.filter(e => e.kind === 'trade' && e.side === 'AL' && e.day === today).length;
  const universe = new Set(st.universe.map(u => u.symbol));
  for (const o of orders.slice(0, LIMITS.ordersPerDecision)) {
    const symbol = String(o.symbol || '').toUpperCase().replace(/^BIST:/, '');
    const price = prices[symbol];
    const side = String(o.side || '').toUpperCase();
    const reason = clean(o.reason, 160);
    const held = st.pf.positions.find(p => p.symbol === symbol);
    if (!universe.has(symbol) || !(price > 0)) { skipped.push(`${symbol || '?'}: listede değil ya da fiyatı yok`); continue; }
    if (side === 'SELL') {
      if (!held || !held.id) { skipped.push(`${symbol}: pozisyon yok`); continue; }
      const pct = Math.max(1, Math.min(100, Number(o.sell_pct) || 100));
      const lots = pct >= 100 ? held.lots : Math.max(1, Math.floor(held.lots * pct / 100));
      await sellOnSite(b, ctx, held, lots, price, reason);
      const pnl = (price - held.cost) * lots, pnlPct = (price / held.cost - 1) * 100;
      lines.push(`${today} ${clock().hhmm} · SAT · ${symbol} · ${lots} lot · ${tl(price)} ₺ · ${label}${reason} · K/Z ${pnl >= 0 ? '+' : '-'}${tl(Math.abs(pnl))} ₺ (${pnlPct >= 0 ? '+' : ''}${tl(pnlPct)}%) · ${provider}`);
      held.lots -= lots; st.pf.cash.value += lots * price;
      if (held.lots <= 0) st.pf.positions = st.pf.positions.filter(p => p !== held);
      done.push(`SAT ${symbol}`);
    } else if (side === 'BUY') {
      if (held) { skipped.push(`${symbol}: zaten portföyde`); continue; }
      if (st.pf.positions.length >= LIMITS.positions) { skipped.push(`${symbol}: pozisyon sınırı`); continue; }
      if (buysToday >= LIMITS.buysPerDay) { skipped.push(`${symbol}: günlük alım sınırı`); continue; }
      const stop = Number(o.stop), target = Number(o.target);
      if (!(stop > 0 && stop < price) || !(target > price)) { skipped.push(`${symbol}: stop/hedef geçersiz`); continue; }
      const pct = Math.max(1, Math.min(LIMITS.positionShare * 100, Number(o.budget_pct) || 10));
      const lots = Math.floor(Math.min(equityOf(st, prices) * pct / 100, st.pf.cash.value * 0.98) / price);
      if (lots < 1) { skipped.push(`${symbol}: nakit yetersiz`); continue; }
      await buyOnSite(b, ctx, symbol, lots, price);
      lines.push(`${today} ${clock().hhmm} · AL · ${symbol} · ${lots} lot · ${tl(price)} ₺ · stop ${tl(stop)} · hedef ${tl(target)} · ${label}${reason} · ${provider}`);
      st.pf.cash.value -= lots * price;
      st.pf.positions.push({ id: null, symbol, lots, cost: price, value: lots * price });
      buysToday++;
      done.push(`AL ${symbol}`);
    } else skipped.push(`${symbol}: geçersiz yön`);
  }
  if (skipped.length) lines.push(`${today} ${clock().hhmm} · NOT · uygulanmayan emirler: ${skipped.join('; ')}`);
  return { lines: lines.reverse(), done, skipped };
}

function tableFor(universe, candles, held) {
  const rows = [];
  for (const u of universe) {
    const a = analyse(candles[u.symbol], u.price);
    if (!a) continue;
    rows.push([u.symbol, a.price, a.ch1, a.ch5, a.ch20, a.ch60, a.vsSma20, a.vsSma50, a.sma50Rising ? 1 : 0, a.rsi, a.macdHist, a.macdRising ? 1 : 0, a.atrPct, a.range52, a.vol5vs20, held.has(u.symbol) ? 'ELDE' : ''].join(','));
  }
  return 's,p,d1,d5,d20,d60,m20,m50,up50,rsi,macd,macdUp,atr,r52,v,durum\n' + rows.join('\n');
}

async function indexView(b) {
  const got = await b.eval(`fetch('api_market_history.php?symbol=XU100&exchange=BIST&range=1D&preview=1', { credentials: 'same-origin' }).then(r => r.json()).then(j => j.success ? j.candles.slice(-260).map(c => ({ time: c.time, high: c.high, low: c.low, close: c.close, volume: c.volume })) : []).catch(() => [])`, 60000);
  const a = analyse(got, 0);
  return a ? { fiyat: a.price, d1: a.ch1, d5: a.ch5, d20: a.ch20, d60: a.ch60, m50: a.vsSma50, sma50_yukseliyor: a.sma50Rising, rsi: a.rsi } : 'veri yok';
}

// ---- Markets page: the trader's own watchlist and chart drawings (saved in the market workspace) ----
// The robot only touches its list ("robot-trader") and drawings whose id starts with "d-robot-".
const WATCH = { id: 'robot-trader', name: 'Trader takip (robot)', max: 20 };
const COLORS = { support: '#26b39a', resistance: '#f0525f' };

async function readWatch(b, ctx) {
  if (/markets\.php/.test(await b.url().catch(() => ''))) await go(b, ctx, 'dashboard.php');
  return b.eval(`fetch('api_market_workspace.php', { credentials: 'same-origin' }).then(r => r.json()).then(j => { const ws = j.workspace; const v = ws && (ws.views || []).find(x => x.id === ws.activeViewId) || (ws && ws.views || [])[0]; const l = v && (v.state.watchlists || []).find(x => x.id === ${JSON.stringify(WATCH.id)}); return l ? l.items.map(i => String(i).replace(/^BIST:/, '')) : []; }).catch(() => [])`, 30000);
}

// The robot's own level lines on the charts: { SYMBOL: [{ price, kind: 'support'|'resistance' }] }.
async function readLevels(b) {
  return b.eval(`fetch('api_market_workspace.php', { credentials: 'same-origin' }).then(r => r.json()).then(j => { const ws = j.workspace; const v = ws && (ws.views || []).find(x => x.id === ws.activeViewId) || (ws && ws.views || [])[0]; const out = {}; for (const d of (v && v.state.drawings) || []) { if (!String(d.id || '').startsWith('d-robot-') || d.type !== 'hline') continue; const s = String(d.symbolId).replace(/^BIST:/, ''); (out[s] = out[s] || []).push({ price: Number(d.price), kind: d.color === ${JSON.stringify(COLORS.support)} ? 'support' : 'resistance' }); } return out; }).catch(() => ({}))`, 30000);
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

// Event triggers between hourly reviews: a robot level crossed since the last tick, or a ≥3% move since
// the AI last looked at the symbol. Prices from previous ticks live in memory (per GitHub run).
async function findTriggers(b, st, prices, watch) {
  const symbols = [...new Set([...st.pf.positions.map(p => p.symbol), ...watch])];
  const levels = await readLevels(b);
  const hits = [];
  for (const s of symbols) {
    const p = prices[s]; if (!(p > 0)) continue;
    const prev = memory.lastPrices[s];
    if (prev > 0) for (const l of levels[s] || []) {
      if (l.kind === 'resistance' && prev < l.price && p >= l.price) hits.push(`${s} ${tl(l.price)} direncini yukarı kırdı (${tl(p)})`);
      if (l.kind === 'support' && prev > l.price && p <= l.price) hits.push(`${s} ${tl(l.price)} desteğini aşağı kırdı (${tl(p)})`);
    }
    const base = memory.decisionPrices[s];
    if (base > 0 && Math.abs(p / base - 1) >= 0.03) hits.push(`${s} son değerlendirmeden beri ${p > base ? '+' : ''}${tl((p / base - 1) * 100)}% (${tl(base)} → ${tl(p)})`);
    else if (!base) memory.decisionPrices[s] = p;
    memory.lastPrices[s] = p;
  }
  return hits;
}

// plan: { watch: [symbols], levels: [{symbol, support, resistance}] | null, boxes: [{symbol, entry, target, stop}] }
// levels === null keeps the robot's existing level lines (only position boxes are refreshed).
async function syncChart(b, ctx, plan) {
  // Leave the markets page first: it autosaves its own copy of the workspace on the way out.
  if (/markets\.php/.test(await b.url().catch(() => ''))) await go(b, ctx, 'dashboard.php');
  const lastTime = s => { const c = memory.candles[s] || []; return c.length ? c[c.length - 1].time : Math.floor(Date.now() / 1000); };
  const id = () => 'd-robot-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  const drawings = [];
  for (const l of plan.levels || []) {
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
    const plan = ${JSON.stringify({ watch, drawings, keepLevels: plan.levels === null, list: WATCH })};
    for (let attempt = 0; attempt < 2; attempt++) {
      const j = await fetch('api_market_workspace.php', { credentials: 'same-origin' }).then(r => r.json());
      const ws = j.workspace; if (!ws || !Array.isArray(ws.views)) return 'çalışma alanı yok';
      const v = ws.views.find(x => x.id === ws.activeViewId) || ws.views[0]; const s = v.state;
      const lists = Array.isArray(s.watchlists) ? s.watchlists : [];
      let list = lists.find(l => l.id === plan.list.id);
      if (!list) { list = { id: plan.list.id, name: plan.list.name, items: [], sections: [], sectionPositions: [] }; lists.push(list); }
      list.items = plan.watch; s.watchlists = lists;
      const robotKept = d => String(d.id || '').startsWith('d-robot-') && plan.keepLevels && d.type === 'hline';
      s.drawings = [...(Array.isArray(s.drawings) ? s.drawings : []).filter(d => !String(d.id || '').startsWith('d-robot-') || robotKept(d)), ...plan.drawings.filter(d => !plan.keepLevels || d.type !== 'hline')];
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

async function decide(b, ctx, st, kind, extra = {}) {
  const prices = Object.fromEntries(st.universe.map(u => [u.symbol, u.price]));
  const candles = await fetchCandles(b, st.universe.map(u => u.symbol));
  const positions = positionView(st, prices);
  const today = isoDay();
  const watchNow = await readWatch(b, ctx);
  const data = {
    now: `${today} ${clock().hhmm}`, strategy: st.strategy, cash: st.pf.cash.value, equity: equityOf(st, prices),
    buysToday: st.entries.filter(e => e.kind === 'trade' && e.side === 'AL' && e.day === today).length,
    positions, recent: st.journal.lines.slice(0, 25), index: await indexView(b), watch: watchNow,
    table: tableFor(st.universe, candles, new Set(st.pf.positions.map(p => p.symbol))),
    intraday: kind === 'preopen' ? '' : await intradayTable(b, [...new Set([...positions.map(p => p.symbol), ...watchNow])]),
    trigger: extra.trigger || '',
  };
  const { data: ai, provider } = await askAI(b, [{ role: 'system', content: SYSTEM }, { role: 'user', content: decisionPrompt(kind, data) }]);
  // Prices the AI has now seen: the ≥3% trigger is measured from here.
  for (const s of new Set([...positions.map(p => p.symbol), ...watchNow, ...(Array.isArray(ai.watchlist) ? ai.watchlist.map(x => String(x).toUpperCase()) : [])])) if (prices[s] > 0) memory.decisionPrices[s] = prices[s];
  const stamp = `${today} ${clock().hhmm}`;
  const label = { preopen: 'açılış seansı', session: 'seans içi', trigger: 'tetik: ' + clean(extra.trigger, 120), close: 'kapanış' }[kind];
  const head = [`${stamp} · KARAR · ${provider} · ${label} · ${clean(ai.market_view, 240)}`];
  if (!st.strategy && ai.strategy) {
    await writeNote(b, ctx, STRATEGY_TITLE, [`${stamp} · ${provider} · ilk strateji`, '', ...String(ai.strategy).split('\n')]);
    st.strategy = String(ai.strategy);
  }
  for (const a of (Array.isArray(ai.adjust) ? ai.adjust : []).slice(0, LIMITS.positions)) {
    const p = positions.find(x => x.symbol === String(a.symbol || '').toUpperCase());
    if (p && Number(a.stop) > 0 && Number(a.stop) < (prices[p.symbol] || Infinity)) head.unshift(`${stamp} · AYAR · ${p.symbol} · stop ${tl(Number(a.stop))}${Number(a.target) > (prices[p.symbol] || 0) ? ' · hedef ' + tl(Number(a.target)) : ''} · ${clean(a.reason, 120)}`);
  }
  const universe = new Set(st.universe.map(u => u.symbol));
  const sym = x => String(x || '').toUpperCase().replace(/^BIST:/, '');
  const watch = (Array.isArray(ai.watchlist) ? ai.watchlist : []).map(sym).filter(s => universe.has(s)).slice(0, 12);
  const levels = (Array.isArray(ai.levels) ? ai.levels : []).map(l => ({ symbol: sym(l.symbol), support: (l.support || []).map(Number), resistance: (l.resistance || []).map(Number) }))
    .filter(l => universe.has(l.symbol) && prices[l.symbol] > 0)
    // Sanity: support below and resistance above the price, within ±30%.
    .map(l => ({ ...l, support: l.support.filter(p => p > 0 && p < prices[l.symbol] && p > prices[l.symbol] * 0.7), resistance: l.resistance.filter(p => p > prices[l.symbol] && p < prices[l.symbol] * 1.3) }))
    .slice(0, 14);
  if (watch.length) head.unshift(`${stamp} · İZLEME · ${watch.join(', ')}`);
  return { head, orders: Array.isArray(ai.orders) ? ai.orders : [], provider, prices, watch, levels };
}

// Watchlist = what the AI watches + what is held; drawings = its levels + a long-position box per holding.
async function refreshChart(b, ctx, st, prices, d) {
  const held = positionView(st, prices);
  const watch = [...held.map(p => p.symbol), ...(d ? d.watch : await readWatch(b, ctx))];
  const boxes = held.filter(p => p.stop && p.target).map(p => ({ symbol: p.symbol, entry: p.cost, target: p.target, stop: p.stop }));
  return syncChart(b, ctx, { watch, levels: d ? d.levels : null, boxes });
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

async function reflect(b, ctx, st) {
  const prices = Object.fromEntries(st.universe.map(u => [u.symbol, u.price]));
  const closed = st.entries.filter(e => e.kind === 'trade' && e.side === 'SAT' && e.pnl !== null);
  const wins = closed.filter(e => e.pnl > 0), losses = closed.filter(e => e.pnl <= 0);
  const avg = list => list.length ? tl(list.reduce((s, e) => s + e.pnl, 0) / list.length) : '0';
  const equity = equityOf(st, prices);
  const { data: ai, provider } = await askAI(b, [{ role: 'system', content: SYSTEM }, { role: 'user', content: reflectPrompt({
    strategy: st.strategy, equity, totalPct: tl((equity / START_CAPITAL - 1) * 100), closed: closed.length, wins: wins.length, avgWin: avg(wins), avgLoss: avg(losses),
    positions: positionView(st, prices).map(p => `${p.symbol} ${p.pnlPct}%`).join(', '), journal: st.journal.lines.slice(0, 120),
  }) }]);
  if (!ai.strategy) throw new Error('Yapay zekâ strateji yazmadı');
  const stamp = `${isoDay()} ${clock().hhmm}`;
  await writeNote(b, ctx, STRATEGY_TITLE, [`${stamp} · ${provider} · ${st.strategy ? 'haftalık güncelleme' : 'ilk strateji'}`, ...(Array.isArray(ai.lessons) ? ai.lessons.map(l => '• ' + clean(l, 300)) : []), '', ...String(ai.strategy).split('\n')]);
  return `strateji ${st.strategy ? 'güncellendi' : 'yazıldı'} (${provider})`;
}

// One trader tick: does what is due now. Safe to call often (every few minutes during live watch).
async function tick(b, ctx) {
  const today = isoDay(), c = clock();
  const st = await loadState(b, ctx);
  let ph = phase();
  // Holidays / data outages: no trading on prices that are not live.
  // (The index feed reports an open session as "REGULAR"; "OPEN" is accepted too.)
  if (ph === 'session' && st.universe.filter(u => ['REGULAR', 'OPEN'].includes(String(u.state || '').toUpperCase())).length <= st.universe.length / 2) ph = 'closed';
  const prices = Object.fromEntries(st.universe.map(u => [u.symbol, u.price]));
  const summary = () => `${st.pf.positions.length}/${LIMITS.positions} pozisyon · nakit ${tl(st.pf.cash.value)} ₺ · özsermaye ${tl(equityOf(st, prices))} ₺ (${tl((equityOf(st, prices) / START_CAPITAL - 1) * 100)}%)`;
  if (!st.journal.exists) {
    st.journal.lines = [`${today} ${c.hhmm} · Başlangıç · ${tl(START_CAPITAL)} ₺ sanal sermaye. Kararları yapay zekâ verir (Gemini, yedek Groq).`];
    await writeNote(b, ctx, JOURNAL_TITLE, st.journal.lines);
  }
  const decisionsToday = st.entries.filter(e => e.kind === 'decision' && e.day === today);
  const save = lines => writeNote(b, ctx, JOURNAL_TITLE, [...lines, ...st.journal.lines].slice(0, 400));

  if (ph === 'preopen') {
    if (decisionsToday.some(e => e.line.includes('açılış seansı'))) return 'açılış seansı emirleri verildi, eşleşme bekleniyor · ' + summary();
    const d = await decide(b, ctx, st, 'preopen');
    const stamp = `${today} ${clock().hhmm}`;
    const orders = d.orders.slice(0, LIMITS.ordersPerDecision).map(o => {
      const sell = String(o.side || '').toUpperCase() === 'SELL';
      return `${stamp} · EMİR · ${sell ? 'SAT' : 'AL'} · ${String(o.symbol || '').toUpperCase().replace(/^BIST:/, '')} · %${sell ? (Number(o.sell_pct) || 100) : (Number(o.budget_pct) || 10)}${Number(o.stop) > 0 ? ' · stop ' + tl(Number(o.stop)) : ''}${Number(o.target) > 0 ? ' · hedef ' + tl(Number(o.target)) : ''} · ${clean(o.reason, 140)}`;
    });
    await save([...orders.reverse(), ...d.head]);
    const chart = await refreshChart(b, ctx, st, prices, d);
    return `açılış seansı: ${orders.length} emir, ${d.watch.length} hisse takipte (${d.provider})${chart === 'ok' ? '' : ' · grafik: ' + chart} · ${summary()}`;
  }

  if (ph === 'session') {
    const lines = [], notes = [];
    // 1) Today's pre-open orders that are not filled yet → at the first session prices.
    const pending = st.entries.filter(e => e.kind === 'order' && e.day === today && !st.entries.some(t => t.kind === 'trade' && t.day === today && t.symbol === e.symbol && t.time >= e.time))
      .filter(e => !st.entries.some(n => n.kind === 'note' && n.day === today && n.time >= e.time && n.line.includes(' ' + e.symbol + ':')));
    if (pending.length) {
      const r = await execute(b, ctx, st, pending.map(o => ({ symbol: o.symbol, side: o.side === 'SAT' ? 'SELL' : 'BUY', budget_pct: o.pct, sell_pct: o.pct, stop: o.stop, target: o.target, reason: o.line.split(' · ').slice(-1)[0] })), prices, '(açılış) ', 'emir');
      lines.unshift(...r.lines); notes.push(...r.done);
      // Refused pre-open orders end up in a NOT line and are not retried.
    }
    // 2) Stops and targets.
    const s = await enforceStops(b, ctx, st, prices);
    if (s) { lines.unshift(...s.lines); notes.push(...s.done); }
    // 3) AI review at most once an hour (not in the last 10 minutes of the session).
    const last = decisionsToday[0];
    const sinceLast = last ? c.minutes - (Number(last.time.slice(0, 2)) * 60 + Number(last.time.slice(3))) : Infinity;
    let d = null, kind = null, extra = {};
    // 3a) Closing: one decision between 17:46 and 17:55 (carry positions overnight or close them).
    const closingDone = decisionsToday.some(e => e.line.includes('· kapanış ·'));
    if (c.minutes >= 17 * 60 + 46 && !closingDone) kind = 'close';
    // 3b) Hourly review (ROBOT_TRADER_SIMDI=1 forces it in local tests).
    else if ((sinceLast >= 60 || process.env.ROBOT_TRADER_SIMDI === '1') && c.minutes <= 17 * 60 + 45) kind = 'session';
    // 3c) Event triggers in between: level breaks and sharp moves (≥ 15 min apart, ≤ 10 a day).
    else if (c.minutes <= 17 * 60 + 45) {
      const hits = await findTriggers(b, st, prices, await readWatch(b, ctx));
      const triggersToday = decisionsToday.filter(e => e.line.includes('· tetik:')).length;
      if (hits.length && sinceLast >= 15 && triggersToday < 10) { kind = 'trigger'; extra = { trigger: hits.slice(0, 4).join('; ') }; }
    }
    if (kind) {
      d = await decide(b, ctx, st, kind, extra);
      const r = await execute(b, ctx, st, d.orders, d.prices, '', d.provider);
      lines.unshift(...r.lines, ...d.head); notes.push(`${kind === 'trigger' ? 'tetik' : kind === 'close' ? 'kapanış kararı' : 'karar'} (${d.provider})`, ...r.done);
    } else if (!Object.keys(memory.lastPrices).length) await findTriggers(b, st, prices, await readWatch(b, ctx)); // seed prices for the next tick
    for (const s of Object.keys(memory.lastPrices)) if (prices[s] > 0) memory.lastPrices[s] = prices[s];
    const traded = notes.some(n => /^(AL|SAT) /.test(n));
    if (lines.length) { await save(lines); st.entries = parseJournal([...lines, ...st.journal.lines]); }
    // Markets page: watchlist, level lines and position boxes after a decision or a trade.
    let chart = 'ok';
    if (d || traded) { if (traded) st.pf = await readPortfolio(b, ctx); chart = await refreshChart(b, ctx, st, prices, d); }
    return `seans · ${notes.length ? notes.join(', ') : 'işlem yok'}${chart === 'ok' ? '' : ' · grafik: ' + chart} · ${summary()}`;
  }

  // Closed: weekly reflection (Friday evening or the weekend) or a first strategy when there is none.
  const reflectedDay = (String(st.strategyLines[0] || '').match(/^(\d{4}-\d{2}-\d{2})/) || [])[1] || '';
  const weekly = (c.day === 'Fri' && c.minutes >= 18 * 60 + 10) || c.day === 'Sat' || c.day === 'Sun';
  if (!st.strategy || (weekly && (!reflectedDay || daysBetween(reflectedDay, today) >= 5))) return (await reflect(b, ctx, st)) + ' · ' + summary();
  return 'seans kapalı · ' + summary();
}

module.exports = {
  traderStep: { name: 'Sanal trader (yapay zekâ)', run: tick },
  traderTick: tick, analyse, parseJournal, phase,
};
