import crypto from 'node:crypto';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { VaultService } from '../vault/vault-service.js';
import { actorFromSession, assertCanBuild, assertCanManageSpace, assertCanReview, isSpaceOwner, isSpaceReviewer } from './auth.js';
import { buildSnapshot } from './builder.js';
import { loadCheckPages, runChecks } from './checks.js';
import { normalizeMarkdown, sha256Tagged } from './canonical.js';
import { tryParsePage } from '../utils/frontmatter.js';
import { exportSnapshotToGit } from './git-export.js';
import { PublishError, PublishStore } from './store.js';
import { ShareTokenService } from './token.js';
import type { CheckItem, PublishManifest, PublishNotification, ReviewComment, ReviewRecord, SpaceRecord } from './types.js';
// H2：选页清单按「页面签名」缓存。签名遍历的成本远低于逐页 readFile + gray-matter 解析，
// 且与数据清洗/缺口分析共用同一份全库快照（derived-cache 内 60s memo）。
import { DerivedCache, computePageSignature } from '../utils/derived-cache.js';

// 工作台选页条目：字段即前端页面树所需的最小集合
interface PublishPageItem {
  path: string;
  name: string;
  title: string;
  summary: string;
  private: boolean;
  bytes: number;
  words: number;
}

// 原实现每次请求全量读盘解析 411 页（实测 avg 298ms / P99 999ms）；
// 页面内容只在写入或外部改动时变化，按签名缓存后命中即内存返回。
const publishPagesCache = new DerivedCache<PublishPageItem[]>(60_000, 'publishPages');

export interface PublishRoutesDeps {
  vault: VaultService;
  store: PublishStore;
  tokens: ShareTokenService;
  authEnabled: boolean;
  requireAuth: preHandlerHookHandler;
}

