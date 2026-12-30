// Whole-site feature tour: the robot uses every feature like a person and cleans up what it creates
// (notes, categories, goals, recurring transactions). The daily record stays — it is the robot's daily activity.
// Data that should stay and grow like a real member's (portfolio, monthly items, spending) lives in life.js.
// Deliberately avoided: AI receipt scanning (paid API; opt-in via ROBOT_FIS_TARA=1), note reminders (send
// Telegram/WhatsApp), settings changes, exports/prints, Parapil billing.
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { sleep } = require('./driver');

const isoDay = (offsetDays = 0) => new Date(Date.now() + offsetDays * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Istanbul' });
const hhmm = () => new Date().toLocaleTimeString('tr-TR', { timeZone: 'Europe/Istanbul', hour: '2-digit', minute: '2-digit' });
const rand = (min, max) => Math.round(min + Math.random() * (max - min));
const stamp = () => isoDay() + ' ' + hhmm();
const has = (b, text) => b.eval(`document.body.innerText.includes(${JSON.stringify(text)})`);
const exists = (b, sel) => b.eval(`!!document.querySelector(${JSON.stringify(sel)})`);

async function go(b, ctx, page) {
  await b.goto(ctx.base + page);
  if (/auth\.php/.test(await b.url())) throw new Error('Oturum düştü, giriş sayfasına yönlendirildi');
  await sleep(2000);
}
// Wait for a form POST + reload to finish.
async function settle(b, ms = 2500) {
  await sleep(ms);
  await b.waitUntil(`document.readyState === 'complete'`, 30000, 'sayfanın yenilenmesi');
  await sleep(800);
}
async function swalConfirm(b) { await b.waitFor('.swal2-confirm', 10000); await b.click('.swal2-confirm'); }
// Delete buttons are pressed on the element itself, never by position: on 2026-12-30 the notes list moved under the
// mouse, the notes test opened the trader's journal instead of its own note, renamed it and deleted it.
async function press(b, sel) {
  const ok = await b.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
  if (!ok) throw new Error('Düğme bulunamadı: ' + sel);
  await sleep(250);
}
// Open a note and make sure it is the right one before anything is read, written or deleted. Returns its id.
async function openNote(b, title) {
  const sel = `.note-card[data-layout-title="${title}"]`;
  for (let i = 0; i < 4; i++) {
    // The last tries press the card itself instead of its place on the screen.
    if (i < 2) await b.click(sel); else await press(b, sel);
    await b.waitFor('#noteForm #noteTitle');
    const open = await b.eval(`(() => ({ title: document.getElementById('noteTitle').value, id: document.getElementById('noteId').value }))()`);
    if (open && open.title === title && open.id) return String(open.id);
    await b.eval(`(() => { if (typeof closeNoteModal === 'function') closeNoteModal(); return true; })()`);
    await sleep(1200);
  }
  throw new Error('Not açılamadı, başka bir not açılıyor: ' + title);
}
async function closeSwal(b) { if (await exists(b, '.swal2-confirm')) await b.click('.swal2-confirm').catch(() => {}); }
const markText = async (b, sel, text, mark) => b.eval(`(() => { const all = [...document.querySelectorAll(${JSON.stringify(sel)})].filter(e => e.textContent.includes(${JSON.stringify(text)})); const el = all.find(e => e.getBoundingClientRect().width > 0) || all[0]; document.querySelectorAll('[data-robot-target="${mark}"]').forEach(e => e.removeAttribute('data-robot-target')); if (el) el.setAttribute('data-robot-target', ${JSON.stringify(mark)}); return !!el; })()`);

// A small PNG "receipt" (solid image) for attachment uploads; generated once, no binary in the repository.
function sampleReceipt() {
  const file = path.join(__dirname, 'fis-ornek.png');
  if (fs.existsSync(file)) return file;
  const w = 120, h = 200, raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; const line = y % 12 < 2 && x > 10 && x < 110; raw[o] = raw[o + 1] = raw[o + 2] = line ? 60 : 245; } }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = buf => { let c = 0xffffffff; for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  fs.writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
  return file;
}

// ---- Records: add (pending, with receipt attachment) → edit → pay from Bekleyenler ----

