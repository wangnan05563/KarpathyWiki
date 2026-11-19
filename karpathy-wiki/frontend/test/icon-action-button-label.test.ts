// IconActionButton 可见标签契约（配置中心 UI 质量巡检派生）
// 纯图标按钮只有 hover tooltip 能认出「保存/导入/导出」；label 是可选增强，
// 默认仍保持全站图标化外观，避免组件升级把既有页面全部改成文字按钮。
import { describe, it, expect } from 'vitest';
import { markRaw } from 'vue';
import { mount } from '@vue/test-utils';
import ElementPlus from 'element-plus';
import { Check } from '@element-plus/icons-vue';
import IconActionButton from '../src/components/IconActionButton.vue';

const CheckIcon = markRaw(Check);

function mountButton(props: Record<string, unknown>) {
  return mount(IconActionButton, {
    props: { name: '保存', desc: '保存当前配置', icon: CheckIcon, ...props },
    global: { plugins: [ElementPlus] },
  });
}

describe('IconActionButton 可见标签', () => {
  it('默认不传 label：保持纯图标，不渲染文字', () => {
    const w = mountButton({});
    expect(w.find('.icon-action-label').exists()).toBe(false);
    expect(w.classes()).not.toContain('icon-action-btn--labeled');
  });

  it('传 label：渲染可读文案并切换到自适应宽度变体', () => {
    const w = mountButton({ label: '保存' });
    expect(w.find('.icon-action-label').text()).toBe('保存');
    expect(w.classes()).toContain('icon-action-btn--labeled');
  });

  it('label 不影响 aria-label 与 data-tip 的既有可访问性契约', () => {
    const w = mountButton({ label: '保存' });
    expect(w.attributes('aria-label')).toBe('保存');
    expect(w.attributes('data-tip')).toBe('保存 - 保存当前配置');
  });
});