/** 工作台 API：全部需要登录（auth 关闭时保持单租户管理员语义）。 */
export function registerPublishRoutes(app: FastifyInstance, deps: PublishRoutesDeps): void {
  const { vault, store, tokens, authEnabled, requireAuth } = deps;

  const actorOf = (request: FastifyRequest) => actorFromSession(request.currentUser, authEnabled);
  const pre = { preHandler: requireAuth };

  // 选页数据源：返回正式页面的标题、摘要、体积与字数，供工作台页面树实时统计。
  // 为什么不复用 /api/files/pages：那个接口只返回元数据，不含正文字数/体积，且包含草稿目录。
  // 缓存失效：签名由「路径 + mtime + size」派生，服务写入与 chokidar 监听都会推进
  //   vault 版本号，外部直接改盘也会体现在 mtime 上——三种变更路径均无需显式清缓存。
  app.get('/api/publish/pages', pre, async (_request, reply) => {
    const signature = await computePageSignature(vault.getVaultPath(), vault.getChangeRevision());
    const pages = await publishPagesCache.get(signature, async () => {
      const { tryParsePage } = await import('../utils/frontmatter.js');
      const { makeSummary } = await import('./markdown.js');
      const listed = await vault.listAllPages();
      return Promise.all(listed.map(async (page): Promise<PublishPageItem> => {
        let content = '';
        try { content = await vault.readFile(page.path); } catch { /* 读取失败按空页处理 */ }
        const parsed = tryParsePage(content);
        const body = parsed.ok ? parsed.content : content;
        const title = String(page.frontmatter.title ?? page.name).trim() || page.name;
        const summary = String(page.frontmatter.summary ?? page.frontmatter.description ?? makeSummary(body, 120)).trim();
        const privatePage = page.frontmatter.private === true || page.frontmatter.visibility === 'private';
        return {
          path: page.path,
          name: page.name,
          title,
          summary,
          private: privatePage,
          bytes: Buffer.byteLength(content, 'utf8'),
          words: body.replace(/\s/g, '').length,
        };
      }));
    });
    return reply.send({ pages });
  });

  app.get('/api/publish/spaces', pre, async (request, reply) => {
    const actor = actorOf(request);
    const spaces = await store.listSpaces();
    const visible = spaces.filter((space) => isSpaceOwner(space, actor) || isSpaceReviewer(space, actor) || actor.role === 'admin');
    return reply.send({ spaces: await Promise.all(visible.map((space) => withState(store, space))), publisher: actor });
  });

  app.post('/api/publish/spaces', pre, async (request, reply) => {
    const actor = actorOf(request);
    if (actor.role === 'reader') throw new PublishError(403, '游客不能创建发布空间');
    const body = (request.body ?? {}) as { name?: string; slug?: string; visibility?: string; theme?: string; pageAllowlist?: string[]; strictReview?: boolean; baseUrl?: string; reviewerIds?: string[] };
    const space = await store.createSpace({
      name: body.name ?? '',
      slug: body.slug ?? '',
      visibility: body.visibility as SpaceRecord['visibility'] | undefined,
      theme: body.theme as SpaceRecord['theme'] | undefined,
      pageAllowlist: body.pageAllowlist,
      strictReview: body.strictReview ?? false,
      reviewerIds: body.reviewerIds,
      baseUrl: body.baseUrl,
    }, actor);
    return reply.code(201).send(await withState(store, space));
  });

  app.get('/api/publish/spaces/:id', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanBuild(space, actorOf(request));
    return reply.send(await withState(store, space, true));
  });

  app.patch('/api/publish/spaces/:id', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanManageSpace(space, actorOf(request));
    const body = (request.body ?? {}) as {
      name?: string; slug?: string; visibility?: string; theme?: string;
      pageAllowlist?: string[]; strictReview?: boolean; reviewerIds?: string[]; baseUrl?: string;
    };
    const updated = await store.updateSpace(id, body as never, actorOf(request));
    return reply.send(await withState(store, updated, true));
  });

  app.delete('/api/publish/spaces/:id', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanManageSpace(space, actorOf(request));
    await store.deleteSpace(id, actorOf(request));
    return reply.send({ deleted: true, id });
  });

  app.post('/api/publish/spaces/:id/check', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanBuild(space, actorOf(request));
    const body = (request.body ?? {}) as { externalLinks?: boolean };
    try {
      const pages = await loadCheckPages(vault, space);
      const reviews = (await store.readReviews(id)).records;
      const report = await runChecks({ vault, space, pages, reviews, externalLinks: Boolean(body.externalLinks) });
      return reply.send({ report });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/publish/spaces/:id/reviews', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanBuild(space, actorOf(request));
    const file = await store.readReviews(id);
    return reply.send({ records: file.records });
  });

  app.post('/api/publish/spaces/:id/reviews/submit', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanBuild(space, actorOf(request));
    const actor = actorOf(request);
    const body = (request.body ?? {}) as { paths?: string[] };
    const targets = [...new Set((body.paths?.length ? body.paths : space.pageAllowlist).filter(Boolean))];
    const file = await store.readReviews(id);
    for (const pagePath of targets) {
      if (!space.pageAllowlist.includes(pagePath)) throw new PublishError(400, `页面不在 allowlist: ${pagePath}`);
      const raw = normalizeMarkdown(await vault.readFile(pagePath));
      const hash = sha256Tagged(raw);
      const parsed = tryParsePage(raw);
      const existing = file.records.find((r) => r.path === pagePath);
      const record: ReviewRecord = {
        id: existing?.id ?? crypto.randomUUID(),
        path: pagePath,
        contentHash: hash,
        status: 'pending',
        submittedBy: actor.id,
        submittedByName: actor.name,
        submittedAt: new Date().toISOString(),
        aiGenerated: parsed.ok && parsed.data.ai_generated === true,
        comments: existing?.comments ?? [],
      };
      const idx = file.records.findIndex((r) => r.path === pagePath);
      if (idx >= 0) file.records[idx] = record;
      else file.records.push(record);
    }
    await store.writeReviews(id, file);
    await notifyReviewers(store, space, actor, file.records.filter((r) => targets.includes(r.path)), 'review-submitted');
    await store.audit('review.submit', id, actor, { paths: targets });
    return reply.send({ records: file.records });
  });

  app.patch('/api/publish/spaces/:id/reviews/:reviewId', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const reviewId = String((request.params as { reviewId?: string }).reviewId ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanReview(space, actorOf(request));
    const actor = actorOf(request);
    const body = (request.body ?? {}) as { status?: string; comment?: string };
    if (body.status !== 'approved' && body.status !== 'rejected') throw new PublishError(400, 'status 必须为 approved/rejected');
    const file = await store.readReviews(id);
    const record = file.records.find((r) => r.id === reviewId);
    if (!record) throw new PublishError(404, '审阅记录不存在');
    record.status = body.status;
    record.reviewerId = actor.id;
    record.reviewerName = actor.name;
    record.decidedAt = new Date().toISOString();
    record.comment = String(body.comment ?? '').slice(0, 2000);
    await store.writeReviews(id, file);
    await store.audit('review.decide', id, actor, { reviewId, status: body.status });
    return reply.send({ record });
  });

  app.post('/api/publish/spaces/:id/reviews/batch', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanReview(space, actorOf(request));
    const actor = actorOf(request);
    const body = (request.body ?? {}) as { ids?: string[]; status?: string; comment?: string };
    if (body.status !== 'approved' && body.status !== 'rejected') throw new PublishError(400, 'status 必须为 approved/rejected');
    const ids = [...new Set((body.ids ?? []).map(String).filter(Boolean))];
    if (!ids.length) throw new PublishError(400, '缺少审阅记录 id');
    const comment = String(body.comment ?? '').trim().slice(0, 2000);
    const file = await store.readReviews(id);
    const updated: ReviewRecord[] = [];
    for (const reviewId of ids) {
      const record = file.records.find((r) => r.id === reviewId);
      if (!record) continue;
      record.status = body.status;
      record.reviewerId = actor.id;
      record.reviewerName = actor.name;
      record.decidedAt = new Date().toISOString();
      if (comment) {
        record.comment = comment;
        record.comments = [...(record.comments ?? []), makeComment(actor, comment)];
      }
      updated.push(record);
    }
    if (!updated.length) throw new PublishError(404, '审阅记录不存在');
    await store.writeReviews(id, file);
    await notifySubmitters(store, space, actor, updated, 'review-decided');
    await store.audit('review.batch-decide', id, actor, { reviewIds: updated.map((r) => r.id), status: body.status });
    return reply.send({ records: file.records, updated: updated.map((r) => r.id) });
  });

  app.post('/api/publish/spaces/:id/reviews/:reviewId/comments', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const reviewId = String((request.params as { reviewId?: string }).reviewId ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanReview(space, actorOf(request));
    const actor = actorOf(request);
    const body = String((request.body as { body?: unknown } | null)?.body ?? '').trim();
    if (!body) throw new PublishError(400, '评论不能为空');
    if (body.length > 2000) throw new PublishError(400, '评论最多 2000 个字符');
    const file = await store.readReviews(id);
    const record = file.records.find((r) => r.id === reviewId);
    if (!record) throw new PublishError(404, '审阅记录不存在');
    const comment = makeComment(actor, body);
    record.comments = [...(record.comments ?? []), comment];
    await store.writeReviews(id, file);
    await notifyReviewCounterpart(store, space, actor, record, 'review-comment', `评论：${body.slice(0, 80)}`);
    await store.audit('review.comment', id, actor, { reviewId, commentId: comment.id });
    return reply.send({ record, comment });
  });

  app.post('/api/publish/spaces/:id/reviews/:reviewId/ai-confirm', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const reviewId = String((request.params as { reviewId?: string }).reviewId ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanReview(space, actorOf(request));
    const actor = actorOf(request);
    const body = (request.body ?? {}) as { confirmed?: boolean };
    const file = await store.readReviews(id);
    const record = file.records.find((r) => r.id === reviewId);
    if (!record) throw new PublishError(404, '审阅记录不存在');
    if (body.confirmed === false) {
      record.aiConfirmedHash = undefined;
      record.aiConfirmedBy = undefined;
      record.aiConfirmedByName = undefined;
      record.aiConfirmedAt = undefined;
    } else {
      record.aiConfirmedHash = record.contentHash;
      record.aiConfirmedBy = actor.id;
      record.aiConfirmedByName = actor.name;
      record.aiConfirmedAt = new Date().toISOString();
    }
    await store.writeReviews(id, file);
    await notifyReviewCounterpart(store, space, actor, record, 'ai-confirmed', `AI 标记${body.confirmed === false ? '取消确认' : '已确认'}：${record.path}`);
    await store.audit('review.ai-confirm', id, actor, { reviewId, confirmed: body.confirmed !== false });
    return reply.send({ record });
  });

  app.post('/api/publish/spaces/:id/snapshots', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const space = await store.getRequiredSpace(id);
    const actor = actorOf(request);
    assertCanBuild(space, actor);
    const body = (request.body ?? {}) as { confirmWarnings?: boolean; externalItems?: CheckItem[]; idempotencyKey?: string };
    const key = sanitizeKey(request.headers['idempotency-key'] ?? body.idempotencyKey);
    if (key) {
      const map = await store.readIdempotency(id);
      const existing = map[key];
      if (existing) {
        const manifest = await store.readManifest(id, existing.snapshotId);
        const receipt = await store.readBuildReceipt(id, existing.buildId);
        if (manifest) {
          if (!receipt) throw new PublishError(409, '幂等记录存在但构建回执缺失，请换 key 重新构建');
          return reply.send({ snapshotId: existing.snapshotId, buildId: existing.buildId, manifest, receipt, pageCount: manifest.source.pageCount, sizeBytes: manifest.files.reduce((s, f) => s + f.bytes, 0), reused: true });
        }
      }
    }

    const wantsStream = String(request.headers.accept ?? '').includes('text/event-stream');
    if (!wantsStream) {
      try {
        const result = await buildSnapshot(vault, store, {
          space,
          actor,
          confirmWarnings: Boolean(body.confirmWarnings),
          externalItems: sanitizeItems(body.externalItems),
        });
        if (key) await saveIdempotency(store, id, key, result.snapshotId, result.buildId, result.manifest.inputHash);
        return reply.send(result);
      } catch (err) {
        return sendError(reply, err);
      }
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: string, data: unknown): void => {
      reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send('progress', { percent: 1, phase: 'queue', message: '已进入构建队列' });
    try {
      const result = await buildSnapshot(vault, store, {
        space,
        actor,
        confirmWarnings: Boolean(body.confirmWarnings),
        externalItems: sanitizeItems(body.externalItems),
        onProgress: (progress) => send('progress', progress),
      });
      if (key) await saveIdempotency(store, id, key, result.snapshotId, result.buildId, result.manifest.inputHash);
      send('done', { snapshotId: result.snapshotId, buildId: result.buildId, manifest: result.manifest, receipt: result.receipt, pageCount: result.pageCount, sizeBytes: result.sizeBytes, reused: result.reused });
    } catch (err) {
      send('error', { message: err instanceof Error ? err.message : String(err), statusCode: err instanceof PublishError ? err.statusCode : 500 });
    } finally {
      reply.raw.end();
    }
    return reply;
  });

  app.get('/api/publish/spaces/:id/notifications', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanBuild(space, actorOf(request));
    const actor = actorOf(request);
    const file = await store.readNotifications(id);
    const visible = file.records.filter((n) => actor.role === 'admin' || n.recipientId === actor.id);
    return reply.send({ notifications: visible.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt)), unread: visible.filter((n) => !n.readAt).length });
  });

  app.post('/api/publish/spaces/:id/notifications/read', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanBuild(space, actorOf(request));
    const actor = actorOf(request);
    const body = (request.body ?? {}) as { ids?: string[] };
    const ids = new Set((body.ids ?? []).map(String).filter(Boolean));
    const file = await store.readNotifications(id);
    const now = new Date().toISOString();
    let changed = 0;
    for (const notification of file.records) {
      if (notification.readAt) continue;
      if (actor.role !== 'admin' && notification.recipientId !== actor.id) continue;
      if (ids.size && !ids.has(notification.id)) continue;
      notification.readAt = now;
      changed += 1;
    }
    if (changed) await store.writeNotifications(id, file);
    return reply.send({ changed });
  });

  app.get('/api/publish/spaces/:id/snapshots', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanBuild(space, actorOf(request));
    return reply.send({ snapshots: await store.listSnapshots(id) });
  });

  app.get('/api/publish/spaces/:id/snapshots/:snapshotId', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const snapshotId = String((request.params as { snapshotId?: string }).snapshotId ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanBuild(space, actorOf(request));
    const manifest = await store.readManifest(id, snapshotId);
    if (!manifest) throw new PublishError(404, '快照不存在');
    return reply.send({ manifest });
  });

  app.get('/api/publish/spaces/:id/snapshots/:snapshotId/diff', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const snapshotId = String((request.params as { snapshotId?: string }).snapshotId ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanBuild(space, actorOf(request));
    const manifest = await store.readManifest(id, snapshotId);
    if (!manifest) throw new PublishError(404, '快照不存在');
    const against = String((request.query as { against?: string }).against ?? '');
    const other = await store.readManifest(id, against);
    if (!other) throw new PublishError(404, '对比快照不存在');
    return reply.send({ diff: diffManifests(other, manifest) });
  });

  app.post('/api/publish/spaces/:id/snapshots/:snapshotId/git-export', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const snapshotId = String((request.params as { snapshotId?: string }).snapshotId ?? '');
    const space = await store.getRequiredSpace(id);
    const actor = actorOf(request);
    assertCanBuild(space, actor);
    const body = (request.body ?? {}) as { branch?: string; message?: string };
    try {
      const result = await exportSnapshotToGit(store, space, snapshotId, { actor, branch: body.branch, message: body.message });
      return reply.code(201).send({ export: result });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/publish/spaces/:id/rollback', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const space = await store.getRequiredSpace(id);
    const actor = actorOf(request);
    assertCanBuild(space, actor);
    const body = (request.body ?? {}) as { snapshotId?: string };
    const snapshotId = String(body.snapshotId ?? '');
    if (!snapshotId) throw new PublishError(400, '缺少 snapshotId');
    const manifest = await store.readManifest(id, snapshotId);
    if (!manifest) throw new PublishError(404, '快照不存在');
    await store.writeCurrent(id, { schemaVersion: 1, snapshotId, switchedAt: new Date().toISOString(), operatorId: actor.id, operatorName: actor.name });
    await store.audit('snapshot.rollback', id, actor, { snapshotId });
    return reply.send({ snapshotId, manifest });
  });

  app.get('/api/publish/spaces/:id/receipts', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanBuild(space, actorOf(request));
    return reply.send({ receipts: await store.listBuildReceipts(id) });
  });

  app.get('/api/publish/spaces/:id/receipts/:buildId', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const buildId = String((request.params as { buildId?: string }).buildId ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanBuild(space, actorOf(request));
    const receipt = await store.readBuildReceipt(id, buildId);
    if (!receipt) throw new PublishError(404, '构建回执不存在');
    return reply.send({ receipt });
  });

  app.get('/api/publish/spaces/:id/preview', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanBuild(space, actorOf(request));
    const current = await store.readCurrent(id);
    if (!current) throw new PublishError(404, '还没有已发布快照');
    const manifest = await store.readManifest(id, current.snapshotId);
    if (!manifest) throw new PublishError(404, '快照 manifest 缺失');
    const pageSlug = String((request.query as { pageSlug?: string }).pageSlug ?? manifest.pages.find((p) => p.visibility === 'public')?.slug ?? manifest.pages[0]?.slug ?? '');
    const page = manifest.pages.find((p) => p.slug === pageSlug);
    if (!page) throw new PublishError(404, '页面不存在');
    const file = path.join(store.snapshotDir(id, current.snapshotId), 'site', 'pages', `${pageSlug}.html`);
    try {
      const fs = await import('node:fs/promises');
      const html = await fs.readFile(file, 'utf8');
      return reply.type('text/html; charset=utf-8').send(`<base href="/p/${space.slug}/pages/">${html}`);
    } catch {
      throw new PublishError(404, '预览文件不存在');
    }
  });

  app.get('/api/publish/spaces/:id/share-tokens', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const space = await store.getRequiredSpace(id);
    assertCanManageSpace(space, actorOf(request));
    return reply.send({ tokens: await tokens.list(id) });
  });

  app.post('/api/publish/spaces/:id/share-tokens', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const space = await store.getRequiredSpace(id);
    const actor = actorOf(request);
    assertCanManageSpace(space, actor);
    const body = (request.body ?? {}) as { ttlMinutes?: number; maxUses?: number };
    const created = await tokens.create(id, actor, Number(body.ttlMinutes ?? 24 * 60), Number(body.maxUses ?? 0));
    return reply.code(201).send(created);
  });

  app.delete('/api/publish/spaces/:id/share-tokens/:tokenId', pre, async (request, reply) => {
    const id = String((request.params as { id?: string }).id ?? '');
    const tokenId = String((request.params as { tokenId?: string }).tokenId ?? '');
    const space = await store.getRequiredSpace(id);
    const actor = actorOf(request);
    assertCanManageSpace(space, actor);
    return reply.send({ token: await tokens.revoke(id, tokenId, actor) });
  });
}

