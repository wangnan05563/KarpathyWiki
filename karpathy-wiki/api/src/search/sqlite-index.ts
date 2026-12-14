// FR-20 语义搜索：SQLite 索引层（node:sqlite 内置模块，零依赖）。
// 约束 6 合规：向量以 BLOB 存于同一 SQLite 库（无独立向量库进程），embedding 计算外置到
// 用户 BYOK 的 embedding API——本模块不做任何网络调用，只负责存储与 FTS5 关键词查询。
// 为什么 node:sqlite 而非 better-sqlite3：Node ≥22.5 内置（运行时 v24 实测可用）、
// 编译期自带 FTS5，无需原生编译依赖，符合「单机零安装」路线。
// 为什么用 createRequire 动态加载而非静态 import：vite 5 / vitest 1.x 的模块解析器
// 内置清单不含 node:sqlite（Node 22.5 新增），静态 import 会被误解析为 npm 包 'sqlite'
// 导致构建/测试加载失败；CJS require 由 Node 运行时自行处理，绕开前端工具链解析。
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
// T04458：召回层与 searchPages / searchPagesIndexed 共用同一份取词（裁决：必须共用取词）
import { toSearchTerms } from '../utils/query-keywords.js';

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire('node:sqlite') as typeof import('node:sqlite');
// DatabaseSync 是类（值），类型位置用 InstanceType 提取实例类型
type SyncDb = InstanceType<typeof DatabaseSync>;

export interface ChunkRow {
  pagePath: string;
  chunkIndex: number;
  content: string;
  heading: string | null;
}

export interface IndexStatus {
  indexedPages: number;
  pendingPages: number;
  totalChunks: number;
}

let db: SyncDb | null = null;
// 记录当前库目录：目录变更（测试隔离/多实例）时重建连接，避免旧句柄指向已删除的临时目录
let currentDir = '';

// 单例惰性初始化：库文件位于 data/（运行时数据目录，与 threads/ 同级）
export function getIndexDb(dataDir: string): SyncDb {
  if (db && currentDir === dataDir) return db;
  db?.close();
  fs.mkdirSync(dataDir, { recursive: true });
  db = new DatabaseSync(path.join(dataDir, 'wiki-index.db'));
  currentDir = dataDir;
  db.exec('PRAGMA journal_mode = WAL;');
  // M5：busy_timeout。WAL 允许读写并行，但「写-写」仍互斥——索引同步、单页重索引、
  // 重建索引可能在同一时刻触碰同一张表，默认 SQLITE_BUSY 会立刻抛错让检索 500。
  // 5 秒等待窗口让短事务自然排队，属于容量调优而非语义变更。
  db.exec('PRAGMA busy_timeout = 5000;');
  // WAL 下 synchronous=NORMAL 是官方推荐档：断电最多丢最后一个事务，不损库；
  // 代价比 FULL 低一个数量级（每次写入少一次 fsync），索引同步是后台高频写，收益明显。
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      page_path TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      content TEXT NOT NULL,
      heading TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(page_path, chunk_index)
    );
    CREATE TABLE IF NOT EXISTS chunk_vecs (
      page_path TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      -- 向量按调用方序列化为 BLOB（Float32Array little-endian），此处只管存取
      vec BLOB NOT NULL,
      dim INTEGER NOT NULL,
      model TEXT NOT NULL,
      UNIQUE(page_path, chunk_index)
    );
    CREATE TABLE IF NOT EXISTS index_status (
      page_path TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'indexed',
      -- 重试计数：embedding 失败重试 ≤3 次后标记 pending（索引待补）
      attempts INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
      content, page_path UNINDEXED, content=chunks, content_rowid=id, tokenize='trigram'
    );
    -- FTS5 外部内容表同步触发器（chunks 增删改自动维护全文索引）
    CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
      INSERT INTO chunks_fts(rowid, content, page_path) VALUES (new.id, new.content, new.page_path);
    END;
    CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
      INSERT INTO chunks_fts(chunks_fts, rowid, content, page_path) VALUES ('delete', old.id, old.content, old.page_path);
    END;
    CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
      INSERT INTO chunks_fts(chunks_fts, rowid, content, page_path) VALUES ('delete', old.id, old.content, old.page_path);
      INSERT INTO chunks_fts(rowid, content, page_path) VALUES (new.id, new.content, new.page_path);
    END;
    -- T04069 向量缓存失效判据：单行「变更代号」，由 chunk_vecs 上的三个触发器在同一事务内推进。
    -- 为什么用触发器而不是让各写函数显式清缓存：改到向量的入口不止本模块
    -- （rebuildIndex 的裸 DELETE、补算/测试里的裸 UPDATE），显式清缓存必漏；
    -- 代号由数据库自己推进，读到不一致就重建，调用方无需知道缓存存在。
    -- 事务回滚时触发器一并回滚 → 代号不变 → 缓存继续有效（回滚确实没改到数据）。
    CREATE TABLE IF NOT EXISTS vec_gen (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      gen INTEGER NOT NULL DEFAULT 0
    );
    CREATE TRIGGER IF NOT EXISTS vec_gen_ai AFTER INSERT ON chunk_vecs BEGIN
      INSERT INTO vec_gen (id, gen) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET gen = gen + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS vec_gen_ad AFTER DELETE ON chunk_vecs BEGIN
      INSERT INTO vec_gen (id, gen) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET gen = gen + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS vec_gen_au AFTER UPDATE ON chunk_vecs BEGIN
      INSERT INTO vec_gen (id, gen) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET gen = gen + 1;
    END;
  `);
  return db;
}

/** 测试与重建用：关闭并释放单例（进程内不影响其他模块） */
export function closeIndexDb(): void {
  db?.close();
  db = null;
  // T04069：连接释放时一并释放向量矩阵——缓存按 dataDir 归组，而代号要从库里读；
  // 不在此清理的话，测试隔离里同名临时目录复用会挂着上一轮矩阵（数据已删）。
  resetVectorCache();
}

/** 写入一页的 chunk（先清旧再写新，保证幂等） */
export function replacePageChunks(dataDir: string, pagePath: string, chunks: Array<{ content: string; heading: string | null }>): void {
  const d = getIndexDb(dataDir);
  const now = new Date().toISOString();
  const tx = d;
  let vecRowsTouched = 0;
  tx.exec('BEGIN');
  try {
    const delVecs = tx.prepare('DELETE FROM chunk_vecs WHERE page_path = ?').run(pagePath);
    // T04186 记账：删掉的每一行都会被触发器推一次代号，提交后据此登记「这页的向量变了」
    // （changes 的类型含 bigint 档，记账只按行数走，取 Number）
    vecRowsTouched = Number(delVecs.changes);
    tx.prepare('DELETE FROM chunks WHERE page_path = ?').run(pagePath);
    const ins = tx.prepare('INSERT INTO chunks (page_path, chunk_index, content, heading, updated_at) VALUES (?, ?, ?, ?, ?)');
    chunks.forEach((c, i) => ins.run(pagePath, i, c.content, c.heading, now));
    // T04182：切分的第一步已经把该页向量删干净了（上面那条 DELETE FROM chunk_vecs），
    // 所以冲突分支必须连同 status 一起退回 pending。此前只清 attempts 不重置 status，
    // 「重切后从未重算」的页面还挂着上一轮的 'indexed'：设置页「向量覆盖 N/M 页」虚高，
    // 且与按 chunk_vecs 实际有无判定的 staleModelPages 互相矛盾（同一时刻 N 与 stale 数对不上）。
    // 唯一能把 status 改回 indexed 的入口是 savePageVectors——向量真的写进去了才算覆盖。
    tx.prepare(`INSERT INTO index_status (page_path, status, attempts, updated_at) VALUES (?, 'pending', 0, ?)
                ON CONFLICT(page_path) DO UPDATE SET status = 'pending', attempts = 0, updated_at = excluded.updated_at`).run(pagePath, now);
    tx.exec('COMMIT');
    noteVecPageMutation(dataDir, pagePath, vecRowsTouched);
  } catch (err) {
    tx.exec('ROLLBACK');
    throw err;
  }
}

/** 写入某页全部 chunk 的向量，并把该页标记为 indexed（待补清零） */
export function savePageVectors(
  dataDir: string,
  pagePath: string,
  vectors: Float32Array[],
  model: string,
): void {
  const d = getIndexDb(dataDir);
  const now = new Date().toISOString();
  d.exec('BEGIN');
  try {
    const del = d.prepare('DELETE FROM chunk_vecs WHERE page_path = ?');
    const delCount = Number(del.run(pagePath).changes);
    const ins = d.prepare('INSERT INTO chunk_vecs (page_path, chunk_index, vec, dim, model) VALUES (?, ?, ?, ?, ?)');
    vectors.forEach((v, i) => {
      // Float32Array → BLOB：固定 4 字节小端，查询端同构反序列化
      ins.run(pagePath, i, Buffer.from(v.buffer, v.byteOffset, v.byteLength), v.length, model);
    });
    const vecRowsTouched = delCount + vectors.length;
    d.prepare(`INSERT INTO index_status (page_path, status, attempts, updated_at) VALUES (?, 'indexed', 0, ?)
               ON CONFLICT(page_path) DO UPDATE SET status = 'indexed', attempts = 0, updated_at = excluded.updated_at`)
      .run(pagePath, now);
    d.exec('COMMIT');
    noteVecPageMutation(dataDir, pagePath, vecRowsTouched);
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  }
}

/** embedding 失败：累计重试计数，≤3 次 status=pending（索引待补），不阻塞摄取主流程 */
export function markIndexFailed(dataDir: string, pagePath: string): void {
  const d = getIndexDb(dataDir);
  const now = new Date().toISOString();
  d.prepare(`UPDATE index_status SET attempts = attempts + 1,
             status = CASE WHEN attempts + 1 >= 3 THEN 'pending' ELSE status END,
             updated_at = ? WHERE page_path = ?`).run(now, pagePath);
}

/** 删除页面索引（页面被删除/清空时调用，防引用跳转泄露已删除内容——NFR-4） */
export function removePageIndex(dataDir: string, pagePath: string): void {
  const d = getIndexDb(dataDir);
  d.prepare('DELETE FROM chunks WHERE page_path = ?').run(pagePath);
  const vecCount = Number(d.prepare('DELETE FROM chunk_vecs WHERE page_path = ?').run(pagePath).changes);
  d.prepare('DELETE FROM index_status WHERE page_path = ?').run(pagePath);
  noteVecPageMutation(dataDir, pagePath, vecCount);
}

/** FTS5 关键词路召回：BM25 排序 top-N。
 * 分词说明：trigram tokenizer 支持 CJK 子串匹配（默认 unicode61 会把整段中文当一个 token）。
 * trigram 的限制是查询串须 ≥3 字符——短查询与 FTS 语法错误一律降级 LIKE 扫描，保证功能可用。 */
// T04068：LIKE 的字面量匹配口径单一来源。SQLite 仅在语句显式声明 ESCAPE 时才把该字符
// 当转义符，因此「转义」与「ESCAPE 子句」必须成对出现（见 keywordRecall 两处 LIKE）。
// 转义符自身必须先替换，否则用户输入的反斜杠会变成转义符并吞掉后一个字符。
const LIKE_ESCAPE_CHAR = '\\';

export function toLikePattern(term: string): string {
  const escaped = term.replace(/[\\%_]/g, (c) => LIKE_ESCAPE_CHAR + c);
  return `%${escaped}%`;
}

export function keywordRecall(dataDir: string, query: string, limit: number): Array<ChunkRow & { score: number }> {
  const d = getIndexDb(dataDir);
  const terms = toSearchTerms(query);
  if (terms.length === 0) return [];
  if (usesLikeScan(terms, query)) return likeRecall(d, terms, limit);
  const match = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
  try {
    const rows = d.prepare(`
      SELECT c.page_path, c.chunk_index, c.content, c.heading, bm25(chunks_fts) AS score
      FROM chunks_fts f JOIN chunks c ON c.id = f.rowid
      WHERE chunks_fts MATCH ?
      ORDER BY score LIMIT ?
    `).all(match, limit) as Array<{ page_path: string; chunk_index: number; content: string; heading: string | null; score: number }>;
    return rows.map((r) => ({ pagePath: r.page_path, chunkIndex: r.chunk_index, content: r.content, heading: r.heading, score: r.score }));
  } catch {
    // FTS5 语法错误等：LIKE 兜底，不让关键词路崩溃
    // T04068：兜底分支与上方同一转义口径——历史上这里裸拼 `%${terms[0]}%`，
    // 用户输入的 %/_ 会退化成通配符（把全库当命中结果返回）。
    const rows = d.prepare(`SELECT page_path, chunk_index, content, heading FROM chunks WHERE content LIKE ? ESCAPE '${LIKE_ESCAPE_CHAR}' LIMIT ?`)
      .all(toLikePattern(terms[0]), limit) as Array<{ page_path: string; chunk_index: number; content: string; heading: string | null }>;
    return rows.map((r) => ({ pagePath: r.page_path, chunkIndex: r.chunk_index, content: r.content, heading: r.heading, score: -1 }));
  }
}

/** 短查询（trigram 需 ≥3 字符）或含 FTS 语法字符时降级 LIKE；中文两字词（最常见的搜索粒度）走此分支。 */
function usesLikeScan(terms: string[], query: string): boolean {
  return terms.some((t) => t.length < 3) || /["*()]/.test(query);
}

type LikeRow = { page_path: string; chunk_index: number; content: string; heading: string | null };

/** 逐词各取 limit 条再轮转合并：单条 OR + LIMIT 按 rowid 先到先得，
 *  高频词的前 N 个 chunk 会把低频词的页面挤出候选集（test/search-shared-keywords.test.ts R10）。 */
function mergeLikeBuckets(buckets: LikeRow[][], limit: number): LikeRow[] {
  const merged: LikeRow[] = [];
  const seen = new Set<string>();
  let i = 0;
  while (merged.length < limit) {
    let any = false;
    for (const bucket of buckets) {
      const row = bucket[i];
      if (!row) continue;
      any = true;
      const key = `${row.page_path}#${row.chunk_index}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(row);
      if (merged.length >= limit) break;
    }
    if (!any) break; // 所有词的候选都取完了
    i++;
  }
  return merged;
}

