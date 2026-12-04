// SKILL.md 原文的轻量目录解析：只识别围栏代码块外的 ATX/Setext 1–3 级标题，
// 输出带稳定 id 的、经过 HTML 转义的正文。解析失败不抛异常，最坏退化为无目录。
export interface ContentHeading {
  id: string;
  text: string;
  level: number;
}

export interface ContentOutline {
  headings: ContentHeading[];
  html: string;
}

const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPE_MAP[char] ?? char);
}

export function cleanHeadingText(value: string): string {
  return value
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// 未闭合的 frontmatter 不当作 frontmatter 处理，否则整份文档的标题都会被吞掉。
function findFrontmatterEnd(lines: string[]): number {
  if (lines[0]?.trim() !== '---') return -1;
  const limit = Math.min(lines.length, 40);
  for (let i = 1; i < limit; i++) {
    if (lines[i].trim() === '---') return i;
  }
  return -1;
}

/** 围栏/注释的跨行状态：抽成对象，避免主循环里堆四个布尔变量的分支。 */
interface OutlineScanState {
  inFence: boolean;
  fenceChar: string;
  fenceLength: number;
  inHtmlComment: boolean;
}

/** HTML 注释行（`<!--` 起始、`-->` 结束）：返回 true 表示该行已被注释分支消费。 */
function consumeCommentLine(trimmed: string, st: OutlineScanState): boolean {
  if (st.inHtmlComment) {
    if (trimmed.includes('-->')) st.inHtmlComment = false;
    return true;
  }
  if (!trimmed.startsWith('<!--')) return false;
  if (!trimmed.includes('-->')) st.inHtmlComment = true;
  return true;
}

/** 围栏代码块的开/合行：返回 true 表示该行是围栏标记行，内容不做标题识别。 */
function consumeFenceLine(trimmed: string, st: OutlineScanState): boolean {
  const fence = /^(`{3,}|~{3,})/.exec(trimmed)?.[1] ?? '';
  if (!fence) return false;
  if (!st.inFence) {
    st.inFence = true;
    st.fenceChar = fence[0];
    st.fenceLength = fence.length;
    return true;
  }
  // 闭合要求：同字符、长度不短于开栏、且整行只有围栏（CommonMark）
  if (fence.startsWith(st.fenceChar) && fence.length >= st.fenceLength && trimmed.slice(fence.length).trim() === '') {
    st.inFence = false;
  }
  return true;
}

/** Setext 标题：标题文字下一行由连续 = 或 - 构成；未命中返回 null。 */
function detectSetext(trimmed: string, next: string | undefined): { level: number; text: string } | null {
  // `# Foo` 后跟 `===` 时按 ATX 处理（历史行为，避免同一行被两种规则争抢）
  if (!next || trimmed.startsWith('#')) return null;
  let level = 0;
  if (/^=+\s*$/.test(next)) level = 1;
  else if (/^-+\s*$/.test(next)) level = 2;
  if (!level) return null;
  const text = cleanHeadingText(trimmed);
  return text ? { level, text } : null;
}

/** ATX 标题（# / ## / ###）；未命中或无标题文字时返回 null。 */
function detectAtx(line: string): { level: number; text: string } | null {
  const match = line.match(/^(#{1,3})[ \t]+(.+?)\s*#*\s*$/);
  if (!match) return null;
  const text = cleanHeadingText(match[2]);
  return text ? { level: match[1].length, text } : null;
}

/** 一行标题的识别与渲染：0=不是标题；1=ATX；2=Setext（Setext 会连带下一行的下划线） */
function emitHeading(
  line: string,
  trimmed: string,
  next: string | undefined,
  headings: ContentHeading[],
  html: string[],
): 0 | 1 | 2 {
  const setext = detectSetext(trimmed, next);
  const atx = setext ? null : detectAtx(line);
  const hit = setext ?? atx;
  if (!hit) return 0;
  const id = `skill-md-heading-${headings.length}`;
  headings.push({ id, text: hit.text, level: hit.level });
  const anchor = `<span id="${id}" class="heading-anchor"></span>${escapeHtml(line)}`;
  html.push(setext ? `${anchor}\n${escapeHtml(next ?? '')}` : anchor);
  return setext ? 2 : 1;
}

/** 处理第 i 行并返回下一处理位置：frontmatter/注释/代码围栏/标题各有分支 */
function processLine(
  lines: string[],
  i: number,
  frontmatterEnd: number,
  st: OutlineScanState,
  headings: ContentHeading[],
  html: string[],
): number {
  const line = lines[i];
  const trimmed = line.trim();

  if (i <= frontmatterEnd) {
    html.push(escapeHtml(line));
    return i + 1;
  }
  if (!st.inFence && consumeCommentLine(trimmed, st)) {
    html.push(escapeHtml(line));
    return i + 1;
  }
  if (consumeFenceLine(trimmed, st)) {
    html.push(escapeHtml(line));
    return i + 1;
  }
  if (st.inFence) {
    html.push(escapeHtml(line));
    return i + 1;
  }

  const headingKind = emitHeading(line, trimmed, lines[i + 1], headings, html);
  // Setext 标题连带渲染下一行的下划线，跳过它
  if (headingKind === 2) return i + 2;
  if (headingKind === 0) html.push(escapeHtml(line));
  return i + 1;
}

export function buildContentOutline(content: string): ContentOutline {
  const headings: ContentHeading[] = [];
  if (!content) return { headings, html: '' };

  // 统一 CRLF，避免标题行末的 \r 影响 Setext/ATX 判断和显示。
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const html: string[] = [];
  const frontmatterEnd = findFrontmatterEnd(lines);
  const st: OutlineScanState = { inFence: false, fenceChar: '', fenceLength: 0, inHtmlComment: false };

  for (let i = 0; i < lines.length; ) {
    i = processLine(lines, i, frontmatterEnd, st, headings, html);
  }

  return { headings, html: html.join('\n') };
}
