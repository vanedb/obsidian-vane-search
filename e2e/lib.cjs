// Drives the real Obsidian app over its remote debugging port.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright-core');
// WORK: scratch folder. OBSIDIAN: the app's executable. PLUGIN: folder with the plugin files to test.
const S = process.env.WORK,
  WIN = process.platform === 'win32',
  LINUX = process.platform === 'linux';
exports.S = S;
exports.PLUGIN = process.env.PLUGIN;
exports.sleep = (ms) => new Promise((r) => setTimeout(r, ms));
exports.makeVault = (name, files, pluginDir) => {
  const root = path.join(S, name);
  fs.rmSync(root, { recursive: true, force: true });
  const vault = path.join(root, 'vault'),
    home = path.join(root, 'home');
  fs.mkdirSync(path.join(vault, '.obsidian'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  for (const [f, t] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(vault, f)), { recursive: true });
    fs.writeFileSync(path.join(vault, f), t);
  }
  if (pluginDir) exports.install(vault, pluginDir);
  const cfg = path.join(root, 'profile');
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(
    path.join(cfg, 'obsidian.json'),
    JSON.stringify({ vaults: { abcdef0123456789: { path: vault, ts: Date.now(), open: true } }, updateDisabled: true }),
  );
  return { root, vault, home, cfg };
};
exports.install = (vault, dir) => {
  const d = path.join(vault, '.obsidian/plugins/vane-search');
  fs.mkdirSync(d, { recursive: true });
  for (const f of ['main.js', 'manifest.json', 'LICENSE']) fs.copyFileSync(path.join(dir, f), path.join(d, f));
};
exports.launch = async (v, { port = 9333, extra = [], env = {} } = {}) => {
  const e = { ...process.env, ...(LINUX ? { HOME: v.home, XDG_CONFIG_HOME: v.home } : {}), ...env };
  for (const k of Object.keys(e)) if (/proxy/i.test(k) && !env[k]) delete e[k];
  const out = fs.openSync(path.join(v.root, 'app.log'), 'a');
  const p = spawn(
    process.env.OBSIDIAN,
    [
      ...(LINUX ? ['--no-sandbox', '--disable-gpu'] : []),
      `--user-data-dir=${v.cfg}`,
      `--remote-debugging-port=${port}`,
      ...extra,
    ],
    { env: e, detached: !WIN, stdio: ['ignore', out, out] },
  );
  const exited = new Promise((r) => p.on('exit', r));
  let b;
  for (let i = 0; i < 60; i++) {
    try {
      b = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      if (b.contexts()[0]?.pages().length) break;
    } catch {}
    await exports.sleep(300);
  }
  let page;
  for (let i = 0; i < 60 && !page; i++) {
    page = b
      .contexts()[0]
      .pages()
      .find((x) => x.url().includes('index.html'));
    await exports.sleep(200);
  }
  const logs = [];
  page.on('console', (m) => logs.push(`${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => logs.push('pageerror: ' + e.message));
  await page.waitForSelector('.workspace', { timeout: 30000 });
  // A hard kill takes the whole process tree down at once, like a crash or a power cut.
  const kill = async () => {
    if (WIN) execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F']);
    else process.kill(-p.pid, 'SIGKILL');
    await exited;
  };
  const quit = async () => {
    await page.evaluate(() => window.close()).catch(() => {});
    await Promise.race([exited, exports.sleep(WIN ? 4000 : 800)]);
    if (p.exitCode === null && !p.signalCode) {
      try {
        if (WIN) execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F']);
        else process.kill(-p.pid, 'SIGTERM');
      } catch {}
      await Promise.race([exited, exports.sleep(5000)]);
    }
  };
  return { page, logs, browser: b, quit, kill };
};
exports.shot = (page, n) => page.screenshot({ path: path.join(S, 'shots', n + '.png') });
exports.status = (page) =>
  page.evaluate(
    () =>
      document.querySelector('.vane-status-text')?.textContent ??
      [...document.querySelectorAll('.status-bar-item')].map((e) => e.textContent).find((t) => /vane/i.test(t)) ??
      null,
  );
exports.waitStatus = async (page, re, ms = 30000) => {
  const t = Date.now();
  let s;
  while (Date.now() - t < ms) {
    s = await exports.status(page);
    if (s && re.test(s)) return s;
    await exports.sleep(100);
  }
  throw new Error(`status stuck at "${s}" waiting ${re}`);
};
exports.command = async (page, name) => {
  await page.keyboard.press('ControlOrMeta+p');
  await page.waitForSelector('.prompt-input');
  await page.fill('.prompt-input', name);
  await exports.sleep(250);
  const first = await page.locator('.suggestion-item').first().innerText();
  if (!first.replace(/[:\s]+/g, '').includes(name.replace(/[:\s]+/g, ''))) throw new Error('palette first item: ' + first);
  await page.keyboard.press('Enter');
  await exports.sleep(250);
};
exports.search = async (page, q) => {
  await exports.command(page, 'Vane Search: Search vault semantically');
  await page.waitForSelector('.prompt-input');
  await page.fill('.prompt-input', q);
  await exports.sleep(400);
  for (let i = 0; i < 40; i++) {
    const st = await page.evaluate(() =>
      document.querySelector('.prompt-results .suggestion-item')
        ? 'items'
        : (document.querySelector('.suggestion-empty')?.innerText ?? ''),
    );
    if (st === 'items' || (st && !/^(Searching|Type to|No results found)/.test(st))) break;
    await exports.sleep(150);
  }
  await exports.sleep(400);
  return page.evaluate(() =>
    [...document.querySelectorAll('.prompt-results .suggestion-item')]
      .map((e) => e.innerText.replace(/\n+/g, ' | '))
      .concat([...document.querySelectorAll('.suggestion-empty')].map((e) => 'EMPTY: ' + e.innerText)),
  );
};
exports.notices = (page) => page.evaluate(() => [...document.querySelectorAll('.notice')].map((n) => n.innerText));

fs.mkdirSync(path.join(S, 'shots'), { recursive: true });

exports.results = [];
exports.check = (n, ok, d = '') => {
  exports.results.push([n, !!ok]);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`);
};
exports.trust = async (page) => {
  const b = page.locator('.modal button', { hasText: /Trust author/i });
  await b.waitFor({ timeout: 15000 });
  await b.click();
  await exports.sleep(800);
};
exports.closeAll = async (page) => {
  const w = await exports.sp(page);
  if (w && w !== page) {
    await w.evaluate(() => window.close()).catch(() => {});
    await exports.sleep(400);
  }
  for (let i = 0; i < 4 && (await page.locator('.modal-container').count()); i++) {
    await page.keyboard.press('Escape');
    await exports.sleep(250);
  }
};
exports.sp = async (page) => {
  for (const x of page.context().pages()) {
    try {
      if (!x.isClosed() && (await x.locator('.vertical-tab-nav-item').count())) return x;
    } catch {}
  }
  return null;
};
exports.settings = async (page, tab) => {
  let x = await exports.sp(page);
  if (!x) {
    await page.keyboard.press('ControlOrMeta+,');
    for (let i = 0; i < 40 && !x; i++) {
      await exports.sleep(200);
      x = await exports.sp(page);
    }
    if (!x) throw new Error('settings did not open');
  }
  await x.locator('.vertical-tab-nav-item', { hasText: tab }).first().click();
  await exports.sleep(600);
  return x;
};
exports.rowIn = (x, name) =>
  x
    .locator('.setting-item')
    .filter({ has: x.locator('.setting-item-name', { hasText: new RegExp('^' + name) }) })
    .first();
exports.row = async (page, name) => exports.rowIn(await exports.sp(page), name);
exports.enable = async (page) => {
  const x = await exports.settings(page, 'Community plugins');
  const r = exports.rowIn(x, 'Vane Search');
  await r.waitFor({ timeout: 8000 });
  if (!(await r.locator('.checkbox-container.is-enabled').count())) await r.locator('.checkbox-container').click();
  await exports.sleep(1200);
};
exports.preset = async (page, v) => {
  await exports.settings(page, 'Vane Search');
  await (await exports.row(page, 'Provider')).locator('select').first().selectOption(v);
  await exports.sleep(400);
};
exports.test = async (page) => {
  await (await exports.row(page, 'Test connection')).locator('button').click();
  for (let i = 0; i < 60; i++) {
    const n = (
      await Promise.all(
        page
          .context()
          .pages()
          .map((x) => exports.notices(x).catch(() => [])),
      )
    )
      .flat()
      .filter((x) => !/Developer|update/i.test(x));
    if (n.length) return n.at(-1);
    await exports.sleep(200);
  }
  return null;
};
exports.fixtures = () => {
  const fx = path.join(__dirname, '../docs/releases/fixtures/0.2.0');
  return Object.fromEntries(fs.readdirSync(fx).map((f) => [f, fs.readFileSync(fx + '/' + f, 'utf8')]));
};
exports.top = (r) => (r[0] ?? '').split(' | ')[0];
exports.bad = (logs) =>
  logs.filter(
    (l) => /^(error|pageerror)/.test(l) && !/ERR_(INTERNET|NAME|PROXY|CONNECTION|TUNNEL)|net::|Failed to load resource/.test(l),
  );
exports.until = async (fn, ms = 15000) => {
  const t = Date.now();
  for (;;) {
    const r = await fn();
    if (r) return { r, s: ((Date.now() - t) / 1000).toFixed(1) + ' s' };
    if (Date.now() - t > ms) return null;
    await exports.sleep(250);
  }
};
exports.find = async (page, q) => {
  const r = await exports.search(page, q);
  await exports.closeAll(page);
  return r;
};
exports.finish = () => {
  const f = exports.results.filter((r) => !r[1]);
  console.log(`\n${exports.results.length - f.length}/${exports.results.length} passed`);
  process.exit(f.length ? 1 : 0);
};

// Obsidian's own close prompt can vanish before Playwright answers it.
process.on('unhandledRejection', (e) => {
  if (!/No dialog is showing/.test(String(e))) {
    console.error('CRASH', e);
    process.exit(2);
  }
});
