// The site's analysis tools the trader AI may call while it decides (robot/trader.js): it searches all shares with its own
// conditions, reads candles in any time frame, runs any indicator of the Markets page, asks which brokers collect a share
// and what the fair value model says. Nothing here picks shares; the AI chooses what to look at.
'use strict';

const r1 = v => Math.round(v * 10) / 10, r2 = v => Math.round(v * 100) / 100;
const ok = v => typeof v === 'number' && Number.isFinite(v);
const pct = (a, b) => ok(a) && ok(b) && b > 0 ? r1((a / b - 1) * 100) : null;
const sym = x => String(x || '').toUpperCase().replace(/^BIST:/, '').replace(/[^A-Z0-9]/g, '').slice(0, 12);

// Every figure the AI can read in the table or use in its own search. Name → [meaning, how it is computed from a market row].
const FIELDS = {
  __proto__: null,
  p: ['fiyat', (m, p) => p], d1: ['bugün %', m => m.change], h1: ['1 hafta %', m => m.perf_week], a1: ['1 ay %', m => m.perf_month], a3: ['3 ay %', m => m.perf_3m], a6: ['6 ay %', m => m.perf_6m], y1: ['1 yıl %', m => m.perf_year],
  m20: ['SMA20\'ye uzaklık %', (m, p) => pct(p, m.sma20)], m50: ['SMA50\'ye uzaklık %', (m, p) => pct(p, m.sma50)], m100: ['SMA100\'e uzaklık %', (m, p) => pct(p, m.sma100)], m200: ['SMA200\'e uzaklık %', (m, p) => pct(p, m.sma200)],
  s50_200: ['SMA50\'nin SMA200\'e uzaklığı %', m => pct(m.sma50, m.sma200)], hs10: ['haftalık SMA10\'a uzaklık %', (m, p) => pct(p, m.sma10_w)], hs50: ['haftalık SMA50\'ye uzaklık %', (m, p) => pct(p, m.sma50_w)],
  rsi: ['RSI günlük', m => m.rsi], rsiH: ['RSI haftalık', m => m.rsi_w], stok: ['stokastik %K', m => m.stoch_k], adx: ['ADX', m => m.adx], di: ['+DI eksi -DI (artı: alıcılar baskın)', m => ok(m.plus_di) && ok(m.minus_di) ? r1(m.plus_di - m.minus_di) : null],
  macd: ['MACD histogramı, fiyatın %\'si', (m, p) => ok(m.macd) && ok(m.macd_signal) ? r2((m.macd - m.macd_signal) / p * 100) : null], macdH: ['haftalık MACD histogramı, fiyatın %\'si', (m, p) => ok(m.macd_w) && ok(m.macd_signal_w) ? r2((m.macd_w - m.macd_signal_w) / p * 100) : null],
  bant: ['Bollinger bant genişliği %', (m, p) => ok(m.bb_upper) && ok(m.bb_lower) ? r1((m.bb_upper - m.bb_lower) / p * 100) : null], ar1: ['son 1 ayın zirve-dip aralığı %', m => pct(m.high_1m, m.low_1m)], ar3: ['son 3 ayın zirve-dip aralığı %', m => pct(m.high_3m, m.low_3m)],
  z1: ['1 ay zirvesine uzaklık %', (m, p) => pct(p, m.high_1m)], z3: ['3 ay zirvesine uzaklık %', (m, p) => pct(p, m.high_3m)], dip3: ['3 ay dibinden yükseliş %', (m, p) => pct(p, m.low_3m)], r52: ['52 hafta aralığındaki yeri % (0 dip, 100 zirve)', (m, p) => m.high_52w > m.low_52w ? r1((p - m.low_52w) / (m.high_52w - m.low_52w) * 100) : null],
  atr: ['günlük olağan oynama (ATR) %', (m, p) => ok(m.atr) ? r1(m.atr / p * 100) : null], hac: ['bugünkü hacim / 10 gün ort.', m => m.relative_volume], hac1060: ['10 gün hacmi / 60 gün hacmi', m => m.vol60 > 0 ? r2(m.vol10 / m.vol60) : null], cmf: ['para girişi CMF (-1..1)', m => ok(m.cmf) ? r2(m.cmf) : null], mfi: ['para akışı MFI', m => m.mfi],
  tv: ['günlük işlem milyon ₺', m => m.turnover], pd: ['piyasa değeri milyar ₺', m => ok(m.market_cap) ? r1(m.market_cap / 1e9) : null], halka: ['halka açıklık %', m => m.free_float],
  fk: ['F/K', m => m.pe], pddd: ['PD/DD', m => m.pb], fdfavok: ['FD/FAVÖK', m => m.ev_ebitda], ozk: ['özsermaye kârlılığı %', m => m.roe], marj: ['net marj %', m => m.net_margin], borc: ['borç/özsermaye', m => m.debt_to_equity], temettu: ['temettü verimi %', m => m.dividend_yield],
  karb: ['net kâr büyümesi 12 ay %', m => m.earnings_growth], satb: ['satış büyümesi 12 ay %', m => m.revenue_growth], karC: ['son çeyrek net kâr büyümesi %', m => m.profit_growth_q], satC: ['son çeyrek satış büyümesi %', m => m.sales_growth_q], ahedef: ['analist ort. hedefine uzaklık %', (m, p) => pct(m.target_avg, p)],
};
const TABLE = ['p', 'd1', 'h1', 'a1', 'a3', 'a6', 'm20', 'm50', 'm200', 'rsi', 'rsiH', 'adx', 'macd', 'cmf', 'hac', 'hac1060', 'ar1', 'z3', 'r52', 'tv', 'fk', 'pddd', 'karb', 'satb'];
const val = (key, m, price) => { const v = FIELDS[key][1](m, price); return ok(v) ? (Math.abs(v) >= 100 ? Math.round(v) : r2(v)) : null; };

