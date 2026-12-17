// Opens the login page in the robot's browsers without signing in; results become public run annotations.
'use strict';
const { Browser, sleep } = require('./driver');
const base = String(process.env.ROBOT_BASE_URL || 'https://www.parapil.com').replace(/\/?$/, '/');
const say = (title, text) => console.log(`::notice title=${title}::${String(text).replace(/\s+/g, ' ').slice(0, 900)}`);
(async () => {
  for (const name of ['firefox', 'edge']) {
    let b;
    try { b = await Browser.launch(name, { headless: true }); } catch (e) { say(name, 'tarayıcı açılamadı: ' + e.message); continue; }
    for (let i = 1; i <= 2; i++) {
      const t = Date.now();
      try {
        await b.goto(base + 'auth.php');
        say(`${name} ${i}`, `${Date.now() - t} ms · ` + await b.eval(`[location.href.split('?')[0], document.title, 'form ' + !!document.querySelector('#login-identifier'), (performance.getEntriesByType('navigation')[0] || {}).nextHopProtocol, (document.body ? document.body.innerText : '').trim().slice(0, 150)].join(' · ')`));
      } catch (e) { say(`${name} ${i}`, `${Date.now() - t} ms · HATA ${e.message}`); }
      await sleep(3000);
    }
    await b.close();
  }
  process.exit(0);
})();
