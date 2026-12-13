// T06812 高维向量召回复现脚本（手动运行，不纳入 vitest 常驻门禁）。
//
// 用途：不调用任何 embedding 服务，用固定种子合成向量验证「真实维度档」（1024/1536/2048/3072）
// 在万级规模下的缓存预算、oversizeScans 与热查询 P50/P95。临时库落在 os.tmpdir()，用后即焚。
//
// 运行（在 karpathy-wiki/api 下）：
//   DIM=3072 VECTORS=10400 SAMPLES=120 pnpm exec tsx scripts/vector-recall-highdim-bench.ts
// Windows PowerShell：
//   $env:DIM='3072'; $env:VECTORS='10400'; pnpm exec tsx scripts/vector-recall-highdim-bench.ts
//
// 口径提示：本机若有 qemu/Java 等持续负载，P95 会被调度尖峰放大；对比时应把进程固定到单核并提高优先级，
// 或至少在相同负载下做 A/B，否则绝对值不可比。脚本输出 JSON，便于直接贴入证据文档。
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  getIndexDb,
  replacePageChunks,
  savePageVectors,
  vectorRecall,
  closeIndexDb,
  getVectorCacheStats,
  getVectorParallelStatus,
} from '../src/search/sqlite-index.js';

const DIM = Number(process.env.DIM || 3072);
const VECTORS = Number(process.env.VECTORS || 10400);
const CHUNKS_PER_PAGE = 4;
const PAGES = Math.ceil(VECTORS / CHUNKS_PER_PAGE);
const MODEL = `bench-${DIM}`;
const TOP_K = Number(process.env.TOP_K || 20);
const SAMPLES = Number(process.env.SAMPLES || 120);
const WARMUP = Number(process.env.WARMUP || 20);

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomVec(rng: () => number, dim: number): Float32Array {
  const v = new Float32Array(dim);
  for (let i = 0; i < dim; i++) v[i] = rng() * 2 - 1;
  return v;
}

function p(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

/** 与常驻门禁同一份暴力扫描口径：只用于 VERIFY=1 时核对剪枝后的 top-K 重合率 */
function bruteForceRecall(dir: string, queryVec: Float32Array, limit: number, model: string) {
  const d = getIndexDb(dir);
  const rows = d.prepare(
    `SELECT c.page_path, c.chunk_index, v.vec, v.dim
     FROM chunk_vecs v JOIN chunks c ON c.page_path = v.page_path AND c.chunk_index = v.chunk_index
     WHERE v.model = ?`,
  ).all(model) as Array<{ page_path: string; chunk_index: number; vec: Buffer; dim: number }>;
  const dim = queryVec.length;
  let qs = 0;
  for (let k = 0; k < dim; k++) qs += queryVec[k] * queryVec[k];
  const qNorm = Math.sqrt(qs);
  return rows
    .filter((r) => r.dim === dim && r.vec.byteLength >= dim * 4)
    .map((r) => {
      const v = new Float32Array(r.vec.buffer, r.vec.byteOffset, dim);
      let dot = 0;
      let vs = 0;
      for (let k = 0; k < dim; k++) {
        dot += queryVec[k] * v[k];
        vs += v[k] * v[k];
      }
      const vNorm = Math.sqrt(vs);
      return {
        pagePath: r.page_path,
        chunkIndex: r.chunk_index,
        similarity: qNorm > 0 && vNorm > 0 ? dot / (qNorm * vNorm) : 0,
      };
    })
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, limit);
}

function overlapRate(a: Array<{ pagePath: string; chunkIndex: number }>, b: Array<{ pagePath: string; chunkIndex: number }>): number {
  const keys = new Set(b.map((x) => `${x.pagePath}#${x.chunkIndex}`));
  return a.slice(0, TOP_K).filter((x) => keys.has(`${x.pagePath}#${x.chunkIndex}`)).length / Math.min(TOP_K, a.length);
}

