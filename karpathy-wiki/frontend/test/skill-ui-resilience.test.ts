// 技能管理页的失败态 / 筛选空态 / 可访问性回归：
// - 首屏列表 500 不能再伪装成「还没有导入技能」，必须显示错误态且可重试；
// - 仅格式筛选为空时，「清空筛选」必须同时复位格式与关键词；
// - 详情 500 不能无限骨架屏，重试成功后要回到详情内容；
// - 上传区、搜索框和格式筛选要有键盘/ARIA 契约。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

const api = vi.hoisted(() => ({
  fetch: vi.fn(),
}));

vi.mock('../src/utils/apiBase', () => ({
  API_BASE: '/wiki/api',
  apiFetch: vi.fn(async (url: string, init?: RequestInit) => api.fetch(url, init)),
}));

const StateStub = {
  props: ['state', 'loadingText', 'emptyTitle', 'emptyDesc', 'errorText', 'retryLabel'],
  emits: ['retry'],
  template: `
    <div class="state-block" :data-state="state">
      <p class="state-title">{{ state === 'error' ? errorText : emptyTitle }}</p>
      <p v-if="emptyDesc" class="state-desc">{{ emptyDesc }}</p>
      <button v-if="state === 'error'" type="button" class="state-retry" @click="$emit('retry')">重试</button>
      <slot name="action" />
    </div>`,
};
const ButtonStub = {
  emits: ['click'],
  template: '<button type="button" class="button-stub" @click="$emit(\'click\')"><slot /></button>',
};
const SwitchStub = {
  props: ['modelValue'],
  emits: ['change'],
  template: '<button type="button" class="stub-switch" @click="$emit(\'change\', !modelValue)" />',
};

import Skill from '../src/views/Skill.vue';

const zipSkill = {
  id: 'zip-skill',
  name: 'ZIP 技能',
  description: '只有一个 ZIP 技能',
  format: 'zip' as const,
  importedAt: '2026-10-24T10:00:00.000Z',
  size: 2048,
  entryFile: 'SKILL.md',
  enabled: true,
};
const detail = {
  ...zipSkill,
  files: ['SKILL.md', 'scripts/run.py'],
  content: '---\nname: ZIP 技能\n---\n\n# ZIP 技能',
};

function okJson(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

async function mountPage() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(Skill, {
    global: {
      plugins: [pinia],
      stubs: {
        StateBlock: StateStub,
        'el-button': ButtonStub,
        'el-switch': SwitchStub,
        'el-message-box': true,
        'el-icon': true,
      },
    },
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  api.fetch.mockReset();
});

describe('列表失败态', () => {
  it('首屏 500 显示错误态而不是空态，重试成功后恢复列表', async () => {
    let listCalls = 0;
    api.fetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/skills')) {
        listCalls += 1;
        return listCalls === 1
          ? okJson({ error: '模拟故障' }, 500)
          : okJson({ skills: [zipSkill] });
      }
      return okJson({});
    });

    const wrapper = await mountPage();
    expect(api.fetch).toHaveBeenCalledTimes(1);
    expect(wrapper.findAll('.skill-item')).toHaveLength(0);
    expect(wrapper.find('.state-block').attributes('data-state')).toBe('error');
    expect(wrapper.find('.state-title').text()).toContain('技能列表加载失败');
    expect(wrapper.text()).not.toContain('还没有导入技能');

    await wrapper.find('.state-retry').trigger('click');
    await flushPromises();
    expect(wrapper.findAll('.skill-item')).toHaveLength(1);
    expect(wrapper.find('.state-block').exists()).toBe(false);
  });

  it('浏览器网络层失败时显示中文网络提示，而不是 Failed to fetch', async () => {
    api.fetch.mockRejectedValue(new TypeError('Failed to fetch'));

    const wrapper = await mountPage();
    expect(wrapper.find('.state-block').attributes('data-state')).toBe('error');
    expect(wrapper.find('.state-title').text()).toContain('技能列表网络连接失败，请检查网络后重试');
    expect(wrapper.text()).not.toContain('Failed to fetch');
  });
});

describe('筛选空态', () => {
  it('仅切换格式导致无结果时，清空筛选同时复位格式与关键词', async () => {
    api.fetch.mockResolvedValue(okJson({ skills: [zipSkill] }));
    const wrapper = await mountPage();
    expect(wrapper.findAll('.skill-item')).toHaveLength(1);

    const mdButton = wrapper.findAll('.filter-btn').find((b) => b.text() === 'MD')!;
    await mdButton.trigger('click');
    expect(wrapper.findAll('.skill-item')).toHaveLength(0);
    expect(wrapper.find('.state-desc').text()).toContain('当前格式筛选没有结果');

    await wrapper.find('.button-stub').trigger('click');
    await flushPromises();
    expect(wrapper.findAll('.skill-item')).toHaveLength(1);
    expect(wrapper.findAll('.filter-btn')[0].attributes('aria-pressed')).toBe('true');
  });
});

describe('详情失败态', () => {
  it('详情 500 显示错误与重试，重试成功进入详情', async () => {
    let detailCalls = 0;
    api.fetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/skills')) return okJson({ skills: [zipSkill] });
      if (url.endsWith('/skills/zip-skill')) {
        detailCalls += 1;
        return detailCalls === 1
          ? okJson({ error: '详情故障' }, 500)
          : okJson(detail);
      }
      return okJson({});
    });

    const wrapper = await mountPage();
    await wrapper.find('.view-btn').trigger('click');
    await flushPromises();

    expect(wrapper.find('.detail-view').exists()).toBe(true);
    expect(wrapper.find('.detail-content').exists()).toBe(false);
    expect(wrapper.find('.state-block').attributes('data-state')).toBe('error');
    expect(wrapper.find('.state-title').text()).toContain('技能详情加载失败');

    await wrapper.find('.state-retry').trigger('click');
    await flushPromises();
    expect(wrapper.find('.detail-content').exists()).toBe(true);
    expect(wrapper.find('.detail-title').text()).toBe('ZIP 技能');
    expect(wrapper.findAll('.file-item')).toHaveLength(2);
  });
});

