// Robot's persistent life: data that stays and grows like a real member's account (portfolio, monthly
// recurring transactions, everyday spending, an installment purchase, notes, goals).
// Everything is capped and idempotent: tours run many times a day (hourly in live-watch), so each step
// checks what already exists on the site and adds at most one thing per run.
// Robot-made items are recognisable by "Robot …" titles or a "(robot)" / "· robot" suffix.
// Not done here (on purpose): price alerts and note reminders (they send Telegram/WhatsApp), settings, billing.
'use strict';
const { sleep } = require('./driver');
const h = require('./site-features').helpers;

const { isoDay, rand, has, exists, go, settle, swalConfirm, closeSwal, markText, sampleReceipt } = h;

// Deterministic per-day number (so the daily target does not change between runs on the same day).
const dayHash = (salt = '') => [...(isoDay() + salt)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
const monthName = () => new Date().toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul', month: 'long' });
const dayOfMonth = () => Number(isoDay().slice(8, 10));

// ---- Portfolio: one missing asset per run until the persona's portfolio is complete ----
const PORTFOLIO = [
  { title: 'Robot vadesiz hesap', type: 'demand_deposit', amount: 42000 },
  { title: 'Robot kredi kartı', type: 'credit_card', amount: 0, limit: 60000, cutoff: 18 },
  { title: 'Robot altın', type: 'gold', amount: 12, cost: '3100' },
  { title: 'Robot dolar', type: 'currency', currency: 'USD', amount: 800, cost: '34' },
  { title: 'Robot THYAO', type: 'stock', code: 'THYAO', amount: 40, cost: '290' },
  { title: 'Robot fon TTE', type: 'fund', code: 'TTE', amount: 1500, cost: '1' },
  { title: 'Robot vadeli mevduat', type: 'deposit', amount: 50000, rate: 42, days: 32 },
  { title: 'Robot ASELS', type: 'stock', code: 'ASELS', amount: 25, cost: '120' },
  { title: 'Robot BTC', type: 'crypto', code: 'BTC', amount: 0.005, cost: '3200000' },
];

async function portfolio(b, ctx) {
  await go(b, ctx, 'assets.php');
  const missing = [];
  for (const asset of PORTFOLIO) if (!(await has(b, asset.title))) missing.push(asset);
  if (!missing.length) return `portföy tamam (${PORTFOLIO.length} varlık)`;
  // One per run: the portfolio fills up over the first day or two, then this step only checks it.
  const asset = missing[0];
  await b.click('button[onclick="openAssetModal()"]');
  await b.waitFor('#assetForm #assetType');
  await b.select('#assetType', asset.type);
  await sleep(500);
  const visible = sel => b.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); return !!el && el.offsetParent !== null; })()`);
  if (await visible('#assetBank')) await b.select('#assetBank', '*first');
  await b.fill('#assetTitle', asset.title);
  // Type the code, then take the matching suggestion like a person (Escape would close the whole dialog).
  const codeField = { stock: ['#stockCode', '#stockSuggest'], fund: ['#fundCode', '#fundSuggest'], crypto: ['#cryptoCode', '#cryptoSuggest'] }[asset.type];
  if (asset.code && codeField) {
    await b.fill(codeField[0], asset.code);
    await sleep(1500);
    const picked = await b.eval(`(() => { const box = document.querySelector(${JSON.stringify(codeField[1])}); const hit = box && [...box.children].find(e => e.offsetParent !== null && e.textContent.toUpperCase().includes(${JSON.stringify(asset.code)})); if (!hit) return false; hit.setAttribute('data-robot-target', 'asset-suggest'); return true; })()`);
    if (picked) { await b.click('[data-robot-target="asset-suggest"]'); await sleep(800); }
    else await b.eval(`(() => { const box = document.querySelector(${JSON.stringify(codeField[1])}); if (box) box.style.display = 'none'; document.querySelector(${JSON.stringify(codeField[0])}).blur(); return true; })()`);
  }
  if (asset.currency) await b.select('#currencyCode', asset.currency);
  // The site warns when this code is already in the portfolio; the robot keeps its own separate record.
  await sleep(400);
  await b.eval(`(() => { const r = document.querySelector('#assetDuplicateNotice input[name="asset_duplicate_mode"][value="separate"]'); if (r && !r.checked) r.click(); return true; })()`);
  if (asset.limit) { await b.fill('#creditLimit', String(asset.limit)); await b.fill('#cutoffDay', String(asset.cutoff)); }
  await b.fill('#assetAmount', String(asset.amount));
  if (asset.cost && (await visible('#costPrice'))) await b.fill('#costPrice', asset.cost);
  if (asset.rate) {
    await b.fill('#interestRate', String(asset.rate));
    if (await visible('#durationDays')) await b.fill('#durationDays', String(asset.days));
    await b.eval(`(() => { const c = document.getElementById('autoRenew'); if (c && !c.checked) c.click(); return true; })()`);
  }
  await b.click('#assetForm button[type="submit"]');
  await sleep(4500);
  const error = await b.eval(`(() => { const e = document.getElementById('assetSaveError'); return e && e.offsetParent !== null ? e.textContent.trim() : ''; })()`);
  if (error) throw new Error(`${asset.title} eklenemedi: ${error}`);
  await go(b, ctx, 'assets.php');
  if (!(await has(b, asset.title))) throw new Error('Varlık eklendi ama listede görünmüyor: ' + asset.title);
  return `portföye eklendi: ${asset.title} (${PORTFOLIO.length - missing.length + 1}/${PORTFOLIO.length})`;
}

// ---- Monthly recurring transactions (kept; the site's cron turns them into records each month) ----
const RECURRING = [
  { title: 'Maaş (robot)', type: 'income', amount: 45000, day: 1, category: ['maaş', 'gelir'] },
  { title: 'Kira (robot)', type: 'expense', amount: 18000, day: 5, category: ['kira', 'konut', 'ev'] },
  { title: 'Dijital üyelik (robot)', type: 'expense', amount: 199, day: 12, category: ['abonelik', 'eğlence', 'dijital'] },
  { title: 'Spor salonu (robot)', type: 'expense', amount: 1200, day: 20, category: ['spor', 'sağlık'] },
];

// Pick the first <option> whose text contains one of the words (else the first real option).
const pickOption = (b, sel, words) => b.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; const words = ${JSON.stringify(words.map(w => w.toLocaleLowerCase('tr')))}; const opts = [...el.options].filter(o => o.value); const opt = opts.find(o => words.some(w => o.textContent.toLocaleLowerCase('tr').includes(w))) || opts[0]; if (!opt) return false; el.value = opt.value; el.dispatchEvent(new Event('change', { bubbles: true })); return opt.textContent.trim(); })()`);

