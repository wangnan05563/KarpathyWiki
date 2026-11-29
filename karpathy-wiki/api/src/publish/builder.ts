import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type { VaultService } from '../vault/vault-service.js';
import { tryParsePage } from '../utils/frontmatter.js';
import { canonicalJson, normalizeMarkdown, sha256Hex, sha256Tagged, shortHash } from './canonical.js';
import { makeSummary, renderMarkdown } from './markdown.js';
import { buildManifest, compilerConfigHash, makeSnapshotId, serializeManifest } from './manifest.js';
import { PublishError, PublishStore } from './store.js';
import type {
  BuildReceipt,
  CheckItem,
  CheckReport,
  CurrentPointer,
  PublishActor,
  PublishManifest,
  ReviewRecord,
  SpaceRecord,
} from './types.js';
import { resolvePageVisibility } from './visibility.js';

export interface BuildProgress {
  percent: number;
  phase: string;
  message?: string;
}

export interface BuildRequest {
  space: SpaceRecord;
  actor: PublishActor;
  buildId?: string;
  /** 用户在检查报告上确认了 warn；有 warn 未确认时拒绝构建。 */
  confirmWarnings?: boolean;
  /** 发布检查页已产生的报告；构建内部仍会重新跑静态检查，避免检查后被改页。 */
  externalItems?: CheckItem[];
  onProgress?: (progress: BuildProgress) => void | Promise<void>;
}

export interface BuildResult {
  snapshotId: string;
  buildId: string;
  manifest: PublishManifest;
  receipt: BuildReceipt;
  pageCount: number;
  sizeBytes: number;
  reused: boolean;
  incremental: { rendered: number; reused: number; total: number };
}

interface FrozenPage {
  path: string;
  name: string;
  slug: string;
  title: string;
  summary: string;
  content: string;
  body: string;
  frontmatter: Record<string, unknown>;
  hash: string;
  visibility: 'public' | 'unlisted' | 'private';
  bytes: number;
  words: number;
}

interface FrozenAsset {
  sourcePath: string;
  publishedPath: string;
  hash: string;
  bytes: Buffer;
}

interface FrozenInput {
  schemaVersion: 1;
  spaceId: string;
  slug: string;
  name: string;
  visibility: string;
  theme: string;
  pages: Array<{
    path: string;
    slug: string;
    title: string;
    hash: string;
    visibility: string;
    bytes: number;
    words: number;
  }>;
  assets: Array<{ sourcePath: string; publishedPath: string; hash: string }>;
  compilerConfigHash: string;
  renderer: string;
}

const BUILD_LOCK_TIMEOUT_MS = 5 * 60 * 1000;

/** 有界并发：I/O 密集构建不让 1000 个文件同时打开，也不退化为完全串行。 */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length || 1) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Space 级构建锁：O_EXCL 文件保证同进程/多进程都只有一个构建者。
 * 超时锁自动回收；finally 只删除自己的锁，避免误删别人刚拿到的锁。
 */
export class BuildLock {
  private readonly file: string;
  private readonly buildId: string;
  private locked = false;

  constructor(store: PublishStore, spaceId: string, buildId: string) {
    this.file = path.join(store.spaceDir(spaceId), 'build.lock');
    this.buildId = buildId;
  }

  async acquire(): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await fs.open(this.file, 'wx');
        await handle.writeFile(JSON.stringify({ buildId: this.buildId, pid: process.pid, startedAt: Date.now() }));
        await handle.close();
        this.locked = true;
        return;
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code !== 'EEXIST') throw err;
        const existing = await readLock(this.file);
        if (existing && Date.now() - existing.startedAt < BUILD_LOCK_TIMEOUT_MS) {
          throw new PublishError(409, '该发布空间正在构建，请稍后重试');
        }
        // 超时锁：只回收确认超时的旧锁；第二轮仍然冲突则交给调用方重试。
        if (existing) await fs.rm(this.file, { force: true });
        else await fs.rm(this.file, { force: true });
      }
    }
    throw new PublishError(409, '无法获取构建锁');
  }

  async release(): Promise<void> {
    if (!this.locked) return;
    this.locked = false;
    try {
      const existing = await readLock(this.file);
      if (existing?.buildId === this.buildId) await fs.rm(this.file, { force: true });
    } catch { /* 锁文件已被回收，不阻断构建收尾 */ }
  }
}