const recordTitle = () => 'Robot günlük kayıt ' + isoDay();

async function addDailyRecord(b, ctx) {
  await go(b, ctx, 'dashboard.php');
  const title = recordTitle();
  if (await has(b, title)) return 'bugünkü kayıt zaten var, atlandı';
  await b.click('button[onclick*="addModal"][onclick*="flex"]');
  await b.waitFor('#addRecordForm input[name="title"]');
  await b.fill('#addRecordForm input[name="title"]', title);
  await b.select('#addType', 'expense');
  const hasCategory = await b.eval(`[...document.querySelectorAll('#addCategory option')].some(o => o.value)`);
  await b.eval(`(() => { const d = document.getElementById('addRecordExtras'); if (d) d.open = true; return true; })()`);
  if (hasCategory) await b.select('#addCategory', '*first');
  else await b.fill('#addRecordForm input[name="category_new_name"]', 'Robot');
  const amount = rand(25, 450);
  await b.fill('#addRecordForm input[name="amount"]', String(amount));
  await b.select('#addPaymentStatus', 'pending').catch(() => {});
  let attached = false;
  if (await exists(b, '#addReceiptFile')) { await b.setFile('#addReceiptFile', sampleReceipt()); attached = true; }
  await b.click('#addRecordForm button[type="submit"]');
  await settle(b, 3000);
  if (!(await has(b, title))) throw new Error('Kayıt eklendi ama listede görünmüyor: ' + title);
  return `kayıt eklendi (${amount} TL, ödenmedi${attached ? ', fiş iliştirildi' : ''})`;
}

async function editDailyRecord(b, ctx) {
  await go(b, ctx, 'dashboard.php');
  const title = recordTitle();
  const sel = `#dashboardTable .edit-btn[data-title="${title}"]`;
  if (!(await exists(b, sel))) return 'düzenlenecek bugünkü kayıt yok, atlandı';
  await b.click(sel);
  await b.waitFor('#editForm #editTitle');
  const note = 'Robot düzenleme ' + hhmm();
  await b.eval(`(() => { const d = document.getElementById('editRecordExtras'); if (d) d.open = true; return true; })()`);
  await b.fill('#editNote', note);
  await b.click('#editForm button[type="submit"].record-submit-btn');
  await settle(b, 3000);
  const saved = await b.eval(`(document.querySelector(${JSON.stringify(sel)}) || {}).dataset?.note || ''`);
  if (!saved.includes('Robot düzenleme')) throw new Error('Kayıt düzenlendi ama not kaydedilmemiş görünüyor');
  return 'kayıt notu güncellendi';
}

async function payPendingRecord(b, ctx) {
  await go(b, ctx, 'pending.php');
  const title = recordTitle();
  const found = await b.eval(`(() => { const row = [...document.querySelectorAll('#pendingTable tbody tr')].find(tr => tr.textContent.includes(${JSON.stringify(title)})); if (!row) return false; const cb = row.querySelector('.row-checkbox'); if (!cb) return false; cb.setAttribute('data-robot-target', 'pay'); return true; })()`);
  if (!found) return 'bekleyen robot kaydı yok (ödenmiş), atlandı';
  await b.click('[data-robot-target="pay"]');
  await b.waitFor('#bulkPayBtn');
  await b.click('#bulkPayBtn');
  await swalConfirm(b);
  await settle(b, 3000);
  const still = await b.eval(`[...document.querySelectorAll('#pendingTable tbody tr')].some(tr => tr.textContent.includes(${JSON.stringify(title)}))`);
  if (still) throw new Error('"Ödeme Yap" sonrası kayıt hâlâ bekleyenlerde');
  return 'bekleyen kayıt ödendi';
}

