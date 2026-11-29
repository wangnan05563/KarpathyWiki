import Fastify from 'fastify';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { VaultService } from '../src/vault/vault-service.js';
import { PublishStore } from '../src/publish/store.js';
import { ShareTokenService } from '../src/publish/token.js';
import { registerPublishRoutes } from '../src/publish/routes.js';
import { registerPublicRoutes } from '../src/publish/public.js';

const tempDirs: string[] = [];

function temp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  const vaultRoot = temp('wiki-publish-route-vault-');
  mkdirSync(path.join(vaultRoot, 'entities'), { recursive: true });
  writeFileSync(path.join(vaultRoot, 'entities', 'hello.md'), '# 公开测试页\n\n这是路由冒烟页。\n\n## 小节\n\n正文。\n', 'utf8');
  const vault = new VaultService(vaultRoot);
  const store = new PublishStore(temp('wiki-publish-route-data-'));
  await store.ensure();
  const tokens = new ShareTokenService(store);
  await tokens.init();
  const app = Fastify();
  app.decorateRequest('currentUser', null);
  registerPublishRoutes(app, {
    vault,
    store,
    tokens,
    authEnabled: false,
    requireAuth: (_request, _reply, done) => done(),
  });
  registerPublicRoutes(app, store, tokens);
  await app.ready();
  return { app, store, tokens };
}

