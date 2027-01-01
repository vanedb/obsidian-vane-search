const U = require('./lib.cjs'),
  G = require('./fake-provider.cjs'),
  fs = require('fs'),
  path = require('path');
(async () => {
  const port = 11502,
    g = await G.start(port);
  g.mode = 'fast';
  const KEY = 'sk-test-ZZZZ1234567890';
  const files = {};
  for (let i = 0; i < 200; i++) files[`note ${i}.md`] = `Topic word${i} alpha${i} beta${i} filler text for note number ${i}.`;
  const v = U.makeVault('cloud', files, U.PLUGIN),
    opt = { port: 9382, extra: ['--host-resolver-rules=MAP embed.example.test 127.0.0.1'] };
  let a = await U.launch(v, opt),
    p = a.page;
  await U.trust(p);
  await U.enable(p);
  U.check('nothing is sent before setup', g.reqs.length === 0);
  await U.command(p, 'Vane Search: Index new and changed notes').catch(async () => {
    await U.closeAll(p);
    await U.command(p, 'Vane Search: Index new and changed notes');
  });
  await U.sleep(600);
  U.check(
    'default OpenAI without a key asks for one',
    (await U.notices(p)).some((n) => /set your API key/i.test(n)),
    await U.status(p),
  );
  await U.preset(p, 'openai');
  await (await U.row(p, 'Base URL')).locator('input').fill(`http://embed.example.test:${port}/v1`);
  await (await U.row(p, 'Embedding dimension')).locator('input').fill('768');
  await (await U.row(p, 'API key')).locator('input').fill(KEY);
  await U.sleep(400);
  await U.closeAll(p);
  const n0 = g.reqs.length;
  await U.command(p, 'Vane Search: Index new and changed notes');
  await p.waitForSelector('.modal h2');
  await U.shot(p, 'consent');
  const m = await p.locator('.modal').innerText();
  U.check('asks for consent and names the host', /embed\.example\.test:11502/.test(m));
  await p.locator('.modal button', { hasText: 'Cancel' }).click();
  await U.sleep(800);
  U.check('Cancel sends no note text', g.reqs.length === n0);
  await U.command(p, 'Vane Search: Index new and changed notes');
  await p.locator('.modal button', { hasText: 'I understand' }).click();
  await U.waitStatus(p, /ready \(200/);
  U.check(
    'after consent it indexes with the key',
    g.reqs.slice(n0).every((r) => r.auth === 'Bearer ' + KEY),
  );
  U.check('requests are batched', g.reqs.length - n0 <= 5, `${g.reqs.length - n0} requests for 200 notes`);
  const hits = fs
    .readdirSync(v.vault, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && fs.readFileSync(path.join(f.parentPath, f.name)).includes(KEY))
    .map((f) => f.name)
    .join(', ');
  U.check('key is not stored in the vault', !hits, hits);
  await a.quit();
  a = await U.launch(v, opt);
  p = a.page;
  await U.waitStatus(p, /ready/);
  let r = await U.find(p, 'word42 alpha42 beta42');
  U.check('key survives a restart, search works', /note 42$/.test(U.top(r)), U.top(r));
  await U.settings(p, 'Vane Search');
  const k = (await U.row(p, 'API key')).locator('input');
  await k.fill('x');
  await k.fill('');
  await U.sleep(400);
  await U.closeAll(p);
  const n1 = g.reqs.length;
  r = await U.find(p, 'word43 alpha43');
  U.check(
    'a cleared key is never sent again',
    g.reqs.slice(n1).every((r) => !r.auth),
    JSON.stringify(g.reqs.slice(n1)),
  );
  // failure halfway through a rebuild with another model
  await U.preset(p, 'custom');
  await (await U.row(p, 'Base URL')).locator('input').fill(`http://localhost:${port}/v1`);
  await (await U.row(p, 'Model')).locator('input').fill('model-a');
  await U.sleep(300);
  await U.closeAll(p);
  await U.command(p, 'Vane Search: Rebuild index from scratch');
  await U.sleep(300);
  await U.waitStatus(p, /ready \(200/);
  await U.settings(p, 'Vane Search');
  await (await U.row(p, 'Model')).locator('input').fill('model-b');
  await U.sleep(300);
  await U.closeAll(p);
  g.n = 0;
  g.failAfter = 140;
  await U.command(p, 'Vane Search: Rebuild index from scratch');
  await U.sleep(300);
  const s = await U.waitStatus(p, /failed|ready/);
  g.failAfter = Infinity;
  r = await U.find(p, 'word44 alpha44 beta44');
  U.check('rebuild that breaks halfway keeps the old index', /failed/.test(s) && /note 44$/.test(U.top(r)), `${s} | ${U.top(r)}`);
  const sentB = g.n;
  g.n = 0;
  await U.command(p, 'Vane Search: Rebuild index from scratch');
  await U.sleep(300);
  await U.waitStatus(p, /ready \(200/);
  console.log(`      retry embedded ${g.n} of 200 notes (rest reused)`);
  await a.quit();
  U.finish();
})().catch((e) => {
  console.error('CRASH', String(e.stack).slice(0, 600));
  process.exit(2);
});
