// 发布站点 Markdown 渲染器（纯确定性，不依赖浏览器/网络）。
// 为什么不用把前端 markdown-it 的 Vue 管线搬进 API：Node 侧只需要“语义树 + 安全转义”，
// 且发布产物要求不引入随机/运行时字段；这里保留与工作台一致的标题、列表、链接、代码、
// 表格、引用等语义，并由黄金样例测试锁定。

export interface TocHeading {
  level: number;
  text: string;
  id: string;
}

export interface RenderOptions {
  /** 把 Markdown 本地图片 src 改写为发布站点的 assets 路径；返回 null 表示不渲染图片。 */
  rewriteImage?: (src: string, alt: string, title: string | null) => string | null;
  /** 当前页面相对路径；用于解析相对链接。 */
  pagePath?: string;
  /** 站点根相对前缀，例如 '../../'。 */
  linkPrefix?: string;
  /** 把 [[目标]] 解析为发布站点页面 slug；缺省按目标文本 slug 化。 */
  resolveWikilink?: (target: string) => string | null;
}

export interface RenderResult {
  html: string;
  toc: TocHeading[];
  text: string;
}

export function renderMarkdown(markdown: string, options: RenderOptions = {}): RenderResult {
  const lines = normalize(markdown).split('\n');
  const headings: TocHeading[] = [];
  const idCount = new Map<string, number>();
  const html = renderBlocks(lines, options, headings, idCount);
  return { html, toc: headings, text: plainText(markdown) };
}

function normalize(value: string): string {
  return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function renderBlocks(
  lines: string[],
  options: RenderOptions,
  headings: TocHeading[],
  idCount: Map<string, number>,
): string {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    const fence = /^```(\S*)\s*$/.exec(line);
    if (fence) {
      const lang = fence[1] ?? '';
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) code.push(lines[i++]);
      if (i < lines.length) i++;
      out.push(`<pre class="code-block"${lang ? ` data-lang="${escapeAttr(lang)}"` : ''}><code>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const text = stripInline(heading[2]).trim();
      const id = uniqueHeadingId(text, idCount);
      headings.push({ level, text, id });
      out.push(`<h${level} id="${escapeAttr(id)}">${renderInline(heading[2], options)}</h${level}>`);
      i++;
      continue;
    }

    if (/^\s*([-*_])\1\1+\s*$/.test(line)) {
      out.push('<hr />');
      i++;
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) quoted.push(lines[i++].replace(/^>\s?/, ''));
      out.push(`<blockquote>${renderBlocks(quoted, options, headings, idCount)}</blockquote>`);
      continue;
    }

    if (isTableStart(lines, i)) {
      const table = renderTable(lines, i, options);
      out.push(table.html);
      i = table.next;
      continue;
    }

    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      const list = renderList(lines, i, options, headings, idCount);
      out.push(list.html);
      i = list.next;
      continue;
    }

    if (/^\s*<([a-zA-Z][\w-]*)(?:\s|>|\/)/.test(line)) {
      // 原始 HTML 一律转义：发布链路不做任意 HTML allowlist，避免 XSS。
      out.push(`<p>${renderInline(line, options)}</p>`);
      i++;
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) {
      para.push(lines[i++]);
    }
    if (para.length === 0) { i++; continue; }
    out.push(`<p>${renderInline(para.join('\n'), options).replace(/\n/g, '<br />')}</p>`);
  }
  return out.join('\n');
}

