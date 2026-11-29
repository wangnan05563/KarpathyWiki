import Fastify from 'fastify';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { VaultService } from '../src/vault/vault-service.js';
import { PublishStore } from '../src/publish/store.js';
import { ShareTokenService } from '../src/publish/token.js';
import { buildSnapshot } from '../src/publish/builder.js';
import { registerPublishRoutes } from '../src/publish/routes.js';
import { registerPublicRoutes } from '../src/publish/public.js';

const root = mkdtempSync(path.join(tmpdir(), 'kwiki-publish-ui-'));
const vaultRoot = path.join(root, 'vault');
mkdirSync(path.join(vaultRoot, 'concepts'), { recursive: true });
mkdirSync(path.join(vaultRoot, 'entities'), { recursive: true });

const page = (title: string, summary: string, body: string) => `---\ntitle: ${title}\nsummary: ${summary}\n---\n${body}`;
writeFileSync(path.join(vaultRoot, 'concepts', 'llm-wiki.md'), page('LLM Wiki 总览', '把个人知识库编译成可检索、可引用的本地 Wiki。', '# LLM Wiki 总览\n\n本地优先的知识编译工作流。\n\n## 发布原则\n\n只读快照、确定性构建、审阅门。\n\n| 能力 | 状态 |\n| --- | --- |\n| 发布工作台 | 已实现 |\n| 公开站点 | 已实现 |\n'), 'utf8');
writeFileSync(path.join(vaultRoot, 'concepts', 'retrieval.md'), page('检索增强', '从关键词到语义索引的渐进式检索。', '# 检索增强\n\n先做关键词，再做向量。\n\n## 指标\n\n- P95 < 100ms\n- 索引 gzip < 300KB\n'), 'utf8');
writeFileSync(path.join(vaultRoot, 'entities', 'snapshot.md'), page('快照', '冻结输入生成的只读站点。', '# 快照\n\n快照只读、可回滚、可审计。\n\n## 原子封存\n\n构建失败不覆盖 current。\n'), 'utf8');
writeFileSync(path.join(vaultRoot, 'concepts', 'private-note.md'), page('私密笔记', '不应进入公开站点。', '# 私密笔记\n\n- private: true\n'), 'utf8');

const vault = new VaultService(vaultRoot);
const store = new PublishStore(path.join(root, 'data'));
await store.ensure();
const tokens = new ShareTokenService(store);
await tokens.init();
const actor = { id: 'local-system', name: '本地管理员', role: 'admin' as const };

const allowlist = ['concepts/llm-wiki.md', 'concepts/retrieval.md', 'entities/snapshot.md'];
const publicSpace = await store.createSpace({ name: 'KarpathyWiki 公开笔记', slug: 'karpathy-notes', visibility: 'public', theme: 'auto', pageAllowlist: allowlist, strictReview: false }, actor);
const built = await buildSnapshot(vault, store, { space: publicSpace, actor, confirmWarnings: true, buildId: 'bld-ui-seed' });
const manifest = await store.readManifest(publicSpace.id, built.snapshotId);
await store.writeReviews(publicSpace.id, {
  schemaVersion: 1,
  records: (manifest?.pages ?? []).map((p, index) => ({
    id: `rev-ui-${index}`,
    path: p.path,
    contentHash: p.hash,
    status: 'pending',
    submittedBy: actor.id,
    submittedByName: actor.name,
    submittedAt: new Date().toISOString(),
  })),
});
await store.createSpace({ name: '受限分享空间', slug: 'team-only', visibility: 'unlisted', theme: 'dark', pageAllowlist: ['concepts/retrieval.md'], strictReview: true }, actor);
await tokens.create(publicSpace.id, actor, 1440);

const app = Fastify({ logger: false });
app.decorateRequest('currentUser', null);
app.get('/api/auth/me', async () => ({
  userId: 'local-system', username: '本地管理员', role: 'admin', permissions: ['dashboard', 'browse', 'query', 'ingest', 'publish', 'config', 'users', 'progress', 'graph', 'health', 'skill', 'cleanup'],
}));
app.get('/api/files/pages', async () => ({ pages: [] }));
registerPublishRoutes(app, { vault, store, tokens, authEnabled: false, requireAuth: (_req, _reply, done) => done() });
registerPublicRoutes(app, store, tokens);
await app.listen({ host: '127.0.0.1', port: 3000 });
console.log(`PUBLISH_UI_READY root=${root} space=${publicSpace.id} snapshot=${built.snapshotId}`);
