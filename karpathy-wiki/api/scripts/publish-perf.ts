import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { VaultService } from '../src/vault/vault-service.js';
import { PublishStore } from '../src/publish/store.js';
import { buildSnapshot } from '../src/publish/builder.js';

const count = Number(process.env.PERF_PAGES || 1000);
const root = mkdtempSync(path.join(tmpdir(), 'kwiki-perf-'));
const vaultRoot = path.join(root, 'vault');
mkdirSync(path.join(vaultRoot, 'concepts'), { recursive: true });
const allowlist: string[] = [];
const filler = 'KarpathyWiki 发布快照性能基线。只读站点、确定性 manifest、审阅门与安全检查共同组成发布流水线。';
const t0 = Date.now();
for (let i = 1; i <= count; i++) {
  const rel = `concepts/page-${String(i).padStart(4, '0')}.md`;
  writeFileSync(path.join(vaultRoot, rel), `# 性能页 ${i}\n\n${filler.repeat(3)}\n\n## 小节\n\n${filler}\n`, 'utf8');
  allowlist.push(rel);
}
console.log(`SEED ${count} pages in ${Date.now() - t0}ms`);
const vault = new VaultService(vaultRoot);
const store = new PublishStore(path.join(root, 'data'));
await store.ensure();
const space = await store.createSpace({ name: '性能基线', slug: 'perf-baseline', visibility: 'public', pageAllowlist: allowlist, strictReview: false }, { id: 'perf', name: '性能测试', role: 'admin' });
const started = Date.now();
const result = await buildSnapshot(vault, store, {
  space,
  actor: { id: 'perf', name: '性能测试', role: 'admin' },
  confirmWarnings: true,
  buildId: `bld-perf-${count}`,
  onProgress: (p) => console.log(`PROGRESS ${p.percent}% ${p.phase} ${p.message ?? ''} +${Date.now() - started}ms`),
});
console.log(`BUILD ${result.pageCount} pages in ${Date.now() - started}ms size=${result.sizeBytes}`);
const indexPath = path.join(store.snapshotDir(space.id, result.snapshotId), 'site', 'search-index.json');
const indexRaw = readFileSync(indexPath);
const indexGzip = gzipSync(indexRaw).length;
console.log(`SEARCH_INDEX bytes=${indexRaw.length} gzip=${indexGzip}`);
console.log(`PERF_ROOT ${root}`);
