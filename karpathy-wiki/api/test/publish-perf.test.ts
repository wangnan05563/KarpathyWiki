import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { VaultService } from '../src/vault/vault-service.js';
import { PublishStore } from '../src/publish/store.js';
import { buildSnapshot } from '../src/publish/builder.js';

const root = mkdtempSync(path.join(tmpdir(), 'wiki-publish-perf-'));
const vaultRoot = path.join(root, 'vault');
const dataRoot = path.join(root, 'data');
mkdirSync(path.join(vaultRoot, 'concepts'), { recursive: true });

const PAGE_COUNT = 1000;
function seed(): string[] {
  const paths: string[] = [];
  const filler = 'KarpathyWiki 发布快照性能基线。只读站点、确定性 manifest、审阅门与安全检查共同组成发布流水线。';
  for (let i = 1; i <= PAGE_COUNT; i++) {
    const rel = `concepts/page-${String(i).padStart(4, '0')}.md`;
    writeFileSync(path.join(vaultRoot, rel), `# 性能页 ${i}\n\n${filler.repeat(3)}\n\n## 小节\n\n${filler}\n`, 'utf8');
    paths.push(rel);
  }
  return paths;
}

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('NFR-01 · 1000 页快照构建', () => {
  it('首次构建 < 60s，search-index gzip < 300KB', async () => {
    const allowlist = seed();
    const vault = new VaultService(vaultRoot);
    const store = new PublishStore(dataRoot);
    await store.ensure();
    const space = await store.createSpace({ name: '性能基线', slug: 'perf-baseline', visibility: 'public', pageAllowlist: allowlist, strictReview: false }, { id: 'perf', name: '性能测试', role: 'admin' });
    const started = Date.now();
    const result = await buildSnapshot(vault, store, {
      space,
      actor: { id: 'perf', name: '性能测试', role: 'admin' },
      confirmWarnings: true,
      buildId: 'bld-perf-1000',
    });
    const elapsed = Date.now() - started;
    expect(result.pageCount).toBe(PAGE_COUNT);
    expect(elapsed).toBeLessThan(60_000);
    const index = readFileSync(path.join(store.snapshotDir(space.id, result.snapshotId), 'site', 'search-index.json'));
    const gz = zlib.gzipSync(index);
    expect(gz.byteLength).toBeLessThan(300 * 1024);
    console.log(`PERF_1000 build_ms=${elapsed} pages=${result.pageCount} size=${result.sizeBytes} index_gzip=${gz.byteLength}`);

    // NFR-01 增量：只改 1 页，其余 999 页必须命中 HTML 渲染缓存，小改重建 < 15s。
    writeFileSync(path.join(vaultRoot, 'concepts', 'page-0001.md'), '# 性能页 1\n\n只改这一页。\n', 'utf8');
    const incrementalStart = Date.now();
    const incremental = await buildSnapshot(vault, store, {
      space,
      actor: { id: 'perf', name: '性能测试', role: 'admin' },
      confirmWarnings: true,
      buildId: 'bld-perf-incremental',
    });
    const incrementalMs = Date.now() - incrementalStart;
    expect(incremental.pageCount).toBe(PAGE_COUNT);
    expect(incremental.incremental.reused).toBe(PAGE_COUNT - 1);
    expect(incremental.incremental.rendered).toBe(1);
    expect(incrementalMs).toBeLessThan(15_000);
    console.log(`PERF_INCREMENTAL build_ms=${incrementalMs} reused=${incremental.incremental.reused} rendered=${incremental.incremental.rendered}`);
  }, 180_000);
});