// The whole pool, one line per share, in order of turnover.
function fullTable(market, prices, held) {
  const rows = market.map(m => {
    const p = prices[m.symbol] || m.price;
    return p > 0 ? [m.symbol, ...TABLE.map(k => { const v = val(k, m, p); return v === null ? '' : k === 'p' || k === 'cmf' || k === 'macd' || k === 'pddd' || k === 'hac1060' ? v : r1(v); }), String(m.sector || '').replace(/,/g, ' '), [held.has(m.symbol) && 'ELDE', m.vbts && 'TEDBİR'].filter(Boolean).join('+')].join(',') : '';
  }).filter(Boolean);
  return ['s', ...TABLE, 'sektor', 'durum'].join(',') + '\n' + rows.join('\n');
}

// {"arac":"tara","kosullar":[["rsiH","<",50],["hs10",">",0],["cmf",">",0.05]],"sirala":["ar1","artan"],"adet":25}
function scan(q, market, prices) {
  const bad = [], tests = [];
  for (const c of (Array.isArray(q.kosullar) ? q.kosullar : []).slice(0, 15)) {
    const [k, op, v] = Array.isArray(c) ? c : [];
    const right = typeof v === 'string' && FIELDS[v] ? v : Number(v);
    if (!FIELDS[k] || !['>', '>=', '<', '<='].includes(op) || (typeof right === 'number' && !Number.isFinite(right))) { bad.push(JSON.stringify(c)); continue; }
    tests.push([k, op, right]);
  }
  if (bad.length) return { hata: 'geçersiz koşul: ' + bad.join(' ') + '. Alanlar: ' + Object.keys(FIELDS).join(', ') };
  const order = Array.isArray(q.sirala) && FIELDS[q.sirala[0]] ? q.sirala : null;
  const show = [...new Set(['p', ...tests.map(t => t[0]), ...tests.map(t => t[2]).filter(x => typeof x === 'string'), ...(order ? [order[0]] : []), 'a1', 'a3', 'r52', 'fk', 'tv'])];
  const cmp = { '>': (a, b) => a > b, '>=': (a, b) => a >= b, '<': (a, b) => a < b, '<=': (a, b) => a <= b };
  let hits = market.map(m => [m, prices[m.symbol] || m.price]).filter(([, p]) => p > 0).filter(([m, p]) => tests.every(([k, op, v]) => { const a = val(k, m, p), b = typeof v === 'string' ? val(v, m, p) : v; return a !== null && b !== null && cmp[op](a, b); }));
  if (order) { const dir = String(order[1] || '').startsWith('art') ? 1 : -1; hits = hits.sort((x, y) => { const a = val(order[0], ...x), b = val(order[0], ...y); return a === null ? 1 : b === null ? -1 : (a - b) * dir; }); }
  const n = Math.max(1, Math.min(60, Number(q.adet) || 25));
  return { bulunan: hits.length, tablo: ['s', ...show].join(',') + '\n' + hits.slice(0, n).map(([m, p]) => [m.symbol, ...show.map(k => val(k, m, p) ?? '')].join(',')).join('\n') };
}