async function recurring(b, ctx) {
  await go(b, ctx, 'subscriptions.php');
  const titles = await b.eval(`[...document.querySelectorAll('.subscription-row-title')].map(e => e.textContent.trim())`);
  const missing = RECURRING.filter(r => !titles.includes(r.title));
  if (!missing.length) return `otomatik işlemler tamam (${RECURRING.length})`;
  const item = missing[0];
  await b.click('button[data-tour-new-subscription]');
  await b.waitFor('#subModal #title');
  await b.select('#subModal #type', item.type).catch(() => {});
  await sleep(300);
  await b.fill('#subModal #title', item.title);
  await pickOption(b, '#subModal #category_id', item.category);
  await b.fill('#subModal #amount', String(item.amount));
  await b.select('#subModal #day_of_month', String(item.day)).catch(() => {});
  if (item.type === 'income') await pickOption(b, '#subModal #asset_id', ['robot vadesiz']);
  await b.click('#saveBtn');
  await settle(b, 3000);
  await closeSwal(b);
  if (!(await markText(b, '.subscription-row-title', item.title, 'life-sub'))) throw new Error('Otomatik işlem eklendi ama listede görünmüyor: ' + item.title);
  return `otomatik işlem eklendi: ${item.title} (${RECURRING.length - missing.length + 1}/${RECURRING.length})`;
}

// ---- Everyday spending: 2–4 records a day spread over the day's runs (one per run) ----
const SPENDING = [
  { title: 'Market alışverişi', min: 250, max: 1800, category: ['market', 'gıda', 'mutfak'] },
  { title: 'Kahve', min: 60, max: 180, category: ['kafe', 'yeme', 'restoran', 'gıda'] },
  { title: 'Akaryakıt', min: 900, max: 2500, category: ['ulaşım', 'akaryakıt', 'araç'] },
  { title: 'Öğle yemeği', min: 180, max: 520, category: ['yeme', 'restoran', 'gıda'] },
  { title: 'Eczane', min: 90, max: 600, category: ['sağlık', 'eczane'] },
  { title: 'Toplu taşıma', min: 40, max: 150, category: ['ulaşım'] },
  { title: 'Elektrik faturası', min: 600, max: 1600, category: ['fatura', 'elektrik', 'konut'] },
  { title: 'Kitap', min: 150, max: 450, category: ['eğitim', 'kitap', 'hobi'] },
];

