// What the robot user does on each visit. Every step is a function (browser, ctx) → summary string.
// Steps only view pages or change the robot's own test account (records, assets, recurring items, notes,
// goals, its chart workspace). They never touch Parapil billing, sharing, e-mail or notification settings.
'use strict';
const { sleep } = require('./driver');
const { liveWatch, closedMarketCheck } = require('./market-checks');
const { featureSteps } = require('./site-features');
const { lifeSteps } = require('./life');
const { traderStep, traderTick } = require('./trader');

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

// Whole-site tour: every feature a person uses. Writes limit themselves (life.js: capped, at most one item
// per step per run; the old weekly "Robot nakit" asset was replaced by the persistent portfolio).
function siteSteps() {
  return [
    { name: 'Dashboard', run: (b, c) => viewPage(b, c, 'dashboard.php') },
    ...lifeSteps(),
    traderStep,
    ...featureSteps(),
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
      for (const step of siteSteps().filter(s => s !== traderStep)) await step.run(b, ctx).catch(error => report('tour:' + step.name, step.name + ' başarısız: ' + error.message));
    };
    return [loginStep, { name: 'Canlı izleme', run: (b, ctx) => liveWatch(b, { ...ctx, hourlyTour: hourlyTour(ctx), traderTick }) }];
  }
  const steps = [loginStep, ...siteSteps(), { name: 'Piyasalar rutini', run: marketsRoutine }];
  if (mode === 'kapali') steps.splice(steps.length - 1, 0, { name: 'Kapalı piyasa kontrolü', run: closedMarketCheck });
  return steps;
}

module.exports = { plan };