describe('已有列表时的刷新失败', () => {
  it('保留现有技能并显示错误条，不退回全屏错误态', async () => {
    let listCalls = 0;
    api.fetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/skills')) {
        listCalls += 1;
        return listCalls === 1
          ? okJson({ skills: [zipSkill] })
          : okJson({ error: '刷新故障' }, 500);
      }
      return okJson({});
    });

    const wrapper = await mountPage();
    expect(wrapper.findAll('.skill-item')).toHaveLength(1);

    await wrapper.find('.refresh-btn').trigger('click');
    await flushPromises();
    expect(wrapper.findAll('.skill-item')).toHaveLength(1);
    expect(wrapper.find('.error-banner').text()).toContain('技能列表加载失败（500），请重试');
    expect(wrapper.find('.state-block').exists()).toBe(false);
  });
});

describe('请求超时', () => {
  it('列表请求超时时显示超时文案，而不是笼统的加载失败', async () => {
    api.fetch.mockRejectedValue(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
    const wrapper = await mountPage();
    expect(wrapper.find('.state-block').attributes('data-state')).toBe('error');
    expect(wrapper.find('.state-title').text()).toContain('技能列表请求超时');
  });

  it('详情请求超时时显示超时文案，并保留重试入口', async () => {
    api.fetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/skills')) return okJson({ skills: [zipSkill] });
      throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    });
    const wrapper = await mountPage();
    await wrapper.find('.view-btn').trigger('click');
    await flushPromises();
    expect(wrapper.find('.state-block').attributes('data-state')).toBe('error');
    expect(wrapper.find('.state-title').text()).toContain('技能详情请求超时');
    expect(wrapper.find('.state-retry').exists()).toBe(true);
  });
});

describe('详情阅读辅助', () => {
  it('详情页提供 SKILL.md 标题目录，点击后收起', async () => {
    api.fetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/skills')) return okJson({ skills: [zipSkill] });
      if (url.endsWith('/skills/zip-skill')) return okJson(detail);
      return okJson({});
    });

    const wrapper = await mountPage();
    await wrapper.find('.view-btn').trigger('click');
    await flushPromises();

    const toggle = wrapper.find('.toc-toggle-btn');
    expect(toggle.text()).toContain('目录 1');
    expect(wrapper.find('.content-toc').exists()).toBe(false);

    await toggle.trigger('click');
    expect(wrapper.find('.content-toc').exists()).toBe(true);
    const items = wrapper.findAll('.toc-item');
    expect(items).toHaveLength(1);
    expect(items[0].text()).toContain('ZIP 技能');

    await items[0].trigger('click');
    expect(wrapper.find('.content-toc').exists()).toBe(false);
  });

  it('详情页可一键复制全文，并在按钮上反馈', async () => {
    api.fetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/skills')) return okJson({ skills: [zipSkill] });
      if (url.endsWith('/skills/zip-skill')) return okJson(detail);
      return okJson({});
    });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    const wrapper = await mountPage();
    await wrapper.find('.view-btn').trigger('click');
    await flushPromises();

    const button = wrapper.find('.copy-content-btn');
    expect(button.text()).toBe('复制全文');
    await button.trigger('click');
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith(detail.content);
    expect(button.text()).toBe('已复制');
  });

  it('技能 ID 与名称相同时不重复展示 ID 徽标', async () => {
    const sameNameSkill = { ...zipSkill, id: '同名技能', name: '同名技能' };
    api.fetch.mockResolvedValue(okJson({ skills: [sameNameSkill] }));

    const wrapper = await mountPage();
    expect(wrapper.findAll('.skill-item')).toHaveLength(1);
    expect(wrapper.find('.skill-id').exists()).toBe(false);
  });

  it('列表元信息合并为单行文本并保留完整 title', async () => {
    api.fetch.mockResolvedValue(okJson({ skills: [zipSkill] }));

    const wrapper = await mountPage();
    const meta = wrapper.find('.skill-meta-text');
    expect(meta.exists()).toBe(true);
    expect(meta.text()).toContain('SKILL.md');
    expect(meta.text()).toContain('2.0 KB');
    expect(wrapper.find('.skill-meta').attributes('title')).toBe(meta.text());
    expect(wrapper.find('.skill-state-badge').text()).toBe('启用');
  });
});

describe('可访问性契约', () => {
  it('上传区可聚焦、搜索有名称、格式筛选有按下态、操作按钮带技能名', async () => {
    api.fetch.mockResolvedValue(okJson({ skills: [zipSkill] }));
    const wrapper = await mountPage();

    const upload = wrapper.find('.upload-zone');
    expect(upload.attributes('role')).toBe('button');
    expect(upload.attributes('tabindex')).toBe('0');
    expect(upload.attributes('aria-label')).toContain('导入技能');

    expect(wrapper.find('.search-input').attributes('aria-label')).toBe('搜索技能名称、ID 或描述');
    const filters = wrapper.findAll('.filter-btn');
    expect(filters[0].attributes('aria-pressed')).toBe('true');
    expect(filters[1].attributes('aria-pressed')).toBe('false');
    expect(wrapper.find('.format-filter').attributes('role')).toBe('group');

    expect(wrapper.find('.view-btn').attributes('aria-label')).toContain('查看技能 ZIP 技能');
    expect(wrapper.find('.delete-btn').attributes('aria-label')).toContain('删除技能 ZIP 技能');
  });
});