async function readLock(file: string): Promise<{ buildId: string; startedAt: number } | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as { buildId: string; startedAt: number };
  } catch {
    return null;
  }
}

export async function buildSnapshot(
  vault: VaultService,
  store: PublishStore,
  req: BuildRequest,
): Promise<BuildResult> {
  const buildId = req.buildId ?? `bld-${crypto.randomUUID()}`;
  const startedAt = new Date();
  const startedMs = Date.now();
  const actor = req.actor;
  const space = req.space;
  const log: string[] = [];
  const lock = new BuildLock(store, space.id, buildId);
  let stagingDir = '';
  let snapshotId = '';
  let inputHash = '';
  const renderStats = { rendered: 0, reused: 0, total: 0 };
  const progress = async (percent: number, phase: string, message?: string): Promise<void> => {
    await req.onProgress?.({ percent, phase, message });
  };

  try {
    await progress(3, 'lock', '获取构建锁');
    await lock.acquire();
    log.push(`[lock] acquired at ${new Date().toISOString()}`);

    await progress(12, 'freeze', '读取并冻结页面输入');
    const pages = await freezePages(vault, store, space, req);
    const assets = await freezeAssets(vault, pages);
    const frozen: FrozenInput = {
      schemaVersion: 1,
      spaceId: space.id,
      slug: space.slug,
      name: space.name,
      visibility: space.visibility,
      theme: space.theme,
      pages: pages.map((p) => ({ path: p.path, slug: p.slug, title: p.title, hash: p.hash, visibility: p.visibility, bytes: p.bytes, words: p.words })),
      assets: assets.map((a) => ({ sourcePath: a.sourcePath, publishedPath: a.publishedPath, hash: a.hash })),
      compilerConfigHash: compilerConfigHash(),
      renderer: 'karpathy-publish-markdown-v1',
    };
    inputHash = sha256Tagged(canonicalJson(frozen));
    snapshotId = makeSnapshotId(inputHash);
    log.push(`[freeze] inputHash=${inputHash} pages=${pages.length} assets=${assets.length}`);

    const navigationHash = sha256Tagged(canonicalJson({
      name: space.name,
      theme: space.theme,
      visibility: space.visibility,
      pages: pages.map((p) => ({ path: p.path, slug: p.slug, title: p.title, visibility: p.visibility })),
    }));
    const previousPointer = await store.readCurrent(space.id);
    const previousManifest = previousPointer ? await store.readManifest(space.id, previousPointer.snapshotId) : null;
    const canLinkPrevious = Boolean(previousPointer && previousManifest?.navigationHash === navigationHash);
    const previousSiteDir = previousPointer ? path.join(store.snapshotDir(space.id, previousPointer.snapshotId), 'site') : '';
    const previousPages = new Map((previousManifest?.pages ?? []).map((p) => [p.path, p]));

    const checks = await runStaticChecks(vault, store, space, pages);
    if (checks.status === 'block') {
      const blocked = checks.items.filter((i) => i.level === 'block').slice(0, 8).map((i) => `${i.title}: ${i.message}`).join('；');
      throw new PublishError(400, `发布检查未通过：${blocked}`);
    }
    if (checks.status === 'warn' && !req.confirmWarnings) {
      throw new PublishError(400, '发布检查存在 warn，请确认后再构建');
    }

    await progress(28, 'render', `渲染 ${pages.length} 个页面`);
    stagingDir = path.join(store.spaceDir(space.id), `.staging-${buildId}`);
    await fs.rm(stagingDir, { recursive: true, force: true });
    const siteDir = path.join(stagingDir, 'site');
    await fs.mkdir(siteDir, { recursive: true });

    const assetMap = new Map(assets.map((a) => [a.sourcePath, a.publishedPath]));
    const wikiTargets = new Map<string, string>();
    for (const page of pages) {
      wikiTargets.set(page.name.toLowerCase(), page.slug);
      wikiTargets.set(page.title.toLowerCase(), page.slug);
    }
    const navPages = pages.filter((p) => p.visibility === 'public' || space.visibility === 'unlisted');
    const pageDir = path.join(siteDir, 'pages');
    const mdDir = path.join(siteDir, 'assets', 'md');
    const cacheDir = path.join(store.spaceDir(space.id), 'render-cache');
    await Promise.all([fs.mkdir(pageDir, { recursive: true }), fs.mkdir(mdDir, { recursive: true }), fs.mkdir(cacheDir, { recursive: true })]);
    const renderContextHash = sha256Hex(canonicalJson({
      renderer: 'karpathy-publish-markdown-v1',
      wikiTargets: [...wikiTargets.entries()].sort(),
      assets: [...assetMap.entries()].sort(),
    }));
    await mapLimit(pages, 32, async (page) => {
      const previousPage = canLinkPrevious ? previousPages.get(page.path) : undefined;
      if (previousPage && previousPage.hash === page.hash && previousPage.slug === page.slug) {
        try {
          await Promise.all([
            fs.link(path.join(previousSiteDir, 'pages', `${page.slug}.html`), path.join(pageDir, `${page.slug}.html`)),
            fs.link(path.join(previousSiteDir, 'assets', 'md', `${page.slug}.md`), path.join(mdDir, `${page.slug}.md`)),
          ]);
          renderStats.reused += 1;
          renderStats.total += 1;
          return;
        } catch { /* previous file missing, fall back to render */ }
      }
      const cacheFile = path.join(cacheDir, `${sha256Hex(`${page.hash}|${page.path}|${page.slug}|${page.title}|${page.summary}|${renderContextHash}`)}.json`);
      let rendered: { html: string; toc: Array<{ level: number; text: string; id: string }> } | null = null;
      try {
        const cached = JSON.parse(await fs.readFile(cacheFile, 'utf8')) as { version?: number; html?: unknown; toc?: unknown };
        if (cached.version === 1 && typeof cached.html === 'string' && Array.isArray(cached.toc)) {
          rendered = { html: cached.html, toc: cached.toc as Array<{ level: number; text: string; id: string }> };
          renderStats.reused += 1;
        }
      } catch { /* cache miss */ }
      if (!rendered) {
        rendered = renderMarkdown(page.body, {
          pagePath: page.path,
          linkPrefix: '../',
          resolveWikilink: (target) => wikiTargets.get(target.toLowerCase()) ?? null,
          rewriteImage: (src) => {
            const rel = resolveLocalAsset(page.path, src);
            const published = rel ? assetMap.get(rel) : null;
            return published ? `../${published}` : null;
          },
        });
        renderStats.rendered += 1;
        await fs.writeFile(cacheFile, JSON.stringify({ version: 1, html: rendered.html, toc: rendered.toc }), 'utf8').catch(() => undefined);
      }
      renderStats.total += 1;
      const html = pageHtml(space, page, rendered.html, rendered.toc, navPages, snapshotId);
      await Promise.all([
        fs.writeFile(path.join(pageDir, `${page.slug}.html`), html, 'utf8'),
        fs.writeFile(path.join(mdDir, `${page.slug}.md`), page.content, 'utf8'),
      ]);
    });

    for (const asset of assets) {
      const target = path.join(siteDir, asset.publishedPath);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, asset.bytes);
    }

    await progress(55, 'assets', '写入站点外壳与静态资源');
    await fs.writeFile(path.join(siteDir, 'assets', 'site.css'), SITE_CSS, 'utf8');
    await fs.writeFile(path.join(siteDir, 'assets', 'site.js'), SITE_JS, 'utf8');
    await fs.writeFile(path.join(siteDir, 'index.html'), indexHtml(space, navPages, snapshotId), 'utf8');
    await fs.writeFile(path.join(siteDir, 'search-index.json'), JSON.stringify(searchIndex(space, pages), null, 2), 'utf8');
    await fs.writeFile(path.join(siteDir, 'sitemap.xml'), sitemapXml(space, navPages), 'utf8');
    await fs.writeFile(path.join(siteDir, 'robots.txt'), robotsTxt(space), 'utf8');

    await progress(72, 'manifest', '生成确定性 manifest');
    const manifest = await buildManifest({
      space,
      snapshotId,
      inputHash,
      navigationHash,
      pages: pages.map((p) => ({
        path: p.path,
        title: p.title,
        slug: p.slug,
        hash: p.hash,
        visibility: p.visibility,
        bytes: p.bytes,
        words: p.words,
      })),
      checkReport: checks,
      siteDir,
    });
    const manifestText = serializeManifest(manifest);
    await fs.writeFile(path.join(stagingDir, 'manifest.json'), manifestText, 'utf8');

    await progress(84, 'commit', '原子封存快照');
    const snapshotDir = store.snapshotDir(space.id, snapshotId);
    let reused = false;
    try {
      await fs.access(snapshotDir);
      const existing = await store.readManifest(space.id, snapshotId);
      if (!existing || existing.inputHash !== inputHash) throw new PublishError(409, '快照 ID 冲突且内容不一致');
      reused = true;
      await fs.rm(stagingDir, { recursive: true, force: true });
      log.push(`[commit] reuse existing snapshot ${snapshotId}`);
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') throw err;
      await fs.mkdir(path.dirname(snapshotDir), { recursive: true });
      await fs.rename(stagingDir, snapshotDir);
      stagingDir = '';
      await makeReadonly(snapshotDir);
      log.push(`[commit] sealed ${snapshotId}`);
    }

    const current: CurrentPointer = {
      schemaVersion: 1,
      snapshotId,
      switchedAt: new Date().toISOString(),
      operatorId: actor.id,
      operatorName: actor.name,
    };
    if (!reused) await store.writeCurrent(space.id, current);

    const files = manifest.files.reduce((sum, f) => sum + f.bytes, 0);
    const receipt: BuildReceipt = {
      schemaVersion: 1,
      buildId,
      spaceId: space.id,
      snapshotId,
      inputHash,
      operatorId: actor.id,
      operatorName: actor.name,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
      pageCount: pages.length,
      sizeBytes: files,
      warningConfirmed: Boolean(req.confirmWarnings),
      externalChecks: req.externalItems ?? [],
      incremental: { ...renderStats },
      log,
    };
    await store.writeBuildReceipt(space.id, receipt);
    await progress(100, 'done', `快照 ${snapshotId} 已生成`);
    return { snapshotId, buildId, manifest, receipt, pageCount: pages.length, sizeBytes: files, reused, incremental: { ...renderStats } };
  } catch (err) {
    log.push(`[error] ${err instanceof Error ? err.message : String(err)}`);
    if (stagingDir) await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    const receipt: BuildReceipt = {
      schemaVersion: 1,
      buildId,
      spaceId: space.id,
      snapshotId,
      inputHash,
      operatorId: actor.id,
      operatorName: actor.name,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
      pageCount: 0,
      sizeBytes: 0,
      warningConfirmed: Boolean(req.confirmWarnings),
      externalChecks: req.externalItems ?? [],
      log,
      error: err instanceof Error ? err.message : String(err),
    };
    await store.writeBuildReceipt(space.id, receipt).catch(() => undefined);
    throw err;
  } finally {
    await lock.release();
  }
}

