<script setup lang="ts">
import { ref, onMounted, computed } from 'vue';
import { useAuthStore } from '../../stores/auth';
import { useModelStore } from '../../stores/model';
import RobotAvatar from '../RobotAvatar.vue';
import {
  loadAiUserConfigForPreset,
  saveAiUserConfigForPreset,
  DEFAULT_AI_USER_CONFIG,
  type AiUserConfig,
} from '../../services/userConfig';
import type { AuthPermission, LlmPreset } from '../../types';
import { useMobileTheme } from '../../composables/useMobileTheme';
// PRD R-A1：完整功能清单复用桌面侧栏的菜单单一来源（menu.ts），
// 分组与权限口径与桌面 filterVisibleMenus 完全一致，不另建白名单。
import { menuItems, groupMenuItems, type ViewName } from '../../config/menu';
import { MOBILE_TABS } from '../../config/mobileTabs';

// 移动端「我的」页（SRS FR-ME）：用户资料 + BYOK（AI 服务密钥）配置 + 登出。
// BYOK 复用 services/userConfig 的 per-user IndexedDB 命名空间（密钥仅存本地，不落服务端）。
const authStore = useAuthStore();
// 主题切换（毛玻璃 / 浅白）：与 MobileShell 共享模块级单例，切换即时联动并持久化
const { theme: mobileTheme, setTheme } = useMobileTheme();
const userId = computed(() => authStore.user?.id ?? '');
// 模型预设列表（与聊天页 ModelSelector 同源）：用于按模型独立配置 API Key
const modelStore = useModelStore();

const cfg = ref<AiUserConfig>({ ...DEFAULT_AI_USER_CONFIG });
// 服务商可选项（自由输入，不限于预设）
const providerOptions = ['glm', 'openai', 'deepseek', 'qwen', 'anthropic', 'custom'];
// 预设列表与当前选中的预设 key：每个预设独立保存各自的配置
const presets = ref<LlmPreset[]>([]);
const selectedPresetKey = ref('');

const saving = ref(false);
const saved = ref(false);
const loadError = ref('');

// BYOK 是否已配置：有非空 apiKey 即视为可用（问答将使用用户自有密钥）
const byokConfigured = computed(() =>
  !!cfg.value.apiKey && cfg.value.apiKey.trim().length > 0,
);

const roleLabel: Record<string, string> = {
  admin: '管理员',
  user: '用户',
  guest: '游客',
};

// 加载 LLM 预设列表（与聊天页一致）
async function loadPresets(): Promise<void> {
  try {
    await modelStore.loadPresets();
  } catch {
    // 预设加载失败不阻断
  }
  presets.value = modelStore.presets;
}

// 切换预设：加载该预设已保存的完整配置（含 API Key），实现各模型独立返显
async function applyPreset(key: string): Promise<void> {
  if (!key || !userId.value) return;
  selectedPresetKey.value = key;
  try {
    // 传入预设模板：预设槽位为空时 provider/baseUrl/model 跟随该预设（而非 legacy 扁平配置）
    const preset = presets.value.find(p => p.key === key);
    const cfgData = await loadAiUserConfigForPreset(userId.value, key, preset);
    cfg.value = { ...cfgData };
  } catch {
    // 读取失败保留当前表单
  }
}

onMounted(async () => {
  if (!userId.value) return;
  await loadPresets();
  selectedPresetKey.value = modelStore.selectedPresetKey || presets.value[0]?.key || '';
  try {
    const preset = presets.value.find(p => p.key === selectedPresetKey.value);
    const cfgData = await loadAiUserConfigForPreset(userId.value, selectedPresetKey.value, preset);
    cfg.value = { ...cfgData };
  } catch {
    loadError.value = '读取本地配置失败，将使用默认值';
  }
});