/** LIKE 降级路：T04458 与上方 FTS MATCH 分支同为 OR 语义。
 *  历史上这里是「前 3 个词 AND」——共用取词后中文查询必然产出 2-gram（全部 <3 字符）而全落进本分支，
 *  AND 会让「两个概念分处相邻两节」的页面整页召回不到，同一查询在索引可用/不可用时给出不同召回集。
 *  注：放在 keywordRecall 之后是为了让 T04068 源码守卫（只切该函数到「向量路召回」之间）能覆盖两处 LIKE。 */
function likeRecall(d: SyncDb, terms: string[], limit: number): Array<ChunkRow & { score: number }> {
  const stmt = d.prepare(`
    SELECT page_path, chunk_index, content, heading FROM chunks WHERE content LIKE ? ESCAPE '${LIKE_ESCAPE_CHAR}' LIMIT ?
  `);
  const buckets = terms.map((t) => stmt.all(toLikePattern(t), limit) as LikeRow[]);
  return mergeLikeBuckets(buckets, limit)
    .map((r) => ({ pagePath: r.page_path, chunkIndex: r.chunk_index, content: r.content, heading: r.heading, score: -1 }));
}

/** 向量路召回：与查询向量做余弦相似度，top-N。无向量数据时返回空（语义路自动关闭）
 *  T04067：model 是召回口径的一部分。dim 相同不代表语义空间相同——切换 embedding 模型后，
 *  旧模型向量与新查询向量做余弦会得到「看似很高」的分数并排在前面。传入 model 时只召回同模型向量；
 *  不传保持旧口径（供尚未确定模型的场景与测试使用）。 */
export function vectorRecall(
  dataDir: string,
  queryVec: Float32Array,
  limit: number,
  model?: string,
): Array<ChunkRow & { similarity: number }> {
  const d = getIndexDb(dataDir);
  if (queryVec.length === 0 || limit <= 0) return [];
  const top = recallCandidates(d, dataDir, queryVec, limit, model);
  if (top.length === 0) return [];
  return attachChunkContents(d, top);
}

const vectorPathFailureWarned = new Set<string>();

/** 语义路失败留一条可观测记录（按原因去重）。SAB 分配失败、worker 初始化、预算越界这些
 *  新增失败面都从这里过，别再重演「一行坏数据/一次分配失败把整条语义路静默关掉」。 */
export function warnVectorRecallFailure(err: unknown): void {
  const code = (err as NodeJS.ErrnoException)?.code;
  const reason = err instanceof Error ? `${code ?? err.name}: ${err.message}` : String(err);
  if (vectorPathFailureWarned.has(reason)) return;
  vectorPathFailureWarned.add(reason);
  console.warn(`[vector-recall] 语义路已跳过（关键词路兜底）：${reason}`);
}

// ── T04069 向量召回加速：进程内向量矩阵缓存 ────────────────────────────────
// 方案取舍：ticket 的首选是 sqlite-vec 下推，但它要随包分发平台相关的扩展二进制
// （node:sqlite 还得显式开 enableLoadExtension），与本项目「单机零安装 / 单文件发布」路线冲突，
// 故采纳备选：进程内缓存向量矩阵。两处收益都被 vector-recall-bench.test.ts 实测锁住——
//   1. 向量不再每次查询重新反序列化成 Float32Array（只有 chunk_vecs 变更后的首次查询重建）；
//   2. 正文不再随全表 JOIN 物化。旧实现为拿 top-N 把每个分块的 content 都读进内存
//      （万级 chunk 单次查询十几 MB 的临时大对象，且落在 Fastify 请求线程上），
//      现在只对最终 top-N 回表取正文。
// 一致性口径：缓存是否过期只认库内的 vec_gen 代号（见 getIndexDb 的触发器），本模块不自建脏标记。
// T04186 补算期增量：代号仍是唯一判据，只是「代号变了」之后的动作分两档——
// 本进程记得住是哪些页面改动过（savePageVectors/replacePageChunks/removePageIndex 的记账），
// 就只摘掉这些页面的槽位并按 rowid 追加其现存行；记不住（旁路裸 SQL、批量超过账本上限）
// 仍走原来的整目录重建。增量不是第二套失效判据，只是重建的等价快路径。
// 近似性：仍是精确余弦（不做 ANN 截断），与暴力扫描的结果逐条一致——T04069 验收要求
// top-10 重合率 ≥90%，实测为 100%（见 bench 用例）。
// 规模上界：缓存总量受 WIKI_VECTOR_CACHE_MAX_MB 约束，未显式设置时按库内 dim×count 自动估算
// （默认 128MB 起步，最高 512MB；T08799）。超预算的这一次不缓存、直接逐行扫（结果一致，
// 只是每次重新反序列化）——宁可不快，也不把常驻内存推到无上限。

/** 一行向量记录（冷路径取数形状；正文不在这里取，见 attachChunkContents） */
interface VectorRow {
  page_path: string;
  chunk_index: number;
  vec: Buffer;
}

interface VectorCandidate {
  pagePath: string;
  chunkIndex: number;
  similarity: number;
}

/** 某 (model, dim) 口径下的向量矩阵：展平存储，点积落在连续内存上 */
interface VectorMatrix {
  dim: number;
  count: number;
  /** 已分配行数（≥ count）：尾部预留空间让增量追加就地写，避免每次补算都整块重新分配。
   *  记账按 capacity 而不是 count——预留在内存里是真的（H2：峰值口径必须按真实分配算）。 */
  capacity: number;
  /** capacity × dim 行优先；是副本而非引用 SQLite 返回的 Buffer（不把整批 BLOB 挂在缓存上） */
  data: Float32Array;
  /** 各向量 L2 范数（建矩阵时算一次，查询时不再重复开方累加）。
   *  必须是 Float64：范数存成 Float32 会让商在小数第 8 位就与旧实现分岔——
   *  分数是排序键，容不得这一档精度损失（vector-recall-cache.test.ts 逐条比对能抓到）。 */
  norms: Float64Array;
  pagePaths: string[];
  chunkIndexes: Int32Array;
  bytes: number;
}

interface DirVectorCache {
  /** 建这批矩阵时的 vec_gen 代号 */
  gen: number;
  /** 该目录已缓存的向量字节数（用于总量记账） */
  bytes: number;
  /** 该目录当前生效的缓存预算（T08799：env 未显式设置时按库内需求自动估算） */
  budgetBytes: number;
  /** key = `${model ?? ''}\0${dim}`：不同模型/不同维度是不可比的两套向量空间 */
  matrices: Map<string, VectorMatrix>;
  /** T04186：自 gen 之后本进程改动过向量的页面（集合即可，追加次序由 rowid 决定）。 */
  pendingPages: Set<string>;
  /** T04474：待同步页集合超过失效预算（MAX_PENDING_VEC_PAGES）时置位——弃账粒度从「整本账」
   *  降到「块」：不再弃账整目录重建，而是保留账本、查询侧只重建脏块（干净块整块搬运）。
   *  消化一轮增量后复位。 */
  pendingOverflow: boolean;
  /** 记账口径下这些改动应当把代号推进到的值（chunk_vecs 每行增删改由触发器推 1） */
  expectGen: number;
}