function makeComment(actor: PublishActorLike, body: string): ReviewComment {
  return {
    id: crypto.randomUUID(),
    authorId: actor.id,
    authorName: actor.name,
    body,
    createdAt: new Date().toISOString(),
  };
}

type PublishActorLike = { id: string; name: string };

async function appendNotifications(
  store: PublishStore,
  space: SpaceRecord,
  actor: PublishActorLike,
  recipients: string[],
  type: PublishNotification['type'],
  message: string,
  review?: ReviewRecord,
): Promise<void> {
  const targets = [...new Set(recipients.map(String).filter((id) => id && id !== actor.id))];
  if (!targets.length) return;
  const file = await store.readNotifications(space.id);
  for (const recipientId of targets) {
    file.records.push({
      id: crypto.randomUUID(),
      spaceId: space.id,
      type,
      recipientId,
      actorId: actor.id,
      actorName: actor.name,
      reviewId: review?.id,
      path: review?.path,
      message,
      createdAt: new Date().toISOString(),
    });
  }
  file.records = file.records.slice(-500);
  await store.writeNotifications(space.id, file);
}

async function notifyReviewers(store: PublishStore, space: SpaceRecord, actor: PublishActorLike, records: ReviewRecord[], type: PublishNotification['type']): Promise<void> {
  const recipients = [...space.reviewerIds];
  if (!recipients.length && space.ownerId !== actor.id) recipients.push(space.ownerId);
  for (const record of records) {
    await appendNotifications(store, space, actor, recipients, type, `待审阅：${record.path}`, record);
  }
}