describe('四期 Publishing · 工作台与公开路由', () => {
  it('创建空间、构建快照并通过公开路由读取只读站点', async () => {
    const { app } = await setup();
    const create = await app.inject({
      method: 'POST',
      url: '/api/publish/spaces',
      payload: { name: '路由空间', slug: 'route-test', visibility: 'public', pageAllowlist: ['entities/hello.md'], strictReview: false, baseUrl: 'https://wiki.example.com' },
    });
    expect(create.statusCode).toBe(201);
    const space = create.json() as { id: string };

    const pages = await app.inject({ method: 'GET', url: '/api/publish/pages' });
    expect(pages.statusCode).toBe(200);
    const pageList = pages.json() as { pages: Array<{ path: string; bytes: number; words: number; private: boolean }> };
    expect(pageList.pages[0]).toMatchObject({ path: 'entities/hello.md', private: false });
    expect(pageList.pages[0].bytes).toBeGreaterThan(0);
    expect(pageList.pages[0].words).toBeGreaterThan(0);

    const build = await app.inject({
      method: 'POST',
      url: `/api/publish/spaces/${space.id}/snapshots`,
      payload: { confirmWarnings: true },
    });
    expect(build.statusCode).toBe(200);
    const built = build.json() as { snapshotId: string; manifest: { pages: Array<{ slug: string }> } };
    expect(built.snapshotId).toMatch(/^snap-/);

    const home = await app.inject({ method: 'GET', url: '/p/route-test/' });
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain('路由空间');
    expect(home.headers['content-security-policy']).toContain("default-src 'self'");
    const page = await app.inject({ method: 'GET', url: `/p/route-test/pages/${built.manifest.pages[0].slug}.html` });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('公开测试页');

    const wikiAlias = await app.inject({ method: 'GET', url: '/wiki/p/route-test/' });
    expect(wikiAlias.statusCode).toBe(200);
    const manifest = await app.inject({ method: 'GET', url: '/p/route-test/manifest.json' });
    expect(manifest.statusCode).toBe(200);
    expect((manifest.json() as { schemaVersion: number }).schemaVersion).toBe(1);
    const sitemap = await app.inject({ method: 'GET', url: '/p/route-test/sitemap.xml' });
    expect(sitemap.statusCode).toBe(200);
    expect(sitemap.headers['content-type']).toContain('application/xml');
    expect(sitemap.body).toContain('https://wiki.example.com/p/route-test/pages/hello.html');
    const robots = await app.inject({ method: 'GET', url: '/p/route-test/robots.txt' });
    expect(robots.body).toContain('Sitemap: https://wiki.example.com/p/route-test/sitemap.xml');

    const exported = await app.inject({
      method: 'POST',
      url: `/api/publish/spaces/${space.id}/snapshots/${built.snapshotId}/git-export`,
      payload: { branch: 'publish-test', message: 'test export' },
    });
    expect(exported.statusCode).toBe(201);
    const exportResult = (exported.json() as { export: { repoPath: string; commit: string; branch: string; fileCount: number; message: string } }).export;
    expect(exportResult.branch).toBe('publish-test');
    expect(exportResult.commit).toMatch(/^[a-f0-9]{40}$/);
    expect(exportResult.message).toContain(`snapshot:${built.snapshotId}`);
    expect(exportResult.fileCount).toBeGreaterThan(1);
    await app.close();
  });

  it('审阅批量操作、评论串与通知闭环', async () => {
    const { app } = await setup();
    const create = await app.inject({
      method: 'POST',
      url: '/api/publish/spaces',
      payload: { name: '审阅操作空间', slug: 'review-ops', visibility: 'public', pageAllowlist: ['entities/hello.md'], strictReview: true, reviewerIds: ['reviewer-1'] },
    });
    const space = create.json() as { id: string };
    const submitted = await app.inject({ method: 'POST', url: `/api/publish/spaces/${space.id}/reviews/submit`, payload: { paths: ['entities/hello.md'] } });
    expect(submitted.statusCode).toBe(200);
    const record = (submitted.json() as { records: Array<{ id: string }> }).records[0];
    expect(record.id).toBeTruthy();

    const notifications = await app.inject({ method: 'GET', url: `/api/publish/spaces/${space.id}/notifications` });
    expect(notifications.statusCode).toBe(200);
    expect((notifications.json() as { unread: number }).unread).toBeGreaterThan(0);
    const marked = await app.inject({ method: 'POST', url: `/api/publish/spaces/${space.id}/notifications/read`, payload: {} });
    expect((marked.json() as { changed: number }).changed).toBeGreaterThan(0);

    const comment = await app.inject({ method: 'POST', url: `/api/publish/spaces/${space.id}/reviews/${record.id}/comments`, payload: { body: '请补充来源。' } });
    expect(comment.statusCode).toBe(200);
    expect((comment.json() as { record: { comments: unknown[] } }).record.comments).toHaveLength(1);

    const batch = await app.inject({ method: 'POST', url: `/api/publish/spaces/${space.id}/reviews/batch`, payload: { ids: [record.id], status: 'approved', comment: '批量通过' } });
    expect(batch.statusCode).toBe(200);
    expect((batch.json() as { updated: string[] }).updated).toHaveLength(1);
    const after = await app.inject({ method: 'GET', url: `/api/publish/spaces/${space.id}/reviews` });
    const updated = (after.json() as { records: Array<{ status: string; comments: unknown[] }> }).records[0];
    expect(updated.status).toBe('approved');
    expect(updated.comments.length).toBeGreaterThanOrEqual(2);
    await app.close();
  });

  it('unlisted 站点先 401，Token 兑换后 Cookie 可读', async () => {
    const { app, tokens } = await setup();
    const create = await app.inject({
      method: 'POST',
      url: '/api/publish/spaces',
      payload: { name: '受限空间', slug: 'unlisted-test', visibility: 'unlisted', pageAllowlist: ['entities/hello.md'], strictReview: false },
    });
    const space = create.json() as { id: string };
    const build = await app.inject({ method: 'POST', url: `/api/publish/spaces/${space.id}/snapshots`, payload: { confirmWarnings: true } });
    expect(build.statusCode).toBe(200);
    const denied = await app.inject({ method: 'GET', url: '/p/unlisted-test/' });
    expect(denied.statusCode).toBe(401);
    expect(denied.body).toContain('需要访问 Token');

    const issued = await tokens.create(space.id, { id: 'local-system', name: '本地管理员', role: 'admin' }, 30, 1);
    const redeem = await app.inject({
      method: 'POST',
      url: '/p/unlisted-test/token/redeem',
      headers: { 'content-type': 'text/plain' },
      payload: `token=${encodeURIComponent(issued.token)}`,
    });
    expect(redeem.statusCode).toBe(303);
    const cookie = String(redeem.headers['set-cookie'] ?? '');
    expect(cookie).toContain('HttpOnly');
    const allowed = await app.inject({ method: 'GET', url: '/p/unlisted-test/', headers: { cookie } });
    expect(allowed.statusCode).toBe(200);
    const reuse = await app.inject({
      method: 'POST',
      url: '/p/unlisted-test/token/redeem',
      headers: { 'content-type': 'text/plain' },
      payload: `token=${encodeURIComponent(issued.token)}`,
    });
    expect(reuse.statusCode).toBe(401);
    await app.close();
  });
});
