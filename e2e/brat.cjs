// Updates an installed release candidate through the real BRAT plugin, then installs the newest version from nothing.
// BRAT: folder with BRAT's files. OLD_PLUGIN: folder with the older candidate. PLUGIN: folder with the expected files.
const U = require('./lib.cjs'),
  fs = require('fs'),
  path = require('path'),
  crypto = require('crypto');
const REPO = 'vanedb/obsidian-vane-search',
  Q = 'How should I care for young vegetables?',
  WANT = process.env.VERSION;
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const expected = sha(path.join(U.PLUGIN, 'main.js'));
const addBrat = (v, data) => {
  const d = path.join(v.vault, '.obsidian/plugins/obsidian42-brat');
  fs.mkdirSync(d, { recursive: true });
  for (const f of ['main.js', 'manifest.json', 'styles.css']) fs.copyFileSync(path.join(process.env.BRAT, f), path.join(d, f));
  if (data) fs.writeFileSync(path.join(d, 'data.json'), JSON.stringify(data));
};
const installed = (v) => {
  const d = path.join(v.vault, '.obsidian/plugins/vane-search');
  try {
    return {
      version: JSON.parse(fs.readFileSync(path.join(d, 'manifest.json'), 'utf8')).version,
      sha: sha(path.join(d, 'main.js')),
    };
  } catch {
    return {};
  }
};
const bratCommand = (p, re) =>
  p.evaluate((src) => {
    const c = Object.values(app.commands.commands).find((c) => /brat/i.test(c.id) && new RegExp(src).test(c.name));
    app.commands.executeCommandById(c.id);
  }, re.source);
const enableBrat = async (p) => {
  const x = await U.settings(p, 'Community plugins');
  const r = U.rowIn(x, 'BRAT');
  await r.waitFor({ timeout: 8000 });
  if (!(await r.locator('.checkbox-container.is-enabled').count())) await r.locator('.checkbox-container').click();
  await U.sleep(1500);
  await U.closeAll(p);
  await U.closeAll(p);
};
// BRAT asks GitHub without signing in, and GitHub allows 60 such requests an hour per address.
// CI machines share addresses with other people's jobs, so wait for the next hour's allowance when it is used up.
const MAX_WAIT = 30 * 60_000;
let waited = 0;
const waitForGitHub = async () => {
  for (;;) {
    const c = (
      await fetch('https://api.github.com/rate_limit').then(
        (r) => r.json(),
        () => null,
      )
    )?.resources?.core;
    console.log(`      GitHub requests left for this address: ${c ? `${c.remaining} of ${c.limit}` : 'unknown'}`);
    if (!c || c.remaining >= 10) return;
    const ms = Math.max(c.reset * 1000 - Date.now(), 0) + 5000;
    if (waited + ms > MAX_WAIT) return console.log('      the allowance does not come back in time, trying anyway');
    console.log(`      waiting ${Math.round(ms / 1000)} s for it to reset`);
    waited += ms;
    await U.sleep(ms);
  }
};
const indexAndSearch = async (p) => {
  await U.command(p, 'Vane Search: Index new and changed notes');
  await U.waitStatus(p, /ready \(6|failed/, 60000);
  return U.find(p, Q);
};

(async () => {
  for (const how of ['the "update all" command', 'itself at startup']) {
    const startup = how.startsWith('itself');
    const v = U.makeVault('brat-' + (startup ? 'startup' : 'all'), U.fixtures(), process.env.OLD_PLUGIN);
    // BRAT writes the tag name into the manifest of every version it installs, and compares that when it updates.
    const manifest = path.join(v.vault, '.obsidian/plugins/vane-search/manifest.json');
    fs.writeFileSync(
      manifest,
      JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, 'utf8')), version: process.env.PREVIOUS }),
    );
    addBrat(v, {
      pluginList: [REPO],
      pluginSubListFrozenVersion: [{ repo: REPO, version: 'latest' }],
      updateAtStartup: startup,
      enableAfterInstall: true,
    });
    let a = await U.launch(v, { port: 9412 }),
      p = a.page;
    await U.trust(p);
    await U.enable(p);
    await U.preset(p, 'ollama');
    await U.closeAll(p);
    let r = await indexAndSearch(p);
    const old = installed(v);
    console.log('      before:', old.version, await U.status(p));
    await enableBrat(p);
    await waitForGitHub();
    if (startup) {
      await a.quit();
      a = await U.launch(v, { port: 9412 });
      p = a.page;
    } else await bratCommand(p, /all.*UPDATE/);
    // BRAT waits about a minute after a start before it looks for updates.
    const w = await U.until(async () => installed(v).version === WANT, 120000);
    await U.sleep(3000);
    const now = installed(v);
    if (!w)
      console.log(
        '      notices:',
        (await U.notices(p)).join(' || ').replace(/\s+/g, ' ').slice(0, 600),
        '| console:',
        a.logs
          .filter((x) => /brat|github|rate/i.test(x))
          .slice(-4)
          .join(' || ')
          .slice(0, 800),
      );
    U.check(
      `BRAT updates by ${how}`,
      w && old.version !== WANT && now.sha === expected,
      `${old.version} → ${now.version}, main.js ${now.sha?.slice(0, 16)}, ${w?.s}`,
    );
    const s = await U.waitStatus(p, /ready \(|failed|needs/, 20000);
    r = await U.find(p, Q);
    U.check('the index is kept and search works', /ready \(6/.test(s) && /^Weekend garden/.test(U.top(r)), s);
    await a.quit();
  }
  const v = U.makeVault('brat-new', U.fixtures());
  addBrat(v);
  const a = await U.launch(v, { port: 9412 }),
    p = a.page;
  await U.trust(p);
  await enableBrat(p);
  await waitForGitHub();
  await bratCommand(p, /Add a beta plugin/i);
  await U.sleep(1200);
  await p.locator('.modal input[type=text]').first().fill(REPO);
  await p.keyboard.press('Tab');
  await U.sleep(5000);
  await p.locator('.modal select').first().selectOption({ label: 'Latest version' });
  await U.sleep(500);
  await p.locator('.modal button', { hasText: 'Add plugin' }).click();
  await U.until(async () => installed(v).version, 30000);
  await U.sleep(2500);
  const now = installed(v);
  U.check(
    'BRAT installs "Latest version"',
    now.version === WANT && now.sha === expected,
    `${now.version}, main.js ${now.sha?.slice(0, 16)}`,
  );
  await U.closeAll(p);
  if (!(await U.status(p))) await U.enable(p);
  await U.closeAll(p);
  await U.preset(p, 'ollama');
  await U.closeAll(p);
  const r = await indexAndSearch(p);
  U.check('it indexes and searches', /^Weekend garden/.test(U.top(r)), await U.status(p));
  await a.quit();
  U.finish();
})().catch((e) => {
  console.error('CRASH', String(e.stack).slice(0, 900));
  process.exit(2);
});