async function notifySubmitters(store: PublishStore, space: SpaceRecord, actor: PublishActorLike, records: ReviewRecord[], type: PublishNotification['type']): Promise<void> {
  for (const record of records) {
    await appendNotifications(store, space, actor, [record.submittedBy], type, `审阅结果：${record.path} → ${record.status}`, record);
  }
}

async function notifyReviewCounterpart(store: PublishStore, space: SpaceRecord, actor: PublishActorLike, record: ReviewRecord, type: PublishNotification['type'], message: string): Promise<void> {
  const recipients = actor.id === record.submittedBy
    ? [...space.reviewerIds, space.ownerId]
    : [record.submittedBy];
  await appendNotifications(store, space, actor, recipients, type, message, record);
}

async function withState(store: PublishStore, space: SpaceRecord, includePeek = false): Promise<Record<string, unknown>> {
  const current = await store.readCurrent(space.id);
  const snapshots = await store.listSnapshots(space.id);
  const receipts = await store.listBuildReceipts(space.id);
  const latest = receipts[0] ?? null;
  const result: Record<string, unknown> = {
    ...space,
    state: {
      currentSnapshotId: current?.snapshotId ?? null,
      switchedAt: current?.switchedAt ?? null,
      snapshotCount: snapshots.length,
      latestBuild: latest ? { buildId: latest.buildId, snapshotId: latest.snapshotId, error: latest.error ?? null, finishedAt: latest.finishedAt } : null,
    },
  };
  if (includePeek) {
    result.snapshots = snapshots;
    result.receipts = receipts;
  }
  return result;
}