// ---- Notes: create → edit → delete ----
async function notesCycle(b, ctx) {
  await go(b, ctx, 'notes.php');
  // Leftovers from an interrupted earlier run.
  const leftovers = await b.eval(`[...new Set([...document.querySelectorAll('.note-card[data-layout-title^="Robot not"]')].map(c => c.dataset.layoutTitle))]`);
  for (const old of leftovers) {
    const sel = `.note-card[data-layout-title="${old}"] button[data-note-action="delete"]`;
    if (!(await exists(b, sel))) continue;
    await press(b, sel); await swalConfirm(b); await settle(b, 2500);
  }
  const title = 'Robot not ' + stamp();
  await b.click('button[data-tour-new-note]');
  await b.waitFor('#noteForm #noteTitle');
  await b.fill('#noteTitle', title);
  await b.click('#editor');
  await b.typeText('Robot tarafından oluşturulan deneme notu. Hatırlatma yok.');
  await b.click('#noteForm button[type="submit"]');
  await settle(b, 3000);
  const card = `.note-card[data-layout-title="${title}"]`;
  if (!(await exists(b, card))) throw new Error('Not oluşturuldu ama listede görünmüyor');
  const id = await openNote(b, title);
  const edited = title + ' (düzenlendi)';
  await b.fill('#noteTitle', edited);
  if (String(await b.eval(`document.getElementById('noteId').value`)) !== id) throw new Error('Düzenleme sırasında başka bir not açıldı, kaydedilmedi');
  await b.click('#noteForm button[type="submit"]');
  await settle(b, 3000);
  // The site may confirm with a "Not güncellendi" dialog and refresh the list only after it is closed.
  if (await exists(b, '.swal2-confirm')) { await closeSwal(b); await settle(b, 2000); }
  const editedCard = `.note-card[data-layout-title="${edited}"]`;
  if (!(await exists(b, editedCard))) throw new Error('Not düzenlendi ama yeni başlık görünmüyor');
  await press(b, editedCard + ' button[data-note-action="delete"]');
  await swalConfirm(b);
  await settle(b, 2500);
  if (await exists(b, editedCard)) throw new Error('Not silindi ama hâlâ listede');
  return 'not oluşturuldu, düzenlendi, silindi';
}

// ---- Categories: create → rename → delete ----
// Waits for the saved change itself, not a fixed time: on a slow machine the page is still the old one after 2.5 s (Edge, 2026-12-30).
async function shows(b, test, ms = 25000) {
  let message = '';
  for (const end = Date.now() + ms; ;) {
    if (await b.eval(`document.readyState === 'complete' && !!document.querySelector('#catTable') && (${test})`).catch(() => false)) return '';
    message = await b.eval(`(document.querySelector('.swal2-popup') || {}).innerText || ''`).catch(() => '') || message;
    if (Date.now() > end) return ' (25 sn beklendi' + (message ? '; sitenin mesajı: ' + message.replace(/\s+/g, ' ').slice(0, 120) : '') + ')';
    await sleep(500);
  }
}
async function deleteCategory(b, row) {
  await b.eval(`(() => { const row = ${row}; const del = row.querySelector('.btn-del'); if (del) del.setAttribute('data-robot-target', 'cat-del'); return !!del; })()`);
  await press(b, '[data-robot-target="cat-del"]');
  await swalConfirm(b);
  await settle(b, 1000);
  const late = await shows(b, `!${row}`);
  if (late) throw new Error('Kategori silinemedi' + late);
  await closeSwal(b);
}
async function categoriesCycle(b, ctx) {
  await go(b, ctx, 'categories.php');
  const rowSel = name => `(() => { const row = [...document.querySelectorAll('#catTable tbody tr[data-category-id]')].find(tr => (tr.querySelector('td') || {}).textContent?.includes(${JSON.stringify(name)})); return row; })()`;
  // Leftover of an interrupted earlier run.
  for (let n = 0; n < 3 && await b.eval(`!!${rowSel('Robot kat ')}`); n++) await deleteCategory(b, rowSel('Robot kat '));
  const name = 'Robot kat ' + hhmm().replace(':', '');
  await b.fill('#addCatName', name);
  await b.select('#addCatType', 'expense').catch(() => {});
  await b.eval(`(() => { const btn = document.querySelector('#addCatName').form.querySelector('button[type="submit"]'); btn.setAttribute('data-robot-target', 'cat-add'); return true; })()`);
  await b.click('[data-robot-target="cat-add"]');
  await settle(b, 1000);
  let late = await shows(b, `!!${rowSel(name)}`);
  if (late) throw new Error('Kategori eklendi ama tabloda görünmüyor' + late);
  await closeSwal(b);
  await b.eval(`(() => { const row = ${rowSel(name)}; row.querySelector('.btn-edit').setAttribute('data-robot-target', 'cat-edit'); return true; })()`);
  await b.click('[data-robot-target="cat-edit"]');
  await b.waitFor('#editCatName');
  const renamed = name + ' D';
  await b.fill('#editCatName', renamed);
  await b.click('#editModal button[type="submit"]');
  await settle(b, 1000);
  late = await shows(b, `!!${rowSel(renamed)}`);
  if (late) throw new Error('Kategori yeniden adlandırılamadı' + late);
  await closeSwal(b);
  await deleteCategory(b, rowSel(renamed));
  return 'kategori eklendi, yeniden adlandırıldı, silindi';
}

