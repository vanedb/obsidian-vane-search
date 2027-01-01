const U = require('./lib.cjs'),
  G = require('./fake-provider.cjs'),
  fs = require('fs'),
  path = require('path');
const app = process.platform,
  dbg = 9420,
  port = 11512;
(async () => {
  const g = await G.start(port);
  g.mode = 'fast';
  const files = {};
  for (let i = 0; i < 150; i++) files[`n/note ${i}.md`] = `Topic word${i} alpha${i} beta${i} filler text for note number ${i}.`;
  files['Open.md'] = 'word3 alpha3 beta3';
  files['Steady.md'] = 'word9 alpha9 beta9';
  const opt = { port: dbg, extra: ['--host-resolver-rules=MAP desktop.local 127.0.0.1'] };
  const v = U.makeVault('new-' + app, files, U.PLUGIN);
  let a = await U.launch(v, opt),
    p = a.page;
  await U.trust(p);
  await U.enable(p);
  await U.preset(p, 'custom');
  const url = async (u) => {
    await U.settings(p, 'Vane Search');
    await (await U.row(p, 'Base URL')).locator('input').fill(u);
    await U.sleep(300);
    await U.closeAll(p);
  };
  const panel = () => p.evaluate(() => document.querySelector('.vane-related-view')?.innerText.replace(/\n+/g, ' | ') ?? null);
  const vf = (f, t) =>
    p.evaluate(
      async ([f, t]) => {
        const x = app.vault.getAbstractFileByPath(f);
        if (x) await app.vault.modify(x, t);
        else await app.vault.create(f, t);
      },
      [f, t],
    );
  await U.closeAll(p);
  await p.evaluate(() => app.workspace.openLinkText('Open.md', ''));
  await U.command(p, 'Vane Search: Open related notes panel');
  await U.sleep(900);
  let t = await panel();
  U.check('panel with no index says what to run', /There is no index yet/.test(t), t);
  await url(`http://desktop.local:${port}/v1`);
  U.check('LAN address: status does not ask for a key', /no index/.test(await U.status(p)), await U.status(p));
  g.delay = 900;
  await U.command(p, 'Vane Search: Index new and changed notes');
  await U.sleep(700);
  const b = p.locator('.modal button', { hasText: /I understand/ });
  U.check('LAN address still asks before note text leaves the device', (await b.count()) === 1 && g.n === 0);
  await b.click();
  const seen = new Set();
  await U.until(async () => {
    const s = await U.status(p);
    seen.add(s);
    return /ready|failed/.test(s);
  }, 30000);
  U.check(
    'progress moves with every request, LAN server indexed without a key',
    [...seen].length >= 4 && /ready \(152/.test([...seen].at(-1)),
    [...seen].join(' → '),
  );
  g.delay = 0;
  let w = await U.until(async () => /note 3 /.test(await panel()), 5000);
  U.check('open panel fills when the index is finished', w, (await panel()).slice(0, 90));
  await vf('Open.md', 'word77 alpha77 beta77');
  w = await U.until(async () => /^Related notes \| note 77/.test(await panel()), 9000);
  U.check('panel follows an edit of the open note', w, w?.s);
  await url(`http://localhost:${port}/v1`);
  await U.command(p, 'Vane Search: Rebuild index from scratch');
  await U.sleep(300);
  await U.waitStatus(p, /ready/);
  g.delay = 2500;
  await U.command(p, 'Vane Search: Search vault semantically');
  await U.sleep(400);
  const e0 = await p.locator('.suggestion-empty').innerText();
  await p.fill('.prompt-input', 'word5 alpha5');
  await U.sleep(900);
  const e1 = await p.locator('.suggestion-empty').innerText();
  await U.shot(p, 'searching-' + app);
  await U.until(async () => await p.locator('.suggestion-item').count(), 8000);
  U.check(
    'search window: hint, then "Searching…", then results',
    /^Type to search/.test(e0) && e1 === 'Searching…' && (await p.locator('.suggestion-item').count()) > 0,
    `${e0} → ${e1}`,
  );
  g.delay = 0;
  const n0 = await p.evaluate(() => app.workspace.getLeavesOfType('markdown').length);
  await p.keyboard.press('ControlOrMeta+Enter');
  await U.sleep(900);
  const n1 = await p.evaluate(() => [app.workspace.getLeavesOfType('markdown').length, app.workspace.getActiveFile()?.path]);
  U.check('Ctrl/Cmd+Enter opens the note in a new tab', n1[0] === n0 + 1 && n1[1] === 'n/note 5.md', `${n0} → ${n1}`);
  await U.search(p, 'word6 alpha6');
  await p.keyboard.press('Enter');
  await U.sleep(700);
  const n2 = await p.evaluate(() => [app.workspace.getLeavesOfType('markdown').length, app.workspace.getActiveFile()?.path]);
  U.check('plain Enter opens it in the same tab', n2[0] === n1[0] && n2[1] === 'n/note 6.md', String(n2));
  g.mode = 'down';
  let r = await U.search(p, 'word7 alpha7');
  U.check('search with the server down gives the reason', /cannot reach http:\/\/localhost/.test(r[0]), r[0]);
  await U.shot(p, 'search-down-' + app);
  await U.closeAll(p);
  await p.evaluate(() => document.querySelectorAll('.notice').forEach((n) => n.remove()));
  await vf('miss1.md', 'zebra1 zebra2');
  await U.sleep(2500);
  await vf('miss2.md', 'giraffe1 giraffe2');
  await U.sleep(2500);
  const nn = (await U.notices(p)).filter((x) => /Vane/.test(x));
  U.check('one notice for two failed edits', nn.length === 1, nn.join(' || '));
  console.log('      status', await U.status(p));
  g.mode = 'fast';
  await vf('n/note 8.md', 'walrus1 walrus2');
  w = await U.until(
    async () =>
      /miss1$/.test(U.top(await U.find(p, 'zebra1 zebra2'))) && /miss2$/.test(U.top(await U.find(p, 'giraffe1 giraffe2'))),
    15000,
  );
  U.check('missed edits are indexed after the next successful one', w, w?.s);
  await U.waitStatus(p, /ready/);
  await a.quit();
  fs.writeFileSync(v.vault + '/closed.md', 'otter1 otter2 otter3');
  fs.writeFileSync(v.vault + '/n/note 10.md', 'badger1 badger2 badger3');
  fs.rmSync(v.vault + '/n/note 11.md');
  g.n = 0;
  a = await U.launch(v, opt);
  p = a.page;
  await U.waitStatus(p, /ready/);
  w = await U.until(
    async () =>
      /closed$/.test(U.top(await U.find(p, 'otter1 otter2 otter3'))) &&
      /note 10$/.test(U.top(await U.find(p, 'badger1 badger2 badger3'))),
    12000,
  );
  U.check(
    'notes changed while Obsidian was closed are found after a restart, without a command',
    w,
    `${w?.s}, status ${await U.status(p)}`,
  );
  await U.settings(p, 'Vane Search');
  await (await U.row(p, 'Embedding dimension')).locator('input').fill('512');
  await U.sleep(300);
  await U.closeAll(p);
  await U.command(p, 'Vane Search: Rebuild index from scratch');
  await U.sleep(300);
  let s = await U.waitStatus(p, /failed/);
  U.check('wrong dimension explains the fix', /returns 768 dimensions but 512 is set/.test(s), s);
  g.mode = 'html';
  await U.settings(p, 'Vane Search');
  await U.sleep(5500);
  let m = await U.test(p);
  U.check('HTML answer explains the fix', /has no embeddings — check the base URL/.test(m), m);
  g.mode = 'fast';
  await U.sleep(5500);
  console.log('      test:', await U.test(p));
  await U.closeAll(p);
  // unload with panel open
  if (!(await panel())) await U.command(p, 'Vane Search: Open related notes panel');
  await p.evaluate(() => app.plugins.disablePluginAndSave('vane-search'));
  await U.sleep(800);
  await p.evaluate(() => app.plugins.enablePluginAndSave('vane-search'));
  await U.waitStatus(p, /ready/);
  await U.command(p, 'Vane Search: Open related notes panel');
  await U.sleep(1200);
  t = await panel();
  U.check(
    'plugin turned off and on with the panel open: panel works again',
    /^Related notes \| /.test(t),
    String(t).slice(0, 80),
  );
  const e = U.bad(a.logs).filter((x) => !/indexing failed|search failed|background sync failed/.test(x));
  U.check('no console errors', !e.length, e.slice(0, 3).join('||'));
  await a.quit();
  U.finish();
})().catch((e) => {
  console.error('CRASH', String(e.stack).slice(0, 700));
  process.exit(2);
});