const FRAMES = { __proto__: null, '15D': '15MIN', '1S': '1H', '4S': '4H', G: '1D', H: '1W', A: '1M' };
// Indicators of the Markets page that take candles and plain numbers: name → what it is.
const INDICATORS = {
  __proto__: null,
  rsi: 'RSI', macd: 'MACD', stochastic: 'stokastik', stochRsi: 'stokastik RSI', adx: 'ADX/DI', ichimoku: 'Ichimoku', supertrend: 'SuperTrend', bands: 'Bollinger', parabolicSar: 'Parabolik SAR', aroon: 'Aroon', vortex: 'Vortex', choppiness: 'piyasa yatay mı', cci: 'CCI', williams: 'Williams %R',
  roc: 'değişim oranı', trix: 'TRIX', tsi: 'TSI', fisherTransform: 'Fisher', connorsRsi: 'Connors RSI', coppock: 'Coppock (uzun vadeli dip dönüşü)', kst: 'KST', rvi: 'RVI', elderRay: 'Elder Ray', demarker: 'DeMarker', squeezeMomentum: 'sıkışma momentumu', awesomeOscillator: 'Awesome', ultimateOscillator: 'Ultimate',
  obv: 'OBV (biriken hacim)', mfi: 'MFI', cmf: 'CMF', adl: 'birikim/dağıtım', chaikinOscillator: 'Chaikin osilatörü', eom: 'hareket kolaylığı', pvt: 'fiyat-hacim trendi', forceIndex: 'Force Index', klinger: 'Klinger', volumeOscillator: 'hacim osilatörü', volumeProfile: 'hacim profili', massIndex: 'Mass Index',
  chandelierExit: 'Chandelier çıkışı', linregChannel: 'regresyon kanalı', volatility: 'oynaklık', zigzag: 'ZigZag', fractals: 'fraktallar', pivotPoints: 'pivot seviyeleri', atr: 'ATR', bbTrend: 'BBTrend', trendStrengthIndex: 'trend gücü', technicalsSummary: 'genel teknik özet',
};