async function save() {
  if (!userId.value) return;
  saving.value = true;
  saved.value = false;
  try {
    // 传入纯对象副本：userConfig.saveUserConfig 内部会深拷贝剥离响应式代理；
    // 写入当前所选预设的槽位，实现各模型配置互不干扰。
    await saveAiUserConfigForPreset(userId.value, selectedPresetKey.value, { ...cfg.value });
    saved.value = true;
    setTimeout(() => (saved.value = false), 2000);
  } finally {
    saving.value = false;
  }
}

async function logout() {
  await authStore.logout();
  // 登录门由 MobileShell 监听 authStore.isLoggedIn 自动切回登录页
}

// T02914：功能入口按 AuthPermission 显隐（复用 authStore.hasPermission，不新建白名单）。
// dataclean 与 cleanup 共用桌面同名权限（menu.ts：两页都挂 cleanup 权限点）。
// health：体检中心是运维高频页，移动端补入口后可直接在手机上查看并重跑体检。
type FeatureKey = 'health' | 'skill' | 'cleanup' | 'dataclean';
const allFeatures: Array<{ key: FeatureKey; label: string; perm: AuthPermission }> = [
  { key: 'health', label: '体检中心', perm: 'health' },
  { key: 'skill', label: '技能管理', perm: 'skill' },
  { key: 'cleanup', label: '缓存与日志清理', perm: 'cleanup' },
  { key: 'dataclean', label: '页面质量清洗', perm: 'cleanup' },
];
const featureEntries = computed(() => allFeatures.filter((f) => authStore.hasPermission(f.perm)));

// ── PRD R-A1：完整功能清单 ──
// 16 个桌面菜单在移动端的跳转能力分三类：
//   tab     → 底部 5 Tab 已有对应视图（问答/浏览/投递），切 Tab 直达
//   feature → MobileShell 全宽挂载的桌面视图（体检/技能/清理类），emit open-feature
//   desktop → 移动端无承载视图，标注「请在桌面端使用」，不提供跳转
const tabJumpKeys: Partial<Record<ViewName, (typeof MOBILE_TABS)[number]['key']>> = {
  query: 'query',
  browse: 'browse',
  ingest: 'ingest',
};
const featureJumpKeys: ReadonlySet<string> = new Set(['health', 'skill', 'cleanup', 'dataclean']);

type MenuJump = { type: 'tab'; key: (typeof MOBILE_TABS)[number]['key'] } | { type: 'feature'; key: FeatureKey } | null;
const allMenuGroups = computed(() =>
  groupMenuItems(menuItems.filter((m) => authStore.hasPermission(m.permission))).map((g) => ({
    ...g,
    items: g.items.map((m) => {
      // jump 在渲染前算好：desktop 类为 null 渲染说明行，其余为可点击按钮
      const jump: MenuJump = tabJumpKeys[m.key]
        ? { type: 'tab', key: tabJumpKeys[m.key]! }
        : featureJumpKeys.has(m.key)
          ? { type: 'feature', key: m.key as FeatureKey }
          : null;
      return { ...m, jump };
    }),
  })),
);

const emit = defineEmits<{ (e: 'open-feature', key: FeatureKey): void; (e: 'open-tab', key: (typeof MOBILE_TABS)[number]['key']): void }>();

function onClickJump(jump: Exclude<MenuJump, null>): void {
  if (jump.type === 'tab') emit('open-tab', jump.key);
  else emit('open-feature', jump.key);
}
</script>

