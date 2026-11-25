import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './helpers/contrast';

describe('技能列表禁用态可访问性契约', () => {
  const src = readFileSync(join(ROOT, 'src/views/Skill.vue'), 'utf8');

  it('不再对承载文本的 .skill-main 使用组透明度', () => {
    expect(src).not.toMatch(
      /\.skill-item\.is-disabled[^{]*\.skill-main[^{]*\{[^}]*opacity\s*:\s*0\.6/s,
    );
  });

  it('仅弱化非文本图标，文本仍可单独着色', () => {
    expect(src).toMatch(/\.skill-item\.is-disabled\s+\.skill-icon\s*\{[^}]*opacity\s*:\s*0\.6/s);
  });

  it('主信息区提供键盘查看入口', () => {
    expect(src).toMatch(/class="skill-main"[\s\S]*role="button"[\s\S]*tabindex="0"/);
  });
});
