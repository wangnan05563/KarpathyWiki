import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const CDP = 'http://127.0.0.1:9222';
const outDir = path.resolve(process.env.AUDIT_OUT || '../../docs/evidence/publishing-3-1');
mkdirSync(outDir, { recursive: true });
const axeSource = readFileSync(process.env.AXE_PATH || 'C:/Users/hspcadmin/AppData/Local/Temp/axe.min.js', 'utf8');

async function newTarget(url) {
  const res = await fetch(`${CDP}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  if (!res.ok) throw new Error(`new target ${res.status}`);
  return res.json();
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    const events = [];
    let seq = 0;
    ws.addEventListener('open', () => resolve({
      send(method, params = {}) {
        const id = ++seq;
        ws.send(JSON.stringify({ id, method, params }));
        return new Promise((res, rej) => pending.set(id, { res, rej }));
      },
      events,
      close: () => ws.close(),
    }));
    ws.addEventListener('error', reject);
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.rej(new Error(JSON.stringify(msg.error)));
        else p.res(msg.result);
      } else if (msg.method) {
        events.push(msg);
      }
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function auditPage(page, url, name, waitMs, auth = false, postHash = '') {
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Log.enable');
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  if (auth) {
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('authToken','smoke');" });
  }
  await page.send('Page.navigate', { url });
  await sleep(waitMs);
  if (postHash) {
    await page.send('Runtime.evaluate', { expression: `location.hash = ${JSON.stringify(postHash)}` });
    await sleep(4000);
  }
  const info = await page.send('Runtime.evaluate', {
    expression: `({ url: location.href, title: document.title, hash: location.hash, text: document.body ? document.body.innerText.slice(0, 800) : '' })`,
    returnByValue: true,
  });
  await page.send('Runtime.evaluate', { expression: axeSource, returnByValue: false });
  const axe = await page.send('Runtime.evaluate', {
    expression: `axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a','wcag2aa','wcag21a','wcag21aa'] } }).then(r => ({ violations: r.violations.map(v => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.map(n => ({ target: n.target, summary: n.failureSummary })) })), passes: r.passes.length, incomplete: r.incomplete.length }))`,
    awaitPromise: true,
    returnByValue: true,
  });
  const shot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const shotPath = path.join(outDir, `${name}.png`);
  writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
  const consoleErrors = page.events.filter((e) => e.method === 'Log.entryAdded' && e.params?.entry?.level === 'error').map((e) => e.params.entry.text).slice(0, 20);
  const report = { name, url, info: info.result.value, axe: axe.result.value, consoleErrors, screenshot: shotPath };
  writeFileSync(path.join(outDir, `${name}.json`), JSON.stringify(report, null, 2));
  return report;
}

const target = await newTarget('about:blank');
const page = await connect(target.webSocketDebuggerUrl);
const reportSpa = await auditPage(page, 'http://127.0.0.1:5173/wiki/', 'publish-workbench-a11y', 8000, true, '/publish');
await page.send('Runtime.evaluate', { expression: `[...document.querySelectorAll('.space-card')].find((el) => el.innerText.includes('KarpathyWiki 公开笔记'))?.click()` });
await sleep(3000);
const previewShot = await page.send('Page.captureScreenshot', { format: 'png' });
writeFileSync(path.join(outDir, 'publish-workbench-preview.png'), Buffer.from(previewShot.data, 'base64'));
const reportPublic = await auditPage(page, 'http://127.0.0.1:3000/p/karpathy-notes/', 'public-site-a11y', 4000);
console.log(JSON.stringify({
  workbench: { url: reportSpa.info.url, title: reportSpa.info.title, violations: reportSpa.axe.violations.map((v) => `${v.id}(${v.impact})`), passes: reportSpa.axe.passes, consoleErrors: reportSpa.consoleErrors, screenshot: reportSpa.screenshot },
  public: { url: reportPublic.info.url, title: reportPublic.info.title, violations: reportPublic.axe.violations.map((v) => `${v.id}(${v.impact})`), passes: reportPublic.axe.passes, screenshot: reportPublic.screenshot },
}, null, 2));
page.close();