async function freezePages(vault: VaultService, store: PublishStore, space: SpaceRecord, req: BuildRequest): Promise<FrozenPage[]> {
  if (space.pageAllowlist.length === 0) throw new PublishError(400, '发布空间尚未选择页面');
  const reviews = (await store.readReviews(space.id)).records;
  const usedSlugs = new Set<string>();
  const pages: FrozenPage[] = [];
  for (const pagePath of [...space.pageAllowlist].sort()) {
    let normalized: string;
    try {
      normalized = normalizeMarkdown(await vault.readFile(pagePath));
    } catch {
      throw new PublishError(400, `页面不存在或不可读: ${pagePath}`);
    }
    const parsed = tryParsePage(normalized);
    const frontmatter = parsed.ok ? parsed.data : {};
    const visibility = resolvePageVisibility({ frontmatter }, space.visibility);
    if (visibility === 'private') throw new PublishError(400, `私密页不能发布: ${pagePath}`);
    const hash = sha256Tagged(normalized);
    const review = reviews.find((r) => r.path === pagePath && r.contentHash === hash);
    if (space.strictReview && review?.status !== 'approved') {
      throw new PublishError(400, `审阅未完成: ${pagePath}`);
    }
    if (!space.strictReview && (review?.status === 'rejected' || review?.status === 'pending')) {
      continue;
    }
    const baseName = pagePath.split('/').pop()?.replace(/\.md$/, '') ?? pagePath;
    const baseSlug = slugify(baseName);
    let slug = baseSlug;
    let n = 2;
    while (usedSlugs.has(slug)) slug = `${baseSlug}-${n++}`;
    usedSlugs.add(slug);
    const body = parsed.ok ? parsed.content : normalized;
    const title = String(frontmatter.title ?? firstHeading(body) ?? baseName).trim() || baseName;
    pages.push({
      path: pagePath,
      name: baseName,
      slug,
      title,
      summary: String(frontmatter.summary ?? frontmatter.description ?? makeSummary(body)).trim(),
      content: normalized,
      body,
      frontmatter,
      hash,
      visibility,
      bytes: Buffer.byteLength(normalized, 'utf8'),
      words: body.replace(/\s/g, '').length,
    });
  }
  if (pages.length === 0) throw new PublishError(400, '没有可发布的已批准页面');
  return pages;
}

