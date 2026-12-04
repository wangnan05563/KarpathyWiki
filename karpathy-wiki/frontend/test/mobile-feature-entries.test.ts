// T02914（PRD R-MOB 补功能入口）：移动端「我的 → 功能入口」挂载回归。
// ------------------------------------------------------------------
// 此前技能/数据清洗/缓存清理在移动端零入口，且 MobileQuery 会话失效提示指向
// 移动端根本不存在的「配置中心」页（错指引）。本期口径（T02480 用户裁决）：只补
// 功能入口——MobileMe 按权限渲染入口，MobileShell 全宽挂载对应桌面视图。
// 体检中心 UI 优化：沿用同一机制补入口，权限仍复用桌面 menu.ts 的 `health` 权限点。
// 入口显隐复用 authStore.hasPermission（与桌面 filterVisibleMenus 同一权限口径）。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import MobileMe from '../src/components/mobile/MobileMe.vue';
import MobileShell from '../src/components/mobile/MobileShell.vue';
import { useAuthStore } from '../src/stores/auth';
import type { UserInfo } from '../src/types';

// MobileMe 依赖的外部面：模型预设（走 API）与 per-user IndexedDB 配置——全部桩化，
// 只保留「权限 → 入口渲染 → emit」这条被测链路。
vi.mock('../src/stores/model', () => ({
  useModelStore: () => ({ presets: [], selectedPresetKey: '', loadPresets: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('../src/services/userConfig', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    loadAiUserConfigForPreset: vi.fn().mockResolvedValue({ provider: 'glm', baseUrl: '', model: '', apiKey: '' }),
    saveAiUserConfigForPreset: vi.fn().mockResolvedValue(undefined),
  };
});

// MobileShell 集成面：重型子组件全部桩化（含被挂载的三个桌面视图），
// MobileMe 也桩化——它自身的入口渲染由上面第一组用例真实挂载覆盖。
vi.mock('../src/components/mobile/MobileQuery.vue', () => ({ default: { template: '<div class="stub-query" />' } }));
vi.mock('../src/components/mobile/MobileBrowse.vue', () => ({ default: { template: '<div class="stub-browse" />' } }));
vi.mock('../src/components/mobile/MobileIngest.vue', () => ({ default: { template: '<div class="stub-ingest" />' } }));
vi.mock('../src/components/mobile/MobileListen.vue', () => ({ default: { template: '<div class="stub-listen" />' } }));
vi.mock('../src/components/mobile/MobileLogin.vue', () => ({ default: { template: '<div class="stub-login" />' } }));
vi.mock('../src/views/Skill.vue', () => ({ default: { template: '<div class="stub-view-skill" />' } }));
vi.mock('../src/views/Cleanup.vue', () => ({ default: { template: '<div class="stub-view-cleanup" />' } }));
vi.mock('../src/views/DataClean.vue', () => ({ default: { template: '<div class="stub-view-dataclean" />' } }));
vi.mock('../src/views/Health.vue', () => ({ default: { template: '<div class="stub-view-health" />' } }));

function makeUser(permissions: string[]): UserInfo {
  return {
    id: 'u1', username: 'admin', role: 'admin', enabled: true,
    createdAt: '2026-10-23T00:00:00Z', updatedAt: '2026-10-23T00:00:00Z',
    permissions: permissions as UserInfo['permissions'],
  };
}

describe('MobileMe 功能入口（T02914）', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
  });

  async function mountMe(permissions: string[]) {
    const authStore = useAuthStore();
    authStore.token = 't02914';
    authStore.user = makeUser(permissions);
    const w = mount(MobileMe, { global: { plugins: [] } });
    await flushPromises();
    return w;
  }

  it('admin（含 skill+cleanup 权限）看到 3 个入口，点击 emit 对应 key', async () => {
    const w = await mountMe(['skill', 'cleanup']);
    const items = w.findAll('.mme-feature-item');
    expect(items.map((i) => i.text().replace('›', '').trim())).toEqual(['技能管理', '缓存与日志清理', '页面质量清洗']);
    await items[0]!.trigger('click');
    expect(w.emitted('open-feature')).toEqual([['skill']]);
    await items[2]!.trigger('click');
    expect(w.emitted('open-feature')![1]).toEqual(['dataclean']);
  });

  it('只有 cleanup 权限的用户：两个清理入口可见，技能管理不可见', async () => {
    const w = await mountMe(['cleanup']);
    const labels = w.findAll('.mme-feature-item').map((i) => i.text().replace('›', '').trim());
    expect(labels).toEqual(['缓存与日志清理', '页面质量清洗']);
    expect(w.text()).not.toContain('技能管理');
  });

  it('有 health 权限的用户：体检中心入口可见并排在首位，点击 emit health', async () => {
    const w = await mountMe(['health', 'skill', 'cleanup']);
    const items = w.findAll('.mme-feature-item');
    expect(items.map((i) => i.text().replace('›', '').trim())).toEqual([
      '体检中心',
      '技能管理',
      '缓存与日志清理',
      '页面质量清洗',
    ]);
    await items[0]!.trigger('click');
    expect(w.emitted('open-feature')).toEqual([['health']]);
  });

  it('只有 query 权限的用户：体检中心不越权出现', async () => {
    const w = await mountMe(['query']);
    expect(w.find('.mme-features').exists()).toBe(false);
    expect(w.text()).not.toContain('体检中心');
  });

  it('无相关权限的用户：整个功能入口区不渲染（不出现越权入口）', async () => {
    const w = await mountMe(['query']);
    expect(w.find('.mme-features').exists()).toBe(false);
  });
});