function diffManifests(from: PublishManifest, to: PublishManifest): Record<string, unknown> {
  const beforePages = new Map(from.pages.map((p) => [p.path, p]));
  const afterPages = new Map(to.pages.map((p) => [p.path, p]));
  const pagesAdded = [...afterPages.keys()].filter((p) => !beforePages.has(p)).sort();
  const pagesRemoved = [...beforePages.keys()].filter((p) => !afterPages.has(p)).sort();
  const pagesChanged = [...afterPages.keys()].filter((p) => beforePages.get(p)?.hash !== afterPages.get(p)?.hash).sort();
  const beforeFiles = new Map(from.files.map((f) => [f.path, f.hash]));
  const afterFiles = new Map(to.files.map((f) => [f.path, f.hash]));
  const filesAdded = [...afterFiles.keys()].filter((p) => !beforeFiles.has(p)).sort();
  const filesRemoved = [...beforeFiles.keys()].filter((p) => !afterFiles.has(p)).sort();
  const filesChanged = [...afterFiles.keys()].filter((p) => beforeFiles.get(p) !== afterFiles.get(p)).sort();
  return { from: from.snapshotId, to: to.snapshotId, pagesAdded, pagesRemoved, pagesChanged, filesAdded, filesRemoved, filesChanged };
}

function sanitizeItems(items: CheckItem[] | undefined): CheckItem[] {
  return Array.isArray(items) ? items.filter((item) => item && typeof item.id === 'string').slice(0, 200) : [];
}

function sanitizeKey(value: unknown): string | null {
  const key = String(value ?? '').trim();
  if (!key) return null;
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(key)) throw new PublishError(400, 'Idempotency-Key 格式非法');
  return key;
}

async function saveIdempotency(store: PublishStore, spaceId: string, key: string, snapshotId: string, buildId: string, inputHash: string): Promise<void> {
  const map = await store.readIdempotency(spaceId);
  map[key] = { snapshotId, buildId, inputHash };
  await store.writeIdempotency(spaceId, map);
}

function sendError(reply: FastifyReply, err: unknown): unknown {
  const status = err instanceof PublishError ? err.statusCode : 500;
  return reply.code(status).send({ error: err instanceof Error ? err.message : String(err), code: err instanceof PublishError ? 'PUBLISH_ERROR' : 'INTERNAL_ERROR' });
}
