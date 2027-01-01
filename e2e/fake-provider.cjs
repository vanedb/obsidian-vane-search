// Local stand-in in front of real Ollama: can fail, slow down, or answer with fast made-up vectors. Logs every request.
const http = require('node:http');
exports.start = (port) =>
  new Promise((res) => {
    const g = { mode: 'ok', delay: 0, reqs: [], failAfter: Infinity, n: 0 };
    const srv = http.createServer((q, r) => {
      let b = '';
      q.on('data', (d) => (b += d)).on('end', async () => {
        const j = b ? JSON.parse(b) : {};
        const inp = [].concat(j.input ?? []);
        g.reqs.push({ auth: q.headers.authorization, n: inp.length, url: q.url });
        g.n += inp.length;
        if (g.delay) await new Promise((x) => setTimeout(x, g.delay));
        const send = (c, o) => {
          r.writeHead(c, { 'content-type': 'application/json' });
          r.end(JSON.stringify(o));
        };
        if (g.n > g.failAfter) return r.socket.destroy();
        if (g.mode === 'down') return r.socket.destroy();
        if (g.mode === '401') return send(401, { error: { message: 'bad key' } });
        if (g.mode === '429') return send(429, { error: { message: 'slow down' } });
        if (g.mode === '500') return send(500, { error: 'boom' });
        if (g.mode === 'html') {
          r.writeHead(200);
          return r.end('<html>login</html>');
        }
        if (g.mode === 'fast')
          return send(200, {
            data: inp.map((t, i) => {
              const v = Array(768).fill(0);
              for (const w of t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? ['x']) {
                let h = 7;
                for (const c of w) h = (h * 31 + c.codePointAt(0)) >>> 0;
                v[h % 768] += 1;
              }
              return { index: i, embedding: v };
            }),
          });
        const p = http.request(
          { host: '127.0.0.1', port: 11434, path: q.url, method: q.method, headers: { 'content-type': 'application/json' } },
          (x) => {
            r.writeHead(x.statusCode, x.headers);
            x.pipe(r);
          },
        );
        p.on('error', () => r.socket.destroy());
        p.end(b);
      });
    });
    srv.listen(port, '127.0.0.1', () => {
      g.stop = () => srv.close();
      res(g);
    });
  });
