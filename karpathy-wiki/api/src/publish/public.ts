import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PublishStore } from './store.js';
import { ShareTokenService } from './token.js';
import type { SpaceRecord } from './types.js';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

const PUBLIC_PREFIXES = ['/p', '/wiki/p'];

/** 公开站点：只读、无写 API、无模型调用；unlisted 由短期 HttpOnly Cookie 或显式请求头保护。 */
export function registerPublicRoutes(
  app: FastifyInstance,
  store: PublishStore,
  tokens: ShareTokenService,
): void {
  app.addContentTypeParser('text/plain', { parseAs: 'string' }, (_req, body, done) => {
    done(null, body);
  });

  for (const base of PUBLIC_PREFIXES) {
    app.get(`${base}/:slug`, async (request: FastifyRequest, reply: FastifyReply) => {
      const slug = String((request.params as { slug?: string }).slug ?? '');
      return reply.redirect(`${base}/${encodeURIComponent(slug)}/`, 308);
    });

    app.get(`${base}/:slug/`, async (request: FastifyRequest, reply: FastifyReply) => {
      return servePublic(request, reply, store, tokens, base, '');
    });

    app.get(`${base}/:slug/*`, async (request: FastifyRequest, reply: FastifyReply) => {
      const slug = String((request.params as { slug?: string }).slug ?? '');
      const urlPath = (request.url || '').split('?')[0];
      const prefix = `${base}/${slug}/`;
      let rel = '';
      try {
        rel = decodeURIComponent(urlPath.slice(prefix.length));
      } catch {
        return reply.code(400).type('text/plain; charset=utf-8').send('非法路径编码');
      }
      return servePublic(request, reply, store, tokens, base, rel);
    });

    app.post(`${base}/:slug/token/redeem`, async (request: FastifyRequest, reply: FastifyReply) => {
      const slug = String((request.params as { slug?: string }).slug ?? '');
      const space = await store.findBySlug(slug);
      if (!space) return reply.code(404).send({ error: '发布空间不存在' });
      let token: string | undefined;
      if (typeof request.body === 'string') {
        token = parseFormToken(request.body);
      } else if (request.body && typeof request.body === 'object') {
        token = String((request.body as { token?: unknown }).token ?? '');
      }
      if (!token) return reply.code(400).send({ error: '缺少 token' });
      const record = await tokens.redeem(space.id, token);
      if (!record) return reply.code(401).send({ error: 'Token 无效、已过期、已撤销或使用次数已耗尽' });
      const session = await tokens.createSession(space.id);
      reply.header('Set-Cookie', `publish_session_${space.slug}=${encodeURIComponent(session.token)}; HttpOnly; SameSite=Lax; Path=${base}/${space.slug}/; Max-Age=${Math.max(1, Math.floor((Date.parse(session.expiresAt) - Date.now()) / 1000))}`);
      reply.header('Cache-Control', 'no-store');
      return reply.redirect(`${base}/${space.slug}/`, 303);
    });
  }
}