// Runs inside the browser page (its source is sent there): candles or one indicator, short enough to read.
async function chartInPage(q) {
  const r = v => typeof v === 'number' && Number.isFinite(v) ? Number(v.toPrecision(5)) : v === null || v === undefined || typeof v === 'number' ? null : v;
  const day = t => new Date(t * 1000).toLocaleString('sv-SE', { timeZone: 'Europe/Istanbul' }).slice(0, /MIN|H$/.test(q.range) ? 16 : 10);
  const load = x => fetch('api_market_history.php?symbol=' + encodeURIComponent(q.symbol) + '&exchange=BIST&range=' + q.range + x, { credentials: 'same-origin' }).then(a => a.json()).catch(() => ({}));
  let j = await load('&preview=1');
  if (!j.success || j.staleSource) { const f = await load('&refresh=1'); if (f.success && (f.candles || []).length) j = f; }
  const c = (j.success ? j.candles : []).filter(x => x && x.close > 0).slice(-600);
  if (c.length < 20) return { hata: 'mum verisi alınamadı' };
  if (!q.name) return { alanlar: 'tarih,acilis,yuksek,dusuk,kapanis,hacim_bin', mumlar: c.slice(-q.count).map(x => [day(x.time), r(x.open), r(x.high), r(x.low), r(x.close), Math.round((x.volume || 0) / 1000)].join(',')) };
  if (!window.ParapilTechnicalAnalysis) await new Promise(done => { const s = document.createElement('script'); s.src = 'js/market-analysis.js'; s.onload = s.onerror = done; document.head.appendChild(s); });
  const f = window.ParapilTechnicalAnalysis && window.ParapilTechnicalAnalysis[q.name];
  if (typeof f !== 'function') return { hata: 'gösterge yüklenemedi' };
  let out; try { out = q.name === 'technicalsSummary' ? f(c, { interval: q.range === '1W' ? '1wk' : '1d', timeZone: 'Europe/Istanbul', exchange: 'BIST', type: 'stock' }) : f(c, ...q.args); } catch (e) { return { hata: 'gösterge hesaplanamadı' }; }
  // A series as long as the candles is cut to its last values; other lists to their last items.
  const trim = (v, depth) => Array.isArray(v) ? v.slice(-q.count).map(x => trim(x, depth + 1)) : v && typeof v === 'object' ? depth > 3 ? null : Object.fromEntries(Object.entries(v).slice(0, 14).map(([k, x]) => [k, trim(x, depth + 1)])) : r(v);
  return { son_tarih: day(c[c.length - 1].time), son_kapanis: r(c[c.length - 1].close), degerler: trim(out, 0) };
}

// One tool call of the AI → the text it reads back. open(symbols) returns the research files.
async function run(b, q, d) {
  const name = String(q && q.arac || ''), symbol = sym(q && q.hisse), known = d.known.has(symbol);
  const page = x => b.eval(`(${chartInPage.toString()})(${JSON.stringify(x)})`, 60000).catch(() => ({ hata: 'veri alınamadı' }));
  const get = url => b.eval(`fetch(${JSON.stringify(url)}, { credentials: 'same-origin' }).then(r => r.json()).catch(() => null)`, 60000).catch(() => null);
  const count = (v, normal, most) => Math.max(1, Math.min(most, Math.round(Number(v)) || normal));
  if (name === 'tara') return scan(q, d.market, d.prices);
  if (name === 'incele') return d.open((Array.isArray(q.hisseler) ? q.hisseler : [q.hisse]).map(sym));
  if (name === 'kurum_tarama') {
    const j = await get('api_robot_trader_tool.php?arac=kurum_tarama&kurum=' + encodeURIComponent(String(q.kurum || 'yogunlasma').slice(0, 40)) + '&yon=' + (q.yon === 'sat' ? 'sat' : 'al') + '&gun=' + count(q.gun, 5, 20));
    if (!j || !j.success) return { hata: 'kurum verisi alınamadı' };
    return { ...j.sonuc, hisseler: j.sonuc.hisseler.filter(x => d.tradable.has(x.s)).slice(0, 30) };
  }
  if (!known) return { hata: `"${String(q && q.hisse || '').slice(0, 15)}" hisse listesinde yok` };
  if (name === 'kurumlar') { const j = await get(`api_robot_trader_tool.php?arac=kurumlar&sembol=${symbol}&gun=${count(q.gun, 10, 20)}`); return j && j.success ? j.sonuc : { hata: 'kurum verisi alınamadı' }; }
  if (name === 'adil_deger') {
    const j = await get(`api_market_detail.php?exchange=BIST&symbol=${symbol}`), f = j && j.fairValue;
    if (!f || f.available === false) return { hata: 'adil değer hesaplanamıyor' };
    return { ...Object.fromEntries(Object.entries(f).filter(([, v]) => ['number', 'string'].includes(typeof v))), modeller: (f.models || []).map(m => Object.fromEntries(Object.entries(m).filter(([, v]) => ['number', 'string'].includes(typeof v)))).slice(0, 10), not: 'Modelin ölçülen isabeti zayıf; tek başına alım nedeni değil.' };
  }
  const range = FRAMES[String(q.periyot || 'G').toUpperCase()];
  if (!range) return { hata: 'periyot: ' + Object.keys(FRAMES).join(', ') };
  if (name === 'grafik') return page({ symbol, range, count: count(q.mum, 60, 120) });
  if (name === 'gosterge') {
    if (!INDICATORS[q.ad]) return { hata: 'göstergeler: ' + Object.keys(INDICATORS).join(', ') };
    return page({ symbol, range, name: q.ad, args: (Array.isArray(q.ayar) ? q.ayar : []).map(Number).filter(Number.isFinite).slice(0, 5), count: count(q.son, 10, 30) });
  }
  return { hata: 'bilinmeyen araç: ' + name.slice(0, 20) };
}