async function runStaticChecks(vault: VaultService, store: PublishStore, space: SpaceRecord, pages: FrozenPage[]): Promise<CheckReport> {
  const { runChecks } = await import('./checks.js');
  const reviews = (await store.readReviews(space.id)).records;
  return runChecks({
    vault,
    space,
    reviews,
    pages: pages.map((p) => ({ path: p.path, content: p.content, frontmatter: p.frontmatter, body: p.body, contentHash: p.hash })),
  });
}

async function freezeAssets(vault: VaultService, pages: FrozenPage[]): Promise<FrozenAsset[]> {
  const assets = new Map<string, FrozenAsset>();
  for (const page of pages) {
    for (const match of page.body.matchAll(/!\[[^\]]*\]\(([^)\s]+)/g)) {
      const src = match[1];
      if (/^(https?:|data:|#)/i.test(src)) continue;
      const rel = resolveLocalAsset(page.path, src);
      if (!rel || assets.has(rel)) continue;
      try {
        const bytes = await vault.readFileBuffer(rel);
        if (bytes.byteLength > 10_000_000) continue;
        const hash = sha256Tagged(bytes);
        const base = path.basename(rel).replace(/[^\w.\u4e00-\u9fa5-]/g, '_');
        assets.set(rel, {
          sourcePath: rel,
          publishedPath: `assets/${shortHash(hash, 8)}-${base}`,
          hash,
          bytes,
        });
      } catch { /* 缺失资源由检查项提示，不阻断构建 */ }
    }
  }
  return [...assets.values()].sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
}

function resolveLocalAsset(pagePath: string, src: string): string | null {
  if (src.startsWith('/') || src.includes('\0')) return null;
  const dir = pagePath.includes('/') ? pagePath.slice(0, pagePath.lastIndexOf('/')) : '';
  const rel = path.posix.normalize(`${dir}/${src}`).replace(/\\/g, '/');
  if (rel.startsWith('../') || rel.includes('/../')) return null;
  return rel;
}

function slugify(value: string): string {
  return value.toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}-]/gu, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80) || 'page';
}

