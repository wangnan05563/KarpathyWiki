import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import fs from 'node:fs/promises';
import { parseGithubRepoUrl, fetchGithubRepo } from '../utils/github-connector.js';
import { getVaultRawDir } from '../utils/cleanup-surface.js';
import { type IsolationGuards, createIsolationGuards } from '../middleware/auth.js';

// FR-16-2 GitHub 仓库 Connector 路由
// 遵循 V3.1 §6.2 约束：仅用于 ingest（内容先落 raw/ → compile），禁止跨源 RAG
//
// POST /api/ingest/github: 输入仓库 URL，抓取公开仓库文本文件合并为 Markdown 存 raw/
// 为什么是 JSON 而非 SSE：单次下载+解压即可完成（同书签导入），不需要流式进度
// 为什么分离"抓取"与"compile"：与书签导入同构——前端拿到 combinedMarkdown 后
//   复用 /api/compile 的 text 模式调用 compile，保持职责单一

export function registerGithubIngestRoute(app: FastifyInstance, vaultPath: string, guards: IsolationGuards = createIsolationGuards()) {
  app.post('/api/ingest/github', { preHandler: guards.requireAdmin }, async (request: FastifyRequest, reply: FastifyReply) => {
    const body = (request.body ?? {}) as { url?: string };
    const rawUrl = (body.url ?? '').trim();
    if (!rawUrl) {
      return void reply.code(400).send({ error: '缺少 url 字段' });
    }

    // URL 解析 + 域名白名单（parseGithubRepoUrl 只认 github.com，防 SSRF）
    const ref = parseGithubRepoUrl(rawUrl);
    if (!ref) {
      return void reply.code(400).send({ error: '仅支持 https://github.com/所有者/仓库 格式的公开仓库链接' });
    }

    try {
      const result = await fetchGithubRepo(ref);

      // 保存 Markdown 到 raw/ 目录（与书签导入同一落盘口径）
      const rawDir = getVaultRawDir(vaultPath);
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const rawFilename = `github-${ref.owner}-${ref.repo}-${timestamp}.md`;
      const rawPath = `${rawDir}/${rawFilename}`;
      await fs.mkdir(rawDir, { recursive: true });
      await fs.writeFile(rawPath, result.combinedMarkdown, 'utf8');

      return void reply.send({
        ok: true,
        ...result,
        rawPath,
        message: `已抓取 ${result.repoFullName}（${result.ref} 分支）：${result.fileCount} 个文本文件${result.skippedCount ? `，跳过 ${result.skippedCount} 个非文本/超限文件` : ''}，可立即编译。`,
      });
    } catch (err) {
      request.log.error({ err, url: rawUrl }, 'github-ingest error');
      return void reply.code(500).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
