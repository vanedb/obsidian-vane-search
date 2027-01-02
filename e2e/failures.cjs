const U = require('./lib.cjs'),
  G = require('./fake-provider.cjs'),
  fs = require('fs'),
  path = require('path');
(async () => {
  const port = 11501,
    g = await G.start(port);
  g.mode = 'fast';
  const files = {};
  for (let i = 0; i < 300; i++) files[`n/note ${i}.md`] = `Topic word${i} alpha${i} beta${i} filler text for note number ${i}.`;
  const v = U.makeVault('fail', files, U.PLUGIN);
  let a = await U.launch(v, { port: 9371 }),
    p = a.page;
  await U.trust(p);
  await U.enable(p);
  await U.preset(p, 'custom');
  const setUrl = async (u) => {
    const i = (await U.row(p, 'Base URL')).locator('input');
    await i.fill(u);
    await U.sleep(300);
  };
  await setUrl(`http://localhost:${port}/v1`);
  const idx = async (cmd = 'Index new and changed notes') => {
    await U.closeAll(p);
    await U.command(p, 'Vane Search: ' + cmd);
    await U.sleep(400);
    return U.waitStatus(p, /ready \(|failed/, 25000);
  };
  for (const [m, re] of [
    ['401', /authentication failed/],
    ['429', /rate limited/],
    ['500', /./],
    ['down', /cannot reach/],
    ['html', /./],
  ]) {
    g.mode = m;
    const s = await idx();
    U.check(`first index with server "${m}" ends with a clear message`, /failed/.test(s) && re.test(s), s);
  }
  await U.settings(p, 'Vane Search');
  g.mode = '401';
  console.log('      Test connection on 401:', await U.test(p));
  await U.sleep(5500);
  g.mode = 'down';
  console.log('      Test connection when down:', await U.test(p));
  await U.closeAll(p);
  g.mode = 'fast';
  let s = await idx();
  U.check('recovers without restart once the server is back', /ready \(300/.test(s), s);
  let r = await U.find(p, 'word42 alpha42 beta42');
  U.check('search works after recovery', /note 42$/.test(U.top(r)), U.top(r));
  g.mode = 'down';
  r = await U.search(p, 'word43 alpha43');
  U.check('search with server down says so', /EMPTY: Search failed/.test(r[0]), r[0]);
  await U.closeAll(p);
  g.mode = 'fast';
  g.n = 0;
  g.failAfter = 150;
  s = await idx('Rebuild index from scratch');
  console.log('      rebuild broken halfway:', s);
  g.failAfter = Infinity;
  r = await U.find(p, 'word44 alpha44 beta44');
  U.check('old index still searchable after a rebuild fails halfway', /note 44$/.test(U.top(r)), U.top(r));
  await U.settings(p, 'Vane Search');
  await (await U.row(p, 'Embedding dimension')).locator('input').fill('512');
  await U.sleep(300);
  s = await idx('Rebuild index from scratch');
  U.check(
    'wrong dimension is refused and old index kept',
    /failed/.test(s) && /note 45$/.test(U.top(await U.find(p, 'word45 alpha45 beta45'))),
    s,
  );
  await U.settings(p, 'Vane Search');
  await U.test(p);
  await U.sleep(400);
  const dim = await (await U.row(p, 'Embedding dimension')).locator('input').inputValue();
  U.check('Test connection repairs the dimension', dim === '768', dim);
  await U.closeAll(p);
  g.delay = 700;
  g.n = 0;
  await U.command(p, 'Vane Search: Rebuild index from scratch');
  await U.until(async () => g.n >= 64, 8000);
  await a.quit();
  g.delay = 0;
  a = await U.launch(v, { port: 9371 });
  p = a.page;
  s = await U.waitStatus(p, /ready \(|error|no index/);
  r = await U.find(p, 'word46 alpha46 beta46');
  U.check('quitting in the middle of a rebuild loses nothing', /ready \(300/.test(s) && /note 46$/.test(U.top(r)), s);
  const e = a.logs.filter((l) => /pageerror|unhandled|Uncaught/i.test(l));
  U.check('no uncaught errors', !e.length, e.join('||'));
  await a.quit();
  U.finish();
})().catch((e) => {
  console.error('CRASH', String(e.stack).slice(0, 600));
  process.exit(2);
});
