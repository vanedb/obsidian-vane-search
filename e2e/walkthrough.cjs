const U = require('./lib.cjs');
const fs = require('fs'),
  path = require('path');
const port = 9341,
  dir = U.PLUGIN,
  T = process.platform;
(async () => {
  const v = U.makeVault('main-' + T, U.fixtures(), dir);
  let a = await U.launch(v, { port });
  let p = a.page;
  await U.trust(p);
  await U.enable(p);
  U.check('plugin installs and enables by the README steps', (await U.status(p)) !== null, `status "${await U.status(p)}"`);
  await U.preset(p, 'ollama');
  await U.shot(await U.sp(p), T + '-settings');
  console.log('      version row:', await (await U.row(p, 'Version')).innerText().then((s) => s.replace(/\n/g, ' ')));
  const n = await U.test(p);
  U.check('Test connection with real Ollama', /connected/i.test(n ?? ''), n);
  await U.closeAll(p);
  await U.command(p, 'Vane Search: Index new and changed notes');
  U.check('indexing finishes', /ready \(6/.test(await U.waitStatus(p, /ready|failed/)), await U.status(p));
  const Q = 'How should I care for young vegetables?';
  const r = await U.search(p, Q);
  await U.shot(p, T + '-search');
  U.check(
    'README query puts Weekend garden first',
    /^Weekend garden/.test(U.top(r)) && r.length === 6,
    r.map((x) => x.split(' | ')[1]).join(', '),
  );
  await p.keyboard.press('Enter');
  await U.sleep(700);
  U.check('Enter opens the note', (await p.evaluate(() => app.workspace.getActiveFile()?.path)) === 'Weekend garden.md');
  U.check(
    'no data left in plugin settings except config',
    !/sk-|vector/.test(fs.readFileSync(path.join(v.vault, '.obsidian/plugins/vane-search/data.json'), 'utf8')),
  );
  const errs1 = U.bad(a.logs);
  await a.quit();
  const t0 = Date.now();
  a = await U.launch(v, { port });
  p = a.page;
  await U.waitStatus(p, /ready \(6/);
  const r2 = await U.find(p, Q);
  U.check('quit and relaunch keeps the index', JSON.stringify(r2) === JSON.stringify(r), 'same 6 results without reindexing');
  // edit by typing
  await p.evaluate(async () => {
    await app.workspace.openLinkText('Piano practice.md', '');
  });
  await U.sleep(700);
  await p.locator('.cm-content').first().click();
  await p.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End');
  await p.keyboard.type('\n\nThe submarine volcano near Iceland erupted under the ice sheet.');
  let w = await U.until(
    async () => /^Piano practice/.test(U.top(await U.find(p, 'underwater eruption in the far north'))),
    20000,
  );
  U.check('typed edit becomes searchable by itself', w, w?.s);
  await p.evaluate(async () => {
    await app.vault.create('Tax return.md', 'File the self assessment form and pay income tax before the January deadline.');
  });
  w = await U.until(async () => /^Tax return/.test(U.top(await U.find(p, 'when do I owe money to the government'))), 20000);
  U.check('new note becomes searchable', w, w?.s);
  await p.evaluate(async () => {
    await app.vault.createFolder('Money');
    await app.fileManager.renameFile(app.vault.getAbstractFileByPath('Tax return.md'), 'Money/HMRC letter.md');
  });
  w = await U.until(async () => {
    const x = await U.find(p, 'when do I owe money to the government');
    return x[0]?.includes('Money/HMRC letter.md') && !x.some((y) => y.includes('Tax return.md'));
  }, 20000);
  U.check('renamed and moved note is found at its new path only', w, w?.s);
  await p.evaluate(async () => {
    await app.vault.trash(app.vault.getAbstractFileByPath('Money/HMRC letter.md'), false);
  });
  w = await U.until(
    async () => !(await U.find(p, 'when do I owe money to the government')).some((y) => y.includes('HMRC')),
    20000,
  );
  U.check('deleted note leaves the results', w, w?.s);
  fs.writeFileSync(path.join(v.vault, 'External.md'), 'Penguins huddle together to survive the Antarctic winter.');
  w = await U.until(async () => /^External/.test(U.top(await U.find(p, 'birds staying warm in the cold'))), 20000);
  U.check('file written by another program is picked up', w, w?.s);
  // selection + related
  await p.evaluate(async () => {
    await app.workspace.openLinkText('Night sky.md', '');
  });
  await U.sleep(700);
  await p.locator('.cm-content').first().click();
  await p.keyboard.press('ControlOrMeta+a');
  await U.command(p, 'Vane Search: Find notes similar to selection');
  const s = await U.until(
    async () => p.evaluate(() => document.querySelector('.prompt-results .suggestion-item')?.innerText),
    8000,
  );
  U.check('Find notes similar to selection', s && /^Night sky/.test(s.r), s?.r?.replace(/\n+/g, ' | '));
  await U.closeAll(p);
  await U.command(p, 'Vane Search: Open related notes panel');
  const rel = await U.until(
    async () =>
      p.evaluate(() => {
        const i = [...document.querySelectorAll('.vane-related-item')].map((e) => e.innerText.replace(/\n+/g, ' | '));
        return i.length ? i : null;
      }),
    8000,
  );
  await U.shot(p, T + '-related');
  U.check(
    'Related notes panel lists other notes, not the open one',
    rel && !rel.r.some((x) => x.startsWith('Night sky')),
    rel?.r.slice(0, 3).join('; '),
  );
  await U.command(p, 'Vane Search: Rebuild index from scratch');
  await U.sleep(300);
  const st = await U.waitStatus(p, /ready|failed/);
  const r3 = await U.find(p, Q);
  U.check('Rebuild from scratch', /ready \(7/.test(st) && /^Weekend garden/.test(U.top(r3)), st);
  // external change while closed
  await a.quit();
  const errs2 = U.bad(a.logs);
  fs.rmSync(path.join(v.vault, 'External.md'));
  fs.writeFileSync(path.join(v.vault, 'While closed.md'), 'The orchestra rehearsed the violin concerto by Sibelius.');
  a = await U.launch(v, { port });
  p = a.page;
  await U.waitStatus(p, /ready/);
  U.check(
    'note deleted while closed is gone after start',
    !(await U.find(p, 'birds staying warm in the cold')).some((x) => x.includes('External.md')),
  );
  await U.sleep(5000);
  const auto = (await U.find(p, 'classical music rehearsal')).some((x) => x.includes('While closed.md'));
  console.log(`INFO  note added while closed is indexed automatically: ${auto}`);
  await U.command(p, 'Vane Search: Index new and changed notes');
  w = await U.until(async () => /^While closed/.test(U.top(await U.find(p, 'classical music rehearsal'))), 15000);
  U.check('"Index new and changed notes" picks it up', w);
  await U.settings(p, 'Community plugins');
  const tog = (await U.row(p, 'Vane Search')).locator('.checkbox-container');
  await tog.click();
  await U.sleep(800);
  const off = await U.status(p);
  if (!(await U.sp(p))) await U.settings(p, 'Community plugins');
  await (await U.row(p, 'Vane Search')).locator('.checkbox-container').click();
  await U.sleep(500);
  await U.closeAll(p);
  const on = await U.waitStatus(p, /ready/);
  U.check('disable and re-enable without restart', off === null && /ready/.test(on), on);
  const errs = [...errs1, ...errs2, ...U.bad(a.logs)];
  U.check('no errors in the console', !errs.length, errs.slice(0, 4).join(' || '));
  await a.quit();
  U.finish();
})().catch(async (e) => {
  console.error('CRASH', e);
  process.exit(2);
});
