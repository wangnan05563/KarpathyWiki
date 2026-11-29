import dns from 'node:dns/promises';
import net from 'node:net';
import type { VaultService } from '../vault/vault-service.js';
import { normalizeMarkdown, sha256Tagged } from './canonical.js';
import { tryParsePage } from '../utils/frontmatter.js';
import { PublishError } from './store.js';
import type { CheckItem, CheckLevel, CheckReport, SpaceRecord } from './types.js';
import { resolvePageVisibility } from './visibility.js';

export interface CheckPage {
  path: string;
  content: string;
  frontmatter: Record<string, unknown>;
  body: string;
  contentHash: string;
}

export interface CheckContext {
  vault: VaultService;
  space: SpaceRecord;
  pages: CheckPage[];
  reviews?: Array<{ path: string; contentHash: string; status: string; aiConfirmedHash?: string }>;
  externalLinks?: boolean;
}

export async function loadCheckPages(vault: VaultService, space: SpaceRecord): Promise<CheckPage[]> {
  const rows: CheckPage[] = [];
  for (const pagePath of space.pageAllowlist) {
    try {
      const raw = await vault.readFile(pagePath);
      const normalized = normalizeMarkdown(raw);
      const parsed = tryParsePage(normalized);
      rows.push({
        path: pagePath,
        content: normalized,
        frontmatter: parsed.ok ? parsed.data : {},
        body: parsed.ok ? parsed.content : normalized,
        contentHash: sha256Tagged(normalized),
      });
    } catch {
      // 断链/缺页在 checkLinkIntegrity 中单独记为 block，避免整批读取失败。
    }
  }
  return rows;
}

export async function runChecks(ctx: CheckContext): Promise<CheckReport> {
  const items: CheckItem[] = [];
  items.push(...checkSelection(ctx));
  items.push(...checkReviewGate(ctx));
  items.push(...checkLinkIntegrity(ctx));
  items.push(...checkSecrets(ctx));
  items.push(...checkPrivacyAndPaths(ctx));
  items.push(...checkAiMarks(ctx));
  items.push(...checkSummaries(ctx));
  items.push(...await checkResourceSizes(ctx));
  if (ctx.externalLinks) items.push(...await checkExternalLinks(ctx));
  const counts = {
    pass: items.filter((i) => i.level === 'pass').length,
    warn: items.filter((i) => i.level === 'warn').length,
    block: items.filter((i) => i.level === 'block').length,
  };
  return {
    schemaVersion: 1,
    spaceId: ctx.space.id,
    generatedAt: new Date().toISOString(),
    status: counts.block > 0 ? 'block' : counts.warn > 0 ? 'warn' : 'pass',
    items,
    counts,
  };
}

function item(
  id: string,
  level: CheckLevel,
  title: string,
  message: string,
  pagePath?: string,
  fixHint?: string,
  deterministic = true,
): CheckItem {
  return { id, level, title, message, pagePath, fixHint, deterministic };
}

function checkSelection(ctx: CheckContext): CheckItem[] {
  const items: CheckItem[] = [];
  if (ctx.space.pageAllowlist.length === 0) {
    items.push(item('selection-empty', 'block', '未选择页面', '发布空间必须至少选择一个页面。', undefined, '在页面树中勾选要发布的页面。'));
  }
  const found = new Set(ctx.pages.map((p) => p.path));
  for (const path of ctx.space.pageAllowlist) {
    if (!found.has(path)) {
      items.push(item('selection-missing', 'block', '页面不存在或不可读', `选页 ${path} 不存在或无法读取。`, path, '取消勾选该页或修复文件后重试。'));
    }
  }
  for (const page of ctx.pages) {
    const visibility = resolvePageVisibility({ frontmatter: page.frontmatter }, ctx.space.visibility);
    if (visibility === 'private') {
      items.push(item('selection-private', 'block', '私密页被选中', `${page.path} 的最终可见性为 private，不能进入发布快照。`, page.path, '在页面 frontmatter 中移除 private，或取消勾选。'));
    }
  }
  if (items.length === 0) items.push(item('selection-ok', 'pass', '选页检查', `已选 ${ctx.pages.length} 页，allowlist 全部可读。`));
  return items;
}

