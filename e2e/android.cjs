// Runs the plugin in the real Obsidian app on a connected Android device or emulator.
// Needs adb, Ollama with nomic-embed-text on this machine, PLUGIN (plugin files) and APK (the Obsidian app).
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { _android } = require('playwright-core');
const fake = require('./fake-provider.cjs');
const U = require('./lib.cjs');

const PKG = 'md.obsidian';
const DOCS = '/storage/emulated/0/Documents';
const Q = 'How should I care for young vegetables?';
const FAKE_PORT = 11540;
const adb = (...args) => execFileSync('adb', args, { encoding: 'utf8', maxBuffer: 1 << 26 });
const shot = (name) =>
  fs.writeFileSync(
    path.join(U.S, 'shots', `android-${name}.png`),
    execFileSync('adb', ['exec-out', 'screencap', '-p'], { maxBuffer: 1 << 26 }),
  );

let device;
let page;
const errors = [];

/** Copies a vault with the plugin to the phone's Documents folder. */
const pushVault = (name, files) => {
  const v = U.makeVault(name, files, U.PLUGIN);
  fs.writeFileSync(path.join(v.vault, '.obsidian/community-plugins.json'), '["vane-search"]');
  adb('shell', 'rm', '-rf', `${DOCS}/${name}`);
  adb('shell', 'mkdir', '-p', DOCS);
  adb('push', v.vault, `${DOCS}/${name}`);
};
const start = async () => {
  adb('shell', 'monkey', '-p', PKG, '-c', 'android.intent.category.LAUNCHER', '1');
  const view = await device.webView({ pkg: PKG }, { timeout: 60000 });
  page = await view.page();
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
};
const openVault = async (name) => {
  await page.evaluate((p) => {
    localStorage.setItem('mobile-external-vaults', JSON.stringify([p]));
    localStorage.setItem('mobile-selected-vault', p);
    setTimeout(() => location.reload(), 50);
  }, `${DOCS}/${name}`);
  await U.sleep(2500);
  await page.waitForSelector('.workspace', { timeout: 60000 });
};
// Phones have no status bar, so read the text the plugin would put there.
const status = () =>
  page.evaluate(() => window.app?.plugins?.plugins?.['vane-search']?.statusEl?.textContent ?? null).catch(() => null);
const trust = async () => {
  const b = page.locator('.modal button', { hasText: /Trust author/i });
  await b.waitFor({ timeout: 20000 });
  await click(b);
  // Obsidian lists a plugin before its startup code has finished, so wait for the plugin's own status.
  const w = await U.until(status, 30000);
  console.log('      plugin started after', w?.s);
};
const waitStatus = async (re, ms = 60000) => {
  const w = await U.until(async () => {
    const s = await status();
    return s && re.test(s) ? s : null;
  }, ms);
  return w?.r ?? `stuck at "${await status()}"`;
};
const command = (id) => page.evaluate((id) => void app.commands.executeCommandById('vane-search:' + id), id);
const closeAll = async () => {
  await page.evaluate(() => app.setting.close());
  for (let i = 0; i < 4 && (await page.locator('.modal-container, .prompt').count()); i++) {
    await page.keyboard.press('Escape');
    await U.sleep(300);
  }
};
// Playwright gets click positions wrong in this WebView, so settings are clicked in the page...
const click = (locator) => locator.first().evaluate((el) => el.click());
// ...and the places where a finger matters get a real touch from Android.
const touch = async (locator) => {
  const at = await locator.first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      x: (r.x + r.width / 2) * devicePixelRatio,
      y: (r.y + Math.min(r.height / 2, 60)) * devicePixelRatio,
      h: innerHeight * devicePixelRatio,
    };
  });
  const [, height] = adb('shell', 'wm', 'size').match(/x(\d+)/);
  console.log('      touch', JSON.stringify(at), 'screen height', height);
  adb('shell', 'input', 'tap', String(Math.round(at.x)), String(Math.round(at.y)));
};
const row = (name) =>
  page
    .locator('.setting-item')
    .filter({ has: page.locator('.setting-item-name', { hasText: new RegExp('^' + name) }) })
    .first();
