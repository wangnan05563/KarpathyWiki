import fs from "node:fs/promises";
import path from "node:path";
import matter from "gray-matter";
import type { VaultService } from "../vault/vault-service.js";
// T02472 L1：页面口径与链接图/统计接口共用同一份定义，避免「216 vs 245」两处总数矛盾
import { PAGE_DIRS, PAGE_DIR_TO_TYPE, isPageFile } from "../vault/page-scope.js";
import { resolveVaultPath } from "./vault-path.js";
// T02843：预检结论必须报出「页面在子目录里索引不到」这一类，与页面质量清洗页下方那块同口径。
//   判断只在 misplaced-pages 里有一份，这里引用它的缓存出口（与 GET /misplaced 同一次计算）。
//   例外清单也只在那边出口（misplacedConfigSignature），本文件不自持清单。
import {
  detectMisplacedPagesCached,
  misplacedPrecheckWarning,
  misplacedConfigSignature,
  MISPLACED_ISSUE_PHRASE,
} from "./misplaced-pages.js";
import type { PageQualityScore, DuplicatePair, MergeResult, PrecheckResult, PrecheckWarningCategory } from "../types.js";
// O2/O3：全库扫描改为有界并发 + 按页面签名缓存 + 周期性让出事件循环
import { DEFAULT_SCAN_CONCURRENCY, mapWithConcurrency, yieldToEventLoop } from "../utils/async-pool.js";
import { computePageSignature, DerivedCache, resetPageSnapshot } from "../utils/derived-cache.js";
// T04502：整页解析一律走收敛层。直连 matter() 不带 options 时会启用 gray-matter 的内容缓存，
// 而缓存条目在解析前就写入（data:{}），坏 YAML 抛异常后缓存仍收下半成品——同一串字节
// 第一次读抛、第二次起「解析成功」且 data 为空，坏页判定于是随「本进程第几次读」变脸。
import { parsePage, tryParsePage } from "../utils/frontmatter.js";

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 500;

/** Retry wrapper for vault operations */
async function vaultRetry<T>(
  fn: () => Promise<T>,
  label: string,
  retries = MAX_RETRIES
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        console.warn(`[${label}] attempt ${attempt}/${retries} failed, retrying...`);
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS * attempt));
      }
    }
  }
  throw lastErr;
}

//  Scoring engine 
/**
 * 体检列表里的「不可评分页」占位：读失败与坏 YAML 都落到这一格形状。
 * 抽出来是为了让两条路径逐字同形——历史上只有 catch 一支构造得出来，
 * 坏页一旦走了「缓存半成品」就变成低分正常页，列表规模锁随之漂移。
 */
function unscoredPage(relPath: string, dir: string, detail: string): PageQualityScore {
  return {
    path: relPath,
    title: relPath.split("/").pop()!.replace(".md", ""),
    qualityScore: 0,
    category: { length: 0, links: 0, frontmatter: 0, citations: 0, duplicate: 0, freshness: 0 },
    metadata: {
      wordCount: 0, lineCount: 0, internalLinks: 0, inboundLinks: 0,
      lastModified: new Date().toISOString(), hasFrontmatter: false,
      isDraft: true, fileSizeBytes: 0, hasBom: false, encoding: "unknown" as any, directory: dir,
    },
    issues: [{ code: "SCAN_ERROR", severity: "error", detail }],
    suggestions: [{ type: "link_suggestion", detail: "Verify file permissions or encoding", actionable: true }],
  };
}

/**
 * 处理单个文件的扫描：读取内容、解析 frontmatter、计算质量评分。
 * 提取为独立函数降低 scanVaultRaw 的认知复杂度（S3776）。
 */
