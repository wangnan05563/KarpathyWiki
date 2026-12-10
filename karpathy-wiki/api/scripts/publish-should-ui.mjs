import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const CDP = 'http://127.0.0.1:9222';
const outDir = path.resolve(process.env.OUT || path.join('..', '..', 'docs', 'evidence', 'publishing-3-1'));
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
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result.value;
}
async function clickText(page, text) {
  return evaluate(page, `(() => { const b=[...document.querySelectorAll('button')].find(x=>x.innerText.trim()===${JSON.stringify(text)}); if(!b)return false; b.click(); return true; })()`);
}
async function waitFor(page, expression, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(page, expression)) return true;
    await sleep(1000);
  }
  return false;
}

const target = await newTarget('about:blank');
const page = await connect(target.webSocketDebuggerUrl);
await page.send('Page.enable');
await page.send('Runtime.enable');
await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await page.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('authToken','smoke');" });
await page.send('Page.navigate', { url: 'http://127.0.0.1:5173/wiki/#/publish' });
await sleep(90000);
await clickText(page, '跳过');
await sleep(2000);
await evaluate(page, "location.hash='/publish'");
await sleep(12000);
await evaluate(page, "[...document.querySelectorAll('.space-card')].find((el) => el.innerText.includes('KarpathyWiki 公开笔记'))?.click()");
await sleep(12000);
await evaluate(page, "[...document.querySelectorAll('.tabs button')].find((b) => b.innerText.includes('检查'))?.click()");
await sleep(2000);
await clickText(page, '提交选中页审阅');
await sleep(2500);
await evaluate(page, `(() => {
  const input = document.querySelector('.comment-add input');
  if (!input) return false;
  input.value = '请补充来源链接。';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  const btn = input.parentElement.querySelector('button');
  btn?.click();
  return true;
})()`);
await sleep(2500);
await evaluate(page, "document.querySelector('.review-check input')?.click()");
await sleep(800);
await evaluate(page, "window.confirm = () => true");
await evaluate(page, "[...document.querySelectorAll('.review-batch button')].find((b) => b.innerText.includes('批量批准'))?.click()");
await waitFor(page, "[...document.querySelectorAll('.banner')].some((n) => n.innerText.includes('已批量批准'))", 45000);
await sleep(1000);
const review = await evaluate(page, `(() => ({
  rows: [...document.querySelectorAll('.review-row')].map((r) => r.innerText.replace(/\\s+/g, ' ').slice(0, 260)),
  notices: [...document.querySelectorAll('.banner')].map((n) => n.innerText.replace(/\\s+/g,' ')),
  notificationText: [...document.querySelectorAll('.notification-row')].map((n) => n.innerText.replace(/\\s+/g,' ').slice(0, 160)),
  unread: document.querySelector('.notification-block button')?.innerText || ''
})())`);
const shot1 = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 1440, height: 900, scale: 1 } });
writeFileSync(path.join(outDir, 'publish-should-review.png'), Buffer.from(shot1.data, 'base64'));

await clickText(page, '访问 Token');
await sleep(1500);
await evaluate(page, `(() => {
  const inputs = [...document.querySelectorAll('.token-create input')];
  const one = inputs.find((i) => i.type === 'number' && i.min === '0');
  if (one) { one.value = '1'; one.dispatchEvent(new Event('input', { bubbles: true })); }
  return inputs.map((i) => i.value);
})()`);
await clickText(page, '签发');
await waitFor(page, "document.querySelector('.issued-token textarea')?.value.length > 0", 45000);
await sleep(1000);
const token = await evaluate(page, `(() => ({
  issuedLength: document.querySelector('.issued-token textarea')?.value.length || 0,
  rows: [...document.querySelectorAll('.token-row')].map((r) => r.innerText.replace(/\\s+/g,' ').slice(0, 200)),
  note: '明文 Token 不写入证据；截图中的输入框已用占位文本替换。'
})())`);
await evaluate(page, `(() => { const t=document.querySelector('.issued-token textarea'); if(t) t.value='Token 已隐藏（测试凭证）'; return true; })()`);
const shot2 = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 1440, height: 900, scale: 1 } });
writeFileSync(path.join(outDir, 'publish-should-token.png'), Buffer.from(shot2.data, 'base64'));
await clickText(page, '关闭');
await sleep(1200);

await evaluate(page, "[...document.querySelectorAll('.tabs button')].find((b) => b.innerText.includes('快照'))?.click()");
await sleep(2200);
await evaluate(page, "window.prompt = () => 'should-test'");
await evaluate(page, "[...document.querySelectorAll('.snapshot-row button')].find((b) => b.innerText.includes('导出 Git'))?.click()");
await waitFor(page, "Boolean(document.querySelector('.git-export-line'))", 45000);
await sleep(1000);
const git = await evaluate(page, `(() => ({
  line: document.querySelector('.git-export-line')?.innerText.replace(/\\s+/g,' ') || '',
  notices: [...document.querySelectorAll('.banner')].map((n) => n.innerText.replace(/\\s+/g,' ')),
  snapshotRows: [...document.querySelectorAll('.snapshot-row')].map((r) => r.innerText.replace(/\\s+/g,' ').slice(0, 220))
})())`);
const api = await evaluate(page, "fetch('/wiki/api/publish/spaces').then(r=>r.json())");
const report = { review, token, git, spaces: api.spaces?.map((s) => ({ id: s.id, slug: s.slug, baseUrl: s.baseUrl, current: s.state?.currentSnapshotId })), screenshots: ['publish-should-review.png', 'publish-should-token.png'] };
writeFileSync(path.join(outDir, 'publish-should-ui.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
page.close();