const label = q => { const a = String(q && q.arac || '?'); return a === 'tara' ? 'tara ' + (Array.isArray(q.kosullar) ? q.kosullar : []).map(c => [].concat(c).join('')).join(' ') : a === 'incele' ? 'incele ' + [].concat(q.hisseler || q.hisse || []).join(' ') : a === 'kurum_tarama' ? `kurum taraması ${q.kurum || 'yogunlasma'} ${q.yon || 'al'} ${q.gun || 5}g` : [a, q.hisse, q.ad, q.periyot].filter(Boolean).join(' '); };

const HELP = `SİTENİN ARAÇLARI (istediğini, istediğin sırayla kullan; her araç "araclar" listesine bir satır):
- {"arac":"tara","kosullar":[["alan","<",30],["alan1",">","alan2"]],"sirala":["alan","artan|azalan"],"adet":25} → borsadaki bütün hisselerde kendi taraman. Alanlar: ${Object.entries(FIELDS).map(([k, v]) => k + '=' + v[0]).join(', ')}
- {"arac":"incele","hisseler":["GARAN","MPARK"]} → hissenin tam dosyası: teknik analiz (trend, yapı, kırılım, uyumsuzluk, sıkışma, formasyon, seviyeler), bilanço, değerleme, analist hedefleri, KAP. ALACAĞIN HİSSE İÇİN ZORUNLU.
- {"arac":"grafik","hisse":"GARAN","periyot":"G","mum":60} → mumların kendisi (açılış, yüksek, düşük, kapanış, hacim). Periyotlar: 15D=15 dakika, 1S=1 saat, 4S=4 saat, G=günlük, H=haftalık, A=aylık
- {"arac":"gosterge","hisse":"GARAN","ad":"obv","periyot":"G","ayar":[],"son":10} → göstergenin son değerleri. Göstergeler: ${Object.entries(INDICATORS).map(([k, v]) => k + ' (' + v + ')').join(', ')}
- {"arac":"kurumlar","hisse":"GARAN","gun":10} → hangi aracı kurumlar topluyor, hangileri boşaltıyor
- {"arac":"kurum_tarama","kurum":"yogunlasma","yon":"al","gun":5} → birkaç büyük kurumun topladığı hisseler ("yogunlasma"), geçmiş isabeti yüksek kurumların topladıkları ("akilli para"), yabancıların ("yabanci") ya da adını yazdığın kurumun
- {"arac":"adil_deger","hisse":"GARAN"} → sitenin adil değer modeli`;

module.exports = { FIELDS, TABLE, INDICATORS, FRAMES, fullTable, scan, run, label, HELP, chartInPage };