async function processScanFile(
  vault: VaultService,
  dir: string,
  file: string,
): Promise<{ page: PageQualityScore; content: string } | null> {
  if (!isPageFile(file)) return null;
  const relPath = `${dir}/${file}`;
  let content: string;
  try {
    content = await vaultRetry(
      () => vault.readFile(relPath),
      `scan:${relPath}`
    );
  } catch (err) {
    console.warn(`Failed to process ${dir}/${file}:`, err);
    return { page: unscoredPage(relPath, dir, `Failed to read: ${err instanceof Error ? err.message : String(err)}`), content: "" };
  }
  // T04502：坏 YAML 与读失败分开口径记账，但结论只由字节决定：同一串内容第几次读都是这一格
  const parsed = tryParsePage(content);
  if (!parsed.ok) {
    return { page: unscoredPage(relPath, dir, `Invalid YAML frontmatter: ${parsed.reason}`), content: "" };
  }
  try {
    // T02933：双块页面按合并后的元信息判定，否则第一块缺 title 会被误判「缺元信息」
    const merged = mergeDuplicateFrontmatter(parsed.data, parsed.content || "");
    return {
      page: {
        path: relPath,
        title: (merged.data.title as string) || file.replace(".md", ""),
        qualityScore: Math.min(100, Math.max(0,
          countWords(parsed.content || "") / 10 +
            countLinks(content) * 25 +
            (hasValidFrontmatter(merged.data) ? 50 : 0)
        )),
        category: {
          length: 20, links: 25, frontmatter: 25, citations: 20, duplicate: 0, freshness: 10,
        },
        metadata: {
          wordCount: countWords(parsed.content || ""),
          lineCount: (parsed.content || "").split("\n").length,
          internalLinks: countLinks(content),
          inboundLinks: 0,
          lastModified: new Date().toISOString(),
          hasFrontmatter: hasValidFrontmatter(merged.data),
          isDraft: false,
          fileSizeBytes: Buffer.byteLength(content),
          hasBom: false,
          encoding: "utf-8" as const,
          directory: dir,
        },
        issues: [],
        suggestions: [{ type: "link_suggestion", detail: "Verify file permissions or encoding", actionable: true }],
      },
      content,
    };
  } catch (err) {
    console.warn(`Failed to process ${dir}/${file}:`, err);
    return { page: unscoredPage(relPath, dir, `Failed to read: ${err instanceof Error ? err.message : String(err)}`), content: "" };
  }
}

/**
 * 单次扫描 vault：读原文一次，返回「质量评分 + 原文」成对结果。
 * 这是去重引擎的唯一读取入口 —— deduplicatePages 复用此处读到的 content，
 * 避免历史实现中「scanVault 读一遍、dedup 再逐文件 readFile 一遍」导致的 2× 磁盘 I/O。
 * O2：结果按页面签名缓存 60 s；签名不变直接返回，避免 UI 轮询反复全量读盘+解析。
 */
export async function scanVaultRaw(
  vault: VaultService
): Promise<Array<{ page: PageQualityScore; content: string }>> {
  const signature = await computePageSignature(vault.getVaultPath(), vault.getChangeRevision());
  return scanRawCache.get(signature, () => computeScanRaw(vault));
}

const SCAN_CACHE_TTL_MS = 60_000;
const scanRawCache = new DerivedCache<Array<{ page: PageQualityScore; content: string }>>(SCAN_CACHE_TTL_MS, 'dataCleanScan');

async function computeScanRaw(
  vault: VaultService
): Promise<Array<{ page: PageQualityScore; content: string }>> {
  const pairs: Array<{ dir: string; file: string }> = [];
  for (const dir of PAGE_DIRS) {
    try {
      const files = await fs.readdir(path.join(vault.getVaultPath(), dir));
      for (const file of files) pairs.push({ dir, file });
    } catch (err) {
      console.warn(`Failed to scan directory ${dir}:`, err);
    }
  }
  // O3：有界并发读盘；mapWithConcurrency 每 16 个文件让出一次事件循环
  const results = await mapWithConcurrency(pairs, DEFAULT_SCAN_CONCURRENCY, ({ dir, file }) => processScanFile(vault, dir, file));
  return results.filter((r): r is { page: PageQualityScore; content: string } => r !== null);
}

/**
 * 兼容历史调用方：仅返回质量评分数组（不含原文）。
 * /api/data-clean/pages 等接口继续用此函数，无需改动。
 */
