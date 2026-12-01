// What the robot user does on each visit. Every step is a function (browser, ctx) → summary string.
// Steps only view pages or change the robot's own test account (records, assets, its chart workspace).
// They never touch payments, subscriptions, sharing, e-mail or notification settings.
'use strict';
const { sleep } = require('./driver');
const { liveWatch, closedMarketCheck } = require('./market-checks');
const { featureSteps } = require('./site-features');

// Dates in Turkey's time zone (the site's), so "today" matches what the site shows.
const isoDay = (offsetDays = 0) => new Date(Date.now() + offsetDays * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Istanbul' });
const today = () => isoDay(0);
const pageHas = (b, text) => b.eval(`document.body.innerText.includes(${JSON.stringify(text)})`);
const rand = (min, max) => Math.round(min + Math.random() * (max - min));

async function login(b, ctx) {
  await b.goto(ctx.base + 'auth.php');
  if (!/auth\.php/.test(await b.url())) return 'zaten oturum açık';
  await b.fill('#login-identifier', ctx.config.email);
  await b.fill('#login-password', ctx.config.password);
  await b.eval(`(() => { const r = document.querySelector('#login-form input[name="remember_me"], input[name="remember_me"]'); if (r) r.checked = true; return true; })()`);
  const submit = await b.eval(`(() => { const f = document.querySelector('#login-identifier').form; const btn = f.querySelector('button[type="submit"], input[type="submit"]'); if (btn) btn.setAttribute('data-robot-submit', '1'); return !!btn; })()`);
  if (submit) await b.click('[data-robot-submit="1"]'); else await b.key('Enter');
  await b.waitUntil(`!/auth\\.php/.test(location.pathname)`, 30000, 'giriş sonrası yönlendirme');
  return 'giriş yapıldı → ' + (await b.url()).replace(ctx.base, '');
}

async function viewPage(b, ctx, page, settle = 3500) {
  await b.goto(ctx.base + page);
  if (/auth\.php/.test(await b.url())) throw new Error('Oturum düştü, giriş sayfasına yönlendirildi');
  await sleep(settle);
  // Scroll like a reader so lazy widgets render.
  await b.eval(`(async () => { for (let i = 0; i < 4; i++) { window.scrollBy(0, Math.round(innerHeight * 0.7)); await new Promise(r => setTimeout(r, 400)); } window.scrollTo(0, 0); return true; })()`);
  return page + ' açıldı';
}

async function addDailyRecord(b, ctx) {
  await b.goto(ctx.base + 'dashboard.php');
  await sleep(2500);
  const title = 'Robot günlük kayıt ' + today();
  // Once a day: the site itself tells whether today's record exists (no local state needed on GitHub).
  if (await pageHas(b, title)) return 'bugünkü kayıt zaten var, atlandı';
  await b.click('button[onclick*="addModal"][onclick*="flex"]');
  await b.waitFor('#addRecordForm input[name="title"]');
  await b.fill('#addRecordForm input[name="title"]', title);
  await b.select('#addType', Math.random() < 0.8 ? 'expense' : 'income');
  const hasCategory = await b.eval(`[...document.querySelectorAll('#addCategory option')].some(o => o.value)`);
  if (hasCategory) await b.select('#addCategory', '*first');
  else {
    // "Yeni Kategori" lives in the collapsed extras section.
    await b.eval(`(() => { const d = document.getElementById('addRecordExtras'); if (d) d.open = true; return true; })()`);
    await b.fill('#addRecordForm input[name="category_new_name"]', 'Robot');
  }
  const amount = rand(25, 450);
  await b.fill('#addRecordForm input[name="amount"]', String(amount));
  await b.select('#addPaymentStatus', 'completed').catch(() => {});
  await b.click('#addRecordForm button[type="submit"]');
  await b.waitUntil(`document.readyState === 'complete' && !document.querySelector('#addRecordForm button[type="submit"][disabled]')`, 30000, 'kayıt formunun gönderilmesi');
  await sleep(3000);
  const visible = await b.eval(`document.body.innerText.includes(${JSON.stringify(title)})`);
  if (!visible) throw new Error('Kayıt eklendi ama listede görünmüyor: ' + title);
  return 'kayıt eklendi (' + amount + ' TL)';
}

async function addCashAsset(b, ctx) {
  await b.goto(ctx.base + 'assets.php');
  await sleep(2500);
  // Once a week: skip when a robot asset from the last 7 days is listed.
  for (let i = 0; i < 7; i++) if (await pageHas(b, 'Robot nakit ' + isoDay(-i))) return 'bu hafta eklenmiş (' + isoDay(-i) + '), atlandı';
  await b.click('button[onclick="openAssetModal()"]');
  await b.waitFor('#assetForm #assetType');
  await b.select('#assetType', 'cash');
  await sleep(400);
  const title = 'Robot nakit ' + today();
  await b.fill('#assetTitle', title);
  await b.fill('#assetAmount', String(rand(100, 2000)));
  await b.click('#assetForm button[type="submit"]');
  await sleep(4000);
  const visible = await b.eval(`document.body.innerText.includes(${JSON.stringify(title)})`);
  if (!visible) throw new Error('Varlık eklendi ama listede görünmüyor: ' + title);
  return 'varlık eklendi: ' + title;
}

async function marketsRoutine(b, ctx) {
  await b.goto(ctx.base + 'markets.php');
  await b.waitFor('#marketChart canvas', 30000);
  await sleep(3000);
  const done = [];
  // Look at a few symbols from the watchlist.
  const symbols = await b.eval(`[...document.querySelectorAll('.market-watch-item[data-symbol-id]')].slice(0, 6).map(el => el.dataset.symbolId)`);
  for (const id of (symbols || []).sort(() => Math.random() - 0.5).slice(0, 3)) {
    await b.click(`.market-watch-item[data-symbol-id="${id}"]`).catch(() => {});
    await sleep(2500);
    done.push('sembol ' + id);
  }
  // Switch a few time ranges.
  for (const range of ['1D', '1W', '1M', '12M', '1D']) {
    const sel = `[data-range="${range}"]`;
    const visible = await b.eval(`[...document.querySelectorAll('${sel}')].some(el => el.getBoundingClientRect().width > 0)`);
    if (!visible) continue;
    await b.eval(`(() => { const el = [...document.querySelectorAll('${sel}')].find(e => e.getBoundingClientRect().width > 0); document.querySelectorAll('[data-robot-target]').forEach(e => e.removeAttribute('data-robot-target')); el.setAttribute('data-robot-target', 'range'); return true; })()`);
    await b.click('[data-robot-target="range"]');
    await sleep(2000);
  }
  done.push('aralıklar');
  // Indicators dialog: every tab, add RSI, apply, then remove it again.
  await b.click('#indicatorButton');
  await b.waitFor('#marketIndicatorOverlay [data-analysis-mode="indicators"]');
  for (const mode of ['strategies', 'volume-profiles', 'patterns', 'profiles', 'indicators']) {
    await b.click(`#marketIndicatorOverlay [data-analysis-mode="${mode}"]`);
    await sleep(700);
  }
  const rsi = await b.eval(`!!document.querySelector('[data-add-indicator="rsi14"]')`);
  if (rsi) {
    await b.click('[data-add-indicator="rsi14"]');
    await sleep(800);
    await b.click('#applyIndicators');
    await sleep(2500);
    const removeSel = '[data-remove-indicator^="rsi14::"]';
    if (await b.eval(`!!document.querySelector('${removeSel}')`)) { await b.click(removeSel); await sleep(1500); done.push('RSI eklendi/kaldırıldı'); }
    else done.push('RSI eklendi (kaldır düğmesi bulunamadı)');
  } else {
    await b.click('#closeIndicatorDialog');
    done.push('gösterge penceresi gezildi');
  }
  // Chart type menu and the drawing visibility menu.
  if (await b.eval(`!!document.querySelector('#chartTypeButton')`)) {
    await b.click('#chartTypeButton'); await sleep(600); await b.key('Escape'); await sleep(300);
    done.push('grafik türü menüsü');
  }
  if (await b.eval(`!!document.querySelector('#toggleDrawingsButton')`)) {
    await b.click('#toggleDrawingsButton'); await sleep(500); await b.click('#toggleDrawingsButton'); await sleep(300);
    done.push('görünürlük menüsü');
  }
  return done.join(', ');
}

// Whole-site tour: every feature a person uses. Writes limit themselves (a record once a day, an asset once a week).
function siteSteps() {
  return [
    { name: 'Dashboard', run: (b, c) => viewPage(b, c, 'dashboard.php') },
    ...featureSteps(),
    { name: 'Varlık ekle', run: addCashAsset },
    { name: 'Varlıklar', run: (b, c) => viewPage(b, c, 'assets.php') },
  ];
}

// Visit plan per mode:
//   rutin  – whole-site tour + markets routine
//   kapali – same, plus a closed-market check (evenings, nights, weekends)
//   izleme – long markets session in trading hours; the whole-site tour runs every hour inside it
function plan(mode = 'rutin') {
  const loginStep = { name: 'Giriş', run: login, critical: true };
  if (mode === 'izleme') {
    const hourlyTour = ctx => async (b, report) => {
      for (const step of siteSteps()) await step.run(b, ctx).catch(error => report('tour:' + step.name, step.name + ' başarısız: ' + error.message));
    };
    return [loginStep, { name: 'Canlı izleme', run: (b, ctx) => liveWatch(b, { ...ctx, hourlyTour: hourlyTour(ctx) }) }];
  }
  const steps = [loginStep, ...siteSteps(), { name: 'Piyasalar rutini', run: marketsRoutine }];
  if (mode === 'kapali') steps.splice(steps.length - 1, 0, { name: 'Kapalı piyasa kontrolü', run: closedMarketCheck });
  return steps;
}

module.exports = { plan };
