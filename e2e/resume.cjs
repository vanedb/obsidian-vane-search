const U = require('./lib.cjs'),
  G = require('./fake-provider.cjs'),
  fs = require('fs');
(async () => {
  const port = 11530,
    g = await G.start(port);
  g.mode = 'fast';
  const files = {};
  for (let i = 0; i < 400; i++) files[`n/note ${i}.md`] = `Topic word${i} alpha${i} beta${i} filler text for note number ${i}.`;
  const INDEX = 'Vane Search: Index new and changed notes',
    o = { port: 9450 };
  const url = async (p, u) => {
    await U.preset(p, 'custom');
    await (await U.row(p, 'Base URL')).locator('input').fill(u);
    await U.sleep(300);
    await U.closeAll(p);
  };
  const vane = async (p) => (await U.notices(p)).filter((x) => /Vane/.test(x));
  // 59: hard kill in the middle, then only start the app
  let v = U.makeVault('resume', files, U.PLUGIN),
    a = await U.launch(v, o),
    p = a.page;
  await U.trust(p);
  await U.enable(p);
  await url(p, `http://localhost:${port}/v1`);
  g.delay = 900;
  await U.command(p, INDEX);
  await U.until(async () => +((await U.status(p)).match(/indexing (\d+)/)?.[1] ?? 0) >= 128, 15000);
  const st = await U.status(p);
  await a.kill();
  await U.sleep(1500);
  g.delay = 0;
  g.n = 0;
  a = await U.launch(v, o);
  p = a.page;
  const s = await U.waitStatus(p, /ready \(|failed/, 20000).catch((e) => e.message);
  U.check(
    'killed during the first index: goes on at the next start by itself',
    /ready \(400/.test(s),
    `${st} → ${s}, notices ${JSON.stringify(await vane(p))}`,
  );
  U.check('only the missing notes were sent', g.n <= 400 - 128 && g.n > 0, `${g.n} of 400`);
  let ok = 0;
  for (const i of [3, 77, 130, 250, 399])
    if (new RegExp(`note ${i}$`).test(U.top(await U.find(p, `word${i} alpha${i} beta${i}`)))) ok++;
  U.check('notes from before and after the kill are found', ok === 5, `${ok}/5`);
  await a.quit();
  // 60: provider fails in the middle
  v = U.makeVault('resume2', files, U.PLUGIN);
  a = await U.launch(v, o);
  p = a.page;
  await U.trust(p);
  await U.enable(p);
  await url(p, `http://localhost:${port}/v1`);
  g.n = 0;
  g.failAfter = 200;
  await U.command(p, INDEX);
  let f = await U.waitStatus(p, /failed|ready/, 15000);
  const stored = Math.floor(200 / 64) * 64;
  U.check('provider lost during the first index: clear message', /failed — cannot reach/.test(f), f);
  g.failAfter = Infinity;
  g.n = 0;
  await p.evaluate(() => {
    const V = app.vault,
      r = V.cachedRead.bind(V);
    window.__reads = 0;
    V.cachedRead = (x) => {
      window.__reads++;
      return r(x);
    };
  });
  await U.command(p, INDEX);
  f = await U.waitStatus(p, /failed|ready/, 15000);
  const reads = await p.evaluate(() => window.__reads);
  U.check(
    'index command goes on where it stopped',
    /ready \(400/.test(f) && g.n <= 400 - stored && reads <= 400 - stored,
    `${f}, sent ${g.n}, read ${reads} of 400`,
  );
  await a.quit();
  // provider lost, app closed, started with the server still down, then up
  v = U.makeVault('resume3', files, U.PLUGIN);
  a = await U.launch(v, o);
  p = a.page;
  await U.trust(p);
  await U.enable(p);
  await url(p, `http://localhost:${port}/v1`);
  g.n = 0;
  g.failAfter = 200;
  await U.command(p, INDEX);
  await U.waitStatus(p, /failed/, 15000);
  await a.quit();
  g.mode = 'down';
  a = await U.launch(v, o);
  p = a.page;
  f = await U.waitStatus(p, /failed|ready/, 15000);
  await U.sleep(1500);
  U.check(
    'start with the server still down: one notice',
    (await vane(p)).length === 1 && /failed/.test(f),
    (await vane(p)).join('||'),
  );
  await a.quit();
  g.mode = 'fast';
  g.failAfter = Infinity;
  g.n = 0;
  a = await U.launch(v, o);
  p = a.page;
  f = await U.waitStatus(p, /failed|ready/, 15000);
  U.check('next start with the server up finishes the index', /ready \(400/.test(f) && g.n <= 400 - stored, `${f}, sent ${g.n}`);
  const e = U.bad(a.logs);
  U.check('no console errors', !e.length, e.slice(0, 2).join('||'));
  await a.quit();
  U.finish();
})().catch((e) => {
  console.error('CRASH', String(e.stack).slice(0, 700));
  process.exit(2);
});