const settings = async () => {
  await page.evaluate(() => {
    app.setting.open();
    app.setting.openTabById('vane-search');
  });
  await row('Provider').waitFor({ timeout: 10000 });
};
const setProvider = async (preset, url, key) => {
  await settings();
  await row('Provider').locator('select').first().selectOption(preset);
  await U.sleep(400);
  if (url) await row('Base URL').locator('input').fill(url);
  if (key) await row('API key').locator('input').fill(key);
  await U.sleep(400);
};
const clearNotices = () => page.evaluate(() => document.querySelectorAll('.notice').forEach((n) => n.remove()));
const testConnection = async () => {
  await clearNotices();
  await click(row('Test connection').locator('button'));
  return (await U.until(async () => (await U.notices(page))[0], 30000))?.r;
};
const search = async (q) => {
  await command('open-search');
  await page.locator('.prompt-input').waitFor({ timeout: 10000 });
  await page.fill('.prompt-input', q);
  await U.until(
    () =>
      page.evaluate(
        () =>
          !!document.querySelector('.prompt-results .suggestion-item') ||
          /failed|no index/i.test(document.querySelector('.suggestion-empty')?.innerText ?? ''),
      ),
    15000,
  );
  await U.sleep(500);
  return page.evaluate(() =>
    [...document.querySelectorAll('.prompt-results .suggestion-item, .suggestion-empty')].map((e) =>
      e.innerText.replace(/\n+/g, ' | '),
    ),
  );
};
const find = async (q) => {
  const r = await search(q);
  await closeAll();
  return r;
};