// ---- Monthly budget: set a new amount ----
async function monthlyBudget(b, ctx) {
  await go(b, ctx, 'goals.php');
  if (!(await exists(b, '#monthlyBudgetAmount'))) return 'aylık bütçe kartı yok, atlandı';
  // The amount is shown as text; clicking it switches the inline form into edit mode.
  if (await exists(b, '#monthlyBudgetForm button.inline-plan-value')) { await b.click('#monthlyBudgetForm button.inline-plan-value'); await sleep(400); }
  const amount = rand(15, 30) * 1000;
  await b.fill('#monthlyBudgetAmount', String(amount));
  await b.click('#monthlyBudgetForm > div button[type="submit"], #monthlyBudgetForm button[type="submit"]:not(.inline-plan-value)');
  await settle(b, 2500);
  const value = await b.eval(`(document.getElementById('monthlyBudgetAmount') || {}).value || ''`);
  if (Math.round(Number(String(value).replace(/\./g, '').replace(',', '.'))) !== amount) throw new Error('Bütçe kaydedildi ama alan ' + value + ' gösteriyor (beklenen ' + amount + ')');
  return 'aylık bütçe ' + amount.toLocaleString('tr-TR') + ' TL yapıldı';
}

// ---- Goals: create → deactivate → delete ----
// Deactivate (if active) and delete one goal card by its title; returns true when it is gone.
async function deleteGoal(b, title) {
  if (!(await markText(b, '.goal-card h3', title, 'goal-title'))) return true;
  const active = await b.eval(`(() => { const card = document.querySelector('[data-robot-target="goal-title"]').closest('.goal-card'); const t = card.querySelector('input[aria-label="Hedefi etkinleştir"]'); if (!t) throw new Error('Hedef kartında açma/kapama düğmesi bulunamadı (etiket değişmiş olabilir)'); (t.closest('label') || t.nextElementSibling || t).setAttribute('data-robot-target', 'goal-toggle'); return t.checked; })()`);
  if (active) { await b.click('[data-robot-target="goal-toggle"]'); await settle(b, 2500); await closeSwal(b); }
  if (!(await markText(b, '.goal-card h3', title, 'goal-title'))) throw new Error('Hedef pasife alındıktan sonra bulunamadı');
  const del = await b.eval(`(() => { const btn = document.querySelector('[data-robot-target="goal-title"]').closest('.goal-card').querySelector('.goal-delete-button'); if (btn) btn.setAttribute('data-robot-target', 'goal-del'); return !!btn; })()`);
  if (!del) throw new Error('Pasif hedefte silme düğmesi çıkmadı');
  await press(b, '[data-robot-target="goal-del"]');
  await settle(b, 2500);
  await closeSwal(b);
  return !(await has(b, title));
}

async function goalsCycle(b, ctx) {
  await go(b, ctx, 'goals.php');
  // Leftovers from an interrupted earlier run.
  const leftovers = await b.eval(`[...new Set([...document.querySelectorAll('.goal-card h3')].map(h => h.textContent.trim()).filter(t => t.startsWith('Robot hedef')))]`);
  for (const old of leftovers) await deleteGoal(b, old);
  const title = 'Robot hedef ' + stamp();
  await b.click('button[data-tour-new-goal]');
  await b.waitFor('#newGoalModal input[name="title"]');
  await b.fill('#newGoalModal input[name="title"]', title);
  await b.fill('#newGoalModal input[name="target_amount"]', String(rand(5, 50) * 1000));
  await b.click('#newGoalModal button[type="submit"]');
  await settle(b, 3000);
  await closeSwal(b);
  if (!(await markText(b, '.goal-card h3', title, 'goal-title'))) throw new Error('Hedef oluşturuldu ama görünmüyor');
  if (!(await deleteGoal(b, title))) throw new Error('Hedef silinemedi');
  return 'hedef oluşturuldu, pasife alındı, silindi' + (leftovers.length ? ` (${leftovers.length} eski robot hedefi temizlendi)` : '');
}