/** 失效预算：待同步页集合超过它，弃账粒度从「整本账」降到「块」（T04474）——
 *  不再 null 整本账退回整目录重建，而是保留账本、查询侧只重建脏块、干净块整块搬运。
 *  与 IN(...) 分批大小语义无关，后者已拆成 VEC_IN_BATCH_SIZE。 */
const MAX_PENDING_VEC_PAGES = 400;

/** 块级失效的矩阵行分块粒度：按 rowid 区间（= 展平数组的位置区间）把矩阵切成块，
 *  脏块逐行摘旧贴新、干净块整块 memcpy 保留。块大小只影响搬运成本，不影响结果与行序。 */
const VEC_BLOCK_ROWS = 256;

/** listPageVectorRows 的 IN(...) 绑定参数分批大小：受 SQLite SQLITE_MAX_VARIABLE_NUMBER 约束，
 *  与失效预算（MAX_PENDING_VEC_PAGES）是两回事——调低账本上限不再连带把分批变小（T04474 拆耦合）。 */
const VEC_IN_BATCH_SIZE = 999;

const DEFAULT_VECTOR_CACHE_MB = 128;
/** 自动预算上限：再高就不是「缓存」而是把个人机内存当向量库用；超出仍走流式退路并告警。 */
const MAX_AUTO_VECTOR_CACHE_MB = 512;
/** 需求上浮系数：矩阵外还有页面路径、Map/数组头与临时分配，按 25% 留余量。 */
const AUTO_VECTOR_CACHE_HEADROOM = 1.25;
const vectorCaches = new Map<string, DirVectorCache>();
let cachedVectorBytes = 0;
const vectorCacheCounters = { hits: 0, rebuilds: 0, oversizeScans: 0, incrementalPages: 0 };
/** 同一目录/同一预算只告警一次，避免每次查询刷日志 */
const autoBudgetWarned = new Map<string, number>();

function vectorCacheEnabled(): boolean {
  // 关掉缓存即可与改造前逐行对照（单改动 A/B 归因用），不改变结果只改变快慢
  return process.env.WIKI_VECTOR_CACHE !== '0';
}

/** 显式配置的合法上界：再大就不是缓存，而是让建矩阵直接抛 RangeError 把整条语义路关掉。 */
const MAX_VECTOR_CACHE_MB_ENV = 2048;
const envBudgetWarned = new Set<string>();

/** 显式配置优先；未配置返回 null，交给自动估算。0 是合法值（强制不缓存）。
 *  其余值夹到 [1, MAX_VECTOR_CACHE_MB_ENV]：0.5 直接 floor 成 0 会静默关闭缓存，
 *  1e9 会在 new SharedArrayBuffer 时抛 RangeError（被语义路 catch 吞成「没有结果」）。 */
function envVectorCacheBudgetBytes(): number | null {
  const raw = process.env.WIKI_VECTOR_CACHE_MAX_MB;
  if (raw === undefined || raw === '') return null;
  const mb = Number(raw);
  if (!Number.isFinite(mb) || mb < 0) return null;
  if (mb === 0) return 0;
  const clamped = Math.min(MAX_VECTOR_CACHE_MB_ENV, Math.max(1, Math.floor(mb)));
  if (clamped !== mb && !envBudgetWarned.has(raw)) {
    envBudgetWarned.add(raw);
    console.warn(`[vector-cache] WIKI_VECTOR_CACHE_MAX_MB=${raw} 已夹到 ${clamped}MB（允许 0 或 1~${MAX_VECTOR_CACHE_MB_ENV}）`);
  }
  return clamped * 1024 * 1024;
}

/** 按库内实际 dim×count 估算「全部向量常驻」需要的字节数。
 *  单条口径与 bytesPerVector 一致（float32 本体 + float64 范数 + int32 分块号），
 *  另加 12 bytes 的页面路径/矩阵头摊销；只读聚合，不碰 BLOB。 */
function estimateVectorCacheDemandBytes(dataDir: string): number {
  try {
    const d = getIndexDb(dataDir);
    const rows = d.prepare('SELECT dim, COUNT(*) AS n FROM chunk_vecs GROUP BY dim').all() as Array<{ dim: number; n: number }>;
    let total = 0;
    for (const row of rows) {
      if (!Number.isFinite(row.dim) || row.dim <= 0 || row.n <= 0) continue;
      total += row.n * (row.dim * 4 + 12);
    }
    return total;
  } catch {
    // 库尚未建表/正在迁移：按默认预算走，不影响查询
    return 0;
  }
}

/** 自动预算：默认 128MB 起步，按需求×1.25 向上取整到 MB，最高 512MB。
 *  3072 维 × 20,800 条约需 255.8MB，×1.25≈320MB，可整目录缓存；
 *  超过 512MB 的库仍会流式退化，此时告警提示用户显式设置更大的值。 */
function autoVectorCacheBudgetBytes(dataDir: string): number {
  const base = DEFAULT_VECTOR_CACHE_MB * 1024 * 1024;
  const demand = estimateVectorCacheDemandBytes(dataDir);
  if (demand <= base) return base;
  const mb = Math.ceil((demand * AUTO_VECTOR_CACHE_HEADROOM) / (1024 * 1024));
  const budget = Math.min(Math.max(DEFAULT_VECTOR_CACHE_MB, mb), MAX_AUTO_VECTOR_CACHE_MB) * 1024 * 1024;
  if (autoBudgetWarned.get(dataDir) !== budget) {
    autoBudgetWarned.set(dataDir, budget);
    const demandMb = (demand / (1024 * 1024)).toFixed(1);
    console.warn(
      `[vector-cache] 自动预算 ${budget / (1024 * 1024)}MB（库内需求 ${demandMb}MB，默认 ${DEFAULT_VECTOR_CACHE_MB}MB）` +
        (demand * AUTO_VECTOR_CACHE_HEADROOM > budget ? '；已到自动上限，超出部分仍走流式扫描' : ''),
    );
  }
  return budget;
}

/** 取某目录的预算：显式 env 永远优先；否则用目录创建/换代时算好的自动值。 */
function vectorCacheBudgetBytes(dataDir?: string): number {
  const env = envVectorCacheBudgetBytes();
  if (env !== null) return env;
  if (!dataDir) return DEFAULT_VECTOR_CACHE_MB * 1024 * 1024;
  const dir = vectorCaches.get(dataDir);
  return dir ? dir.budgetBytes : autoVectorCacheBudgetBytes(dataDir);
}

/** 丢弃某目录的向量缓存（代号变化 / 连接释放） */
function dropDirCache(dataDir: string): void {
  const dir = vectorCaches.get(dataDir);
  if (!dir) return;
  cachedVectorBytes -= dir.bytes;
  vectorCaches.delete(dataDir);
  // 目录已不存在，自动预算的「只告警一次」记录一并清掉：临时目录反复创建时不残留小对象
  autoBudgetWarned.delete(dataDir);
}

/** 清空全部向量缓存（closeIndexDb 与测试用） */
export function resetVectorCache(): void {
  vectorCaches.clear();
  cachedVectorBytes = 0;
  autoBudgetWarned.clear();
  envBudgetWarned.clear();
  vectorPathFailureWarned.clear();
  vectorCacheCounters.hits = 0;
  vectorCacheCounters.rebuilds = 0;
  vectorCacheCounters.oversizeScans = 0;
  vectorCacheCounters.incrementalPages = 0;
  disposeVectorWorkerPool();
}

/** 向量缓存观测读数（诊断与性能用例用；不暴露到任何用户界面） */
export function getVectorCacheStats(): {
  dirs: number;
  matrices: number;
  vectors: number;
  bytes: number;
  budgetBytes: number;
  hits: number;
  rebuilds: number;
  oversizeScans: number;
  incrementalPages: number;
} {
  let matrices = 0;
  let vectors = 0;
  const envBudget = envVectorCacheBudgetBytes();
  let budgetBytes = envBudget ?? DEFAULT_VECTOR_CACHE_MB * 1024 * 1024;
  for (const dir of vectorCaches.values()) {
    matrices += dir.matrices.size;
    for (const m of dir.matrices.values()) vectors += m.count;
    // 多目录时报告最大值，保证 bytes <= budgetBytes 的全局观测仍成立；显式 env 永远优先
    if (envBudget === null) budgetBytes = Math.max(budgetBytes, dir.budgetBytes);
  }
  return {
    dirs: vectorCaches.size,
    matrices,
    vectors,
    bytes: cachedVectorBytes,
    budgetBytes,
    hits: vectorCacheCounters.hits,
    rebuilds: vectorCacheCounters.rebuilds,
    oversizeScans: vectorCacheCounters.oversizeScans,
    // 增量同步消化掉的页面数（T04186：验收用例用它确认「快」来自增量而非重建）
    incrementalPages: vectorCacheCounters.incrementalPages,
  };
}

/** 读库内的向量变更代号（主键单行查询，微秒级）；表里没有行按 0 计 */
function readVecGen(d: SyncDb): number {
  const row = d.prepare('SELECT gen FROM vec_gen WHERE id = 1').get() as { gen: number | null } | undefined;
  return typeof row?.gen === 'number' ? row.gen : 0;
}

// ── T04186 补算期增量同步 ──────────────────────────────────────────────────
// 批量补算（懒索引边写边查、重建索引按钮）时每次写入都会把代号推高，改造前每一次紧跟的
// 查询都要整目录重建矩阵：本机实测 10400 条 × 256 维每轮 70.6ms，而纯热查询只要 5.0ms。
// 本进程知道自己改了哪些页面，就只摘那几个页面的槽位再追加它们现存的行——
// 结果与全量重建逐条一致（行序论证见 reshapeMatrix），成本从「反序列化全库」降到「搬一次内存」。

/** 写入侧记账：本模块的向量写函数在事务提交后登记「这页的向量变了、代号应推几格」。
 *  没有该目录缓存时不记（那种情况下下一次查询本来就是全量新建，账是多余的）。
 *  代号每行增删改推一格，与库内触发器同式；账对不上即说明存在旁路裸 SQL
 *  （重建索引的整表 DELETE、脚本里的裸 UPDATE），退回整目录重建——
 *  增量只是重建的等价快路径，不是第二套失效判据。 */