describe('MobileMe 完整功能清单（PRD R-A1）', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
  });

  async function mountMe(permissions: string[]) {
    const authStore = useAuthStore();
    authStore.token = 'ra1';
    authStore.user = makeUser(permissions);
    const w = mount(MobileMe, { global: { plugins: [] } });
    await flushPromises();
    return w;
  }

  it('清单按桌面侧栏同款分组渲染，desktop 项带「请在桌面端使用」且不可点', async () => {
    // config 菜单复用 dashboard 权限点（menu.ts 既有口径），故系统组也会出现
    const w = await mountMe(['query', 'browse', 'ingest', 'dashboard', 'graph']);
    // 分组标题沿用 menu.ts 的四组定义（知识/生产/运维/系统），权限外组不渲染
    const groupTitles = w.findAll('.mme-af-group-title').map((t) => t.text());
    expect(groupTitles).toEqual(['知识', '生产', '系统']);
    // tab 直达项（问答/浏览/投递）渲染为按钮
    const btnLabels = w.findAll('.mme-af-btn').map((b) => b.text().replace('›', '').trim());
    expect(btnLabels).toEqual(['知识浏览', '知识问答', '投递资料']);
    // desktop 项（仪表盘/图谱/配置中心）为说明行：带标注、无按钮
    expect(w.findAll('.mme-af-desktop-note').map((n) => n.text())).toEqual(['请在桌面端使用', '请在桌面端使用', '请在桌面端使用']);
    const desktopNames = w.findAll('.mme-af-name').map((n) => n.text());
    expect(desktopNames).toEqual(['仪表盘', '知识图谱', '配置中心']);
  });

  it('tab 类条目点击 emit open-tab，feature 类条目点击 emit open-feature', async () => {
    const w = await mountMe(['query', 'ingest', 'skill']);
    const btns = w.findAll('.mme-af-btn');
    const byLabel = (label: string) => btns.find((b) => b.text().includes(label))!;
    await byLabel('知识问答').trigger('click');
    expect(w.emitted('open-tab')).toEqual([['query']]);
    await byLabel('投递资料').trigger('click');
    expect(w.emitted('open-tab')![1]).toEqual(['ingest']);
    await byLabel('技能管理').trigger('click');
    expect(w.emitted('open-feature')).toEqual([['skill']]);
  });

  it('无权限项不出现在完整清单中（权限口径与桌面 filterVisibleMenus 一致）', async () => {
    const w = await mountMe(['query']);
    expect(w.text()).toContain('全部功能');
    expect(w.text()).not.toContain('用户管理');
    expect(w.text()).not.toContain('内网穿透');
    expect(w.text()).not.toContain('体检中心');
  });

  it('全量权限（16 菜单权限齐）时四个分组全部渲染', async () => {
    const w = await mountMe(['dashboard', 'browse', 'query', 'graph', 'ingest', 'progress', 'publish', 'health', 'cleanup', 'skill', 'tunnel', 'users', 'help', 'about']);
    expect(w.findAll('.mme-af-group-title').map((t) => t.text())).toEqual(['知识', '生产', '运维', '系统']);
  });
});