(async () => {
  adb('install', '-r', '-g', process.env.APK);
  adb('shell', 'appops', 'set', PKG, 'MANAGE_EXTERNAL_STORAGE', 'allow');
  adb('reverse', 'tcp:11434', 'tcp:11434');
  adb('reverse', `tcp:${FAKE_PORT}`, `tcp:${FAKE_PORT}`);
  const big = {};
  for (let i = 0; i < 400; i++) big[`n/note ${i}.md`] = `Topic word${i} alpha${i} beta${i} filler text for note number ${i}.`;
  pushVault('VaneSmall', U.fixtures());
  pushVault('VaneBig', big);
  [device] = await _android.devices();
  console.log('device:', device.model(), 'Android', adb('shell', 'getprop', 'ro.build.version.release').trim());

  await start();
  await U.sleep(4000);
  shot('first-start');
  await openVault('VaneSmall');
  await trust();
  const info = await page.evaluate(() => ({
    mobile: app.isMobile,
    ua: navigator.userAgent,
    version: app.plugins.plugins['vane-search'].manifest.version,
  }));
  console.log('app:', info.ua);
  U.check('the plugin loads in the Android app', info.mobile && (await status()), `${info.version}, "${await status()}"`);

  await setProvider('ollama');
  shot('settings');
  let t = await testConnection();
  U.check('Test connection', /connected/i.test(t ?? ''), t);
  await closeAll();
  await command('index-vault');
  let s = await waitStatus(/ready \(6|failed/);
  U.check('indexing finishes', /ready \(6/.test(s), s);
  const first = await search(Q);
  shot('search');
  U.check(
    'README query puts Weekend garden first',
    /^Weekend garden/.test(U.top(first)) && first.length === 6,
    first.map((x) => x.split(' | ')[1]).join(', '),
  );
  await touch(page.locator('.prompt-results .suggestion-item'));
  await U.sleep(1000);
  const open = await page.evaluate(() => app.workspace.getActiveFile()?.path);
  U.check('tapping a result opens the note', open === 'Weekend garden.md', open);

  await page.evaluate(() => app.workspace.openLinkText('Piano practice.md', '', false, { state: { mode: 'source' } }));
  await U.sleep(1500);
  await touch(page.locator('.cm-content'));
  await U.sleep(800);
  await page.keyboard.press('Control+End');
  adb('shell', 'input', 'text', '%sThe%ssubmarine%svolcano%snear%sIceland%serupted%sunder%sthe%sice%ssheet.');
  await U.sleep(500);
  shot('typing');
  let w = await U.until(async () => /^Piano practice/.test(U.top(await find('underwater eruption in the far north'))), 30000);
  U.check('text typed on the phone becomes searchable by itself', w, w?.s);

  adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
  await U.sleep(5000);
  adb('shell', 'monkey', '-p', PKG, '-c', 'android.intent.category.LAUNCHER', '1');
  await U.sleep(2000);
  let r = await find(Q);
  U.check('search works after leaving the app and coming back', /^Weekend garden/.test(U.top(r)), U.top(r));
  adb('shell', 'am', 'force-stop', PKG);
  await U.sleep(1500);
  await start();
  await page.waitForSelector('.workspace', { timeout: 60000 });
  s = await waitStatus(/ready \(6|failed/);
  r = await find(Q);
  U.check('closing and reopening the app keeps the index', /ready \(6/.test(s) && /^Weekend garden/.test(U.top(r)), s);

  // 10.0.2.2 is the emulator's address for this machine, like a computer on the same Wi-Fi.
  await setProvider('custom', 'http://10.0.2.2:11434/v1');
  await closeAll();
  await command('rebuild-index');
  const consent = page.locator('.modal button', { hasText: 'I understand' });
  const asked = await consent.waitFor({ timeout: 8000 }).then(
    () => true,
    () => false,
  );
  shot('consent');
  if (asked) await click(consent);
  await U.sleep(400);
  s = await waitStatus(/ready \(6|failed/);
  r = await find(Q);
  U.check(
    'Ollama on a computer in the same network: asks first, then works',
    asked && /ready \(6/.test(s) && /^Weekend garden/.test(U.top(r)),
    s,
  );

  await setProvider('openai', null, 'sk-invalid-key-for-a-connection-test');
  t = await testConnection();
  shot('openai');
  U.check('OpenAI is reached over HTTPS and refuses an invalid key', /authentication failed/i.test(t ?? ''), t);
  await closeAll();

  const g = await fake.start(FAKE_PORT);
  g.mode = 'fast';
  await openVault('VaneBig');
  await trust();
  await setProvider('custom', `http://localhost:${FAKE_PORT}/v1`);
  await closeAll();
  g.delay = 900;
  await command('index-vault');
  await U.until(async () => +((await status())?.match(/indexing (\d+)/)?.[1] ?? 0) >= 128, 30000);
  const at = await status();
  adb('shell', 'am', 'force-stop', PKG);
  await U.sleep(1500);
  g.delay = 0;
  g.n = 0;
  await start();
  await page.waitForSelector('.workspace', { timeout: 60000 });
  s = await waitStatus(/ready \(|failed/);
  r = await find('word250 alpha250 beta250');
  U.check(
    'app killed during the first index: goes on by itself',
    /ready \(400/.test(s) && g.n > 0 && g.n <= 272 && /note 250$/.test(U.top(r)),
    `${at} → ${s}, sent ${g.n} of 400`,
  );

  const e = errors.filter((x) => /vane|pageerror/i.test(x));
  U.check('no plugin errors in the console', !e.length, e.slice(0, 3).join(' || '));
  await device.close();
  U.finish();
})().catch(async (e) => {
  const text = await Promise.race([
    page?.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 700)).catch(String),
    U.sleep(4000),
  ]);
  console.log('on screen:', text, '\nconsole errors:', errors.slice(-8).join(' || ').slice(0, 1500));
  try {
    shot('crash');
  } catch {}
  console.error('CRASH', String(e.stack).slice(0, 1200));
  process.exit(2);
});