function noteVecPageMutation(dataDir: string, pagePath: string, vecRowsTouched: number): void {
  if (vecRowsTouched <= 0) return; // 没碰到向量行 → 代号一格没动（重切分但本页从未有向量）
  const dir = vectorCaches.get(dataDir);
  if (!dir) return;
  dir.expectGen += vecRowsTouched;
  dir.pendingPages.add(pagePath);
  // T04474：超阈不再整本弃账（那会退回整目录重建）；保留账本、标记块级失效，
  // 查询侧只重建脏块、干净块不动。账本仍由 expectGen 对账，旁路裸写照样退回重建。
  if (dir.pendingPages.size > MAX_PENDING_VEC_PAGES) dir.pendingOverflow = true;
}

/** 待同步页面在库中现存的向量行（rid 定次序，model/dim 决定落到哪一份矩阵） */
interface PendingVecRow {
  rid: number;
  page_path: string;
  chunk_index: number;
  vec: Buffer;
  dim: number;
  model: string;
}

/** 取待同步页面现存的向量行：与全量扫描同一 JOIN 存活口径（正文缺席的向量不参与召回）、
 *  同一 rowid 行序；分批 IN 查询避开绑定参数上限。 */
function listPageVectorRows(d: SyncDb, pages: string[]): PendingVecRow[] {
  const out: PendingVecRow[] = [];
  for (let i = 0; i < pages.length; i += VEC_IN_BATCH_SIZE) {
    const slice = pages.slice(i, i + VEC_IN_BATCH_SIZE);
    const rows = (d
      .prepare(`
        SELECT v.rowid AS rid, v.page_path AS page_path, v.chunk_index AS chunk_index, v.vec AS vec, v.dim AS dim, v.model AS model
        FROM chunk_vecs v CROSS JOIN chunks c ON c.page_path = v.page_path AND c.chunk_index = v.chunk_index
        WHERE v.page_path IN (${slice.map(() => '?').join(', ')})
        ORDER BY v.rowid
      `)
      .all(...slice) as unknown as PendingVecRow[]);
    out.push(...rows);
  }
  out.sort((a, b) => a.rid - b.rid); // 分批各自有序，合并后全局再钉一次
  return out;
}

/** 冷路径取数 SQL：只取向量与定位键，不取正文。
 *  CROSS JOIN 是刻意写法——SQLite 对它的约定是「不得交换左右表」，
 *  配合 ORDER BY v.rowid 把行序钉死在 chunk_vecs 的插入序上：
 *  同分向量的先后次序由此决定，换计划就会换并列名次，结果不可复现。 */
function vectorScanSql(model?: string): string {
  const conditions = ['v.dim = ?'];
  if (model) conditions.push('v.model = ?');
  return `
    SELECT v.page_path AS page_path, v.chunk_index AS chunk_index, v.vec AS vec
    FROM chunk_vecs v CROSS JOIN chunks c ON c.page_path = v.page_path AND c.chunk_index = v.chunk_index
    WHERE ${conditions.join(' AND ')}
    ORDER BY v.rowid
  `;
}

function vectorScanParams(d2: Float32Array, model?: string): Array<string | number> {
  return model ? [d2.length, model] : [d2.length];
}

/** 单条向量的缓存占用（向量本体 float32 + 范数 float64 + 分块号 int32；页面路径字符串另计） */
function bytesPerVector(dim: number): number {
  return dim * 4 + 8 + 4;
}

/** 该口径下的向量行数（用于建矩阵前估算内存，不碰 BLOB） */
function countVectorsForRecall(d: SyncDb, model: string | undefined, dim: number): number {
  const conditions = ['v.dim = ?'];
  const params: Array<string | number> = [dim];
  if (model) {
    conditions.push('v.model = ?');
    params.push(model);
  }
  const row = d.prepare(
    `SELECT COUNT(*) AS n FROM chunk_vecs v CROSS JOIN chunks c ON c.page_path = v.page_path AND c.chunk_index = v.chunk_index WHERE ${conditions.join(' AND ')}`,
  ).get(...params) as { n: number };
  return row.n;
}

/** 稳定 top-K：相似度降序，同分保留先到者（即行序靠前者），与「全表打分 + 稳定排序」结果逐条一致。
 *  limit 未满时先收，满了才与末位比较——因此零分/负分候选在不足 K 条时照样返回（旧口径如此）。 */
function keepTopK(top: VectorCandidate[], cand: VectorCandidate, limit: number): void {
  if (limit <= 0) return; // 防御：内部函数，别让 limit=0/-1 变成 top[-1] 的 RangeError
  if (top.length >= limit && cand.similarity <= top[limit - 1].similarity) return;
  if (top.length >= limit) top.length = limit - 1;
  let at = top.length;
  while (at > 0 && top[at - 1].similarity < cand.similarity) at--;
  top.splice(at, 0, cand);
}

/** 由向量行构建矩阵副本。长度与 dim 不符的 BLOB 视为脏数据跳过（旧实现会在建视图时抛
 *  RangeError，被 hybridSearch 的 catch 吞成「整条语义路静默关闭」——显式丢一行比丢一路好）。
 *  capacityHint 给出尾部预留：懒索引边写边查时大多数追加可以就地写，不必整块重新分配。 */
function buildMatrix(rows: Iterable<VectorRow>, dim: number, capacityHint: number): VectorMatrix {
  const list = Array.isArray(rows) ? rows : [...rows];
  const count = list.length;
  const capacity = Math.max(count, capacityHint);
  // T08819：矩阵本体用 SharedArrayBuffer，高维并行打分可零拷贝交给 worker；
  // 普通 Float32Array 的 API 完全一致，小维度逐条路径不受影响。
  const data = new Float32Array(new SharedArrayBuffer(capacity * dim * 4));
  const norms = new Float64Array(new SharedArrayBuffer(capacity * 8));
  const pagePaths: string[] = new Array(capacity);
  const chunkIndexes = new Int32Array(capacity);
  let filled = 0;
  for (const r of list) {
    if (r.vec.byteLength < dim * 4) continue;
    // Buffer 可能来自共享内存池（byteOffset 非 4 对齐），此时先复制再建视图
    const buf = r.vec.byteOffset % 4 === 0 ? r.vec : Buffer.from(r.vec);
    const src = new Float32Array(buf.buffer, buf.byteOffset, dim);
    const off = filled * dim;
    let sq = 0;
    for (let k = 0; k < dim; k++) {
      const v = src[k];
      data[off + k] = v;
      sq += v * v;
    }
    norms[filled] = Math.sqrt(sq);
    pagePaths[filled] = r.page_path;
    chunkIndexes[filled] = r.chunk_index;
    filled++;
  }
  return {
    dim,
    count: filled,
    capacity,
    data,
    norms,
    pagePaths,
    chunkIndexes,
    bytes: capacity * bytesPerVector(dim),
  };
}

/** 摘掉待同步页面的槽位，再把它们现存的行追加到尾部。
 *  追加后的行序与「全表按 rowid 重扫」逐条一致：一页的向量每次写都是先整页删再插，
 *  故待同步页面的现存行必产自本次同步之后，rowid 单调递增即大于所有保留行的 rowid，
 *  而保留行彼此次序不变——「保留段原序 + 新行按 rowid 排在尾部」正是全表扫描的次序，
 *  同分并列名次（keepTopK 的先到先得）因而也与重建路径完全相同。
 *  这份性质还让增量幂等：中途新建的矩阵已含新行，再摘再贴结果不变。 */
/** reshapeMatrix 的输出缓冲：按最大容量（旧行 + 新增行）一次分配，最后按 filled 截断。 */
interface MatrixBuffers {
  data: Float32Array;
  norms: Float64Array;
  pagePaths: string[];
  chunkIndexes: Int32Array;
}

function allocMatrixBuffers(capacity: number, dim: number): MatrixBuffers {
  return {
    data: new Float32Array(new SharedArrayBuffer(capacity * dim * 4)),
    norms: new Float64Array(new SharedArrayBuffer(capacity * 8)),
    pagePaths: new Array<string>(capacity),
    chunkIndexes: new Int32Array(capacity),
  };
}

/** 纯新增形态（dropped === 0）：整块搬运旧矩阵，不逐个比较页面名。
 *  按 count 截断拷贝：新容量可能小于旧容量（预算变小后的重分配），整块 set 会因长度不等抛 RangeError。 */
function copyMatrixWhole(m: VectorMatrix, out: MatrixBuffers): number {
  out.data.set(m.data.subarray(0, m.count * m.dim), 0);
  out.norms.set(m.norms.subarray(0, m.count), 0);
  for (let i = 0; i < m.count; i++) {
    out.pagePaths[i] = m.pagePaths[i];
    out.chunkIndexes[i] = m.chunkIndexes[i];
  }
  return m.count;
}

/** 块内是否存在待同步页（这类页的 chunk 要重建，整块不能整体拷贝） */
function blockIsDirty(m: VectorMatrix, droppedPages: Set<string>, base: number, end: number): boolean {
  for (let i = base; i < end; i++) {
    if (droppedPages.has(m.pagePaths[i])) return true;
  }
  return false;
}

/** 干净块：整段 memcpy 向量与范数，元数据逐行顺序搬运 */
function copyCleanBlock(m: VectorMatrix, out: MatrixBuffers, base: number, end: number, filled: number): number {
  const dim = m.dim;
  out.data.set(m.data.subarray(base * dim, end * dim), filled * dim);
  out.norms.set(m.norms.subarray(base, end), filled);
  for (let i = base; i < end; i++) {
    out.pagePaths[filled] = m.pagePaths[i];
    out.chunkIndexes[filled] = m.chunkIndexes[i];
    filled++;
  }
  return filled;
}

/** 脏块：逐行摘掉待重建的行（行序不变，新行仍在尾部按 rowid 追加） */
function copyDirtyBlock(
  m: VectorMatrix,
  droppedPages: Set<string>,
  out: MatrixBuffers,
  base: number,
  end: number,
  filled: number,
): number {
  const dim = m.dim;
  for (let i = base; i < end; i++) {
    if (droppedPages.has(m.pagePaths[i])) continue;
    out.data.set(m.data.subarray(i * dim, (i + 1) * dim), filled * dim);
    out.norms[filled] = m.norms[i];
    out.pagePaths[filled] = m.pagePaths[i];
    out.chunkIndexes[filled] = m.chunkIndexes[i];
    filled++;
  }
  return filled;
}