<template>
  <div class="mme-root">
    <!-- 用户资料卡 -->
    <section class="mme-profile">
      <RobotAvatar :size="56" />
      <div class="mme-profile-info">
        <div class="mme-username">{{ authStore.user?.username }}</div>
        <span class="mme-role" :class="`role-${authStore.user?.role}`">
          {{ roleLabel[authStore.user?.role ?? ''] ?? authStore.user?.role }}
        </span>
      </div>
    </section>

    <!-- 外观主题切换：毛玻璃 / 浅白（实时切换，localStorage 持久化）-->
    <section class="mme-theme">
      <div class="mme-theme-head">
        <h2 class="mme-card-title">外观主题</h2>
        <span class="mme-theme-hint">实时切换 · 下次记住</span>
      </div>
      <div class="mme-seg" role="group" aria-label="外观主题切换">
        <button
          class="mme-seg-item"
          :class="{ active: mobileTheme === 'glass' }"
          type="button"
          :aria-pressed="mobileTheme === 'glass'"
          @click="setTheme('glass')"
        >
          <span class="mme-seg-ico" aria-hidden="true">◈</span>毛玻璃
        </button>
        <button
          class="mme-seg-item"
          :class="{ active: mobileTheme === 'light' }"
          type="button"
          :aria-pressed="mobileTheme === 'light'"
          @click="setTheme('light')"
        >
          <span class="mme-seg-ico" aria-hidden="true">▢</span>浅白
        </button>
      </div>
    </section>

    <!-- BYOK（AI 服务密钥）配置 -->
    <section class="mme-card">
      <div class="mme-card-head">
        <h2 class="mme-card-title">AI 服务（BYOK）</h2>
        <span class="mme-status" :class="byokConfigured ? 'ok' : 'warn'">
          {{ byokConfigured ? '已配置' : '未配置' }}
        </span>
      </div>
      <p class="mme-card-desc">
        知识问答需使用你自己的 API Key（按需付费、额度隔离）。密钥仅保存在本机，不会上传服务器。
      </p>

      <div v-if="loadError" class="mme-warn-text">{{ loadError }}</div>

      <div class="mme-field">
        <label class="mme-label">模型预设</label>
        <select v-model="selectedPresetKey" class="mme-input" @change="applyPreset(selectedPresetKey)">
          <option v-for="p in presets" :key="p.key" :value="p.key">{{ p.label }}</option>
        </select>
      </div>

      <div class="mme-field">
        <label class="mme-label">服务商</label>
        <select v-model="cfg.provider" class="mme-input">
          <option v-for="p in providerOptions" :key="p" :value="p">{{ p }}</option>
        </select>
      </div>

      <div class="mme-field">
        <label class="mme-label">Base URL</label>
        <input v-model="cfg.baseUrl" class="mme-input" type="text" placeholder="https://…" />
      </div>

      <div class="mme-field">
        <label class="mme-label">模型</label>
        <input v-model="cfg.model" class="mme-input" type="text" placeholder="如 glm-4-plus" />
      </div>

      <div class="mme-field">
        <label class="mme-label">API Key</label>
        <input v-model="cfg.apiKey" class="mme-input" type="password" placeholder="输入你的密钥" autocomplete="off" />
      </div>

      <button class="mme-save" type="button" :disabled="saving" @click="save">
        {{ saving ? '保存中…' : (saved ? '已保存 ✓' : '保存配置') }}
      </button>
    </section>

    <!-- T02914 功能入口：桌面端独有的低频功能（技能/清理类），本期只补入口不重做移动视图，
         跳转目标由 MobileShell 全宽挂载对应桌面视图。按权限显隐，口径与桌面 filterVisibleMenus 一致。 -->
    <section v-if="featureEntries.length" class="mme-card mme-features">
      <h2 class="mme-card-title">功能入口</h2>
      <button
        v-for="f in featureEntries"
        :key="f.key"
        class="mme-feature-item"
        type="button"
        @click="$emit('open-feature', f.key)"
      >
        <span>{{ f.label }}</span>
        <span class="mme-feature-arrow" aria-hidden="true">›</span>
      </button>
    </section>

    <!-- PRD R-A1：完整功能清单——16 个桌面菜单按分组全量列出，分组与权限口径同桌面侧栏。
         可直达项（问答/浏览/投递切 Tab，体检/技能/清理挂桌面视图）可点跳转；
         移动端无承载视图的项标注「请在桌面端使用」，不让用户误以为功能缺失。 -->
    <section class="mme-card mme-all-features">
      <div class="mme-card-head">
        <h2 class="mme-card-title">全部功能</h2>
        <span class="mme-theme-hint">与桌面端一致</span>
      </div>
      <p class="mme-card-desc">所有功能的完整清单。部分管理功能需在桌面端操作。</p>
      <div v-for="g in allMenuGroups" :key="g.key" class="mme-af-group">
        <h3 class="mme-af-group-title">{{ g.label }}</h3>
        <div
          v-for="m in g.items"
          :key="m.key"
          class="mme-af-item"
          :class="{ desktop: !m.jump }"
        >
          <button
            v-if="m.jump"
            class="mme-af-btn"
            type="button"
            @click="onClickJump(m.jump)"
          >
            <span>{{ m.label }}</span>
            <span class="mme-af-arrow" aria-hidden="true">›</span>
          </button>
          <template v-else>
            <span class="mme-af-name">{{ m.label }}</span>
            <span class="mme-af-desktop-note">请在桌面端使用</span>
          </template>
        </div>
      </div>
    </section>

    <button class="mme-logout" type="button" @click="logout">退出登录</button>
  </div>