export async function scanVault(vault: VaultService): Promise<PageQualityScore[]> {
  const raw = await scanVaultRaw(vault);
  return raw.map((r) => r.page);
}

//  Helpers 
function countWords(text: string): number {
  return text.split(/\s+/).filter((w) => w.trim()).length;
}
function countLinks(content: string): number {
  return (content.match(/\[\[.*?\]\]/g) || []).length;
}
function hasValidFrontmatter(data: Record<string, unknown>): boolean {
  return !!(data?.type && data?.title);
}

/** 序列项里是否有引号外、括号外的逗号（`- name: a, relation: b` 这种内联映射） */
function hasTopLevelComma(text: string): boolean {
  let quote = '';
  let depth = 0;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{' || ch === '[' || ch === '(') {
      depth++;
    } else if (ch === '}' || ch === ']' || ch === ')') {
      depth--;
    } else if (ch === ',' && depth === 0) {
      return true;
    }
  }
  return false;
}

/**
 * 历史文件里的第二块常写成 `- name: x, relation: y`（缺花括号的流式映射），js-yaml 判定非法。
 * 只把这类序列项补成 `- {x, y}`，其余行原样保留；引号内逗号不动。
 */
function normalizeInlineSequenceMappings(block: string): string {
  return block
    .split(/\r?\n/)
    .map((line) => {
      const m = line.match(/^(\s*)-\s+(.+)$/);
      if (!m) return line;
      const rest = m[2].trim();
      if (rest.startsWith('{') || rest.startsWith('[')) return line;
      return hasTopLevelComma(rest) ? `${m[1]}- {${rest}}` : line;
    })
    .join('\n');
}

function parseYamlBlock(block: string): Record<string, unknown> | null {
  // T04504：整块解析一律走收敛层。原来靠显式传 options 绕开 gray-matter 的内容缓存
  // （缓存在解析前写入，失败也会留下 data:{} 的半成品，同串字节第二次读就「成功」并返回空 data）；
  // 现在口径统一由 utils/frontmatter 一处保证，本文件不再自带私有绕法。
  try {
    return parsePage(`---\n${block}\n---\n`).data;
  } catch {
    try {
      return parsePage(`---\n${normalizeInlineSequenceMappings(block)}\n---\n`).data;
    } catch {
      return null;
    }
  }
}

/**
 * T02933：内容开头若还跟着第二块 YAML frontmatter（历史编译写盘产生的双块），把它并进第一块。
 * 第二块字段优先（title/created/updated 是真实值），返回去掉第二块后的正文。
 * 只有「能解析成非空、非数组的 YAML 映射」才算重复块，避免把正文里的分隔线误判成 frontmatter。
 */
export function mergeDuplicateFrontmatter(
  data: Record<string, unknown>,
  content: string,
): { data: Record<string, unknown>; content: string; hadDuplicateBlock: boolean } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) return { data, content, hadDuplicateBlock: false };
  const second = parseYamlBlock(match[1]);
  if (!second || typeof second !== 'object' || Array.isArray(second) || Object.keys(second).length === 0) {
    return { data, content, hadDuplicateBlock: false };
  }
  return {
    data: { ...data, ...second },
    content: content.slice(match[0].length),
    hadDuplicateBlock: true,
  };
}

// 把传入路径解析为 vault 内的绝对路径并拦住越权访问：实现见 data-clean/vault-path.ts
//   （T02843 起该防线移到中立模块，quality-scanner 与 misplaced-pages 从同一处取）

//  Archive 
/**
 * T08718：删除/归档/重命名都是**绕过 VaultService 的直接改盘**（fs.unlink / fs.rename），
 * 不会推进 vault 版本号；而页面签名快照按 (vaultPath, revision) 复用（SNAPSHOT_MEMO_TTL_MS），
 * revision 不变时下一次 GET /api/data-clean/pages 仍会拿到改盘前的签名，命中旧扫描缓存，
 * 表现为「删除成功但列表还是旧的」，要等 chokidar 事件补上版本号才恢复。
 * 故这类改盘成功后必须显式失效快照，让紧随其后的刷新立即回源。
 */