// ---- Recurring transactions (user's own tracker, not Parapil billing): add → delete ----
async function deleteSubscription(b, title) {
  if (!(await markText(b, '.subscription-row-title', title, 'sub-title'))) return true;
  const ok = await b.eval(`(() => { const row = document.querySelector('[data-robot-target="sub-title"]').closest('[data-subscription-id]'); const trig = row && row.querySelector('.subscription-action-trigger'); if (!trig) return false; trig.setAttribute('data-robot-target', 'sub-menu'); return true; })()`);
  if (!ok) throw new Error('Otomatik işlem satırında işlem menüsü bulunamadı');
  await b.click('[data-robot-target="sub-menu"]');
  await sleep(500);
  const found = await b.eval(`(() => { const row = document.querySelector('[data-robot-target="sub-title"]').closest('[data-subscription-id]'); const del = row.querySelector('button[data-sub-action="delete"]'); if (del) del.setAttribute('data-robot-target', 'sub-del'); return !!del; })()`);
  if (!found) throw new Error('İşlem menüsünde "Sil" bulunamadı');
  await press(b, '[data-robot-target="sub-del"]');
  await swalConfirm(b);
  await settle(b, 3000);
  await closeSwal(b);
  return !(await has(b, title));
}

async function subscriptionsCycle(b, ctx) {
  await go(b, ctx, 'subscriptions.php');
  const leftovers = await b.eval(`[...new Set([...document.querySelectorAll('.subscription-row-title')].map(e => e.textContent.trim()).filter(t => t.startsWith('Robot otomatik')))]`);
  for (const old of leftovers) await deleteSubscription(b, old);
  const title = 'Robot otomatik ' + hhmm().replace(':', '');
  await b.click('button[data-tour-new-subscription]');
  await b.waitFor('#subModal #title');
  await b.fill('#subModal #title', title);
  if (await exists(b, '#subModal #category_id')) await b.select('#subModal #category_id', '*first').catch(() => {});
  await b.fill('#subModal #amount', String(rand(50, 300)));
  // A day far from today so the cron job never turns it into a real installment before it is deleted.
  const day = ((new Date().getDate() + 14) % 28) + 1;
  await b.select('#subModal #day_of_month', String(day)).catch(() => {});
  await b.select('#subModal #type', 'expense').catch(() => {});
  await b.click('#saveBtn');
  await settle(b, 3000);
  await closeSwal(b);
  if (!(await markText(b, '.subscription-row-title', title, 'sub-title'))) throw new Error('Otomatik işlem eklendi ama listede görünmüyor');
  if (!(await deleteSubscription(b, title))) throw new Error('Otomatik işlem silinemedi');
  return 'otomatik işlem eklendi ve silindi' + (leftovers.length ? ` (${leftovers.length} eski kayıt temizlendi)` : '');
}

// ---- Reports: filters and compare dialog ----
async function reportsTour(b, ctx) {
  await go(b, ctx, 'reports.php');
  const months = await b.eval(`[...document.querySelectorAll('#reportFilterForm select[name="month"] option')].map(o => o.value).filter(Boolean)`);
  if (months && months.length) { await b.select('#reportFilterForm select[name="month"]', months[Math.floor(Math.random() * months.length)]); await settle(b, 2500); }
  await b.select('#reportFilterForm select[name="month"]', '').catch(() => {}); await settle(b, 2500);
  if (await exists(b, '.btn-compare')) { await b.click('.btn-compare'); await sleep(800); if (await exists(b, '.btn-compare-clear')) await b.click('.btn-compare-clear').catch(() => {}); else await b.key('Escape'); }
  return 'raporlar: ay filtresi ve karşılaştırma denendi';
}