async function servePublic(
  request: FastifyRequest,
  reply: FastifyReply,
  store: PublishStore,
  tokens: ShareTokenService,
  base: string,
  rel: string,
): Promise<unknown> {
  const slug = String((request.params as { slug?: string }).slug ?? '');
  const space = await store.findBySlug(slug);
  if (!space || space.deletedAt) return reply.code(404).type('text/html; charset=utf-8').send(notFoundPage());
  const current = await store.readCurrent(space.id);
  if (!current) return reply.code(404).type('text/html; charset=utf-8').send(notFoundPage('该空间还没有已发布的快照'));
  const manifest = await store.readManifest(space.id, current.snapshotId);
  if (!manifest) return reply.code(500).type('text/html; charset=utf-8').send(notFoundPage('快照 manifest 缺失'));

  const normalized = safeRelative(rel);
  if (normalized === null) return reply.code(400).type('text/plain; charset=utf-8').send('非法路径');
  if (normalized === 'manifest.json' || normalized === 'search-index.json') {
    if (space.visibility === 'unlisted' && !(await hasToken(request, space, tokens))) {
      return reply.code(401).type('text/html; charset=utf-8').send(tokenPage(space, base, '该空间需要访问 Token'));
    }
  } else if (normalized.startsWith('pages/')) {
    const pageSlug = normalized.slice('pages/'.length).replace(/\.html$/, '');
    const page = manifest.pages.find((p) => p.slug === pageSlug);
    if (page?.visibility === 'unlisted' && !(await hasToken(request, space, tokens))) {
      return reply.code(401).type('text/html; charset=utf-8').send(tokenPage(space, base, '该页面需要访问 Token'));
    }
  } else if (normalized === '' && space.visibility === 'unlisted' && !(await hasToken(request, space, tokens))) {
    return reply.code(401).type('text/html; charset=utf-8').send(tokenPage(space, base, '该空间需要访问 Token'));
  }

  const snapshotDir = store.snapshotDir(space.id, current.snapshotId);
  const siteFile = normalized === '' ? 'index.html' : normalized;
  const siteRoot = path.resolve(path.join(snapshotDir, 'site'));
  const full = normalized === 'manifest.json'
    ? path.resolve(path.join(snapshotDir, 'manifest.json'))
    : path.resolve(path.join(siteRoot, siteFile));
  if (normalized !== 'manifest.json' && !full.startsWith(siteRoot + path.sep)) return reply.code(400).type('text/plain; charset=utf-8').send('非法路径');

  try {
    const bytes = await fs.readFile(full);
    const ext = path.extname(full).toLowerCase();
    reply.header('Cache-Control', space.visibility === 'unlisted' ? 'no-store' : 'public, max-age=300');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    return reply.type(CONTENT_TYPES[ext] ?? 'application/octet-stream').send(bytes);
  } catch {
    return reply.code(404).type('text/html; charset=utf-8').send(notFoundPage('页面或资源不存在'));
  }
}

async function hasToken(request: FastifyRequest, space: SpaceRecord, tokens: ShareTokenService): Promise<boolean> {
  const header = request.headers['x-publish-token'];
  const headerToken = Array.isArray(header) ? header[0] : header;
  if (headerToken && await tokens.redeem(space.id, headerToken)) return true;
  const cookie = request.headers.cookie;
  if (!cookie) return false;
  const sessionValue = readCookie(cookie, `publish_session_${space.slug}`);
  if (sessionValue) {
    try {
      if (await tokens.verifySession(space.id, decodeURIComponent(sessionValue))) return true;
    } catch { /* fall through to legacy cookie */ }
  }
  // 兼容旧版 `publish_<slug>` 原始 Token Cookie；新兑换一律签发 session Cookie。
  const legacy = readCookie(cookie, `publish_${space.slug}`);
  if (!legacy) return false;
  try {
    return Boolean(await tokens.verify(space.id, decodeURIComponent(legacy)));
  } catch {
    return false;
  }
}

function readCookie(cookie: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|;\\s*)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=([^;]+)`).exec(cookie);
  return match?.[1];
}

function parseFormToken(body: string): string | undefined {
  const params = new URLSearchParams(body);
  return params.get('token') ?? undefined;
}

function safeRelative(rel: string): string | null {
  if (!rel) return '';
  if (rel.includes('\0') || rel.includes('..')) return null;
  const normalized = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  if (normalized.split('/').some((part) => part === '.')) return null;
  return normalized;
}

function notFoundPage(message = '页面不存在'): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>404</title></head><body style="font-family:system-ui;padding:40px"><h1>404</h1><p>${escapeHtml(message)}</p></body></html>`;
}

function tokenPage(space: SpaceRecord, base: string, message: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>需要访问 Token</title></head><body style="font-family:system-ui;max-width:560px;margin:10vh auto;padding:24px"><h1>需要访问 Token</h1><p>${escapeHtml(message)}。Token 不会出现在 URL、history 或 referrer 中。</p><form method="post" action="${base}/${encodeURIComponent(space.slug)}/token/redeem" enctype="text/plain"><label for="token">访问 Token</label><br><input id="token" name="token" type="password" required autocomplete="off" style="min-height:44px;width:100%;margin:8px 0"><button type="submit" style="min-height:44px;padding:0 18px">进入</button></form></body></html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