function isBlockStart(lines: string[], i: number): boolean {
  const line = lines[i];
  return /^```/.test(line) || /^(#{1,6})\s+/.test(line) || /^>\s?/.test(line) ||
    /^\s*(?:[-*+]|\d+\.)\s+/.test(line) || /^\s*([-*_])\1\1+\s*$/.test(line) ||
    isTableStart(lines, i) || /^\s*<([a-zA-Z][\w-]*)(?:\s|>|\/)/.test(line);
}

function isTableStart(lines: string[], i: number): boolean {
  if (i + 1 >= lines.length) return false;
  const head = lines[i];
  const sep = lines[i + 1];
  if (!head.includes('|') || !sep.includes('|')) return false;
  return /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(sep) && sep.replace(/[^|:-]/g, '').length >= 3;
}

function renderTable(lines: string[], start: number, options: RenderOptions): { html: string; next: number } {
  const headCells = splitTableRow(lines[start]);
  const align = splitTableRow(lines[start + 1]).map((cell) => {
    if (/^:.*:$/.test(cell.trim())) return 'center';
    if (/^:$/.test(cell.trim())) return 'center';
    if (/^:/.test(cell.trim())) return 'left';
    if (/:$/.test(cell.trim())) return 'right';
    return '';
  });
  let i = start + 2;
  const rows: string[] = [];
  while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
    const cells = splitTableRow(lines[i]);
    const tds = cells.map((cell, idx) => `<td${align[idx] ? ` style="text-align:${align[idx]}"` : ''}>${renderInline(cell, options)}</td>`);
    rows.push(`<tr>${tds.join('')}</tr>`);
    i++;
  }
  const th = headCells.map((cell, idx) => `<th${align[idx] ? ` style="text-align:${align[idx]}"` : ''}>${renderInline(cell, options)}</th>`);
  return { html: `<div class="table-wrap"><table><thead><tr>${th.join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`, next: i };
}

function splitTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

function renderList(
  lines: string[],
  start: number,
  options: RenderOptions,
  headings: TocHeading[],
  idCount: Map<string, number>,
): { html: string; next: number } {
  const first = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(lines[start]);
  if (!first) return { html: '', next: start + 1 };
  const ordered = /\d+\./.test(first[2]);
  const baseIndent = first[1].length;
  const items: string[] = [];
  let i = start;
  while (i < lines.length) {
    const match = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(lines[i]);
    if (!match) break;
    if (match[1].length < baseIndent) break;
    if (match[1].length > baseIndent) {
      // 嵌套列表：递归渲染后挂到前一项。
      const nested = renderList(lines, i, options, headings, idCount);
      if (items.length > 0) items[items.length - 1] = items[items.length - 1].replace(/<\/li>$/, `${nested.html}</li>`);
      i = nested.next;
      continue;
    }
    items.push(`<li>${renderInline(match[3], options)}</li>`);
    i++;
  }
  return { html: ordered ? `<ol>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`, next: i };
}

function uniqueHeadingId(text: string, idCount: Map<string, number>): string {
  const base = text.toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 80) || 'section';
  const count = idCount.get(base) ?? 0;
  idCount.set(base, count + 1);
  return count === 0 ? base : `${base}-${count + 1}`;
}

// 行内语法：先保护 code，再转义其余 HTML，最后处理链接/强调。
function renderInline(raw: string, options: RenderOptions): string {
  const codeSpans: string[] = [];
  let text = raw.replace(/`([^`]+)`/g, (_, code: string) => {
    const idx = codeSpans.push(`<code>${escapeHtml(code)}</code>`) - 1;
    return `\u0000CODE${idx}\u0000`;
  });
  text = escapeHtml(text);
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_, idx: string) => codeSpans[Number(idx)] ?? '');

  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+["']([^"']*)["'])?\)/g, (_, alt: string, src: string, title?: string) => {
    const safe = safeUrl(src);
    const rewritten = options.rewriteImage?.(safe, alt, title ?? null) ?? safe;
    if (!rewritten) return escapeHtml(alt);
    return `<img src="${escapeAttr(rewritten)}" alt="${escapeAttr(alt)}"${title ? ` title="${escapeAttr(title)}"` : ''} loading="lazy" />`;
  });

  text = text.replace(/\[\[([^\]|#]+)(?:[|#]([^\]]*))?\]\]/g, (_, target: string, label?: string) => {
    const href = wikilinkHref(target, options);
    return `<a class="wiki-link" href="${escapeAttr(href)}">${escapeHtml(label || target)}</a>`;
  });

  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+["']([^"']*)["'])?\)/g, (_, label: string, href: string, title?: string) => {
    const safe = safeUrl(href);
    const external = /^https?:/i.test(safe);
    const resolved = resolveHref(safe, options);
    return `<a href="${escapeAttr(resolved)}"${external ? ' target="_blank" rel="noopener noreferrer"' : ''}${title ? ` title="${escapeAttr(title)}"` : ''}>${label}</a>`;
  });

  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  text = text.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  text = text.replace(/&lt;(https?:\/\/[^&\s]+)&gt;/g, (_, url: string) => `<a href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a>`);
  return text;
}

function wikilinkHref(target: string, options: RenderOptions): string {
  const resolved = options.resolveWikilink?.(target.trim()) ?? null;
  const slug = resolved || target.trim().replace(/\.md$/, '');
  const prefix = options.linkPrefix ?? './';
  return `${prefix}pages/${encodeURIComponent(slug)}.html`;
}

function resolveHref(href: string, options: RenderOptions): string {
  if (/^(https?:|mailto:|#)/i.test(href)) return href;
  const base = options.linkPrefix ?? './';
  if (href.endsWith('.md')) {
    const name = href.split('/').pop()?.replace(/\.md$/, '') ?? href;
    return `${base}pages/${encodeURIComponent(name)}.html`;
  }
  return href;
}

function safeUrl(value: string): string {
  const trimmed = value.trim();
  if (/^(javascript|vbscript|data:text\/html)/i.test(trimmed)) return '#';
  return trimmed || '#';
}

function stripInline(value: string): string {
  return value.replace(/[*_~`]/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttr(value: string): string {
  return escapeHtml(value).replace(/`/g, '&#96;');
}

export function plainText(markdown: string): string {
  const stripped = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g, '$1')
    .replace(/^[-*+]\s+/gm, '')
    .replace(/^\d+\.\s+/gm, '')
    .replace(/[#>*_~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped;
}

/** 无脚本的纯静态摘要；用于 meta description，截断不破坏 UTF-8。 */
export function makeSummary(markdown: string, maxChars = 180): string {
  const text = plainText(markdown);
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1)}…`;
}
