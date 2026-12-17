#!/usr/bin/env node
// Parapil robot user. Usage:  node robot/run.js            (all browsers in config)
//                             node robot/run.js firefox    (one browser)
//                             node robot/run.js --goster   (visible window, for watching)
//                             node robot/run.js --mod=izleme --bitis=13:00   (live market watch until 13:00 Istanbul)
//   Modes: rutin (default), kapali (closed-market checks), izleme (long trading-hours session)
// Credentials: robot/config.json on a PC, or environment variables on GitHub Actions
// (ROBOT_EMAIL, ROBOT_PASSWORD, optional ROBOT_BASE_URL, ROBOT_BROWSERS="firefox,edge").
'use strict';
const fs = require('fs');
const path = require('path');
const { Browser, sleep } = require('./driver');
const { plan } = require('./scenarios');

const ROOT = __dirname;
const configFile = path.join(ROOT, 'config.json');
const fileConfig = fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : {};
const config = {
  baseUrl: process.env.ROBOT_BASE_URL || fileConfig.baseUrl || 'https://www.parapil.com',
  email: process.env.ROBOT_EMAIL || fileConfig.email,
  password: process.env.ROBOT_PASSWORD || fileConfig.password,
  browsers: process.env.ROBOT_BROWSERS ? process.env.ROBOT_BROWSERS.split(',').map(s => s.trim()).filter(Boolean) : fileConfig.browsers,
};
if (!config.email || !config.password) {
  console.error('Test hesabı bilgisi yok. Bilgisayarda: robot/config.json (config.example.json dosyasından kopyalayın). GitHub\'da: ROBOT_EMAIL ve ROBOT_PASSWORD gizli ayarları.');
  process.exit(2);
}
const base = String(config.baseUrl).replace(/\/?$/, '/');
const args = process.argv.slice(2);
const headless = !args.includes('--goster');
const named = args.filter(a => !a.startsWith('--'));
const opt = name => (args.find(a => a.startsWith('--' + name + '=')) || '').split('=')[1] || '';
const mode = ['rutin', 'kapali', 'izleme'].includes(opt('mod')) ? opt('mod') : 'rutin';
const modeLabel = { rutin: 'Rutin', kapali: 'Kapalı piyasa', izleme: 'Canlı izleme' }[mode];
const untilMinutes = /^\d{1,2}:\d{2}$/.test(opt('bitis')) ? Number(opt('bitis').split(':')[0]) * 60 + Number(opt('bitis').split(':')[1]) : null;
const browsers = named.length ? named : (config.browsers || ['firefox', 'edge']);
const where = process.env.GITHUB_ACTIONS ? 'GitHub' : 'Bilgisayar';

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const reportDir = path.join(ROOT, 'raporlar', stamp);

// Send events to the site's monitoring (admin → Hız ve hata izleme, Kaynak: Robot). Uses the robot's session.
async function sendToSite(b, events) {
  const payload = JSON.stringify({ events: events.map(e => ({ d: 0, p: 'robot', v: 'robot', ...e, r: 1 })) });
  await b.eval(`fetch('${base}api_perf_report.php', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: ${JSON.stringify(payload)} }).then(r => r.status).catch(() => 0)`).catch(() => {});
}

async function runBrowser(name) {
  const result = { browser: name, steps: [], ok: true, started: Date.now() };
  let b;
  try { b = await Browser.launch(name, { headless }); }
  catch (error) { result.ok = false; result.steps.push({ step: 'Tarayıcıyı aç', ok: false, error: error.message }); return result; }
  const ctx = { base, config, untilMinutes, report: events => sendToSite(b, events) };
  let loggedIn = false;
  for (const step of plan(mode)) {
    const started = Date.now();
    try {
      const note = await step.run(b, ctx);
      if (step.critical) loggedIn = true;
      result.steps.push({ step: step.name, ok: true, ms: Date.now() - started, note });
      console.log(`[${name}] ✓ ${step.name} (${Date.now() - started} ms) ${note || ''}`);
    } catch (error) {
      result.ok = false;
      const shot = await b.screenshot(path.join(reportDir, `${name}-${step.name.replace(/[^a-z0-9]+/gi, '_')}.png`));
      result.steps.push({ step: step.name, ok: false, ms: Date.now() - started, error: error.message, screenshot: shot && path.relative(ROOT, shot) });
      console.log(`[${name}] ✗ ${step.name}: ${error.message}`);
      if (loggedIn) await sendToSite(b, [{ k: 'error', l: `Robot: ${step.name} başarısız (${name})`, x: error.message }]);
      if (step.critical) break;
      await b.key('Escape').catch(() => {});
    }
  }
  // Run summary → admin "Robot çalışmaları". Sent from a site page so the robot's session is used.
  result.ms = Date.now() - result.started;
  if (loggedIn) {
    const passed = result.steps.filter(s => s.ok).length;
    const failedSteps = result.steps.filter(s => !s.ok).map(s => `${s.step}: ${s.error}`);
    await b.goto(base + 'dashboard.php').catch(() => {});
    await sendToSite(b, [{
      k: 'run', d: result.ms,
      l: `${result.ok ? '✓' : '✗'} ${modeLabel} · ${passed}/${result.steps.length} adım · ${name} · ${where}`,
      x: failedSteps.length ? failedSteps.join(' | ') : result.steps.map(s => mode === 'izleme' && s.note ? `${s.step}: ${s.note}` : `${s.step} ${Math.round((s.ms || 0) / 100) / 10} sn`).join(' · '),
    }]);
  }
  // Leave the site so pending monitoring data is flushed (pagehide → sendBeacon).
  await b.goto('about:blank').catch(() => {});
  await sleep(1500);
  await b.close();
  return result;
}

(async () => {
  console.log(`Parapil robotu · ${modeLabel} · ${base} · ${browsers.join(', ')} · ${headless ? 'görünmez' : 'görünür'} pencere · ${where}`);
  const results = [];
  for (const name of browsers) results.push(await runBrowser(name));
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(path.join(reportDir, 'sonuc.json'), JSON.stringify({ at: new Date().toISOString(), base, where, results }, null, 2));
  // Keep only the newest local reports.
  const dirs = fs.readdirSync(path.join(ROOT, 'raporlar')).sort();
  for (const dir of dirs.slice(0, Math.max(0, dirs.length - 300))) fs.rmSync(path.join(ROOT, 'raporlar', dir), { recursive: true, force: true });
  const failed = results.flatMap(r => r.steps.filter(s => !s.ok).map(s => `${r.browser}: ${s.step} — ${s.error}`));
  console.log(failed.length ? `\n${failed.length} sorun:\n` + failed.join('\n') : '\nTüm adımlar başarılı.');
  // Shown on the run page (and in the public API) without opening the log.
  if (process.env.GITHUB_ACTIONS) failed.forEach(f => console.log('::error title=Robot::' + f.replace(/\s+/g, ' ').slice(0, 600)));
  process.exit(failed.length ? 1 : 0);
})();
