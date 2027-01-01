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
  page.on('pageerror', (e) => errors.push('pageerror: ' + (e.stack || e.message)));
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
  // The dialog can ignore a click while it is still opening.
  await U.until(async () => {
    if (!(await b.count())) return true;
    await click(b);
    await U.sleep(1000);
    return !(await b.count());
  }, 20000);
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
// On phones Obsidian shows settings in a native sheet with its own document, reachable through app.setting.
const field = (name, value) =>
  page.evaluate(
    ([name, value]) => {
      const rows = [...app.setting.modalEl.querySelectorAll('.setting-item')];
      const row = rows.find((r) => r.querySelector('.setting-item-name')?.textContent.startsWith(name));
      if (!row) return false;
      if (value === undefined) return true;
      if (value === null) {
        row.querySelector('button').click();
        return true;
      }
      const el = row.querySelector('select, input');
      el.value = value;
      el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
      return true;
    },
    [name, value],
  );
const settings = async () => {
  await page.evaluate(() => {
    app.setting.open();
    app.setting.openTabById('vane-search');
  });
  if (!(await U.until(() => field('Provider'), 10000))) throw new Error('the settings page did not open');
  await U.sleep(800);
};
const setProvider = async (preset, url, key) => {
  await settings();
  const done = [await field('Provider', preset)];
  await U.sleep(500);
  if (url) done.push(await field('Base URL', url));
  if (key) done.push(await field('API key', key));
  if (done.includes(false)) throw new Error('a settings row is missing');
  await U.sleep(500);
};
/** Clicks "Test connection" and returns the message. Phones hand notices to Android and drop them from the page, so record them. */
const testConnection = async () => {
  await page.evaluate(() => {
    window.seenNotices = [];
    const isNotice = (n) => n.classList?.contains('notice') || n.classList?.contains('notice-container');
    const record = (changes) =>
      changes.forEach((c) => c.addedNodes.forEach((n) => isNotice(n) && window.seenNotices.push(n.textContent)));
    for (const d of new Set([document, activeDocument]))
      new MutationObserver(record).observe(d.body, { childList: true, subtree: true });
  });
  await field('Test connection', null);
  return (await U.until(() => page.evaluate(() => window.seenNotices.find(Boolean)), 30000))?.r;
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

/** Runs one part of the test. A crash in it counts as a failure and the next part still runs. */
const part = async (name, fn) => {
  try {
    await fn();
  } catch (e) {
    U.check(name, false, String(e.stack).slice(0, 500));
    const text = await Promise.race([
      page?.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 500)).catch(String),
      U.sleep(4000),
    ]);
    console.log('      on screen:', text);
    shot('failed-' + name.replace(/\W+/g, '-'));
    await closeAll().catch(() => {});
  }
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

  await part('start', async () => {
    await start();
    await U.sleep(4000);
    shot('first-start');
    await openVault('VaneSmall');
    await trust();
    const info = await page.evaluate(() => ({
      mobile: app.isMobile,
      ua: navigator.userAgent,
      version: app.plugins.plugins['vane-search']?.manifest.version,
    }));
    console.log('app:', info.ua);
    U.check('the plugin loads in the Android app', info.mobile && (await status()), `${info.version}, "${await status()}"`);
  });
  await part('connection', async () => {
    await setProvider('ollama');
    shot('settings');
    const t = await testConnection();
    U.check('Test connection', /connected/i.test(t ?? ''), t);
    await closeAll();
  });
  await part('index', async () => {
    await command('index-vault');
    const s = await waitStatus(/ready \(6|failed/);
    U.check('indexing finishes', /ready \(6/.test(s), s);
  });
  await part('search', async () => {
    const first = await search(Q);
    shot('search');
    U.check(
      'README query puts Weekend garden first',
      /^Weekend garden/.test(U.top(first)) && first.length === 6,
      first.map((x) => x.split(' | ')[1]).join(', '),
    );
    await touch(page.locator('.prompt-results .suggestion-item'));
    await U.sleep(1500);
    const open = await page.evaluate(() => app.workspace.getActiveFile()?.path);
    U.check('tapping a result opens the note', open === 'Weekend garden.md', open);
    await closeAll();
  });
  await part('typing', async () => {
    await page.evaluate(() => app.workspace.openLinkText('Piano practice.md', '', false, { state: { mode: 'source' } }));
    await U.sleep(1500);
    await touch(page.locator('.cm-content'));
    await U.sleep(1500);
    await page.keyboard.press('Control+End');
    adb('shell', 'input', 'text', '%sThe%ssubmarine%svolcano%snear%sIceland%serupted%sunder%sthe%sice%ssheet.');
    await U.sleep(1500);
    shot('typing');
    console.log('      note now:', await page.evaluate(() => app.workspace.activeEditor?.editor?.getValue().slice(-90)));
    const w = await U.until(async () => /^Piano practice/.test(U.top(await find('underwater eruption in the far north'))), 30000);
    U.check('text typed on the phone becomes searchable by itself', w, w?.s);
  });
  await part('background', async () => {
    adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
    await U.sleep(5000);
    adb('shell', 'monkey', '-p', PKG, '-c', 'android.intent.category.LAUNCHER', '1');
    await U.sleep(2000);
    const r = await find(Q);
    U.check('search works after leaving the app and coming back', /^Weekend garden/.test(U.top(r)), U.top(r));
  });
  await part('reopen', async () => {
    adb('shell', 'am', 'force-stop', PKG);
    await U.sleep(1500);
    await start();
    await page.waitForSelector('.workspace', { timeout: 60000 });
    const s = await waitStatus(/ready \(6|failed/);
    const r = await find(Q);
    U.check('closing and reopening the app keeps the index', /ready \(6/.test(s) && /^Weekend garden/.test(U.top(r)), s);
  });
  // 10.0.2.2 is the emulator's address for this machine, like a computer on the same Wi-Fi.
  await part('network', async () => {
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
    await U.sleep(600);
    const s = await waitStatus(/ready \(6|failed/);
    const r = await find(Q);
    U.check(
      'Ollama on a computer in the same network: asks first, then works',
      asked && /ready \(6/.test(s) && /^Weekend garden/.test(U.top(r)),
      s,
    );
  });
  await part('openai', async () => {
    await setProvider('openai', null, 'sk-invalid-key-for-a-connection-test');
    const t = await testConnection();
    shot('openai');
    U.check('OpenAI is reached over HTTPS and refuses an invalid key', /authentication failed/i.test(t ?? ''), t);
    await closeAll();
  });
  await part('interrupted', async () => {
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
    const s = await waitStatus(/ready \(|failed/);
    const sent = g.n; // Before the search below, which sends one more.

    const r = await find('word250 alpha250 beta250');
    U.check(
      'app killed during the first index: goes on by itself',
      /ready \(400/.test(s) && sent > 0 && sent <= 272 && /note 250$/.test(U.top(r)),
      `${at} → ${s}, sent ${sent} of 400`,
    );
  });
  const e = errors.filter((x) => /vane/i.test(x));
  const other = [...new Set(errors.filter((x) => !/vane/i.test(x)).map((x) => x.replace(/\s+/g, ' ').slice(0, 220)))];
  console.log('      errors from Obsidian itself:', other.slice(0, 5).join(' || ') || 'none');
  U.check('no plugin errors in the console', !e.length, e.slice(0, 3).join(' || '));
  await device.close();
  U.finish();
})().catch((e) => {
  console.error('CRASH', String(e.stack).slice(0, 1200));
  process.exit(2);
});
