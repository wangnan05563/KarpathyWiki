import { describe, expect, it } from 'vitest';
import { buildContentOutline } from '../src/utils/skillMarkdown';

describe('SKILL.md 目录解析', () => {
  it('关闭的 frontmatter 不进入目录，正文 ATX 标题进入', () => {
    const out = buildContentOutline('---\nname: demo\n---\n# 正文标题\n内容');
    expect(out.headings).toHaveLength(1);
    expect(out.headings[0]).toMatchObject({ text: '正文标题', level: 1 });
    expect(out.html).toContain('id="skill-md-heading-0"');
  });

  it('未闭合 frontmatter 不吞掉后续标题', () => {
    const out = buildContentOutline('---\nname: demo\n# 正文标题\n内容');
    expect(out.headings.map((h) => h.text)).toContain('正文标题');
  });

  it('围栏代码块内的 # 不进入目录', () => {
    const out = buildContentOutline('```bash\n# 注释\n```\n## 真标题');
    expect(out.headings).toHaveLength(1);
    expect(out.headings[0].text).toBe('真标题');
    expect(out.headings[0].level).toBe(2);
  });

  it('HTML 注释内的 # 不进入目录', () => {
    const out = buildContentOutline('<!--\n# 注释标题\n-->\n# 真标题');
    expect(out.headings.map((h) => h.text)).toEqual(['真标题']);
  });

  it('支持 Setext 标题', () => {
    const out = buildContentOutline('一级标题\n===\n\n二级标题\n---\n正文');
    expect(out.headings).toHaveLength(2);
    expect(out.headings[0]).toMatchObject({ text: '一级标题', level: 1 });
    expect(out.headings[1]).toMatchObject({ text: '二级标题', level: 2 });
  });

  it('兼容 CRLF 和深层引用中的普通行', () => {
    const out = buildContentOutline('---\r\nname: demo\r\n---\r\n# 标题\r\n正文');
    expect(out.headings[0].text).toBe('标题');
  });

  it('标题和正文均经过 HTML 转义，不产生可执行标签', () => {
    const out = buildContentOutline('# <img src=x onerror=alert(1)>\n<script>alert(1)</script>');
    expect(out.html).toContain('&lt;img');
    expect(out.html).toContain('&lt;script&gt;');
    expect(out.html).not.toContain('<script>');
    expect(out.html).not.toContain('<img');
  });

  it('只识别 1–3 级 ATX 标题，四级及以下不进入目录', () => {
    const out = buildContentOutline('#### 四级\n### 三级');
    expect(out.headings.map((h) => h.text)).toEqual(['三级']);
  });
});