</template>

<style scoped>
.mme-root {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  font-family: var(--font-body);
  color: var(--m-text, #111111);
}

.mme-profile,
.mme-card {
  background: var(--m-surface, #f5f6f8);
  border: 1px solid var(--m-border, #ececee);
  border-radius: 12px;
}

.mme-profile {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 16px;
}

.mme-profile-info {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.mme-username {
  font-size: 17px;
  font-weight: 700;
  color: var(--m-text, #111111);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mme-role {
  align-self: flex-start;
  font-size: 11px;
  font-weight: 700;
  padding: 2px 8px;
  border-radius: 6px;
  letter-spacing: 0.5px;
}

.mme-role.role-admin {
  background: var(--m-primary-soft, rgba(15, 76, 129, 0.1));
  color: var(--m-primary, #0f4c81);
}

.mme-role.role-user {
  background: var(--m-primary-soft, rgba(15, 76, 129, 0.06));
  color: var(--m-primary, #0f4c81);
}

.mme-role.role-guest {
  background: var(--m-fill, #f4f5f7);
  color: var(--m-muted, #5f646b);
}

.mme-card {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

/* 外观主题切换分段控件（毛玻璃 / 浅白）*/
.mme-theme {
  padding: 16px;
  background: var(--m-surface, #f5f6f8);
  border: 1px solid var(--m-border, #ececee);
  border-radius: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.mme-theme-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.mme-theme-hint {
  font-size: 11px;
  color: var(--m-muted, #777777);
}

.mme-seg {
  display: flex;
  gap: 6px;
  padding: 4px;
  background: var(--m-fill, #eceef1);
  border-radius: 10px;
  box-sizing: border-box;
}

.mme-seg-item {
  flex: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 40px;
  font-size: 14px;
  font-weight: 600;
  color: var(--m-text-2, #777777);
  background: transparent;
  border: none;
  border-radius: 8px;
  cursor: pointer;
  font-family: var(--m-font);
  -webkit-tap-highlight-color: transparent;
  transition: background 0.18s ease, color 0.18s ease, box-shadow 0.18s ease;
}

.mme-seg-item.active {
  background: var(--m-primary-soft, rgba(21, 84, 209, 0.08));
  color: var(--m-primary, #0f4c81);
  box-shadow: var(--m-highlight-soft, 0 1px 3px rgba(0, 0, 0, 0.12));
}

.mme-seg-ico {
  font-size: 14px;
  line-height: 1;
}

.mme-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.mme-card-title {
  font-size: 15px;
  font-weight: 700;
  margin: 0;
  color: var(--m-text, #111111);
}

.mme-status {
  font-size: 11px;
  font-weight: 700;
  padding: 3px 9px;
  border-radius: 6px;
}

.mme-status.ok {
  background: var(--m-primary-soft, rgba(15, 76, 129, 0.1));
  color: var(--m-primary, #0f4c81);
}

.mme-status.warn {
  background: var(--m-warning-soft, rgba(249, 171, 0, 0.12));
  color: var(--m-warning-fg, #b76e00);
}

.mme-card-desc {
  font-size: 12px;
  line-height: 1.5;
  color: var(--m-muted, #777777);
  margin: 0;
}

.mme-warn-text {
  font-size: 12px;
  color: var(--m-warning-fg, #8a5200);
}

.mme-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.mme-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--m-muted, #777777);
}

.mme-input {
  width: 100%;
  box-sizing: border-box;
  min-height: 44px;
  padding: 10px 14px;
  font-size: 15px;
  color: var(--m-text, #111111);
  background: var(--m-surface, #ffffff);
  border: 1px solid var(--m-border, #ececee);
  border-radius: 10px;
  outline: none;
  -webkit-appearance: none;
  appearance: none;
  transition: border-color 0.15s ease;
}

.mme-input:focus {
  border-color: var(--m-primary, #0f4c81);
}

.mme-input::placeholder {
  color: var(--m-text-3, #666b73);
}

select.mme-input {
  background-image:
    linear-gradient(45deg, transparent 50%, var(--m-muted, #777777) 50%),
    linear-gradient(135deg, var(--m-muted, #777777) 50%, transparent 50%);
  background-position: calc(100% - 18px) center, calc(100% - 13px) center;
  background-size: 5px 5px, 5px 5px;
  background-repeat: no-repeat;
}

.mme-save {
  margin-top: 4px;
  min-height: 46px;
  font-size: 15px;
  font-weight: 700;
  letter-spacing: 0.5px;
  color: var(--m-on-primary, #ffffff);
  background: var(--m-primary, #0f4c81);
  border: none;
  border-radius: 10px;
  cursor: pointer;
}

.mme-save:active:not(:disabled) {
  opacity: 0.92;
}

.mme-save:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.mme-features {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.mme-feature-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 12px 10px;
  border-radius: 10px;
  background: var(--m-surface);
  border: 1px solid var(--m-border, #ececee);
  color: var(--m-text, #111111);
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;
  font-family: var(--m-font, var(--font-body));
  -webkit-tap-highlight-color: transparent;
}

.mme-feature-item:active {
  background: var(--m-border, #ececee);
}

.mme-feature-arrow {
  color: var(--m-text-3, #9aa0a6);
  font-size: 18px;
  line-height: 1;
}

/* PRD R-A1：完整功能清单——按桌面侧栏同款分组呈现 */
.mme-all-features {
  gap: 10px;
}

.mme-af-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.mme-af-group-title {
  margin: 2px 0 0;
  font-size: 12px;
  font-weight: 700;
  color: var(--m-muted, #777777);
}

.mme-af-item {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
}

/* 可跳转项：整行按钮，样式与「功能入口」一致 */
.mme-af-btn {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 44px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--m-surface, #ffffff);
  border: 1px solid var(--m-border, #ececee);
  color: var(--m-text, #111111);
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;
  font-family: var(--m-font, var(--font-body));
  -webkit-tap-highlight-color: transparent;
}

.mme-af-btn:active {
  background: var(--m-border, #ececee);
}

.mme-af-arrow {
  color: var(--m-text-3, #9aa0a6);
  font-size: 18px;
  line-height: 1;
}

/* 桌面专属项：说明行 + 不可点，避免用户误以为功能缺失 */
.mme-af-item.desktop {
  padding: 0 12px;
}

.mme-af-name {
  flex: 1;
  font-size: 14px;
  color: var(--m-text-3, #9aa0a6);
}

.mme-af-desktop-note {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--m-muted, #777777);
  background: var(--m-fill, #f4f5f7);
  padding: 3px 8px;
  border-radius: 6px;
}

.mme-logout {
  min-height: 46px;
  font-size: 15px;
  font-weight: 600;
  color: var(--m-danger, #c62828);
  background: var(--m-surface, #ffffff);
  border: 1px solid var(--m-border, #ececee);
  border-radius: 10px;
  cursor: pointer;
}

.mme-logout:active {
  background: var(--m-surface, #f5f6f8);
}
</style>