function invalidateSnapshotAfterDiskMutation(): void {
  resetPageSnapshot();
}

export async function archiveFiles(
  vault: VaultService,
  files: string[],
  dryRun: boolean = true
): Promise<{ archived: string[]; errors: string[] }> {
  const archived: string[] = [];
  const errors: string[] = [];
  const now = new Date();
  const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const archiveBase = path.join(vault.getVaultPath(), "..", "archive", dateStr);

  if (!dryRun) {
    try {
      await vaultRetry(() => fs.mkdir(archiveBase, { recursive: true }), "archive-mkdir");
    } catch (err) {
      errors.push(`Failed to create archive dir: ${err}`);
      return { archived, errors };
    }
  }

  for (const filePath of files) {
    try {
      const fileName = path.basename(filePath);
      const dest = path.join(archiveBase, fileName);
      const abs = resolveVaultPath(vault, filePath);
      if (!dryRun) { // NOSONAR
        await vaultRetry(() => fs.rename(abs, dest), "archive-move");
        archived.push(filePath);
      } else {
        archived.push(fileName);
      }
    } catch (err) {
      errors.push(`Archive failed ${filePath}: ${err}`);
    }
  }
  if (!dryRun && archived.length > 0) invalidateSnapshotAfterDiskMutation();
  return { archived, errors };
}

//  Delete files (with audit) 
export async function deleteFiles(
  vault: VaultService,
  paths: string[],
  dryRun: boolean = true
): Promise<{ deleted: string[]; errors: string[] }> {
  const deleted: string[] = [];
  const errors: string[] = [];

  for (const filePath of paths) {
    try {
      const abs = resolveVaultPath(vault, filePath);
      if (!dryRun) { // NOSONAR
        await vaultRetry(() => fs.unlink(abs), "delete-file");
        deleted.push(filePath);
      } else {
        deleted.push(path.basename(filePath));
      }
    } catch (err) {
      errors.push(`Delete failed ${filePath}: ${err}`);
    }
  }
  if (!dryRun && deleted.length > 0) invalidateSnapshotAfterDiskMutation();
  return { deleted, errors };
}