/** T04474 块级失效：按 rowid 区间（数组位置区间）把旧矩阵切成块。
 *  干净块（不含待同步页）整块 memcpy 保留；脏块逐行摘掉旧 rowid 区间的行。
 *  块内行序、块间次序都不变，新行仍在尾部按 rowid 追加，故与全表重扫逐条一致。 */
function copyMatrixByBlocks(m: VectorMatrix, droppedPages: Set<string>, out: MatrixBuffers): number {
  let filled = 0;
  for (let base = 0; base < m.count; base += VEC_BLOCK_ROWS) {
    const end = Math.min(base + VEC_BLOCK_ROWS, m.count);
    filled = blockIsDirty(m, droppedPages, base, end)
      ? copyDirtyBlock(m, droppedPages, out, base, end, filled)
      : copyCleanBlock(m, out, base, end, filled);
  }
  return filled;
}

/** 逐行摘除形态：无块级定位信息时按行过滤，保留行序不变。 */
function copyMatrixRowwise(m: VectorMatrix, droppedPages: Set<string>, out: MatrixBuffers): number {
  const dim = m.dim;
  let filled = 0;
  for (let i = 0; i < m.count; i++) {
    if (droppedPages.has(m.pagePaths[i])) continue;
    out.data.set(m.data.subarray(i * dim, (i + 1) * dim), filled * dim);
    out.norms[filled] = m.norms[i];
    out.pagePaths[filled] = m.pagePaths[i];
    out.chunkIndexes[filled] = m.chunkIndexes[i];
    filled++;
  }
  return filled;
}

/** 把待同步页面现存的行追加到尾部；脏 BLOB 与 buildMatrix 同口径只丢这一行。 */
function appendPendingAdds(adds: PendingVecRow[], dim: number, out: MatrixBuffers, start: number): number {
  let filled = start;
  for (const r of adds) {
    if (r.vec.byteLength < dim * 4) continue;
    // Buffer 可能来自共享内存池（byteOffset 非 4 对齐），此时先复制再建视图
    const buf = r.vec.byteOffset % 4 === 0 ? r.vec : Buffer.from(r.vec);
    const src = new Float32Array(buf.buffer, buf.byteOffset, dim);
    const off = filled * dim;
    let sq = 0;
    for (let k = 0; k < dim; k++) {
      const v = src[k];
      out.data[off + k] = v;
      sq += v * v;
    }
    out.norms[filled] = Math.sqrt(sq);
    out.pagePaths[filled] = r.page_path;
    out.chunkIndexes[filled] = r.chunk_index;
    filled++;
  }
  return filled;
}

function reshapeMatrix(
  m: VectorMatrix,
  droppedPages: Set<string>,
  adds: PendingVecRow[],
  dropped: number,
  blockMode: boolean,
  capacity: number,
): VectorMatrix {
  const dim = m.dim;
  const out = allocMatrixBuffers(capacity, dim);
  let filled: number;
  if (dropped === 0) {
    filled = copyMatrixWhole(m, out);
  } else if (blockMode) {
    filled = copyMatrixByBlocks(m, droppedPages, out);
  } else {
    filled = copyMatrixRowwise(m, droppedPages, out);
  }
  filled = appendPendingAdds(adds, dim, out, filled);
  return {
    dim,
    count: filled,
    capacity,
    data: out.data,
    norms: out.norms,
    pagePaths: out.pagePaths,
    chunkIndexes: out.chunkIndexes,
    bytes: capacity * bytesPerVector(dim),
  };
}

/** 尾部预留系数：懒索引一次只补几页，按 12.5% + 64 行的余量开容量，
 *  连续追加绝大多数轮次可就地写，不再每次 copy 整块（H2 的峰值主要来自这次重分配）。 */
const VECTOR_CAPACITY_HEADROOM = 1.125;
const VECTOR_CAPACITY_MIN_SLACK = 64;

/** 给重分配选一个容量：至少装得下 minRows，最多不超过「本矩阵可用预算」能放下的行数。
 *  预算放不下时返回 minRows（后续峰值守卫会拒绝这次重分配，让调用方退回整目录重建）。 */
function nextMatrixCapacity(m: VectorMatrix, minRows: number, availableBytes: number, dim: number): number {
  const rowBytes = bytesPerVector(dim);
  const maxRows = Math.max(minRows, Math.floor(availableBytes / rowBytes));
  const grown = Math.ceil(minRows * VECTOR_CAPACITY_HEADROOM) + VECTOR_CAPACITY_MIN_SLACK;
  return Math.min(maxRows, Math.max(minRows, grown));
}

/** 一轮增量里单个矩阵的处置计划：能就地追加就不分配新矩阵（峰值只来自真正的重分配）。 */
interface PendingVecPlan {
  key: string;
  matrix: VectorMatrix;
  dim: number;
  dropped: number;
  adds: PendingVecRow[];
  inPlace: boolean;
  /** 重分配的目标容量（就地追加时为 0） */
  nextCapacity: number;
}

/** 把记账到的页面改动应用到已缓存矩阵。返回 false = 增量做不了（账对不上 / 会超内存预算），
 *  由调用方按原口径整目录重建。 */
function applyPendingVecOps(d: SyncDb, dir: DirVectorCache, gen: number): boolean {
  const pages = dir.pendingPages;
  if (dir.expectGen !== gen) return false;
  if (pages.size === 0) {
    dir.gen = gen;
    return true;
  }
  const rows = listPageVectorRows(d, [...pages]);
  const plans: PendingVecPlan[] = [];
  for (const [key, matrix] of dir.matrices) {
    const sep = key.indexOf('\u0000');
    const modelOfKey = key.slice(0, sep);
    const dim = Number(key.slice(sep + 1));
    let dropped = 0;
    for (let i = 0; i < matrix.count; i++) if (pages.has(matrix.pagePaths[i])) dropped++;
    // 空 model 段 = 「不传 model」的全量口径矩阵，任何模型的行都属于它；指定 model 的矩阵只收同模型的行
    const adds = rows.filter((r) => r.dim === dim && (modelOfKey === '' || r.model === modelOfKey));
    if (dropped > 0 || adds.length > 0) {
      // 尾部容量够且没有要摘的行 → 就地追加，零分配（懒索引连续补算走的就是这条）
      const inPlace = dropped === 0 && matrix.count + adds.length <= matrix.capacity;
      plans.push({ key, matrix, dim, dropped, adds, inPlace, nextCapacity: 0 });
    }
  }
  const budget = envVectorCacheBudgetBytes() ?? dir.budgetBytes;
  // 峰值口径（H2）：reshape 是「先分配新矩阵、再替换旧矩阵」，两份在分配瞬间同时存活，
  // 只累加增量差会把峰值低估近一倍；就地追加不分配，不产生峰值。
  let projected = dir.bytes;
  let peak = projected;
  for (const p of plans) {
    if (p.inPlace) continue;
    const minRows = p.matrix.count - p.dropped + p.adds.length;
    p.nextCapacity = nextMatrixCapacity(p.matrix, minRows, budget - (projected - p.matrix.bytes), p.dim);
    const nextBytes = p.nextCapacity * bytesPerVector(p.dim);
    peak = Math.max(peak, projected + nextBytes);
    projected += nextBytes - p.matrix.bytes;
  }
  if (peak > budget) return false;
  for (const p of plans) {
    if (p.inPlace) {
      // 行序仍与全表重扫一致：没有摘行，新行按 rowid 追加在尾部
      p.matrix.count = appendPendingAdds(p.adds, p.dim, p.matrix, p.matrix.count);
      continue;
    }
    const next = reshapeMatrix(p.matrix, pages, p.adds, p.dropped, dir.pendingOverflow, p.nextCapacity);
    dir.bytes += next.bytes - p.matrix.bytes;
    cachedVectorBytes += next.bytes - p.matrix.bytes;
    dir.matrices.set(p.key, next);
  }
  vectorCacheCounters.incrementalPages += pages.size;
  dir.gen = gen;
  dir.pendingPages = new Set();
  dir.pendingOverflow = false;
  dir.expectGen = gen;
  return true;
}

/** 高维精确打分的门槛：默认 2048 维 / 4096 条，以下仍走逐维循环，保持小规模逐条测试的精确相等口径。
 *  env 可注入（WIKI_VECTOR_UNROLL_MIN_DIM / WIKI_VECTOR_UNROLL_MIN_COUNT）是为了让小矩阵用例也能
 *  覆盖并行路径——阈值写死常量时 CI 永远进不了这条分支，只能靠手工压测。
 *  候选剪枝（前缀粗排）在 T08799 里评估过，但合成随机向量 top-10 最低只有 90%，且加速不稳定，
 *  因此不作为默认路径发布。 */
const DEFAULT_VECTOR_UNROLL_MIN_DIM = 2048;
const DEFAULT_VECTOR_UNROLL_MIN_COUNT = 4096;

function envPositiveInt(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isInteger(raw) && raw > 0 ? raw : fallback;
}

function vectorUnrollThresholds(): { minDim: number; minCount: number } {
  return {
    minDim: envPositiveInt('WIKI_VECTOR_UNROLL_MIN_DIM', DEFAULT_VECTOR_UNROLL_MIN_DIM),
    minCount: envPositiveInt('WIKI_VECTOR_UNROLL_MIN_COUNT', DEFAULT_VECTOR_UNROLL_MIN_COUNT),
  };
}

function vectorUnrollEnabled(): boolean {
  return process.env.WIKI_VECTOR_UNROLL !== '0';
}

function isWorse(scoreA: number, idxA: number, scoreB: number, idxB: number): boolean {
  return scoreA < scoreB || (scoreA === scoreB && idxA > idxB);
}

/** 大小为 K 的「最差在根」小顶堆：根是当前候选集里最该被淘汰的那条 */
function heapPush(heapScores: Float64Array, heapIdx: Int32Array, size: number, score: number, idx: number): number {
  let at = size;
  heapScores[at] = score;
  heapIdx[at] = idx;
  while (at > 0) {
    const parent = (at - 1) >> 1;
    if (!isWorse(heapScores[at], heapIdx[at], heapScores[parent], heapIdx[parent])) break;
    const ts = heapScores[at];
    const ti = heapIdx[at];
    heapScores[at] = heapScores[parent];
    heapIdx[at] = heapIdx[parent];
    heapScores[parent] = ts;
    heapIdx[parent] = ti;
    at = parent;
  }
  return size + 1;
}

