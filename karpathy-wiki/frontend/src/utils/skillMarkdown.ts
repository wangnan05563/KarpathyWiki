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

export function buildContentOutline(content: string): ContentOutline {
  const headings: ContentHeading[] = [];
  if (!content) return { headings, html: '' };

  // 统一 CRLF，避免标题行末的 \r 影响 Setext/ATX 判断和显示。
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const html: string[] = [];
  const frontmatterEnd = findFrontmatterEnd(lines);
  let inFence = false;
  let fenceChar = '';
  let fenceLength = 0;
  let inHtmlComment = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (i <= frontmatterEnd) {
      html.push(escapeHtml(line));
      continue;
    }

    if (!inFence) {
      if (inHtmlComment) {
        if (trimmed.includes('-->')) inHtmlComment = false;
        html.push(escapeHtml(line));
        continue;
      }
      if (trimmed.startsWith('<!--')) {
        if (!trimmed.includes('-->')) inHtmlComment = true;
        html.push(escapeHtml(line));
        continue;
      }
    }

    const fence = /^(`{3,}|~{3,})/.exec(trimmed)?.[1] ?? '';
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceChar = fence[0];
        fenceLength = fence.length;
      } else if (fence[0] === fenceChar && fence.length >= fenceLength && trimmed.slice(fence.length).trim() === '') {
        inFence = false;
      }
      html.push(escapeHtml(line));
      continue;
    }

    if (!inFence) {
      // Setext 标题：标题文字下一行由连续 = 或 - 构成。
      const next = lines[i + 1];
      const setextLevel = next?.match(/^=+\s*$/)?.[0] ? 1 : next?.match(/^-+\s*$/)?.[0] ? 2 : 0;
      if (setextLevel && trimmed && !trimmed.startsWith('#')) {
        const text = cleanHeadingText(trimmed);
        if (text) {
          const id = `skill-md-heading-${headings.length}`;
          headings.push({ id, text, level: setextLevel });
          html.push(
            `<span id="${id}" class="heading-anchor"></span>${escapeHtml(line)}\n${escapeHtml(next ?? '')}`,
          );
          i += 1;
          continue;
        }
      }

      const match = line.match(/^(#{1,3})[ \t]+(.+?)\s*#*\s*$/);
      const text = match ? cleanHeadingText(match[2]) : '';
      if (match && text) {
        const id = `skill-md-heading-${headings.length}`;
        const level = match[1].length;
        headings.push({ id, text, level });
        html.push(`<span id="${id}" class="heading-anchor"></span>${escapeHtml(line)}`);
        continue;
      }
    }

    html.push(escapeHtml(line));
  }

  return { headings, html: html.join('\n') };
}