function firstHeading(body: string): string | null {
  const match = /^(?:#{1,6})\s+(.+)$/m.exec(body);
  return match ? match[1].replace(/[*_`]/g, '').trim() : null;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function navHtml(pages: FrozenPage[], current: FrozenPage | undefined, prefix: string): string {
  return pages.map((p) => {
    const href = current?.path === p.path ? '#content' : `${prefix}pages/${encodeURIComponent(p.slug)}.html`;
    return `<a href="${href}"${current?.path === p.path ? ' aria-current="page"' : ''}>${escapeHtml(p.title)}</a>`;
  }).join('');
}

function shell(space: SpaceRecord, title: string, description: string, body: string, pages: FrozenPage[], current: FrozenPage | undefined, prefix: string, snapshotId: string | null, pageType: 'article' | 'website' = 'website'): string {
  const nav = navHtml(pages, current, prefix);
  const theme = space.theme === 'auto' ? '' : ` data-theme="${space.theme}"`;
  const robots = space.visibility === 'public' ? 'index,follow' : 'noindex,nofollow';
  const jsonLd = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': pageType === 'article' ? 'Article' : 'WebSite',
    name: title,
    description,
    isPartOf: { '@type': 'WebSite', name: space.name },
  }).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="zh-CN"${theme}>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)} · ${escapeHtml(space.name)}</title>
<meta name="description" content="${escapeHtml(description)}" />
<meta name="robots" content="${robots}" />
<meta property="og:title" content="${escapeHtml(title)}" />
<meta property="og:description" content="${escapeHtml(description)}" />
<meta property="og:type" content="${pageType}" />
<meta property="og:site_name" content="${escapeHtml(space.name)}" />
<meta name="twitter:card" content="summary" />
<meta name="twitter:title" content="${escapeHtml(title)}" />
<meta name="twitter:description" content="${escapeHtml(description)}" />
<script type="application/ld+json">${jsonLd}</script>
<link rel="stylesheet" href="${prefix}assets/site.css" />
</head>
<body data-search-index="${prefix}search-index.json">
<a class="skip-link" href="#content">跳到正文</a>
<header class="topbar">
  <a class="brand" href="${prefix}index.html">${escapeHtml(space.name)}</a>
  <nav class="topnav" aria-label="页面导航">${nav}</nav>
  <div class="actions"><button type="button" class="icon-btn" data-action="toggle-theme" aria-label="切换深浅主题">主题</button><button type="button" class="icon-btn" data-action="toggle-search" aria-label="打开搜索" aria-expanded="false">搜索</button></div>
</header>
<div class="search-panel" data-search-panel hidden>
  <label for="site-search">搜索本空间</label>
  <input id="site-search" type="search" placeholder="输入标题或正文关键词" autocomplete="off" />
  <div class="search-results" data-search-results role="listbox"></div>
</div>
<div class="layout">
  <aside class="sidebar" aria-label="页面目录"><nav class="side-nav">${nav}</nav></aside>
  <main id="content" class="content">${body}</main>
</div>
<footer class="footer"><span>${escapeHtml(space.name)}${snapshotId ? ` · 快照 ${escapeHtml(snapshotId)}` : ' · 只读快照'}</span><span>只读公开站点</span></footer>
<script src="${prefix}assets/site.js"></script>
</body>
</html>`;
}

function pageHtml(space: SpaceRecord, page: FrozenPage, html: string, toc: Array<{ level: number; text: string; id: string }>, navPages: FrozenPage[], _snapshotId: string): string {
  const tocHtml = toc.filter((h) => h.level >= 2 && h.level <= 4).map((h) => `<a href="#${escapeHtml(h.id)}">${escapeHtml(h.text)}</a>`).join('');
  const body = `<article class="article">
<header class="article-head"><p class="eyebrow">${escapeHtml(page.visibility === 'unlisted' ? '受限页面' : '公开页面')}</p><h1>${escapeHtml(page.title)}</h1><p class="summary">${escapeHtml(page.summary)}</p></header>
${tocHtml ? `<nav class="toc" aria-label="本页目录"><span>本页目录</span>${tocHtml}</nav>` : ''}
<div class="markdown-body">${html}</div>
<div class="article-actions"><a href="../assets/md/${encodeURIComponent(page.slug)}.md" download>复制 Markdown</a><span>${escapeHtml(page.path)}</span></div>
</article>`;
  return shell(space, page.title, page.summary, body, navPages, page, '../', null, 'article');
}

function indexHtml(space: SpaceRecord, navPages: FrozenPage[], snapshotId: string): string {
  const list = navPages.map((p) => `<li><a href="pages/${encodeURIComponent(p.slug)}.html"><strong>${escapeHtml(p.title)}</strong><span>${escapeHtml(p.summary)}</span></a></li>`).join('');
  const body = `<section class="home"><p class="eyebrow">只读发布站点</p><h1>${escapeHtml(space.name)}</h1><p class="summary">从本地知识库生成的快照，不包含编辑、删除或 AI 调用。</p><ul class="page-list">${list}</ul><p class="home-note">页面选择与发布检查由 KarpathyWiki 工作台完成。</p></section>`;
  return shell(space, space.name, `从本地知识库生成的只读快照：${space.name}。不包含编辑、删除或 AI 调用。`, body, navPages, undefined, '', snapshotId, 'website');
}

function searchIndex(space: SpaceRecord, pages: FrozenPage[]): { version: number; pages: Array<Record<string, unknown>> } {
  if (space.visibility !== 'public') return { version: 1, pages: [] };
  return {
    version: 1,
    pages: pages.filter((p) => p.visibility === 'public').map((p) => ({
      title: p.title,
      summary: p.summary,
      path: `pages/${encodeURIComponent(p.slug)}.html`,
      slug: p.slug,
      text: p.summary,
    })),
  };
}

function sitemapXml(space: SpaceRecord, pages: FrozenPage[]): string {
  const base = space.baseUrl ? `${space.baseUrl}/p/${space.slug}/` : `/p/${space.slug}/`;
  const publicPages = pages.filter((page) => page.visibility === 'public');
  if (space.visibility !== 'public') {
    return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>\n';
  }
  const urls = [
    `<url><loc>${escapeXml(base)}</loc></url>`,
    ...publicPages.map((page) => `<url><loc>${escapeXml(`${base}pages/${encodeURIComponent(page.slug)}.html`)}</loc></url>`),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
}

function robotsTxt(space: SpaceRecord): string {
  const base = space.baseUrl ? `${space.baseUrl}/p/${space.slug}/` : `/p/${space.slug}/`;
  if (space.visibility === 'public') {
    return `User-agent: *\nAllow: ${base}\nSitemap: ${base}sitemap.xml\n`;
  }
  return `User-agent: *\nDisallow: ${base}\n`;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

async function makeReadonly(dir: string): Promise<void> {
  // Windows 的 chmod 只影响只读位；即使失败也由“从不写入已封存快照”的应用约束兜底。
  // 只读位设置按文件并发，避免 1000 页时串行 chmod 成为封存瓶颈。
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    await mapLimit(entries, 32, async (entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await makeReadonly(full);
      else await fs.chmod(full, 0o444).catch(() => undefined);
    });
    await fs.chmod(dir, 0o555).catch(() => undefined);
  } catch { /* ignore */ }
}

const SITE_CSS = `:root{color-scheme:light dark;--bg:#f7f8fa;--surface:#fff;--text:#182230;--muted:#52606d;--border:#d9dee7;--accent:#1554d1;--accent-soft:#e8efff;--danger:#b42318;--radius:14px}
[data-theme="dark"]{--bg:#0d1117;--surface:#161b22;--text:#e6edf3;--muted:#9aa7b4;--border:#30363d;--accent:#7aa2ff;--accent-soft:#16213e}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.75 system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:var(--accent);text-decoration-thickness:1px;text-underline-offset:3px}a:focus-visible,button:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
.skip-link{position:absolute;left:12px;top:-48px;background:var(--surface);padding:10px 14px;border:1px solid var(--border);border-radius:8px;z-index:20}.skip-link:focus{top:12px}
.topbar{position:sticky;top:0;z-index:10;display:flex;align-items:center;gap:16px;min-height:64px;padding:0 24px;background:color-mix(in srgb,var(--bg) 88%,transparent);border-bottom:1px solid var(--border);backdrop-filter:blur(12px)}
.brand{font-weight:750;color:var(--text);text-decoration:none;white-space:nowrap}.topnav{display:flex;gap:14px;overflow:auto;flex:1;scrollbar-width:thin}.topnav a{white-space:nowrap;color:var(--muted);text-decoration:none;padding:8px 4px}.topnav a[aria-current="page"]{color:var(--text);border-bottom:2px solid var(--accent)}
.actions{display:flex;gap:8px}.icon-btn{min-width:44px;min-height:44px;border:1px solid var(--border);background:var(--surface);color:var(--text);border-radius:10px;padding:0 10px;cursor:pointer}
.search-panel{position:fixed;right:24px;top:76px;z-index:15;width:min(460px,calc(100vw - 32px));padding:16px;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);box-shadow:0 18px 50px rgba(0,0,0,.18)}.search-panel label{display:block;font-weight:600;margin-bottom:8px}.search-panel input{width:100%;min-height:44px;border:1px solid var(--border);border-radius:10px;padding:8px 12px;background:var(--bg);color:var(--text)}.search-results{margin-top:10px;max-height:320px;overflow:auto}.search-results a{display:block;padding:8px 0;border-bottom:1px solid var(--border);text-decoration:none}
.layout{display:grid;grid-template-columns:minmax(180px,240px) minmax(0,1fr);gap:32px;max-width:1280px;margin:0 auto;padding:28px 24px 56px}.sidebar{border-right:1px solid var(--border);padding-right:20px}.side-nav{display:flex;flex-direction:column;gap:6px;position:sticky;top:88px}.side-nav a{padding:9px 10px;border-radius:9px;text-decoration:none;color:var(--muted)}.side-nav a[aria-current="page"]{background:var(--accent-soft);color:var(--text);font-weight:600}
.content{min-width:0}.article,.home{max-width:820px}.article-head h1,.home h1{font-size:clamp(28px,4vw,42px);line-height:1.2;margin:8px 0 10px}.eyebrow{color:var(--muted);font-size:13px;letter-spacing:.08em;text-transform:uppercase;margin:0}.summary{color:var(--muted);font-size:17px}.toc{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:18px 0 26px;padding:12px;border:1px solid var(--border);border-radius:12px;background:var(--surface)}.toc span{font-weight:700;margin-right:6px}.toc a{font-size:14px}
.markdown-body h2,.markdown-body h3,.markdown-body h4{margin:1.6em 0 .6em;line-height:1.3}.markdown-body p{margin:0 0 1em}.markdown-body ul,.markdown-body ol{padding-left:1.4em}.markdown-body blockquote{margin:1em 0;padding:8px 16px;border-left:4px solid var(--accent);background:var(--surface)}.markdown-body pre{overflow:auto;padding:16px;border:1px solid var(--border);border-radius:12px;background:var(--surface)}.markdown-body code{background:var(--accent-soft);padding:2px 5px;border-radius:5px}.markdown-body pre code{background:none;padding:0}.markdown-body img{max-width:100%;height:auto;border-radius:10px}.table-wrap{overflow:auto}.markdown-body table{border-collapse:collapse;width:100%}.markdown-body th,.markdown-body td{border:1px solid var(--border);padding:8px 10px;text-align:left}.article-actions{display:flex;gap:16px;align-items:center;margin-top:32px;padding-top:18px;border-top:1px solid var(--border);font-size:14px;color:var(--muted)}
.home .page-list{list-style:none;padding:0;margin:26px 0;display:grid;gap:10px}.page-list a{display:flex;flex-direction:column;gap:4px;padding:16px;border:1px solid var(--border);border-radius:12px;background:var(--surface);text-decoration:none;color:var(--text)}.page-list span{color:var(--muted);font-size:14px}
.footer{display:flex;justify-content:space-between;gap:12px;max-width:1280px;margin:0 auto;padding:20px 24px 36px;color:var(--muted);border-top:1px solid var(--border);font-size:14px}
@media(max-width:900px){.topnav{display:none}.layout{grid-template-columns:1fr;padding:18px 16px 40px}.sidebar{display:none}.topbar{padding:0 16px;min-height:56px}.search-panel{right:12px;top:64px}.footer{flex-direction:column;padding:18px 16px 32px}}
@media(prefers-reduced-motion:reduce){*{scroll-behavior:auto!important;transition:none!important;animation:none!important}}
`;
const SITE_JS = `(function(){
  var root=document.documentElement;var key='karpathy-publish-theme';
  function apply(t){if(t==='light'||t==='dark'){root.dataset.theme=t;}else{delete root.dataset.theme;}}
  try{apply(localStorage.getItem(key));}catch(e){}
  document.addEventListener('click',function(e){var b=e.target.closest('[data-action="toggle-theme"]');if(b){var next=(root.dataset.theme==='dark')?'light':'dark';apply(next);try{localStorage.setItem(key,next);}catch(e){}}
    var s=e.target.closest('[data-action="toggle-search"]');if(s){var p=document.querySelector('[data-search-panel]');if(p){p.hidden=!p.hidden;if(!p.hidden){var i=p.querySelector('input');if(i)i.focus();}}}
  });
  document.addEventListener('keydown',function(e){if(e.key==='Escape'){var p=document.querySelector('[data-search-panel]');if(p)p.hidden=true;}});
  var panel=document.querySelector('[data-search-panel]');var input=panel?panel.querySelector('input'):null;var results=panel?panel.querySelector('[data-search-results]'):null;var index=null;var indexUrl=(document.body&&document.body.getAttribute('data-search-index'))||'./search-index.json';
  function load(){if(index)return Promise.resolve(index);return fetch(indexUrl).then(function(r){return r.ok?r.json():{pages:[]};}).then(function(j){index=j;return j;}).catch(function(){index={pages:[]};return index;});}
  function render(q){if(!results)return;if(!q){results.innerHTML='';return;}load().then(function(j){var low=q.toLowerCase();var out=(j.pages||[]).filter(function(p){return ((p.title||'')+' '+(p.summary||'')+' '+(p.text||'')).toLowerCase().indexOf(low)>=0;}).slice(0,12);results.innerHTML=out.length?out.map(function(p){return '<a href="'+p.path+'"><strong>'+escapeHtml(p.title)+'</strong><span>'+escapeHtml(p.summary||'')+'</span></a>';}).join(''):'<p>没有找到匹配页面。</p>';});}
  function escapeHtml(v){return String(v).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
  if(input){input.addEventListener('input',function(){render(input.value.trim());});}
})();`;