function heapReplaceRoot(heapScores: Float64Array, heapIdx: Int32Array, size: number, score: number, idx: number): void {
  heapScores[0] = score;
  heapIdx[0] = idx;
  let at = 0;
  for (;;) {
    const left = at * 2 + 1;
    if (left >= size) break;
    const right = left + 1;
    let worse = left;
    if (right < size && isWorse(heapScores[right], heapIdx[right], heapScores[left], heapIdx[left])) worse = right;
    if (!isWorse(heapScores[worse], heapIdx[worse], heapScores[at], heapIdx[at])) break;
    const ts = heapScores[at];
    const ti = heapIdx[at];
    heapScores[at] = heapScores[worse];
    heapIdx[at] = heapIdx[worse];
    heapScores[worse] = ts;
    heapIdx[worse] = ti;
    at = worse;
  }
}

/** 4 路累加的点积：主线程与 worker 共用同一份源码（worker 端由 UNROLLED_DOT_SRC 注入），
 *  避免两处手抄的循环顺序随时间漂移——那种漂移 verify 用例也发现不了。纯函数，不引用模块状态。 */
function unrolledDot4(query: Float32Array, data: Float32Array, off: number, dim: number, end4: number): number {
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  for (let k = 0; k < end4; k += 4) {
    s0 += query[k] * data[off + k];
    s1 += query[k + 1] * data[off + k + 1];
    s2 += query[k + 2] * data[off + k + 2];
    s3 += query[k + 3] * data[off + k + 3];
  }
  let dot = (s0 + s1) + (s2 + s3);
  for (let k = end4; k < dim; k++) dot += query[k] * data[off + k];
  return dot;
}

/** worker 内嵌脚本复用主线程的同一份点积源码：压缩后 toString 仍是自洽的函数表达式，
 *  只有一处实现需要维护。 */
const UNROLLED_DOT_SRC = `const unrolledDot4 = ${unrolledDot4.toString()};`;

/** 高维精排的临时缓冲：查询同步执行，复用同一组数组可避免每次查询给 limit 条候选各建对象。
 *  只增不减；进程生命周期内最多占几 KB。 */
let unrolledHeapScores = new Float64Array(0);
let unrolledHeapIdx = new Int32Array(0);

function ensureUnrolledScratch(limit: number): void {
  if (unrolledHeapScores.length < limit) {
    unrolledHeapScores = new Float64Array(limit);
    unrolledHeapIdx = new Int32Array(limit);
  }
}

/** 高维精确打分的默认快路径（T08799）：4 路累加拆开点积的依赖链，并按 limit 维护小顶堆，
 *  不预生成 count 个候选对象。数学口径仍是完整余弦，只是浮点求和顺序与逐维循环不同；
 *  小维度不走这里，逐条测试的精确相等口径不受影响。 */
function scoreMatrixUnrolled(m: VectorMatrix, queryVec: Float32Array, limit: number): VectorCandidate[] {
  const dim = m.dim;
  const data = m.data;
  const norms = m.norms;
  ensureUnrolledScratch(limit);
  const qNorm = vectorQueryNorm(queryVec, dim);
  let heapSize = 0;
  const end4 = dim - (dim % 4);
  for (let i = 0; i < m.count; i++) {
    const similarity = qNorm > 0 && norms[i] > 0 ? unrolledDot4(queryVec, data, i * dim, dim, end4) / (qNorm * norms[i]) : 0;
    if (heapSize < limit) {
      heapSize = heapPush(unrolledHeapScores, unrolledHeapIdx, heapSize, similarity, i);
    } else if (similarity > unrolledHeapScores[0] || (similarity === unrolledHeapScores[0] && i < unrolledHeapIdx[0])) {
      heapReplaceRoot(unrolledHeapScores, unrolledHeapIdx, heapSize, similarity, i);
    }
  }
  if (heapSize === 0) return [];
  const order = Array.from({ length: heapSize }, (_, j) => j);
  order.sort((a, b) => unrolledHeapScores[b] - unrolledHeapScores[a] || unrolledHeapIdx[a] - unrolledHeapIdx[b]);
  return order.map((j) => ({
    pagePath: m.pagePaths[unrolledHeapIdx[j]],
    chunkIndex: m.chunkIndexes[unrolledHeapIdx[j]],
    similarity: unrolledHeapScores[j],
  }));
}

/** T08819：高维完整余弦的 worker_threads 并行路径。主线程用 Atomics.wait 同步等结果，
 *  worker 分片执行与 4 路展开完全相同的点积顺序，各自维护 limit 小顶堆；主线程按分片
 *  顺序归并，保持「相似度降序、同分先到（行序靠前）」的稳定 top-K 口径。
 *  这不是近似：每个分片都扫完自己的全部行，合并的是各分片的精确局部队列。 */
/** 并行打分的三态结果（见 VectorWorkerPool.score 注释）。 */
type ParallelScoreOutcome =
  | { status: 'ok'; hits: VectorCandidate[] }
  | { status: 'unsupported' }
  | { status: 'failed'; reason: string };

/** 初始化轮询 / 单次等待切片：只影响「多久发现状态」，不影响结果。 */
const VECTOR_WORKER_INIT_POLL_MS = 20;
const VECTOR_WORKER_POLL_MS = 20;

/** 单次并行打分的等待上限：默认按计算量给（约 8ms/百万点积），夹在 200~1500ms；
 *  env 显式覆盖最高 5s。库越大上限越长，一次异常就退化成秒级同步阻塞（H3）。 */
const PARALLEL_TIMEOUT_MIN_MS = 200;
const PARALLEL_TIMEOUT_MAX_MS = 1500;
const PARALLEL_TIMEOUT_ENV_MAX_MS = 5000;

function parallelTimeoutMs(units: number): number {
  const raw = Number(process.env.WIKI_VECTOR_PARALLEL_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw > 0) return Math.min(PARALLEL_TIMEOUT_ENV_MAX_MS, Math.max(20, raw));
  return Math.min(PARALLEL_TIMEOUT_MAX_MS, Math.max(PARALLEL_TIMEOUT_MIN_MS, Math.ceil(units / 1_000_000) * 8));
}

const VECTOR_WORKER_MAX_LIMIT = 64;
const VECTOR_WORKER_SOURCE = `
${UNROLLED_DOT_SRC}
const { parentPort, workerData } = require('node:worker_threads');
const ctl = new Int32Array(workerData.control);
const MAX_LIMIT = ${VECTOR_WORKER_MAX_LIMIT};
const scores = new Float64Array(MAX_LIMIT);
const idxs = new Int32Array(MAX_LIMIT);
Atomics.add(ctl, 0, 1);
Atomics.notify(ctl, 0);
parentPort.on('message', (job) => {
  try {
    const data = new Float32Array(job.data, job.dataOffset, job.dataLength);
    const norms = new Float64Array(job.norms, job.normsOffset, job.normsLength);
    const query = new Float32Array(job.query, 0, job.dim);
    const outScore = new Float64Array(job.outScore);
    const outIdx = new Int32Array(job.outIdx);
    const dim = job.dim;
    const start = job.start;
    const end = job.end;
    const limit = job.limit;
    const qNorm = job.qNorm;
    const base = job.slot * MAX_LIMIT;
    const end4 = dim - (dim % 4);
    let size = 0;
    for (let i = start; i < end; i++) {
      const vn = norms[i];
      const sim = qNorm > 0 && vn > 0 ? unrolledDot4(query, data, i * dim, dim, end4) / (qNorm * vn) : 0;
      if (size < limit) {
        let at = size++;
        while (at > 0 && scores[at - 1] < sim) {
          scores[at] = scores[at - 1];
          idxs[at] = idxs[at - 1];
          at--;
        }
        scores[at] = sim;
        idxs[at] = i;
      } else if (sim > scores[limit - 1]) {
        let at = limit - 1;
        while (at > 0 && scores[at - 1] < sim) {
          scores[at] = scores[at - 1];
          idxs[at] = idxs[at - 1];
          at--;
        }
        scores[at] = sim;
        idxs[at] = i;
      }
    }
    for (let j = 0; j < limit; j++) {
      outScore[base + j] = j < size ? scores[j] : -Infinity;
      outIdx[base + j] = j < size ? idxs[j] : -1;
    }
  } catch {
    Atomics.store(ctl, 2, 1);
  } finally {
    Atomics.add(ctl, 1, 1);
    Atomics.notify(ctl, 1);
  }
});
`;

class VectorWorkerPool {
  private readonly control: Int32Array;
  private readonly outScore: Float64Array;
  private readonly outIdx: Int32Array;
  private readonly workers: Worker[] = [];
  private queryBuffer: SharedArrayBuffer | null = null;
  private readonly size: number;
  private broken = false;
  /** 三态：初始化/就绪/失败。只有 ready 才接单；初始化在后台轮询完成，请求路径不再同步等就绪（H1）。 */
  private state: 'initializing' | 'ready' | 'failed' = 'initializing';
  private failedReason = '';
  private initTimer: NodeJS.Timeout | null = null;
  private readonly initDeadline: number;
  private readonly onFailed: (reason: string) => void;

  constructor(size: number, onFailed: (reason: string) => void) {
    this.size = size;
    this.onFailed = onFailed;
    // [0] ready, [1] done, [2] error；每个 worker 只写自己的结果槽，主线程不并发读半成品
    this.control = new Int32Array(new SharedArrayBuffer(16));
    this.outScore = new Float64Array(new SharedArrayBuffer(size * VECTOR_WORKER_MAX_LIMIT * 8));
    this.outIdx = new Int32Array(new SharedArrayBuffer(size * VECTOR_WORKER_MAX_LIMIT * 4));
    this.initDeadline = Date.now() + Math.max(5000, Number(process.env.WIKI_VECTOR_WORKER_INIT_TIMEOUT_MS) || 10000);
    try {
      for (let i = 0; i < size; i++) {
        const worker = new Worker(VECTOR_WORKER_SOURCE, {
          eval: true,
          workerData: { control: this.control.buffer },
        });
        // 不阻止进程退出；查询时主线程仍会等它完成
        worker.unref();
        worker.on('error', (err) => {
          // 初始化期失败直接判失败；打分期的失败只置 broken 由等待循环收口（不在 Atomics.wait 里动线程池）
          this.broken = true;
          if (this.state === 'initializing') this.fail(`worker 启动失败：${err instanceof Error ? err.message : String(err)}`);
        });
        worker.on('exit', (code) => {
          if (code !== 0) {
            this.broken = true;
            if (this.state === 'initializing') this.fail(`worker 异常退出（code ${code}）`);
          }
        });
        this.workers.push(worker);
      }
    } catch (err) {
      this.dispose();
      throw err;
    }
    this.scheduleInitPoll();
  }