async function openAddRecord(b) {
  await b.click('button[onclick*="addModal"][onclick*="flex"]');
  await b.waitFor('#addRecordForm input[name="title"]');
  await b.eval(`(() => { const d = document.getElementById('addRecordExtras'); if (d) d.open = true; return true; })()`);
}

async function dailySpending(b, ctx) {
  await go(b, ctx, 'dashboard.php');
  const today = isoDay();
  const done = await b.eval(`new Set([...document.querySelectorAll('#dashboardTable .edit-btn[data-title$=" · robot"]')].filter(e => e.dataset.date === ${JSON.stringify(today)} && !/Taksitli/.test(e.dataset.title)).map(e => e.dataset.recId)).size`);
  const target = 2 + (dayHash('spend') % 3);
  if (done >= target) return `bugünkü harcamalar tamam (${done}/${target})`;
  const item = SPENDING[(dayHash('item') + done) % SPENDING.length];
  const title = item.title + ' · robot';
  const amount = rand(item.min, item.max);
  await openAddRecord(b);
  await b.fill('#addRecordForm input[name="title"]', title);
  await b.select('#addType', 'expense');
  if (!(await pickOption(b, '#addCategory', item.category))) await b.fill('#addRecordForm input[name="category_new_name"]', 'Robot');
  await b.fill('#addRecordForm input[name="amount"]', String(amount));
  const paid = Math.random() < 0.8;
  await b.select('#addPaymentStatus', paid ? 'completed' : 'pending').catch(() => {});
  // Card or bank account, like a person paying (changes those balances too).
  await pickOption(b, '#addRecordForm select[name="asset_id"]', [Math.random() < 0.6 ? 'robot kredi kartı' : 'robot vadesiz', 'robot vadesiz', 'robot kredi kartı']).catch(() => {});
  if (Math.random() < 0.3 && (await exists(b, '#addReceiptFile'))) await b.setFile('#addReceiptFile', sampleReceipt());
  await b.click('#addRecordForm button[type="submit"]');
  await settle(b, 3000);
  if (!(await has(b, title))) throw new Error('Harcama eklendi ama listede görünmüyor: ' + title);
  return `harcama eklendi: ${item.title} ${amount} TL${paid ? '' : ' (ödenmedi)'} · bugün ${done + 1}/${target}`;
}

// ---- Once a month: an installment purchase on the credit card ----
async function installmentPurchase(b, ctx) {
  if (dayOfMonth() < 8) return 'taksitli alışveriş ayın 8\'inden sonra';
  const title = `Taksitli alışveriş (${monthName()}) · robot`;
  await b.goto(ctx.base + 'search.php?q=' + encodeURIComponent('Taksitli alışveriş (' + monthName() + ')'));
  await settle(b, 1500);
  if (await has(b, title)) return 'bu ayın taksitli alışverişi var';
  await go(b, ctx, 'dashboard.php');
  await openAddRecord(b);
  await b.fill('#addRecordForm input[name="title"]', title);
  await b.select('#addType', 'expense');
  await pickOption(b, '#addCategory', ['elektronik', 'alışveriş', 'ev', 'giyim']);
  const amount = rand(6, 18) * 1000;
  await b.fill('#addRecordForm input[name="amount"]', String(amount));
  // The count field appears only after "Taksitli işlem" is ticked (js/record-payment-form.js).
  if (await exists(b, '#addRecordForm input[name="is_installment"]')
    && !(await b.eval(`document.querySelector('#addRecordForm input[name="is_installment"]').checked`))) {
    await b.click('#addRecordForm .record-installment-toggle');
  }
  await b.fill('#addRecordForm input[name="installment_count"]', String([3, 6, 9][dayHash('inst') % 3]));
  await b.select('#addPaymentStatus', 'pending').catch(() => {});
  await pickOption(b, '#addRecordForm select[name="asset_id"]', ['robot kredi kartı']).catch(() => {});
  await b.click('#addRecordForm button[type="submit"]');
  await settle(b, 3000);
  if (!(await has(b, 'Taksitli alışveriş'))) throw new Error('Taksitli alışveriş eklendi ama listede görünmüyor');
  return `taksitli alışveriş eklendi: ${amount.toLocaleString('tr-TR')} TL`;
}