// ---- Calendar: filters, navigation, a day ----
async function calendarTour(b, ctx) {
  await go(b, ctx, 'calendar.php');
  for (const f of ['records', 'notes', 'holidays', 'all']) if (await exists(b, `.calendar-filter-btn[data-filter="${f}"]`)) { await b.click(`.calendar-filter-btn[data-filter="${f}"]`); await sleep(400); }
  if (await exists(b, '.calendar-nav-btn[data-nav="next"]')) { await b.click('.calendar-nav-btn[data-nav="next"]'); await sleep(700); await b.click('.calendar-nav-btn[data-nav="prev"]'); await sleep(700); }
  if (await exists(b, '#calendarTodayBtn')) { await b.click('#calendarTodayBtn'); await sleep(500); }
  const day = `.calendar-day[data-date="${isoDay()}"]`;
  if (await exists(b, day)) { await b.click(day); await sleep(800); if (await exists(b, '#calendarModalClose')) await b.click('#calendarModalClose').catch(() => {}); }
  return 'takvim: filtreler, ay geçişi ve bugün denendi';
}

// ---- Search ----
async function searchTour(b, ctx) {
  await go(b, ctx, 'dashboard.php');
  const visible = await b.eval(`(() => { const el = document.getElementById('globalSearchInput'); return !!el && el.getBoundingClientRect().width > 0; })()`);
  // A specific term: results are ordered by due date, so a plain "Robot" search fills the first page with the
  // robot's future installments (installment purchase, monthly items) and pushes today's record off it.
  const term = 'Robot günlük kayıt';
  if (visible) { await b.fill('#globalSearchInput', term); await b.key('Enter'); }
  else { await b.goto(ctx.base + 'search.php?q=' + encodeURIComponent(term)); }
  await settle(b, 2000);
  if (!/search\.php/.test(await b.url())) throw new Error('Arama sonuç sayfasına gitmedi');
  if (!(await has(b, 'Robot günlük kayıt'))) throw new Error('"' + term + '" araması robotun kayıtlarını bulamadı');
  return 'arama robot kayıtlarını buldu';
}

// ---- Optional: AI receipt scan (paid API). Off unless ROBOT_FIS_TARA=1. ----
async function receiptScan(b, ctx) {
  if (process.env.ROBOT_FIS_TARA !== '1') return 'yapay zekâ fiş tarama kapalı (ücretli; ROBOT_FIS_TARA=1 ile açılır)';
  await go(b, ctx, 'dashboard.php');
  await b.click('button.scan-btn');
  await b.setFile('#receiptFile', sampleReceipt());
  await b.waitUntil(`!!document.querySelector('#stepReview') && getComputedStyle(document.querySelector('#stepReview')).display !== 'none' || !!document.querySelector('.swal2-popup')`, 90000, 'fiş tarama sonucu');
  const ok = await b.eval(`!!document.querySelector('#stepReview') && getComputedStyle(document.querySelector('#stepReview')).display !== 'none'`);
  await b.eval(`(() => { if (typeof resetReceiptModal === 'function') resetReceiptModal(); return true; })()`);
  await closeSwal(b);
  if (!ok) throw new Error('Fiş tarama sonuç vermedi (hata penceresi çıktı)');
  return 'fiş tarandı, inceleme ekranı açıldı (kaydedilmedi)';
}

function featureSteps() {
  return [
    { name: 'Günlük kayıt ekle', run: addDailyRecord },
    { name: 'Kaydı düzenle', run: editDailyRecord },
    { name: 'Bekleyen ödemeyi öde', run: payPendingRecord },
    { name: 'Notlar', run: notesCycle },
    { name: 'Kategoriler', run: categoriesCycle },
    { name: 'Aylık bütçe', run: monthlyBudget },
    { name: 'Hedefler', run: goalsCycle },
    { name: 'Otomatik işlemler', run: subscriptionsCycle },
    { name: 'Raporlar', run: reportsTour },
    { name: 'Takvim', run: calendarTour },
    { name: 'Arama', run: searchTour },
    { name: 'Fiş tarama (yapay zekâ)', run: receiptScan },
  ];
}

const helpers = { isoDay, rand, has, exists, go, settle, swalConfirm, closeSwal, press, openNote, markText, sampleReceipt };

module.exports = { featureSteps, addDailyRecord, helpers };