describe('MobileShell 功能视图承载（T02914）', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
  });

  async function mountShell() {
    const authStore = useAuthStore();
    authStore.token = 't02914';
    authStore.user = makeUser(['skill', 'cleanup']);
    const w = mount(MobileShell, { global: { plugins: [] } });
    await flushPromises();
    // 入口在「我的」Tab 内：先切过去再找功能入口
    const meTab = w.findAll('.tab-item').find((t) => t.attributes('aria-label') === '我的')!;
    await meTab.trigger('click');
    await flushPromises();
    return w;
  }

  it('真实 MobileMe 入口 emit 后主区域切换为桌面视图（标题 + 返回条），原 Tab 视图隐藏；点返回还原', async () => {
    const w = await mountShell();
    const skillEntry = w.findAll('.mme-feature-item').find((i) => i.text().includes('技能管理'))!;
    expect(skillEntry, 'admin 应看到技能管理入口').toBeTruthy();
    await skillEntry.trigger('click');
    const feature = w.find('.mobile-feature');
    expect(feature.exists()).toBe(true);
    expect(feature.classes()).toContain('mobile-feature--skill');
    expect(w.find('.mf-title')!.text()).toBe('技能管理');
    expect(w.find('.stub-view-skill').exists()).toBe(true);
    expect(w.find('.stub-query').exists()).toBe(false);
    await w.find('.mf-back').trigger('click');
    expect(w.find('.mobile-feature').exists()).toBe(false);
    // 功能视图从「我的」打开，返回后回到的还是「我的」Tab（MobileMe 真实组件回归）
    expect(w.find('.mme-root').exists()).toBe(true);
    expect(w.find('.stub-query').exists()).toBe(false);
  });

  it('功能视图打开时点任意 Tab 直接回到该 Tab（5 Tab 布局不被顶坏）', async () => {
    const w = await mountShell();
    const skillEntry = w.findAll('.mme-feature-item').find((i) => i.text().includes('技能管理'))!;
    await skillEntry.trigger('click');
    expect(w.find('.mobile-feature').exists()).toBe(true);
    const browseTab = w.findAll('.tab-item').find((t) => t.attributes('aria-label') === '浏览')!;
    await browseTab.trigger('click');
    expect(w.find('.mobile-feature').exists()).toBe(false);
    expect(w.find('.stub-browse').exists()).toBe(true);
  });
});

describe('T02914 源码守护（错指引不回潮）', () => {
  const fs = require('node:fs') as typeof import('node:fs');
  const path = require('node:path') as typeof import('node:path');
  const read = (p: string) => fs.readFileSync(path.resolve(__dirname, p), 'utf8');

  it('MobileQuery 自产文案不再指向移动端不存在的「配置中心」', () => {
    const src = read('../src/components/mobile/MobileQuery.vue');
    expect(src).not.toContain('请先登录并在「配置中心');
    expect(src).toContain('「我的 → AI 服务」');
    // 后端 BYOK 原文检测保留，但展示侧必须替换为移动端真实入口
    expect(src).toContain("errMsg.includes('配置中心 → AI 服务')");
    expect(src).toContain("errMsg.replaceAll('配置中心 → AI 服务', '我的 → AI 服务')");
  });

  it('MobileShell 四个桌面视图已接线且聆听页在功能视图打开时隐藏', () => {
    const src = read('../src/components/mobile/MobileShell.vue');
    for (const view of ['Health.vue', 'Skill.vue', 'Cleanup.vue', 'DataClean.vue']) {
      expect(src).toContain(view);
    }
    expect(src).toMatch(/v-show="activeTab === 'listen' && !featureView"/);
    expect(src).toContain('@click="onTab(tab.key)"');
  });

  it('技能功能视图在所有移动主题下把桌面卡片面映射到 --m-surface（glass 不允许白底白字）', () => {
    const src = read('../src/components/mobile/MobileShell.vue');
    expect(src).toMatch(/\.mobile-root \.mobile-feature--skill\s*\{/);
    expect(src).toContain('--bg-card: var(--m-surface)');
    expect(src).toContain('--text-bright: var(--m-text)');
    expect(src).toContain('--text-soft: var(--m-text-2)');
  });

  it('MobileMe 的 health 入口复用桌面同一权限点，不新建白名单', () => {
    const src = read('../src/components/mobile/MobileMe.vue');
    expect(src).toContain("{ key: 'health', label: '体检中心', perm: 'health' }");
  });
});