const dir = mkdtempSync(path.join(tmpdir(), 'kw-hidim-'));
const rng = mulberry32(20261213);
const tSeed = performance.now();
try {
  for (let i = 0; i < PAGES; i++) {
    const pagePath = `bench-${DIM}/page-${i}.md`;
    replacePageChunks(
      dir,
      pagePath,
      Array.from({ length: CHUNKS_PER_PAGE }, (_, k) => ({
        content: `高维压测页 ${i} 第 ${k} 节：真实维度下的缓存预算与延迟复测。`,
        heading: `第 ${k} 节`,
      })),
    );
    savePageVectors(
      dir,
      pagePath,
      Array.from({ length: CHUNKS_PER_PAGE }, () => randomVec(rng, DIM)),
      MODEL,
    );
  }
  const seedMs = performance.now() - tSeed;
  const dbBytes = statSync(path.join(dir, 'wiki-index.db')).size;
  const q = randomVec(rng, DIM);

  const tCold = performance.now();
  vectorRecall(dir, q, TOP_K, MODEL);
  const coldMs = performance.now() - tCold;

  const measure = (warmup: number, samples: number): number[] => {
    for (let i = 0; i < warmup; i++) vectorRecall(dir, q, TOP_K, MODEL);
    const out: number[] = [];
    for (let i = 0; i < samples; i++) {
      const t0 = performance.now();
      vectorRecall(dir, q, TOP_K, MODEL);
      out.push(performance.now() - t0);
    }
    return out;
  };
  const lat = measure(WARMUP, SAMPLES);
  let ab: {
    parallel: { p50: number; p95: number };
    unrolled: { p50: number; p95: number };
    exact: { p50: number; p95: number };
  } | null = null;
  if (process.env.AB === '1') {
    // 同一份矩阵上「交替」测量三条路径：固定先后顺序会让后测的独享 CPU 预热/JIT 红利。
    // parallel = worker_threads 分片；unrolled = 单线程 4 路展开；exact = 逐维循环。
    // 池是异步预热的（H1），先等它 ready，否则 parallel 档会静默退化成 unrolled。
    const sleepSync = (ms: number): void => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    };
    const readyDeadline = Date.now() + 15_000;
    while (getVectorParallelStatus() !== 'ready' && Date.now() < readyDeadline) sleepSync(20);
    const savedParallel = process.env.WIKI_VECTOR_PARALLEL;
    const savedUnroll = process.env.WIKI_VECTOR_UNROLL;
    const parallelLat: number[] = [];
    const unrolledLat: number[] = [];
    const exactLat: number[] = [];
    const timeOne = (): number => {
      const t0 = performance.now();
      vectorRecall(dir, q, TOP_K, MODEL);
      return performance.now() - t0;
    };
    const orders = [
      ['parallel', 'unrolled', 'exact'],
      ['unrolled', 'exact', 'parallel'],
      ['exact', 'parallel', 'unrolled'],
    ] as const;
    for (let i = 0; i < WARMUP + SAMPLES; i++) {
      for (const path of orders[i % 3]) {
        process.env.WIKI_VECTOR_PARALLEL = path === 'parallel' ? '1' : '0';
        process.env.WIKI_VECTOR_UNROLL = path === 'exact' ? '0' : '1';
        const ms = timeOne();
        if (i < WARMUP) continue;
        if (path === 'parallel') parallelLat.push(ms);
        else if (path === 'unrolled') unrolledLat.push(ms);
        else exactLat.push(ms);
      }
    }
    if (savedParallel === undefined) delete process.env.WIKI_VECTOR_PARALLEL;
    else process.env.WIKI_VECTOR_PARALLEL = savedParallel;
    if (savedUnroll === undefined) delete process.env.WIKI_VECTOR_UNROLL;
    else process.env.WIKI_VECTOR_UNROLL = savedUnroll;
    ab = {
      parallel: { p50: Number(p(parallelLat, 0.5).toFixed(1)), p95: Number(p(parallelLat, 0.95).toFixed(1)) },
      unrolled: { p50: Number(p(unrolledLat, 0.5).toFixed(1)), p95: Number(p(unrolledLat, 0.95).toFixed(1)) },
      exact: { p50: Number(p(exactLat, 0.5).toFixed(1)), p95: Number(p(exactLat, 0.95).toFixed(1)) },
    };
  }
  const stats = getVectorCacheStats();
  const count = (
    getIndexDb(dir).prepare('SELECT COUNT(*) AS n FROM chunk_vecs WHERE model = ? AND dim = ?').get(MODEL, DIM) as {
      n: number;
    }
  ).n;
  let verifyMinOverlap: number | null = null;
  /** 与暴力扫描逐条一致：路径/分块号相同，similarity 在 1e-5 容差内（4 路求和顺序不同，不是位级相等） */
  let verifyConsistent: boolean | null = null;
  if (process.env.VERIFY === '1') {
    const verifyQueries = [q, randomVec(rng, DIM), randomVec(rng, DIM)];
    verifyMinOverlap = 1;
    verifyConsistent = true;
    for (const vq of verifyQueries) {
      const fast = vectorRecall(dir, vq, TOP_K, MODEL);
      const slow = bruteForceRecall(dir, vq, TOP_K, MODEL);
      verifyMinOverlap = Math.min(verifyMinOverlap, overlapRate(fast, slow));
      if (fast.length !== slow.length) {
        verifyConsistent = false;
        continue;
      }
      for (let i = 0; i < fast.length; i++) {
        if (
          fast[i].pagePath !== slow[i].pagePath ||
          fast[i].chunkIndex !== slow[i].chunkIndex ||
          Math.abs(fast[i].similarity - slow[i].similarity) > 1e-5
        ) {
          verifyConsistent = false;
          break;
        }
      }
    }
  }
  console.log(
    JSON.stringify(
      {
        dim: DIM,
        vectorsRequested: VECTORS,
        vectorsInDb: count,
        model: MODEL,
        parallel: process.env.WIKI_VECTOR_PARALLEL !== '0',
        workers: process.env.WIKI_VECTOR_WORKERS || 'auto',
        seedMs: Number(seedMs.toFixed(1)),
        dbMB: Number((dbBytes / 1024 / 1024).toFixed(1)),
        coldMs: Number(coldMs.toFixed(1)),
        warmP50: Number(p(lat, 0.5).toFixed(1)),
        warmP90: Number(p(lat, 0.9).toFixed(1)),
        warmP95: Number(p(lat, 0.95).toFixed(1)),
        warmP99: Number(p(lat, 0.99).toFixed(1)),
        warmMax: Number(Math.max(...lat).toFixed(1)),
        over100ms: lat.filter((x) => x >= 100).length,
        samples: lat.length,
        cacheBytes: stats.bytes,
        cacheMB: Number((stats.bytes / 1024 / 1024).toFixed(2)),
        budgetMB: Number((stats.budgetBytes / 1024 / 1024).toFixed(0)),
        hits: stats.hits,
        rebuilds: stats.rebuilds,
        oversizeScans: stats.oversizeScans,
        verifyMinOverlap,
        verifyConsistent,
        ab,
        rssMB: Number((process.memoryUsage().rss / 1024 / 1024).toFixed(0)),
      },
      null,
      1,
    ),
  );
} finally {
  closeIndexDb();
  rmSync(dir, { recursive: true, force: true });
}
