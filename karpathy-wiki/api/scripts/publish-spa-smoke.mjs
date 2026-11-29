import http from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'release', 'spa', 'public');
const apiTarget = { host: '127.0.0.1', port: 3000 };
const port = Number(process.env.SPA_SMOKE_PORT || 5173);

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

function proxy(req, res, stripPrefix = '/wiki') {
  const targetPath = req.url?.startsWith(stripPrefix) ? req.url.slice(stripPrefix.length) : req.url;
  const upstream = http.request({ ...apiTarget, path: targetPath || '/', method: req.method, headers: req.headers }, (up) => {
    res.writeHead(up.statusCode || 502, up.headers);
    up.pipe(res);
  });
  upstream.on('error', () => { res.writeHead(502).end('proxy error'); });
  req.pipe(upstream);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host}`);
  if (url.pathname.startsWith('/wiki/api') || url.pathname.startsWith('/wiki/health') || url.pathname.startsWith('/wiki/p/')) {
    proxy(req, res);
    return;
  }
  let rel = url.pathname.replace(/^\/wiki\/?/, '');
  if (rel === '') rel = 'index.html';
  const file = path.resolve(root, rel);
  if (file.startsWith(root + path.sep) && existsSync(file) && statSync(file).isFile()) {
    res.writeHead(200, { 'Content-Type': contentTypes[path.extname(file)] || 'application/octet-stream' });
    createReadStream(file).pipe(res);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  createReadStream(path.join(root, 'index.html')).pipe(res);
});
server.listen(port, '127.0.0.1', () => console.log(`SPA_SMOKE_READY http://127.0.0.1:${port}/wiki/`));