  private scheduleInitPoll(): void {
    this.initTimer = setTimeout(() => this.pollInit(), VECTOR_WORKER_INIT_POLL_MS);
    this.initTimer.unref();
  }

  /** 后台轮询就绪位：不阻塞调用线程，全部 worker 到位后才把 state 转 ready。 */
  private pollInit(): void {
    if (this.state !== 'initializing') return;
    if (this.broken) {
      this.fail(this.failedReason || 'worker 启动失败');
      return;
    }
    const ready = Atomics.load(this.control, 0);
    if (ready >= this.size) {
      this.state = 'ready';
      console.log(`[vector-parallel] worker_threads 已启用：${this.size} 线程`);
      return;
    }
    if (Date.now() >= this.initDeadline) {
      this.fail(`worker 初始化超时（${ready}/${this.size}）`);
      return;
    }
    this.scheduleInitPoll();
  }

  private fail(reason: string): void {
    if (this.state === 'failed') return;
    this.state = 'failed';
    this.failedReason = reason;
    this.disposeWorkers();
    this.onFailed(reason);
  }

  private disposeWorkers(): void {
    this.broken = true;
    if (this.initTimer) {
      clearTimeout(this.initTimer);
      this.initTimer = null;
    }
    for (const worker of this.workers) {
      worker.terminate().catch(() => {});
    }
    this.workers.length = 0;
  }

  get status(): 'initializing' | 'ready' | 'failed' {
    return this.state;
  }

  /** 执行一次分片打分。三态返回：unsupported=这条数据/参数不适合并行（调用方不必销毁池），
   *  failed=池本身坏了（调用方才销毁并冷却）。混用 null 表达两者会让 limit>64 的调用每 30s 误杀一次线程池。 */
  score(m: VectorMatrix, queryVec: Float32Array, limit: number): ParallelScoreOutcome {
    if (this.state !== 'ready' || this.broken) return { status: 'unsupported' };
    if (limit <= 0 || limit > VECTOR_WORKER_MAX_LIMIT) return { status: 'unsupported' };
    if (!(m.data.buffer instanceof SharedArrayBuffer) || !(m.norms.buffer instanceof SharedArrayBuffer)) {
      return { status: 'unsupported' };
    }
    const dim = m.dim;
    if (!this.queryBuffer || this.queryBuffer.byteLength < dim * 4) {
      this.queryBuffer = new SharedArrayBuffer(dim * 4);
    }
    const queryBuffer = this.queryBuffer;
    const qNorm = vectorQueryNorm(queryVec, dim);
    new Float32Array(queryBuffer, 0, dim).set(queryVec.subarray(0, dim));
    Atomics.store(this.control, 1, 0);
    Atomics.store(this.control, 2, 0);
    const perWorkerRows = Math.ceil(m.count / this.size);
    for (let w = 0; w < this.size; w++) {
      const start = w * perWorkerRows;
      const end = Math.min(m.count, start + perWorkerRows);
      try {
        this.workers[w].postMessage({
          // 显式传 byteOffset/length，不依赖「视图恒从 0 开始」的隐式假设
          data: m.data.buffer,
          dataOffset: m.data.byteOffset,
          dataLength: m.data.length,
          norms: m.norms.buffer,
          normsOffset: m.norms.byteOffset,
          normsLength: m.norms.length,
          query: queryBuffer,
          outScore: this.outScore.buffer,
          outIdx: this.outIdx.buffer,
          dim,
          start,
          end,
          limit,
          slot: w,
          qNorm,
        });
      } catch {
        this.broken = true;
        return { status: 'failed', reason: '消息投递失败' };
      }
    }
    const timeoutMs = parallelTimeoutMs(m.count * dim);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.broken) return { status: 'failed', reason: this.failedReason || 'worker 在打分期间退出' };
      const done = Atomics.load(this.control, 1);
      if (done >= this.size) break;
      if (Date.now() >= deadline) {
        this.broken = true;
        return { status: 'failed', reason: `等待超过 ${timeoutMs}ms` };
      }
      const remaining = Math.max(1, Math.min(VECTOR_WORKER_POLL_MS, deadline - Date.now()));
      Atomics.wait(this.control, 1, done, remaining);
    }
    if (Atomics.load(this.control, 2) !== 0) {
      this.broken = true;
      return { status: 'failed', reason: 'worker 内部错误' };
    }
    const top: VectorCandidate[] = [];
    for (let w = 0; w < this.size; w++) {
      for (let j = 0; j < limit; j++) {
        const at = w * VECTOR_WORKER_MAX_LIMIT + j;
        const idx = this.outIdx[at];
        if (idx < 0) continue;
        keepTopK(
          top,
          { pagePath: m.pagePaths[idx], chunkIndex: m.chunkIndexes[idx], similarity: this.outScore[at] },
          limit,
        );
      }
    }
    return { status: 'ok', hits: top };
  }

  dispose(): void {
    this.state = 'failed';
    this.disposeWorkers();
  }
}

let vectorWorkerPool: VectorWorkerPool | null | undefined;
let vectorWorkerRetryAt = 0;

function vectorQueryNorm(queryVec: Float32Array, dim: number): number {
  let qs = 0;
  for (let k = 0; k < dim; k++) qs += queryVec[k] * queryVec[k];
  return Math.sqrt(qs);
}

/** 默认 4 核 8 线程机器取 6 个 worker（4 物理核 + 超线程留余量）；可用 env 覆盖。
 *  WIKI_VECTOR_PARALLEL=0 或 WIKI_VECTOR_WORKERS<=1 时退回 4 路单线程。 */
function vectorParallelEnabled(): boolean {
  if (process.env.WIKI_VECTOR_PARALLEL === '0') return false;
  const raw = Number(process.env.WIKI_VECTOR_WORKERS);
  return !(Number.isFinite(raw) && raw <= 1);
}

function vectorWorkerCount(): number {
  const raw = Number(process.env.WIKI_VECTOR_WORKERS);
  if (Number.isInteger(raw) && raw >= 2) return Math.min(8, raw);
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.min(6, Math.max(2, Math.floor(cpus * 0.75)));
}

function getVectorWorkerPool(): VectorWorkerPool | null {
  if (vectorWorkerPool !== undefined) return vectorWorkerPool;
  if (Date.now() < vectorWorkerRetryAt) return null;
  try {
    // 就绪在后台轮询（H1）：这里只负责建线程与挂监听，绝不在调用线程上等 10s
    const pool = new VectorWorkerPool(vectorWorkerCount(), (reason) => {
      if (vectorWorkerPool === pool) vectorWorkerPool = undefined;
      vectorWorkerRetryAt = Date.now() + 30_000;
      console.warn(`[vector-parallel] worker_threads 初始化失败，30s 后重试：${reason}`);
    });
    vectorWorkerPool = pool;
  } catch (err) {
    vectorWorkerPool = undefined;
    const message = err instanceof Error ? err.message : String(err);
    vectorWorkerRetryAt = Date.now() + 30_000;
    console.warn(`[vector-parallel] worker_threads 初始化失败，30s 后重试：${message}`);
    return null;
  }
  return vectorWorkerPool;
}

/** 并行子系统的当前状态（诊断/测试用）：disabled / initializing / ready / failed。
 *  池由首个高维查询异步创建（非阻塞）；首个查询走单线程 4 路，后续查询才用 worker。 */
export function getVectorParallelStatus(): 'disabled' | 'initializing' | 'ready' | 'failed' {
  if (!vectorParallelEnabled()) return 'disabled';
  if (!vectorWorkerPool) return Date.now() < vectorWorkerRetryAt ? 'failed' : 'initializing';
  return vectorWorkerPool.status;
}

function disposeVectorWorkerPool(cooldown = false): void {
  vectorWorkerPool?.dispose();
  vectorWorkerPool = undefined;
  vectorWorkerRetryAt = cooldown ? Date.now() + 30_000 : 0;
}

function scoreMatrixParallel(m: VectorMatrix, queryVec: Float32Array, limit: number): VectorCandidate[] | null {
  const pool = getVectorWorkerPool();
  if (!pool) return null;
  const outcome = pool.score(m, queryVec, limit);
  if (outcome.status === 'ok') return outcome.hits;
  // unsupported 只代表「这次不适合并行」（如 limit>64），不该销毁线程池
  if (outcome.status === 'unsupported') return null;
  disposeVectorWorkerPool(true);
  console.warn(`[vector-parallel] 本轮并行打分失败，30s 内回退单线程：${outcome.reason}`);
  return null;
}

/** 对已缓存矩阵做全量精确打分（O(count × dim)，无 SQL、无正文） */
function scoreMatrix(m: VectorMatrix, queryVec: Float32Array, limit: number): VectorCandidate[] {
  const { minDim, minCount } = vectorUnrollThresholds();
  if (vectorUnrollEnabled() && m.dim >= minDim && m.count >= minCount) {
    // limit 超出 worker 上限时 score() 返回 unsupported，走单线程 4 路（不再连带销毁线程池）
    if (vectorParallelEnabled()) {
      const parallel = scoreMatrixParallel(m, queryVec, limit);
      if (parallel) return parallel;
    }
    return scoreMatrixUnrolled(m, queryVec, limit);
  }
  const top: VectorCandidate[] = [];
  const dim = m.dim;
  let qs = 0;
  for (let k = 0; k < dim; k++) qs += queryVec[k] * queryVec[k];
  const qNorm = Math.sqrt(qs);
  const data = m.data;
  const norms = m.norms;
  for (let i = 0; i < m.count; i++) {
    const off = i * dim;
    let dot = 0;
    for (let k = 0; k < dim; k++) dot += queryVec[k] * data[off + k];
    const vNorm = norms[i];
    const similarity = qNorm > 0 && vNorm > 0 ? dot / (qNorm * vNorm) : 0;
    keepTopK(top, { pagePath: m.pagePaths[i], chunkIndex: m.chunkIndexes[i], similarity }, limit);
  }
  return top;
}