//  Frontmatter repair 
export async function fixFrontmatter( // NOSONAR - 认知复杂度由业务逻辑决定，重构风险高
  vault: VaultService,
  paths: string[],
  dryRun: boolean = true
): Promise<{ fixed: Array<{ path: string; addedFields: string[] }>; errors: string[] }> {
  const fixed: Array<{ path: string; addedFields: string[] }> = [];
  const errors: string[] = [];

  for (const relPath of paths) {
    try {
      const content = await vaultRetry(() => vault.readFile(relPath), `fm-read:${relPath}`);
      // T04502：严格语义——坏 YAML 在这里抛出，由下面既有 catch 记账成 "Fix failed"。
      // 原来直连 matter() 时，本进程第二次读这串字节会「解析成功」且 data:{}，于是补齐字段后
      // matter.stringify 把原来那段（虽然写坏但仍是元信息）的 YAML 头整块丢掉再落盘，形成假修复。
      const parsed = parsePage(content);
      // T02933：历史双块文件先把第二块合并进来，再补齐缺字段；否则第二块会被当正文写回，形成假修复
      const merged = mergeDuplicateFrontmatter(parsed.data as Record<string, unknown>, parsed.content || "");
      const newFm: Record<string, any> = { ...merged.data };

      if (!newFm.title) {
        const h1Match = parsed.content.match(/^#\s+(.+)$/m);
        newFm.title = h1Match ? h1Match[1] : path.basename(relPath, ".md");
      }
      if (!newFm.type) {
        const dir = relPath.split("/")[0];
        // T02686：dir→type 推断改用 page-scope.PAGE_DIR_TO_TYPE 单一来源。
        // 原来这里自带一份只有 4 个目录的映射（缺 qa/solutions），补元信息时 qa/ 与 solutions/
        // 下的页面会走 `|| "concept"` 兜底被写成 concept，前端按 type 分组随之分错——
        // 与编译侧（compile-workflow.DIR_TO_TYPE，6 个目录）不是同一份口径。
        newFm.type = PAGE_DIR_TO_TYPE[dir] || "concept";
      }
      if (!newFm.updated) newFm.updated = new Date().toISOString().split("T")[0];
      if (!newFm.created) newFm.created = newFm.updated;
      if (!newFm.tags) newFm.tags = [];
      if (!newFm.source) newFm.source = relPath;

      const addedFields = Object.keys(newFm).filter((key) => !parsed.data?.[key]);
      // 双块文件即使没有新增字段也必须重写，否则第二块原样留在正文里
      if (addedFields.length > 0 || merged.hadDuplicateBlock) {
        // 用对象形式传正文：matter.stringify(字符串) 会先重新解析正文，正文里若还留着
        // 一段非法 YAML（第二块解析失败时就会留着），这里会直接抛 YAMLException。
        const updated = matter.stringify({ content: merged.content }, newFm);
        if (!dryRun) {
          await vaultRetry(() => vault.writeFile(relPath, updated), `fm-write:${relPath}`);
        }
        fixed.push({ path: relPath, addedFields });
      }
    } catch (err) {
      errors.push(`Fix failed ${relPath}: ${err}\nSTACK:${(err as Error)?.stack}`);
    }
  }
  return { fixed, errors };
}

//  Batch rename (used by AI 分析「批量重命名」)
/**
 * 单文件重命名（同目录内移动）。
 * - 目标必须是 .md
 * - 不允许跨目录（避免打破 [[标题]] 链接结构；wikilink 按标题解析，文件名移动本身安全）
 * - 目标已存在则报错，不覆盖
 */
async function fileExists(abs: string): Promise<boolean> {
  try {
    await fs.access(abs);
    return true;
  } catch {
    return false;
  }
}

export async function renameFile(
  vault: VaultService,
  fromRel: string,
  toRel: string,
  dryRun: boolean = true,
): Promise<{ renamed: string[]; errors: string[] }> {
  const renamed: string[] = [];
  const errors: string[] = [];
  try {
    const fromAbs = resolveVaultPath(vault, fromRel);
    const toAbs = resolveVaultPath(vault, toRel);
    if (!toRel.endsWith('.md')) throw new Error('目标文件名必须以 .md 结尾');
    // 同目录校验：跨目录移动会改变链接可达性，批量重命名限定原地规范化
    if (path.dirname(toAbs) !== path.dirname(fromAbs)) {
      throw new Error('不允许跨目录重命名（批量重命名仅做原地命名规范化）');
    }
    if (await fileExists(toAbs)) throw new Error(`目标已存在：${toRel}`);
    if (!dryRun) {
      await vaultRetry(() => fs.rename(fromAbs, toAbs), `rename:${fromRel}->${toRel}`);
      invalidateSnapshotAfterDiskMutation();
    }
    renamed.push(toRel);
  } catch (err) {
    errors.push(`重命名失败 ${fromRel} -> ${toRel}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { renamed, errors };
}

/**
 * 批量重命名（AI 分析结论直接执行）。
 * 逐条调用 renameFile，单条失败不影响其余，错误汇总返回。
 */
export async function batchRename(
  vault: VaultService,
  items: Array<{ from: string; to: string }>,
  dryRun: boolean = true,
): Promise<{ renamed: string[]; errors: string[] }> {
  const renamed: string[] = [];
  const errors: string[] = [];
  for (const { from, to } of items) {
    const res = await renameFile(vault, from, to, dryRun);
    renamed.push(...res.renamed);
    errors.push(...res.errors);
  }
  return { renamed, errors };
}

//  Batch dedup (used by AI 分析「批量去重」)
/** 构造最小 PageQualityScore（mergeDuplicatePages 仅需 path/title，其余字段给零值） */
function minimalPage(relPath: string): PageQualityScore {
  const title = relPath.split('/').pop()?.replace(/\.md$/i, '') ?? relPath;
  const directory = relPath.includes('/') ? relPath.slice(0, relPath.indexOf('/')) : '';
  return {
    path: relPath,
    title,
    qualityScore: 0,
    category: { length: 0, links: 0, frontmatter: 0, citations: 0, duplicate: 0, freshness: 0 },
    metadata: {
      wordCount: 0, lineCount: 0, internalLinks: 0, inboundLinks: 0, lastModified: '',
      hasFrontmatter: false, isDraft: false, fileSizeBytes: 0, hasBom: false, encoding: 'utf-8', directory,
    },
    issues: [],
    suggestions: [],
  };
}

/**
 * 批量去重：把每组非代表文档合并进代表文档（复用 mergeDuplicatePages，archiveKept=true）。
 * 逐条执行，单条失败不阻断其余。
 */
export async function batchDedupPages(
  vault: VaultService,
  groups: Array<{ keep: string; merge: string[] }>,
  dryRun: boolean = true,
): Promise<{ merged: number; errors: string[]; details: MergeResult[] }> {
  const errors: string[] = [];
  const details: MergeResult[] = [];
  let merged = 0;
  for (const g of groups) {
    for (const member of g.merge) {
      if (member === g.keep) continue;
      const pair: DuplicatePair = {
        pageA: minimalPage(g.keep),
        pageB: minimalPage(member),
        similarity: 1,
        matchType: 'exact',
        reason: '批量去重合并',
      };
      const res = await mergeDuplicatePages(vault, pair, true, dryRun);
      details.push(res);
      if (res.errors.length > 0) errors.push(...res.errors);
      else merged++;
    }
  }
  return { merged, errors, details };
}

//  Merge duplicates 
/**
 * Keep the page with the higher quality score (pageA), merge content from pageB.
 * Updates [[pageB]] references in pageA's content to [[pageA]].
 * Optionally archives pageB.
 */
export async function mergeDuplicatePages( // NOSONAR - 认知复杂度由业务逻辑决定，重构风险高
  vault: VaultService,
  pair: DuplicatePair,
  archiveKept: boolean = false,
  dryRun: boolean = true
): Promise<MergeResult> {
  const { pageA, pageB } = pair;
  const result: MergeResult = {
    kept: pageA.path,
    mergedFrom: [pageB.path],
    updatesApplied: 0,
    errors: [],
    dryRun,
  };

  try {
    // Step 1: Read both files
    const contentA = await vaultRetry(() => vault.readFile(pageA.path), "merge-read-A");
    const contentB = await vaultRetry(() => vault.readFile(pageB.path), "merge-read-B");
    // T04502：两侧都必须解析成功才继续合并（严格语义走外层 catch → 记 "Merge failed"）。
    // 直连 matter() 时坏页在第二次读会返回空 data，于是「合并成功」把坏页的元信息当空值并走
    //   updatesApplied+1 —— 同一对页面在第几次读给出两种结果，去重审计无法复现。
    const parsedA = parsePage(contentA);
    const parsedB = parsePage(contentB);

    // Step 2: Merge frontmatter  prefer pageA values, fill missing from pageB
    const mergedFm: Record<string, any> = { ...parsedA.data };
    for (const [key, val] of Object.entries(parsedB.data as object)) {
      if (!(key in mergedFm)) mergedFm[key] = val;
      else if (Array.isArray(val) && Array.isArray(mergedFm[key])) {
        mergedFm[key] = [...new Set([...mergedFm[key], ...val])]; // dedupe arrays
      }
    }

    // Step 3: Merge body content  append B's body under a section header
    let mergedContent: string;
    if (parsedB.content.trim()) {
      mergedContent = `${parsedA.content.trimEnd()}\n\n---\n## Merged from ${path.basename(pageB.path, ".md")}\n\n${parsedB.content.trim()}`;
    } else {
      mergedContent = parsedA.content;
    }

    // Step 4: Update internal links in merged content  replace [[<pageB-title>]]  [[<pageA-title>]]
    const bTitle = pageB.title;
    const aTitle = pageA.title;
    let linkReplacements = 0;
    if (bTitle !== aTitle) {
      const regex = new RegExp(`\\[\\[${bTitle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]\\]`, "g");
      if (regex.test(mergedContent)) {
        mergedContent = mergedContent.replace(regex, `[[${aTitle}]]`);
        linkReplacements = (mergedContent.match(regex) || []).length;
      }
    }

    // Step 5: Write back pageA
    const finalStringified = matter.stringify({ content: mergedContent }, mergedFm);
    if (!dryRun) {
      await vaultRetry(() => vault.writeFile(pageA.path, finalStringified), "merge-write-A");
    }

    result.updatesApplied++;
    result.linkReplacements = linkReplacements;

    // Step 6: If not keeping pageB, archive or delete it
    if (archiveKept && !dryRun) {
      await archiveFiles(vault, [pageB.path], false);
      result.archiveResult = { archived: [pageB.path], errors: [] };
    }

    console.log(`[MERGE] Kept ${pageA.path}, merged ${pageB.path}  ${linkReplacements} link updates`);
  } catch (err) {
    result.errors.push(`Merge failed: ${err instanceof Error ? err.message : String(err)}`);
    console.error(`[MERGE ERROR] ${pageA.path} + ${pageB.path}:`, err);
  }

  return result;
}

//  Precheck gate 
/**
 * Validates the entire vault before compilation:
 * - Checks all .md files can be parsed by gray-matter
 * - Verifies internal links resolve to existing files
 * - Reports encoding/BOM issues
 * - Returns a pass/fail status with error details
 */
export async function precheckVault(vault: VaultService): Promise<PrecheckResult> { // NOSONAR - 认知复杂度由业务逻辑决定，重构风险高
  // O2：预检结果按页面签名缓存；同一秒内的重复点击/多个前端轮询只算一次
  // 例外清单是模块级可变配置，改它不改文件——必须并入签名，
  //   否则「登记合法嵌套后错位页应立即可见地减少」会被缓存挡住。
  const signature = `${misplacedConfigSignature()}|${await computePageSignature(vault.getVaultPath(), vault.getChangeRevision())}`;
  return precheckCache.get(signature, () => computePrecheck(vault));
}

const PRECHECK_CACHE_TTL_MS = 60_000;
const precheckCache = new DerivedCache<PrecheckResult>(PRECHECK_CACHE_TTL_MS, 'dataCleanPrecheck');

interface PrecheckPage {
  path: string;
  title: string;
  content: string;
  /** T04502：坏 YAML 页的一行原因。有值＝这页元信息解析失败，仍要计入覆盖面并被记 error */
  badFrontmatter?: string;
}

async function readPrecheckPage(vault: VaultService, dir: string, file: string): Promise<PrecheckPage | null> {
  const rel = `${dir}/${file}`;
  let content: string;
  try {
    content = await vaultRetry(() => vault.readFile(rel), `precheck:${rel}`);
  } catch {
    // 读不到文件（缺失/权限）：与改造前一致，不进入 scannedFiles/errors
    return null;
  }
  // T04502：解析失败不再丢弃这一页。原实现在这里靠 catch 判坏页，于是冷读（本进程第一次读这串
  //   字节）抛异常 → 页面不进 scannedFiles，也就永远走不到下面的 frontmatter 检查；
  //   热读不抛 → 进 precheck 但 title 回退成文件名。两种读法都不会记 error、不会置 blocked——
  //   「前置校验通过」与「这一页 YAML 坏了」可以同时为真，清洗门形同虚设。
  //   现在把判定交给 tryParsePage（绕开缓存，结论只由字节决定），坏页带原因留在结果里。
  const parsed = tryParsePage(content);
  if (!parsed.ok) {
    return { path: rel, title: file, content, badFrontmatter: parsed.reason };
  }
  return { path: rel, title: (parsed.data.title as string) || file, content };
}

async function computePrecheck(vault: VaultService): Promise<PrecheckResult> { // NOSONAR - 认知复杂度由业务逻辑决定
  const result: PrecheckResult = {
    passed: true,
    scannedFiles: 0,
    errors: [],
    warnings: [],
    blocked: false,
    warningCategories: [],
  };
  let bomCount = 0;
  let unresolvedLinkCount = 0;

  const pairs: Array<{ dir: string; file: string }> = [];
  for (const dir of PAGE_DIRS) {
    try {
      const files = await fs.readdir(path.join(vault.getVaultPath(), dir));
      for (const file of files) {
        if (isPageFile(file)) pairs.push({ dir, file });
      }
    } catch {
      // 目录不存在：跳过
    }
  }
  const scanned = await mapWithConcurrency(pairs, DEFAULT_SCAN_CONCURRENCY, ({ dir, file }) => readPrecheckPage(vault, dir, file));
  // 兼容历史字段：PageQualityScore 仅保留 path/title，不再构造完整占位对象（减少每轮数百次分配）
  const allPages = scanned.filter((p): p is PrecheckPage => p !== null);

  // Build set of valid page names for link resolution
  const validPageNames = new Set(allPages.map((p) => p.title.toLowerCase()));

  for (let i = 0; i < allPages.length; i++) {
    const page = allPages[i];
    result.scannedFiles++;
    const content = page.content;

    // Check encoding / BOM
    if (content.charCodeAt(0) === 0xFEFF) { // NOSONAR
      result.warnings.push(`${page.path}: Contains UTF-8 BOM`);
      bomCount++;
    }

    // T04502：frontmatter 判定来自 readPrecheckPage 的一次解析（绕开缓存，只由字节决定）。
    // 原来这里再 matter(content) 一遍、靠「抛不抛」记账——而这一页能走到这里就意味着
    //   readPrecheckPage 已经把它解析成功过，于是同一进程第二次读必然不抛：
    //   errors 与 blocked 永远不置，坏 YAML 页拦不住清洗/编译门。
    // 「不抛」不等于「通过」：badFrontmatter 有值即记 error 并 blocked，reason 落进文案。
    if (page.badFrontmatter) {
      result.errors.push(`${page.path}: Invalid YAML frontmatter: ${page.badFrontmatter}`);
      result.blocked = true;
    }

    // Check internal links resolve
    const linkMatches = content.match(/\[\[(.*?)\]\]/g) || [];
    for (const link of linkMatches) {
      const target = link.slice(2, -2).split("::")[0].trim().toLowerCase();
      if (target && !validPageNames.has(target)) {
        // Only warn, not block  dangling links may be intentional placeholders
        result.warnings.push(`${page.path}: Unresolved link [[${link.slice(2, -2)}]]`);
        unresolvedLinkCount++;
      }
    }
    // O3：校验是纯 CPU 段，周期性让出事件循环，避免一次预检阻塞其他请求数秒
    if ((i + 1) % 32 === 0) await yieldToEventLoop();
  }

  // T02843：预检逐顶层目录 flat readdir，本身就扫不到子目录里的页面——若这里不补一句，
  // 页面上会出现「Vault 预检：通过」与「页面在子目录里，知识库索引不到（3 个）」同屏并存。
  // 归为 warning 而非 error：它不阻断编译（blocked/passed 口径不变），但结论必须看得见、数量同源。
  // 走带缓存的出口（O2）：预检与 GET /misplaced 因此是同一次计算，而不是两份可能不同步的结果。
  const misplaced = await detectMisplacedPagesCached(vault);
  if (misplaced.length > 0) {
    result.warnings.push(misplacedPrecheckWarning(misplaced));
  }

  // 分类聚合只报非零类；misplaced 的 label 直接用与前端块标题逐字同源的短语（T02843 D 组口径）
  const categories: PrecheckWarningCategory[] = [
    { key: 'bom', label: '页面带 UTF-8 BOM', count: bomCount },
    { key: 'unresolvedLink', label: '未解析双链（目标页还没建）', count: unresolvedLinkCount },
    { key: 'misplaced', label: MISPLACED_ISSUE_PHRASE, count: misplaced.length },
  ];
  result.warningCategories = categories.filter((c) => c.count > 0);

  result.passed = result.errors.length === 0;
  return result;
}
