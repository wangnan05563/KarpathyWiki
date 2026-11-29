import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const CDP = 'http://127.0.0.1:9222';
const outDir = path.resolve(process.env.OUT || path.join('..', '..', 'docs', 'evidence', 'publishing-3.1'));
mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function newTarget(url) {
  const res = await fetch(`${CDP}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  return res.json();
}
function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let seq = 0;
    ws.addEventListener('open', () => resolve({
      send(method, params = {}) {
        const id = ++seq;
        ws.send(JSON.stringify({ id, method, params }));
        return new Promise((res, rej) => pending.set(id, { res, rej }));
      },
      close: () => ws.close(),
    }));
    ws.addEventListener('error', reject);
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id); pending.delete(msg.id);
        if (msg.error) p.rej(new Error(JSON.stringify(msg.error))); else p.res(msg.result);
      }
    });
  });
}
async function evaluate(page, expression) {
  const r = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  return r.result.value;
}

const target = await newTarget('about:blank');
const page = await connect(target.webSocketDebuggerUrl);
await page.send('Page.enable');
await page.send('Runtime.enable');
await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await page.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('authToken','smoke');" });
await page.send('Page.navigate', { url: 'http://127.0.0.1:5173/wiki/' });
await sleep(15000);
await evaluate(page, "[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === '跳过')?.click()");
await sleep(1000);
await evaluate(page, "location.hash='/publish'");
await sleep(3000);
await evaluate(page, "[...document.querySelectorAll('.space-card')].find((el) => el.innerText.includes('KarpathyWiki 公开笔记'))?.click()");
await sleep(2500);
await evaluate(page, "[...document.querySelectorAll('button')].find((b) => b.innerText.trim().startsWith('快照'))?.click()");
await sleep(2500);
const before = await evaluate(page, `({
  rows: [...document.querySelectorAll('.snapshot-row')].map((r) => ({ text: r.innerText.replace(/\\s+/g,' '), current: r.classList.contains('current') })),
  buttons: [...document.querySelectorAll('.snapshot-row button')].map((b) => b.innerText)
})`);
await evaluate(page, "window.confirm = () => true");
await evaluate(page, "[...document.querySelectorAll('.snapshot-row button')].find((b) => b.innerText.includes('回滚到此'))?.click()");
await sleep(3500);
const after = await evaluate(page, `({
  rows: [...document.querySelectorAll('.snapshot-row')].map((r) => ({ text: r.innerText.replace(/\\s+/g,' '), current: r.classList.contains('current') })),
  notice: [...document.querySelectorAll('.notice, .inline-notice, .toast, .alert')].map((n) => n.innerText).join(' | '),
  bodyText: document.body.innerText.slice(-1200)
})`);
const space = await evaluate(page, `fetch('/wiki/api/publish/spaces/sp-65db5201-f763-4a46-b1fe-8b1d13e13dfe').then(r => r.json()).then(j => j.state)`);
const shot = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 1440, height: 650, scale: 1 } });
const shotPath = path.join(outDir, 'rollback-ui.png');
writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
const report = { before, after, spaceState: space, screenshot: shotPath };
writeFileSync(path.join(outDir, 'rollback-ui.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
page.close();
