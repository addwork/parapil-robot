// Minimal, dependency-free browser driver for the Parapil robot.
// Firefox: WebDriver BiDi. Edge/Chrome: Chrome DevTools Protocol. Both use real (trusted) mouse/keyboard input,
// so the site's own monitoring (js/perf-monitor.js) measures robot clicks exactly like a person's.
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

// Windows (your PC) and Linux (GitHub Actions) locations. On Linux "edge" falls back to Chrome (same engine).
const BROWSERS = {
  firefox: ['C:/Program Files/Mozilla Firefox/firefox.exe', 'C:/Program Files (x86)/Mozilla Firefox/firefox.exe', '/usr/bin/firefox', '/snap/bin/firefox', '/usr/local/bin/firefox'],
  edge: ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', '/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'],
  chrome: ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'],
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const findExe = name => (process.env['ROBOT_' + name.toUpperCase() + '_PATH'] && fs.existsSync(process.env['ROBOT_' + name.toUpperCase() + '_PATH']) ? process.env['ROBOT_' + name.toUpperCase() + '_PATH'] : null) || (BROWSERS[name] || []).find(file => fs.existsSync(file));

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => { let body = ''; res.on('data', d => (body += d)); res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } }); }).on('error', reject);
  });
}

class Connection {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); this.listeners = []; }
  async open() {
    this.ws = new WebSocket(this.url);
    this.ws.onmessage = event => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) { const { resolve, reject } = this.pending.get(msg.id); this.pending.delete(msg.id); msg.error ? reject(new Error(msg.error.message || [msg.error, msg.message].filter(Boolean).join(': '))) : resolve(msg.result); }
      else this.listeners.forEach(fn => fn(msg));
    };
    await new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = () => reject(new Error('WebSocket bağlantısı kurulamadı: ' + this.url)); });
  }
  send(method, params = {}, timeout = 60000) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(method + ' zaman aşımı')); }, timeout);
      this.pending.set(id, { resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

class Browser {
  // A browser sometimes does not come up on a busy runner (Edge, 2026-12-17 00:30): start over with a new profile and port.
  static async launch(name, options = {}) {
    const exe = findExe(name);
    if (!exe) throw new Error(name + ' bu bilgisayarda bulunamadı');
    for (let attempt = 1; ; attempt++) {
      const started = [];
      try { return await Browser.launchOnce(name, exe, options, started); }
      catch (error) {
        for (const b of started) await b.close().catch(() => {});
        if (attempt >= 3) throw new Error(error.message + ' (' + attempt + ' deneme)');
        console.log('  ' + name + ' açılamadı, yeniden denenecek: ' + error.message);
        await sleep(5000);
      }
    }
  }

  static async launchOnce(name, exe, { width = 1440, height = 900, headless = true } = {}, started = []) {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'parapil-robot-' + name + '-'));
    const port = 9400 + Math.floor(Math.random() * 400);
    const browser = new Browser(name, profile);
    started.push(browser);
    if (name === 'firefox') {
      fs.writeFileSync(path.join(profile, 'user.js'), [
        'user_pref("remote.active-protocols",1);', 'user_pref("browser.shell.checkDefaultBrowser",false);',
        'user_pref("datareporting.policy.dataSubmissionEnabled",false);', 'user_pref("toolkit.telemetry.reportingpolicy.firstRun",false);',
        'user_pref("browser.aboutwelcome.enabled",false);', 'user_pref("signon.rememberSignons",false);',
      ].join('\n'));
      const args = ['-no-remote', '-profile', profile, '--remote-debugging-port', String(port), '--width', String(width), '--height', String(height)];
      if (headless) args.unshift('-headless');
      browser.proc = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Firefox açılmadı')), 40000);
        const watch = d => { if (/WebDriver BiDi listening/.test(String(d))) { clearTimeout(timer); resolve(); } };
        browser.proc.stdout.on('data', watch); browser.proc.stderr.on('data', watch);
      });
      browser.conn = new Connection('ws://127.0.0.1:' + port + '/session');
      await browser.conn.open();
      await browser.conn.send('session.new', { capabilities: {} });
      browser.ctx = (await browser.conn.send('browsingContext.getTree', {})).contexts[0].context;
      // "Leave page?" / alert prompts would block navigation: accept them like a user clicking OK.
      await browser.conn.send('session.subscribe', { events: ['browsingContext.userPromptOpened'] }).catch(() => {});
      browser.conn.listeners.push(msg => { if (msg.method === 'browsingContext.userPromptOpened') browser.conn.send('browsingContext.handleUserPrompt', { context: msg.params.context, accept: true }).catch(() => {}); });
    } else {
      const args = ['--remote-debugging-port=' + port, '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--enable-automation',
        ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
        '--disable-features=Translate,msEdgeWelcomePage', '--window-size=' + width + ',' + height, 'about:blank'];
      if (headless) args.unshift('--headless=new');
      browser.proc = spawn(exe, args, { stdio: 'ignore' });
      let target = null;
      for (let i = 0; i < 60 && !target; i++) { await sleep(500); try { target = (await getJson('http://127.0.0.1:' + port + '/json/list')).find(t => t.type === 'page'); } catch (e) {} }
      if (!target) throw new Error(name + ' açılmadı');
      browser.conn = new Connection(target.webSocketDebuggerUrl);
      await browser.conn.open();
      await browser.conn.send('Page.enable');
      await browser.conn.send('Runtime.enable');
      browser.conn.listeners.push(msg => { if (msg.method === 'Page.javascriptDialogOpening') browser.conn.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {}); });
      await browser.conn.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    }
    return browser;
  }

  constructor(name, profile) { this.name = name; this.profile = profile; this.isFirefox = name === 'firefox'; }

  async goto(url, timeout = 60000) {
    if (this.isFirefox) { await this.conn.send('browsingContext.navigate', { context: this.ctx, url, wait: 'complete' }, timeout); return; }
    const loaded = new Promise(resolve => { const fn = msg => { if (msg.method === 'Page.loadEventFired') { this.conn.listeners = this.conn.listeners.filter(l => l !== fn); resolve(); } }; this.conn.listeners.push(fn); });
    // Chrome shows its own error page (and fires "load") when the site cannot be reached: report it like Firefox does.
    const nav = await this.conn.send('Page.navigate', { url });
    if (nav.errorText && nav.errorText !== 'net::ERR_ABORTED') throw new Error('Sayfa açılamadı (' + nav.errorText + '): ' + url);
    await Promise.race([loaded, sleep(timeout).then(() => { throw new Error('Sayfa yüklenmedi: ' + url); })]);
  }

  // Evaluate an expression (may return a promise); returns a JSON-able value.
  async eval(expression, timeout = 60000) {
    const wrapped = `(async () => { const __v = await (${expression}); return JSON.stringify(__v === undefined ? null : __v); })()`;
    if (this.isFirefox) {
      const res = await this.conn.send('script.evaluate', { expression: wrapped, target: { context: this.ctx }, awaitPromise: true, resultOwnership: 'none' }, timeout);
      if (res.type === 'exception') throw new Error('Sayfa betiği hatası: ' + (res.exceptionDetails?.text || 'bilinmiyor'));
      return JSON.parse(res.result?.value ?? 'null');
    }
    const res = await this.conn.send('Runtime.evaluate', { expression: wrapped, awaitPromise: true, returnByValue: true }, timeout);
    if (res.exceptionDetails) throw new Error('Sayfa betiği hatası: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
    return JSON.parse(res.result?.value ?? 'null');
  }

  async url() { return this.eval('location.href'); }

  async waitFor(selector, timeout = 15000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const ok = await this.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; })()`).catch(() => false);
      if (ok) return true;
      await sleep(250);
    }
    throw new Error('Öğe bulunamadı: ' + selector);
  }

  async waitUntil(expression, timeout = 15000, label = expression) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await this.eval(expression).catch(() => false)) return true; await sleep(300); }
    throw new Error('Beklenen durum oluşmadı: ' + label);
  }

  // Scroll the element into view without animation (the site uses smooth scrolling), let the page repaint,
  // then measure. Retries until the point is inside the viewport.
  async center(selector) {
    await this.waitFor(selector);
    for (let attempt = 0; attempt < 5; attempt++) {
      const box = await this.eval(`(async () => {
        const el = document.querySelector(${JSON.stringify(selector)});
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const r = el.getBoundingClientRect();
        const x = Math.round(r.left + Math.min(r.width / 2, 40)), y = Math.round(r.top + r.height / 2);
        return { x, y, inside: x >= 0 && y >= 0 && x < innerWidth && y < innerHeight };
      })()`);
      if (box.inside) return box;
      await sleep(300);
    }
    throw new Error('Öğe ekranın görünen alanına getirilemedi: ' + selector);
  }

  async clickAt(x, y) {
    if (this.isFirefox) {
      await this.conn.send('input.performActions', { context: this.ctx, actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerMove', x, y, duration: 80 }, { type: 'pointerDown', button: 0 }, { type: 'pause', duration: 40 }, { type: 'pointerUp', button: 0 }] }] });
      return;
    }
    await this.conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await sleep(40);
    await this.conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  async click(selector) { const { x, y } = await this.center(selector); await this.clickAt(x, y); await sleep(250); }

  async typeText(text) {
    if (this.isFirefox) {
      const actions = [];
      for (const ch of String(text)) actions.push({ type: 'keyDown', value: ch }, { type: 'keyUp', value: ch });
      await this.conn.send('input.performActions', { context: this.ctx, actions: [{ type: 'key', id: 'kb', actions }] });
      return;
    }
    await this.conn.send('Input.insertText', { text: String(text) });
  }

  // Click a field, clear it, then type like a person.
  async fill(selector, text) {
    await this.click(selector);
    await this.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.focus(); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await this.typeText(text);
    await this.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  }

  // Native <select> popups cannot be driven reliably headless; set the value and fire the same events a person would.
  async select(selector, value) {
    await this.waitFor(selector);
    const ok = await this.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); const v = ${JSON.stringify(value)}; const opt = [...el.options].find(o => o.value === v) || (v === '*first' ? [...el.options].find(o => o.value) : null); if (!opt) return false; el.value = opt.value; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    if (!ok) throw new Error('Seçenek yok: ' + selector + ' = ' + value);
  }

  // Put a local file into an <input type="file"> (works on hidden inputs, like a person's file picker would).
  async setFile(selector, filePath) {
    const abs = path.resolve(filePath);
    await this.waitUntil(`!!document.querySelector(${JSON.stringify(selector)})`, 15000, 'dosya alanı ' + selector);
    if (this.isFirefox) {
      const res = await this.conn.send('script.evaluate', { expression: `document.querySelector(${JSON.stringify(selector)})`, target: { context: this.ctx }, awaitPromise: false, resultOwnership: 'root' });
      const sharedId = res.result && res.result.sharedId;
      if (!sharedId) throw new Error('Dosya alanına erişilemedi: ' + selector);
      await this.conn.send('input.setFiles', { context: this.ctx, element: { sharedId }, files: [abs] });
      return;
    }
    const doc = await this.conn.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await this.conn.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
    if (!nodeId) throw new Error('Dosya alanı bulunamadı: ' + selector);
    await this.conn.send('DOM.setFileInputFiles', { nodeId, files: [abs] });
  }

  async key(keyName) {
    if (this.isFirefox) {
      const codes = { Escape: '\uE00C', Enter: '\uE007' };
      const v = codes[keyName] || keyName;
      await this.conn.send('input.performActions', { context: this.ctx, actions: [{ type: 'key', id: 'kb', actions: [{ type: 'keyDown', value: v }, { type: 'keyUp', value: v }] }] });
      return;
    }
    const map = { Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 } };
    const k = map[keyName] || { key: keyName };
    await this.conn.send('Input.dispatchKeyEvent', { type: 'keyDown', ...k });
    await this.conn.send('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
  }

  async screenshot(file) {
    try {
      const data = this.isFirefox
        ? (await this.conn.send('browsingContext.captureScreenshot', { context: this.ctx })).data
        : (await this.conn.send('Page.captureScreenshot', { format: 'png' })).data;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      return file;
    } catch (e) { return null; }
  }

  async close() {
    this.conn?.close();
    try { this.proc?.kill(); } catch (e) {}
    await sleep(1500);
    try { fs.rmSync(this.profile, { recursive: true, force: true }); } catch (e) {}
  }
}

module.exports = { Browser, sleep };