// ---- Pay what is due: robot's pending items with a due date up to today (at most 3 per run) ----
async function payDue(b, ctx) {
  await go(b, ctx, 'pending.php');
  const marked = await b.eval(`(() => {
    const today = ${JSON.stringify(isoDay())};
    const toIso = t => { const m = String(t).match(/(\\d{2})\\.(\\d{2})\\.(\\d{4})/); return m ? m[3] + '-' + m[2] + '-' + m[1] : ''; };
    let n = 0;
    for (const tr of document.querySelectorAll('#pendingTable tbody tr')) {
      const text = tr.textContent;
      if (!/\\(robot\\)| · robot/.test(text) || /Taksitli/.test(text)) continue;
      const due = toIso((tr.cells[1] || {}).textContent || '');
      const cb = tr.querySelector('.row-checkbox');
      if (!cb || !due || due > today || n >= 3) continue;
      cb.setAttribute('data-robot-pay', String(n++));
    }
    return n;
  })()`);
  if (!marked) return 'vadesi gelmiş robot ödemesi yok';
  for (let i = 0; i < marked; i++) await b.click(`[data-robot-pay="${i}"]`);
  await b.waitFor('#bulkPayBtn');
  await b.click('#bulkPayBtn');
  await swalConfirm(b);
  await settle(b, 3000);
  await closeSwal(b);
  return `${marked} vadesi gelmiş ödeme yapıldı`;
}

// ---- Notes and goals that stay ----
const NOTES = [
  { title: 'Alışveriş listesi (robot)', text: 'Süt, ekmek, peynir, meyve. Hafta sonu büyük alışveriş.' },
  { title: 'Aylık plan (robot)', text: 'Kira 5\'inde, spor salonu 20\'sinde. Kart ekstresi 18\'inde kesiliyor.' },
  { title: 'Yatırım fikirleri (robot)', text: 'Altın ve fon dağılımını ayda bir gözden geçir.' },
];

async function keptNotes(b, ctx) {
  await go(b, ctx, 'notes.php');
  const titles = await b.eval(`[...document.querySelectorAll('.note-card')].map(c => c.dataset.layoutTitle || '')`);
  const missing = NOTES.filter(n => !titles.includes(n.title));
  if (!missing.length) return `kalıcı notlar tamam (${NOTES.length})`;
  const note = missing[0];
  await b.click('button[data-tour-new-note]');
  await b.waitFor('#noteForm #noteTitle');
  await b.fill('#noteTitle', note.title);
  await b.click('#editor');
  await b.typeText(note.text);
  await b.click('#noteForm button[type="submit"]');
  await settle(b, 3000);
  if (!(await exists(b, `.note-card[data-layout-title="${note.title}"]`))) throw new Error('Not oluşturuldu ama listede görünmüyor: ' + note.title);
  return `kalıcı not eklendi: ${note.title}`;
}

const GOALS = [
  { title: 'Tatil birikimi (robot)', amount: 60000 },
  { title: 'Acil durum fonu (robot)', amount: 120000 },
];

async function keptGoals(b, ctx) {
  await go(b, ctx, 'goals.php');
  const titles = await b.eval(`[...document.querySelectorAll('.goal-card h3')].map(h => h.textContent.trim())`);
  const missing = GOALS.filter(g => !titles.includes(g.title));
  if (!missing.length) return `kalıcı hedefler tamam (${GOALS.length})`;
  const goal = missing[0];
  await b.click('button[data-tour-new-goal]');
  await b.waitFor('#newGoalModal input[name="title"]');
  await b.fill('#newGoalModal input[name="title"]', goal.title);
  await b.fill('#newGoalModal input[name="target_amount"]', String(goal.amount));
  await b.click('#newGoalModal button[type="submit"]');
  await settle(b, 3000);
  await closeSwal(b);
  if (!(await markText(b, '.goal-card h3', goal.title, 'life-goal'))) throw new Error('Hedef oluşturuldu ama görünmüyor: ' + goal.title);
  return `kalıcı hedef eklendi: ${goal.title}`;
}

function lifeSteps() {
  return [
    { name: 'Portföy', run: portfolio },
    { name: 'Aylık otomatik işlemler', run: recurring },
    { name: 'Günlük harcama', run: dailySpending },
    { name: 'Taksitli alışveriş', run: installmentPurchase },
    { name: 'Vadesi gelenleri öde', run: payDue },
    { name: 'Kalıcı notlar', run: keptNotes },
    { name: 'Kalıcı hedefler', run: keptGoals },
  ];
}

module.exports = { lifeSteps };