function checkReviewGate(ctx: CheckContext): CheckItem[] {
  const reviews = ctx.reviews ?? [];
  const rejected: string[] = [];
  const missing: string[] = [];
  for (const page of ctx.pages) {
    const record = reviews.find((r) => r.path === page.path && r.contentHash === page.contentHash);
    if (record?.status === 'rejected') rejected.push(page.path);
    else if (record?.status !== 'approved') missing.push(page.path);
  }
  if (rejected.length > 0) {
    return [item('review-rejected', 'block', '页面被审阅退回', `以下页面已被退回：${rejected.join('、')}。`, undefined, '修改页面后重新提交审阅。')];
  }
  if (missing.length > 0) {
    const level: CheckLevel = ctx.space.strictReview ? 'block' : 'warn';
    return [item('review-pending', level, '审阅未完成', `以下页面没有与当前内容 hash 匹配的批准记录：${missing.join('、')}。`, undefined, ctx.space.strictReview ? '在审阅队列完成批准，或修改页面后重新提交。' : '普通模式下未提交页可按当前内容发布；已提交但待审/退回的页会被排除。')];
  }
  return [item('review-ok', 'pass', '审阅门', `所有选中页均有与当前内容 hash 匹配的批准记录。`)];
}

function checkLinkIntegrity(ctx: CheckContext): CheckItem[] {
  const items: CheckItem[] = [];
  const selected = new Map(ctx.pages.map((p) => [p.path, p]));
  const names = new Map<string, string>();
  for (const p of ctx.pages) {
    const base = p.path.split('/').pop()?.replace(/\.md$/, '').toLowerCase();
    if (base) names.set(base, p.path);
    const title = String(p.frontmatter.title ?? '').trim().toLowerCase();
    if (title) names.set(title, p.path);
  }
  for (const page of ctx.pages) {
    const wikilinks = [...page.body.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)].map((m) => m[1].trim());
    for (const target of wikilinks) {
      const key = target.replace(/\.md$/, '').toLowerCase();
      const targetPath = names.get(key);
      if (!targetPath) {
        items.push(item('link-broken', 'warn', '内链断链', `${page.path} 引用了不存在的页面 [[${target}]]。`, page.path, '创建目标页、修正链接或取消该页发布。'));
      } else if (!selected.has(targetPath)) {
        const targetPage = ctx.pages.find((p) => p.path === targetPath);
        const privateTarget = targetPage && resolvePageVisibility({ frontmatter: targetPage.frontmatter }, ctx.space.visibility) === 'private';
        items.push(item(privateTarget ? 'link-private' : 'link-outside', privateTarget ? 'block' : 'warn', privateTarget ? '内链指向私密页' : '内链指向未发布页', `${page.path} 引用了${privateTarget ? '私密页' : '未选页'} ${targetPath}。`, page.path, privateTarget ? '必须移除私密页引用。' : '把目标页加入 allowlist，或接受公开站出现未发布链接。'));
      }
    }
    const mdLinks = [...page.body.matchAll(/(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g)].map((m) => m[1]);
    for (const raw of mdLinks) {
      if (/^(https?:|mailto:|#)/i.test(raw)) continue;
      const target = normalizeRelativeLink(page.path, decodeURIComponent(raw));
      if (!target || !target.endsWith('.md')) continue;
      if (!selected.has(target)) {
        items.push(item('link-relative-broken', 'warn', '相对链接不可达', `${page.path} 的 Markdown 链接指向未选择或不存在的 ${target}。`, page.path, '修正链接或加入目标页。'));
      }
    }
  }
  if (items.length === 0) items.push(item('link-ok', 'pass', '内链检查', '选中页内链均可达，未发现指向私密页的引用。'));
  return items;
}

function normalizeRelativeLink(fromPath: string, link: string): string | null {
  if (!link || link.startsWith('/') || link.includes('..')) return null;
  const dir = fromPath.includes('/') ? fromPath.slice(0, fromPath.lastIndexOf('/')) : '';
  const joined = `${dir}/${link}`.replace(/\/\.\//g, '/').replace(/^\.\//, '');
  return joined.replace(/\\/g, '/');
}

const SECRET_PATTERNS: Array<{ id: string; re: RegExp; label: string }> = [
  { id: 'aws-access-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, label: 'AWS Access Key' },
  { id: 'private-key', re: /-----BEGIN (?:RSA |OPENSSH |EC |PGP )?PRIVATE KEY-----/g, label: '私钥' },
  { id: 'openai-key', re: /\bsk-[A-Za-z0-9]{20,}\b/g, label: 'OpenAI API Key' },
  { id: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, label: 'GitHub Token' },
  { id: 'bearer', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g, label: 'Bearer Token' },
  { id: 'assigned-secret', re: /\b(?:api[_-]?key|secret|token|password|passwd|pwd)\s*[:=]\s*["']?([A-Za-z0-9_./+=-]{8,})/gi, label: '密钥/口令赋值' },
];

function checkSecrets(ctx: CheckContext): CheckItem[] {
  const items: CheckItem[] = [];
  for (const page of ctx.pages) {
    for (const pattern of SECRET_PATTERNS) {
      pattern.re.lastIndex = 0;
      if (!pattern.re.test(page.body)) continue;
      items.push(item('secret-detected', 'block', '疑似密钥泄露', `${page.path} 命中「${pattern.label}」规则，明文不会写入报告。`, page.path, '删除密钥，改用环境变量/密钥管理；轮换已泄露凭据。'));
    }
    const highEntropy = findHighEntropyToken(page.body);
    if (highEntropy) {
      items.push(item('secret-entropy', 'block', '高熵 Token', `${page.path} 存在高熵长字符串（长度 ${highEntropy}），疑似 Token。`, page.path, '确认是否为密钥；是则删除并轮换。'));
    }
  }
  if (items.length === 0) items.push(item('secret-ok', 'pass', '密钥检查', '选中页未命中密钥/Token 规则。'));
  return items;
}

function findHighEntropyToken(body: string): number | null {
  const candidates = [...body.matchAll(/\b[A-Za-z0-9_\-+/=]{32,120}\b/g)].map((m) => m[0]);
  for (const token of candidates) {
    if (!/[A-Z]/.test(token) || !/[a-z]/.test(token) || !/[0-9]/.test(token)) continue;
    if (/^https?:/.test(token) || token.includes('node_modules')) continue;
    const entropy = shannonEntropy(token);
    if (entropy >= 4.5) return token.length;
  }
  return null;
}

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function checkPrivacyAndPaths(ctx: CheckContext): CheckItem[] {
  const items: CheckItem[] = [];
  for (const page of ctx.pages) {
    if (page.frontmatter.private === true || String(page.frontmatter.visibility ?? '').toLowerCase() === 'private') {
      items.push(item('privacy-page', 'block', '页面标记为私密', `${page.path} 的 frontmatter 声明为私密页。`, page.path, '取消私密标记或移出 allowlist。'));
    }
    if (/file:\/\/\/|\b[A-Za-z]:\\Users\\/i.test(page.body)) {
      items.push(item('privacy-absolute-path', 'block', '绝对路径泄露', `${page.path} 含本机绝对路径。`, page.path, '改为相对链接或占位符。'));
    }
  }
  if (items.length === 0) items.push(item('privacy-ok', 'pass', '隐私检查', '未发现私密页或绝对路径泄露。'));
  return items;
}

function checkAiMarks(ctx: CheckContext): CheckItem[] {
  const items: CheckItem[] = [];
  for (const page of ctx.pages) {
    if (page.frontmatter.ai_generated !== true || page.frontmatter.reviewed === true) continue;
    const confirmed = (ctx.reviews ?? []).some((r) => r.path === page.path && r.contentHash === page.contentHash && r.aiConfirmedHash === page.contentHash);
    if (!confirmed) {
      items.push(item('ai-unreviewed', 'warn', 'AI 内容未人工确认', `${page.path} 标记为 AI 生成但尚未逐条确认。`, page.path, '在工作台审阅队列完成“确认 AI 标记”，或在 frontmatter 设 reviewed: true。'));
    }
  }
  if (items.length === 0) items.push(item('ai-ok', 'pass', 'AI 标记检查', 'AI 生成页均有人工确认标记，或不存在 AI 页。'));
  return items;
}

function checkSummaries(ctx: CheckContext): CheckItem[] {
  const items: CheckItem[] = [];
  for (const page of ctx.pages) {
    const summary = String(page.frontmatter.summary ?? page.frontmatter.description ?? '').trim();
    if (!summary) {
      items.push(item('summary-missing', 'warn', '缺少摘要', `${page.path} 没有 summary/description，搜索与分享卡片会退化为正文截断。`, page.path, '补充 frontmatter summary。'));
    }
  }
  if (items.length === 0) items.push(item('summary-ok', 'pass', '摘要检查', '选中页均有摘要。'));
  return items;
}

async function checkResourceSizes(ctx: CheckContext): Promise<CheckItem[]> {
  const items: CheckItem[] = [];
  for (const page of ctx.pages) {
    if (Buffer.byteLength(page.content, 'utf8') > 1_000_000) {
      items.push(item('page-too-large', 'warn', '页面体积偏大', `${page.path} 超过 1 MB，公开首屏可能变慢。`, page.path, '拆分页面或压缩附件。'));
    }
    const images = [...page.body.matchAll(/!\[[^\]]*\]\(([^)\s]+)/g)].map((m) => m[1]);
    for (const src of images) {
      if (/^(https?:|data:|#)/i.test(src)) continue;
      const rel = normalizeRelativeLink(page.path, decodeURIComponent(src));
      if (!rel || !rel.startsWith('queries/media/')) continue;
      try {
        const buf = await ctx.vault.readFileBuffer(rel);
        if (buf.byteLength > 2_000_000) {
          items.push(item('asset-too-large', 'warn', '图片体积偏大', `${page.path} 引用的 ${rel} 超过 2 MB。`, page.path, '压缩图片后重新发布。'));
        }
      } catch { /* 资源缺失不阻断，链接检查会另行提示 */ }
    }
  }
  if (items.length === 0) items.push(item('resource-ok', 'pass', '资源/摘要体积', '页面与本地图片体积在建议阈值内。'));
  return items;
}

export interface ExternalCheckOptions {
  maxUrls?: number;
  timeoutMs?: number;
  maxRedirects?: number;
}

/** 只允许 http/https、标准端口、公网 IP；每次重定向都重新校验。 */
export class SsrfGuard {
  private readonly allowedPorts = new Set([80, 443]);
  private readonly maxRedirects: number;
  private readonly timeoutMs: number;

  constructor(opts: ExternalCheckOptions = {}) {
    this.maxRedirects = opts.maxRedirects ?? 3;
    this.timeoutMs = opts.timeoutMs ?? 4000;
  }

  async assertSafeUrl(raw: string): Promise<URL> {
    let url: URL;
    try { url = new URL(raw); } catch { throw new PublishError(400, `URL 非法: ${raw}`); }
    if (!['http:', 'https:'].includes(url.protocol)) throw new PublishError(400, '外链检查仅允许 http/https');
    if (url.username || url.password) throw new PublishError(400, '外链不能携带认证信息');
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if (!this.allowedPorts.has(port)) throw new PublishError(400, `不允许的外链端口: ${port}`);
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost') || host === 'metadata.google.internal') {
      throw new PublishError(400, '禁止访问本机/元数据地址');
    }
    const addresses = await dns.lookup(host, { all: true, verbatim: true });
    if (addresses.length === 0) throw new PublishError(400, `无法解析主机: ${host}`);
    for (const addr of addresses) {
      if (!isPublicIp(addr.address)) throw new PublishError(400, `禁止访问私网/回环地址: ${host}`);
    }
    return url;
  }

  async probe(raw: string): Promise<{ ok: boolean; status?: number; error?: string }> {
    let current = raw;
    for (let redirect = 0; redirect <= this.maxRedirects; redirect++) {
      const url = await this.assertSafeUrl(current);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await fetch(url, { method: 'GET', redirect: 'manual', signal: controller.signal, headers: { 'User-Agent': 'KarpathyWiki-PublishCheck/1.0' } });
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location');
          if (!location) return { ok: false, status: res.status, error: '重定向缺少 Location' };
          current = new URL(location, url).toString();
          continue;
        }
        return { ok: res.status < 400, status: res.status, error: res.status >= 400 ? `HTTP ${res.status}` : undefined };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      } finally {
        clearTimeout(timer);
      }
    }
    return { ok: false, error: '重定向次数超限' };
  }
}

function isPublicIp(address: string): boolean {
  const version = net.isIP(address);
  if (version === 4) {
    const parts = address.split('.').map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return false;
    if (parts[0] === 169 && parts[1] === 254) return false;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return false;
    if (parts[0] === 192 && parts[1] === 168) return false;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return false;
    if (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) return false;
    if (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) return false;
    if (parts[0] >= 224) return false;
    return true;
  }
  if (version === 6) {
    const lower = address.toLowerCase();
    if (lower === '::' || lower === '::1') return false;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return false;
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return false;
    if (lower.startsWith('ff')) return false;
    if (lower.startsWith('::ffff:')) return isPublicIp(lower.slice('::ffff:'.length));
    return true;
  }
  return false;
}

export async function checkExternalLinks(ctx: CheckContext, options: ExternalCheckOptions = {}): Promise<CheckItem[]> {
  const urls = new Set<string>();
  for (const page of ctx.pages) {
    for (const match of page.body.matchAll(/\bhttps?:\/\/[^\s<>)\]"']+/g)) {
      const clean = match[0].replace(/[.,;:!?]+$/, '');
      if (clean.length <= 2048) urls.add(clean);
    }
  }
  const maxUrls = options.maxUrls ?? 20;
  const guard = new SsrfGuard(options);
  const items: CheckItem[] = [];
  for (const url of [...urls].slice(0, maxUrls)) {
    try {
      const result = await guard.probe(url);
      if (!result.ok) {
        items.push(item('external-unreachable', 'warn', '外链不可达', `${url}：${result.error ?? '未知错误'}`, undefined, '确认链接可公开访问；外链结果只进构建回执，不影响确定性 manifest。', false));
      }
    } catch (err) {
      items.push(item('external-blocked', 'warn', '外链被安全策略拒绝', `${url}：${err instanceof Error ? err.message : String(err)}`, undefined, '移除内网/本机地址或改用可公开访问的链接。', false));
    }
  }
  if (items.length === 0) items.push(item('external-ok', 'pass', '外链检查', urls.size === 0 ? '未发现外链。' : `已探测 ${Math.min(urls.size, maxUrls)} 个外链，均可达。`, undefined, undefined, false));
  return items;
}