/** 不缓存时的逐行打分（同一口径，只是每行现场建视图） */
function scoreRows(rows: Iterable<VectorRow>, queryVec: Float32Array, limit: number): VectorCandidate[] {
  const dim = queryVec.length;
  let qs = 0;
  for (let k = 0; k < dim; k++) qs += queryVec[k] * queryVec[k];
  const qNorm = Math.sqrt(qs);
  const top: VectorCandidate[] = [];
  for (const r of rows) {
    if (r.vec.byteLength < dim * 4) continue;
    const buf = r.vec.byteOffset % 4 === 0 ? r.vec : Buffer.from(r.vec);
    const v = new Float32Array(buf.buffer, buf.byteOffset, dim);
    let dot = 0;
    let vs = 0;
    for (let k = 0; k < dim; k++) {
      dot += queryVec[k] * v[k];
      vs += v[k] * v[k];
    }
    const vNorm = Math.sqrt(vs);
    const similarity = qNorm > 0 && vNorm > 0 ? dot / (qNorm * vNorm) : 0;
    keepTopK(top, { pagePath: r.page_path, chunkIndex: r.chunk_index, similarity }, limit);
  }
  return top;
}

/** 取 top-K 候选（走缓存或逐行扫，结果同构） */
function recallCandidates(
  d: SyncDb,
  dataDir: string,
  queryVec: Float32Array,
  limit: number,
  model?: string,
): VectorCandidate[] {
  const sql = vectorScanSql(model);
  const params = vectorScanParams(queryVec, model);
  if (!vectorCacheEnabled()) {
    return scoreRows(d.prepare(sql).iterate(...params) as unknown as Iterable<VectorRow>, queryVec, limit);
  }
  const gen = readVecGen(d);
  let dir = vectorCaches.get(dataDir);
  if (dir && dir.gen !== gen) {
    // 换代后向量规模可能变了：先按新库重算自动预算，再决定增量/重建/流式
    dir.budgetBytes = envVectorCacheBudgetBytes() ?? autoVectorCacheBudgetBytes(dataDir);
    // T04186：先看本进程记得住账否——补算期只改过几页时增量同步即可；
    // 账对不上（旁路裸写、批量已弃账）仍整目录重建，不猜哪一份还新
    if (!applyPendingVecOps(d, dir, gen)) {
      dropDirCache(dataDir);
      dir = undefined;
    }
  }
  if (!dir) {
    dir = {
      gen,
      bytes: 0,
      budgetBytes: envVectorCacheBudgetBytes() ?? autoVectorCacheBudgetBytes(dataDir),
      matrices: new Map<string, VectorMatrix>(),
      pendingPages: new Set<string>(),
      pendingOverflow: false,
      expectGen: gen,
    };
    vectorCaches.set(dataDir, dir);
  }
  const key = `${model ?? ''}\u0000${queryVec.length}`;
  const cached = dir.matrices.get(key);
  if (cached) {
    vectorCacheCounters.hits++;
    return scoreMatrix(cached, queryVec, limit);
  }
  // 先按行数估算内存再决定缓不缓存：超预算就不读矩阵，逐行扫过去打分（结果一致，只是每次都这样）
  const dim = queryVec.length;
  const rowBytes = bytesPerVector(dim);
  const estimatedRows = countVectorsForRecall(d, model, dim);
  const budgetBytes = envVectorCacheBudgetBytes() ?? dir.budgetBytes;
  // 预算口径按目录（M4）：cachedVectorBytes 是全进程合计，拿它比单目录预算会让第二个 vault 直接退化成流式
  if (dir.bytes + estimatedRows * rowBytes > budgetBytes) {
    vectorCacheCounters.oversizeScans++;
    return scoreRows(d.prepare(sql).iterate(...params) as unknown as Iterable<VectorRow>, queryVec, limit);
  }
  // 尾部预留容量：装得下就多留 12.5%+64 行，懒索引连续追加时可原地写，避免每轮整块重新分配（H2）
  // 空库不预留：64 行的最小富余会被记成真实占用，让「空向量表也缓存」的观测口径从 0 变成 1536B
  const capacityLimit = Math.max(estimatedRows, Math.floor((budgetBytes - dir.bytes) / rowBytes));
  const capacity =
    estimatedRows === 0
      ? 0
      : Math.min(
          capacityLimit,
          Math.max(estimatedRows, Math.ceil(estimatedRows * VECTOR_CAPACITY_HEADROOM) + VECTOR_CAPACITY_MIN_SLACK),
        );
  vectorCacheCounters.rebuilds++;
  const matrix = buildMatrix(d.prepare(sql).all(...params) as unknown as VectorRow[], dim, capacity);
  dir.matrices.set(key, matrix);
  dir.bytes += matrix.bytes;
  cachedVectorBytes += matrix.bytes;
  return scoreMatrix(matrix, queryVec, limit);
}

/** 只对 top-K 回表取正文（旧实现是全表 JOIN 出正文，这是每次查询最大的那块临时分配） */
function attachChunkContents(d: SyncDb, top: VectorCandidate[]): Array<ChunkRow & { similarity: number }> {
  const pages = [...new Set(top.map((t) => t.pagePath))];
  const byKey = new Map<string, { content: string; heading: string | null }>();
  // 分批取，避开 SQLite 绑定参数上限（调用方 limit 只有 20，这里是防御性上限）
  const BATCH = 400;
  for (let i = 0; i < pages.length; i += BATCH) {
    const slice = pages.slice(i, i + BATCH);
    const placeholders = slice.map(() => '?').join(', ');
    const rows = d.prepare(
      `SELECT page_path, chunk_index, content, heading FROM chunks WHERE page_path IN (${placeholders})`,
    ).all(...slice) as Array<{ page_path: string; chunk_index: number; content: string; heading: string | null }>;
    for (const r of rows) byKey.set(`${r.page_path}\u0000${r.chunk_index}`, { content: r.content, heading: r.heading });
  }
  const out: Array<ChunkRow & { similarity: number }> = [];
  for (const t of top) {
    const hit = byKey.get(`${t.pagePath}\u0000${t.chunkIndex}`);
    // 取不到正文说明 chunk 被外部删了而向量还留着（top-K 是与 chunks JOIN 后算的，正常不会发生）：
    // 与旧实现的 INNER JOIN 同口径——该条不出现在结果里
    if (!hit) continue;
    out.push({ pagePath: t.pagePath, chunkIndex: t.chunkIndex, content: hit.content, heading: hit.heading, similarity: t.similarity });
  }
  return out;
}

/** 索引状态统计（设置页展示：已索引/待补页面数） */
export function getIndexStatus(dataDir: string): IndexStatus {
  const d = getIndexDb(dataDir);
  const indexed = (d.prepare(`SELECT COUNT(*) AS n FROM index_status WHERE status = 'indexed'`).get() as { n: number }).n;
  const pending = (d.prepare(`SELECT COUNT(*) AS n FROM index_status WHERE status = 'pending'`).get() as { n: number }).n;
  const chunks = (d.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n;
  return { indexedPages: indexed, pendingPages: pending, totalChunks: chunks };
}

/** 逐页索引状态（T04073 覆盖统计的数据源）：页面路径 → 状态与重试次数。
 *  只含 index_status 里有行的页面——「从未入索引」的页面在这里不存在，分母要由调用方按 vault 清单算。 */
export function listPageIndexStates(dataDir: string): Map<string, { status: string; attempts: number }> {
  const d = getIndexDb(dataDir);
  const rows = d.prepare('SELECT page_path, status, attempts FROM index_status').all() as Array<{ page_path: string; status: string; attempts: number }>;
  return new Map(rows.map((r) => [r.page_path, { status: r.status, attempts: r.attempts }]));
}

/** 索引变更代号（覆盖统计缓存的键成分）：任何一次影响「哪些页已覆盖/待补/失败」的写入都会推高其中至少一项。
 *  四项来源：
 *    chunks 行数——重切分/删页；
 *    index_status 的行数与 attempts 合计——状态行增删、补算失败重试；
 *    index_status 的最大 updated_at——同页数下的状态翻转（pending↔indexed）；
 *    vec_gen——库内触发器逐行记数，向量的增删改跑不掉（也是 readVecGen 同一口径）。
 *  成本：全是单行聚合（页面量级几百行），比它保护的那次覆盖统计便宜两个数量级。 */
export function getIndexWatermark(dataDir: string): string {
  const d = getIndexDb(dataDir);
  const s = d.prepare(
    `SELECT COUNT(*) AS row_count, IFNULL(SUM(attempts), 0) AS attempts, IFNULL(MAX(updated_at), '') AS latest FROM index_status`,
  ).get() as { row_count: number; attempts: number; latest: string };
  const chunks = (d.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n;
  return `c${chunks}|s${s.row_count}|a${s.attempts}|t${s.latest}|v${readVecGen(d)}`;
}

/** 模型过期页面清单（T04067）：chunk 已切分，但向量缺失或属于其它 embedding 模型。
 *  模型切换后这些页面的旧向量不可比——既不能参与召回，也要交给懒索引按新模型补算。
 *  判据按页聚合：只要有任一分块的向量不等于当前模型（含 LEFT JOIN 出的「无向量」NULL），该页即待补。 */
export function listStaleModelPages(dataDir: string, model: string): string[] {
  const d = getIndexDb(dataDir);
  const rows = d.prepare(`
    SELECT c.page_path AS page_path
    FROM chunks c
    LEFT JOIN chunk_vecs v ON v.page_path = c.page_path AND v.chunk_index = c.chunk_index
    GROUP BY c.page_path
    HAVING SUM(CASE WHEN v.model = ? THEN 1 ELSE 0 END) < COUNT(*)
    ORDER BY MIN(c.id)
  `).all(model) as Array<{ page_path: string }>;
  return rows.map((r) => r.page_path);
}

/** 全部待补/未索引页面清单（懒索引与重建的工作清单） */
export function listPendingPages(dataDir: string): string[] {
  const d = getIndexDb(dataDir);
  const rows = d.prepare(`SELECT page_path FROM index_status WHERE status = 'pending' OR attempts > 0`).all() as Array<{ page_path: string }>;
  return rows.map((r) => r.page_path);
}

/** 已建索引页面 → 最近写入时间（ms）。用于按文件 mtime 增量同步（O1） */
export function listIndexedPageTimes(dataDir: string): Map<string, number> {
  const d = getIndexDb(dataDir);
  const rows = d.prepare('SELECT page_path, updated_at FROM index_status').all() as Array<{ page_path: string; updated_at: string }>;
  const times = new Map<string, number>();
  for (const row of rows) {
    const ms = Date.parse(row.updated_at);
    times.set(row.page_path, Number.isFinite(ms) ? ms : 0);
  }
  return times;
}
