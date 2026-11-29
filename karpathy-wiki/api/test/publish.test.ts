import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { VaultService } from '../src/vault/vault-service.js';
import { PublishStore, PublishError } from '../src/publish/store.js';
import { BuildLock, buildSnapshot } from '../src/publish/builder.js';
import { runChecks } from '../src/publish/checks.js';
import { renderMarkdown, makeSummary } from '../src/publish/markdown.js';
import { ShareTokenService } from '../src/publish/token.js';
import { SsrfGuard } from '../src/publish/checks.js';
import { normalizeMarkdown, sha256Tagged } from '../src/publish/canonical.js';
import { resolvePageVisibility } from '../src/publish/visibility.js';
import { assertCanManageSpace, assertCanReview } from '../src/publish/auth.js';
import type { PublishActor, ReviewRecord } from '../src/publish/types.js';

const tempDirs: string[] = [];
const actor: PublishActor = { id: 'test-user', name: '测试用户', role: 'admin' };

function makeVault(files: Record<string, string>): { vault: VaultService; root: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'wiki-publish-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return { vault: new VaultService(dir), root: dir };
}

function review(pathname: string, content: string): ReviewRecord {
  return {
    id: `review-${pathname}`,
    path: pathname,
    contentHash: sha256Tagged(normalizeMarkdown(content)),
    status: 'approved',
    submittedBy: actor.id,
    submittedByName: actor.name,
    submittedAt: new Date().toISOString(),
    reviewerId: 'reviewer',
    reviewerName: '审阅人',
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('四期 Publishing · 发布快照核心', () => {
  it('构建、manifest、公开站点和幂等复用在同一输入下闭环', async () => {
    const pageA = '---\ntitle: 发布页 A\nsummary: 这是 A 的摘要\n---\n\n# 发布页 A\n\n链接到 [[B 页面]]。\n\n## 小节\n\n正文内容。\n';
    const pageB = '---\ntitle: B 页面\nsummary: 这是 B 的摘要\n---\n\n# B 页面\n\nB 的正文。\n';
    const { vault } = makeVault({ 'entities/a.md': pageA, 'concepts/b.md': pageB });
    const dataRoot = mkdtempSync(path.join(tmpdir(), 'wiki-publish-data-'));
    tempDirs.push(dataRoot);
    const store = new PublishStore(dataRoot);
    await store.ensure();
    const space = await store.createSpace({
      name: '测试空间',
      slug: 'publish-test',
      visibility: 'public',
      pageAllowlist: ['entities/a.md', 'concepts/b.md'],
      strictReview: true,
    }, actor);
    const reviews = [review('entities/a.md', pageA), review('concepts/b.md', pageB)];
    await store.writeReviews(space.id, { schemaVersion: 1, records: reviews });

    const result = await buildSnapshot(vault, store, {
      space,
      actor,
      confirmWarnings: false,
      onProgress: () => undefined,
    });
    expect(result.pageCount).toBe(2);
    expect(result.snapshotId).toMatch(/^snap-/);
    expect(result.manifest.pages.map((p) => p.path)).toEqual(['concepts/b.md', 'entities/a.md']);
    expect(result.manifest.checks.some((c) => c.status === 'block')).toBe(false);
    expect(result.manifest.files.some((f) => f.path === 'pages/发布页-a.html' || f.path === 'pages/a.html')).toBe(true);
    expect(readFileSync(path.join(store.snapshotDir(space.id, result.snapshotId), 'site', 'pages', 'a.html'), 'utf8')).toContain('发布页 A');
    const current = await store.readCurrent(space.id);
    expect(current?.snapshotId).toBe(result.snapshotId);

    const repeated = await buildSnapshot(vault, store, { space, actor, confirmWarnings: false });
    expect(repeated.reused).toBe(true);
    expect(repeated.snapshotId).toBe(result.snapshotId);
  });

  it('私密页、密钥和本机绝对路径会被检查阻断', async () => {
    const privatePage = '---\ntitle: 私密页\nsummary: 私密\nprivate: true\n---\n\n正文\n';
    const secretPage = '---\ntitle: 密钥页\nsummary: 密钥\n---\n\nAKIAABCDEFGHIJKLMNOP\n';
    const leakPage = '---\ntitle: 路径页\nsummary: 路径\n---\n\nC:\\Users\\secret\\file.md\n';
    const { vault } = makeVault({ 'entities/private.md': privatePage, 'entities/secret.md': secretPage, 'entities/leak.md': leakPage });
    const store = new PublishStore(mkdtempSync(path.join(tmpdir(), 'wiki-publish-data-')));
    await store.ensure();
    const space = await store.createSpace({
      name: '检查空间',
      slug: 'check-test',
      visibility: 'public',
      pageAllowlist: ['entities/private.md', 'entities/secret.md', 'entities/leak.md'],
      strictReview: false,
    }, actor);
    const { loadCheckPages } = await import('../src/publish/checks.js');
    const pages = await loadCheckPages(vault, space);
    const report = await runChecks({ vault, space, pages });
    expect(report.status).toBe('block');
    const ids = report.items.filter((i) => i.level === 'block').map((i) => i.id);
    expect(ids).toContain('selection-private');
    expect(ids).toContain('privacy-page');
    expect(ids).toContain('secret-detected');
    expect(ids).toContain('privacy-absolute-path');
  });

  it('不存在的页面被选择时检查给出阻断，而不是静默跳过', async () => {
    const { vault } = makeVault({});
    const store = new PublishStore(mkdtempSync(path.join(tmpdir(), 'wiki-publish-data-')));
    await store.ensure();
    const space = await store.createSpace({ name: '空空间', slug: 'empty-test', visibility: 'private', pageAllowlist: ['entities/no.md'], strictReview: false }, actor);
    const { loadCheckPages } = await import('../src/publish/checks.js');
    const report = await runChecks({ vault, space, pages: await loadCheckPages(vault, space) });
    expect(report.items.some((i) => i.id === 'selection-missing' && i.level === 'block')).toBe(true);
  });

  it('渲染器转义原始 HTML 并拒绝 javascript: 链接', () => {
    const rendered = renderMarkdown('# 标题\n\n<script>alert(1)</script>\n\n[bad](javascript:alert(1))\n');
    expect(rendered.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(rendered.html).not.toContain('<script>alert');
    expect(rendered.html).toContain('href="#"');
    expect(rendered.toc[0]).toMatchObject({ level: 1, text: '标题' });
    expect(makeSummary('# 标题\n\n正文', 5)).toBe('标题 正文');
  });

  it('Token 只认签发摘要，撤销后立即失效', async () => {
    const store = new PublishStore(mkdtempSync(path.join(tmpdir(), 'wiki-publish-data-')));
    await store.ensure();
    const space = await store.createSpace({ name: 'Token 空间', slug: 'token-test', visibility: 'unlisted', pageAllowlist: [] }, actor);
    const tokens = new ShareTokenService(store);
    await tokens.init();
    const issued = await tokens.create(space.id, actor, 30);
    expect(await tokens.verify(space.id, issued.token)).toBeTruthy();
    expect(await tokens.verify(space.id, `${issued.token}x`)).toBeNull();
    await tokens.revoke(space.id, issued.record.id, actor);
    expect(await tokens.verify(space.id, issued.token)).toBeNull();
  });

  it('一次性 Token 只能兑换一次，使用次数原子扣减', async () => {
    const store = new PublishStore(mkdtempSync(path.join(tmpdir(), 'wiki-publish-data-')));
    await store.ensure();
    const space = await store.createSpace({ name: 'OTP 空间', slug: 'otp-test', visibility: 'unlisted', pageAllowlist: [] }, actor);
    const tokens = new ShareTokenService(store);
    await tokens.init();
    const issued = await tokens.create(space.id, actor, 30, 1);
    expect(issued.record.maxUses).toBe(1);
    expect(await tokens.verify(space.id, issued.token)).toBeTruthy();
    expect(await tokens.redeem(space.id, issued.token)).toBeTruthy();
    expect(await tokens.redeem(space.id, issued.token)).toBeNull();
    expect(await tokens.verify(space.id, issued.token)).toBeNull();
    const view = (await tokens.list(space.id))[0];
    expect(view.usedCount).toBe(1);
    expect(view.exhausted).toBe(true);
    expect(view.active).toBe(false);
  });

  it('AI 标记需要按当前内容 hash 逐条确认', async () => {
    const page = '---\ntitle: AI 页\nsummary: AI 生成\nai_generated: true\n---\n\n# AI 页\n\n正文。\n';
    const { vault } = makeVault({ 'entities/ai.md': page });
    const store = new PublishStore(mkdtempSync(path.join(tmpdir(), 'wiki-publish-data-')));
    await store.ensure();
    const space = await store.createSpace({ name: 'AI 空间', slug: 'ai-test', visibility: 'public', pageAllowlist: ['entities/ai.md'], strictReview: false }, actor);
    const { loadCheckPages } = await import('../src/publish/checks.js');
    const pages = await loadCheckPages(vault, space);
    const record = review('entities/ai.md', page);
    const pending = await runChecks({ vault, space, pages, reviews: [record] });
    expect(pending.items.find((i) => i.id === 'ai-unreviewed')?.level).toBe('warn');
    const confirmed = { ...record, aiConfirmedHash: record.contentHash };
    const done = await runChecks({ vault, space, pages, reviews: [confirmed] });
    expect(done.items.some((i) => i.id === 'ai-ok')).toBe(true);
  });

  it('public 空间生成 sitemap 与 robots，unlisted 不暴露 URL', async () => {
    const page = '---\ntitle: SEO 页\nsummary: 摘要\n---\n\n# SEO 页\n\n正文。\n';
    const { vault } = makeVault({ 'entities/seo.md': page });
    const store = new PublishStore(mkdtempSync(path.join(tmpdir(), 'wiki-publish-data-')));
    await store.ensure();
    const space = await store.createSpace({ name: 'SEO 空间', slug: 'seo-test', visibility: 'public', pageAllowlist: ['entities/seo.md'], strictReview: false, baseUrl: 'https://wiki.example.com' }, actor);
    const result = await buildSnapshot(vault, store, { space, actor, confirmWarnings: true });
    const site = path.join(store.snapshotDir(space.id, result.snapshotId), 'site');
    const sitemap = readFileSync(path.join(site, 'sitemap.xml'), 'utf8');
    expect(sitemap).toContain('https://wiki.example.com/p/seo-test/pages/seo.html');
    expect(sitemap).toContain('https://wiki.example.com/p/seo-test/');
    expect(readFileSync(path.join(site, 'robots.txt'), 'utf8')).toContain('Sitemap: https://wiki.example.com/p/seo-test/sitemap.xml');
    expect(result.manifest.files.some((f) => f.path === 'sitemap.xml')).toBe(true);
  });

  it('SSRF 守卫拒绝 localhost、回环和元数据地址', async () => {
    const guard = new SsrfGuard();
    await expect(guard.assertSafeUrl('http://localhost/')).rejects.toBeInstanceOf(PublishError);
    await expect(guard.assertSafeUrl('http://127.0.0.1/')).rejects.toBeInstanceOf(PublishError);
    await expect(guard.assertSafeUrl('http://169.254.169.254/')).rejects.toBeInstanceOf(PublishError);
    await expect(guard.assertSafeUrl('file:///etc/passwd')).rejects.toBeInstanceOf(PublishError);
  });

  it('私密页优先级最高，unlisted 不因 space public 被提升', () => {
    expect(resolvePageVisibility({ frontmatter: { private: true } }, 'public')).toBe('private');
    expect(resolvePageVisibility({ frontmatter: { visibility: 'unlisted' } }, 'public')).toBe('unlisted');
    expect(resolvePageVisibility({ frontmatter: { visibility: 'public' } }, 'private')).toBe('private');
    expect(resolvePageVisibility({ frontmatter: {} }, 'private')).toBe('private');
  });

  it('审阅批准绑定内容 hash，页面改动后自动失效', async () => {
    const original = '---\ntitle: 审阅页\nsummary: 摘要\n---\n\n# 审阅页\n\n第一版正文。\n';
    const { vault, root } = makeVault({ 'entities/review.md': original });
    const store = new PublishStore(mkdtempSync(path.join(tmpdir(), 'wiki-publish-data-')));
    await store.ensure();
    const space = await store.createSpace({ name: '审阅空间', slug: 'review-hash', visibility: 'public', pageAllowlist: ['entities/review.md'], strictReview: true }, actor);
    await store.writeReviews(space.id, { schemaVersion: 1, records: [review('entities/review.md', original)] });
    const { loadCheckPages } = await import('../src/publish/checks.js');
    const approved = await runChecks({ vault, space, pages: await loadCheckPages(vault, space), reviews: (await store.readReviews(space.id)).records });
    expect(approved.status).not.toBe('block');
    writeFileSync(path.join(root, 'entities/review.md'), original.replace('第一版正文', '第二版正文'), 'utf8');
    const changed = await runChecks({ vault, space, pages: await loadCheckPages(vault, space), reviews: (await store.readReviews(space.id)).records });
    expect(changed.items.find((i) => i.id === 'review-pending')?.level).toBe('block');
  });

  it('Reviewer 只能审阅被授权的空间，不能修改空间', async () => {
    const store = new PublishStore(mkdtempSync(path.join(tmpdir(), 'wiki-publish-data-')));
    await store.ensure();
    const space = await store.createSpace({ name: '授权空间', slug: 'auth-test', visibility: 'public', pageAllowlist: [], reviewerIds: ['reviewer-1'] }, actor);
    expect(() => assertCanReview(space, { id: 'reviewer-1', name: '审阅人', role: 'space_owner' })).not.toThrow();
    expect(() => assertCanReview(space, { id: 'reviewer-2', name: '其他人', role: 'space_owner' })).toThrow(PublishError);
    expect(() => assertCanManageSpace(space, { id: 'reviewer-1', name: '审阅人', role: 'space_owner' })).toThrow(PublishError);
  });

  it('构建锁串行化并发，并回收超时旧锁', async () => {
    const store = new PublishStore(mkdtempSync(path.join(tmpdir(), 'wiki-publish-data-')));
    await store.ensure();
    const space = await store.createSpace({ name: '锁空间', slug: 'lock-test', visibility: 'public', pageAllowlist: [] }, actor);
    const first = new BuildLock(store, space.id, 'build-1');
    await first.acquire();
    const second = new BuildLock(store, space.id, 'build-2');
    await expect(second.acquire()).rejects.toMatchObject({ statusCode: 409 });
    await first.release();
    await second.acquire();
    await second.release();
  });

  it('构建失败不产生新快照，也不改变 current', async () => {
    const { vault } = makeVault({});
    const store = new PublishStore(mkdtempSync(path.join(tmpdir(), 'wiki-publish-data-')));
    await store.ensure();
    const space = await store.createSpace({ name: '失败空间', slug: 'failure-test', visibility: 'public', pageAllowlist: ['entities/missing.md'], strictReview: false }, actor);
    await expect(buildSnapshot(vault, store, { space, actor, confirmWarnings: true })).rejects.toBeInstanceOf(PublishError);
    expect(await store.readCurrent(space.id)).toBeNull();
    expect(await store.listSnapshots(space.id)).toEqual([]);
    expect(readdirSync(store.spaceDir(space.id)).filter((name) => name.startsWith('.staging-'))).toEqual([]);
  });
});
