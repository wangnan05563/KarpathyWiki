<script setup lang="ts">
import { API_BASE, apiFetch } from '../utils/apiBase';
import { ref, computed, reactive, onMounted, onBeforeUnmount, watch, type Ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import {
  Check, Close, Connection, List, Download, Upload, Refresh, Document,
  EditPen, Select, Files, RefreshRight, RefreshLeft, FolderOpened, Plus, VideoPlay, Delete,
} from '@element-plus/icons-vue';
// T01628：图标化操作按钮（仅图标 + 悬浮提示「名称 - 说明」，点击事件逻辑不变）
import IconActionButton from '../components/IconActionButton.vue';
import StateBlock from '../components/StateBlock.vue';
import ThemeSwitcher from '../components/ThemeSwitcher.vue';
import BubbleSettingsPanel from '../components/BubbleSettingsPanel.vue';
import MarkdownRenderer from '../components/MarkdownRenderer.vue';
import type { ConfigData, ConfigPathWarning, SchemaContent, ReloadResult, SchemaCommit, DiffLine, AiConfig, LlmPreset, AiTestResult, ToolsConfig, McpServerEntry, QqConfigData, PromptFile, PromptTestRunEvent } from '../types';
import { apiErrorMessage } from '../utils/apiError';
import { mergeMcpJsonIntoServers, type McpJsonFile } from '../utils/mcpConfigMode';
import { consumeSSE } from '../utils/sse';
import { useAuthStore } from '../stores/auth';
import { useTtsStore } from '../stores/tts';
import { useFormDraft } from '../composables/useFormDraft';
// T02918：未保存改动口径（与 Tunnel 页共用），逐页签对比已保存快照
import { cloneSnapshot, useDirtyFields } from '../composables/useDirtyFields';
import { useModelStore } from '../stores/model';
import { AUTO_MODEL } from '../utils/autoModel';
import { DEFAULT_TTS_CONFIG } from '../services/ttsConfig';
// 按用户维度隔离的 AI/搜索/工具配置读写层（BYOK：密钥仅存客户端本地，按 userId 命名空间隔离）
// 多模型（按 LLM 预设）独立配置：每个预设各自保存 provider/baseUrl/model/apiKey。
import {
  loadAiUserConfigMap,
  loadAiUserConfigForPreset,
  saveAiUserConfigForPreset,
  saveAiUserConfigMap,
  loadSearchUserConfig,
  saveSearchUserConfig,
  loadToolsUserConfig,
  saveToolsUserConfig,
  embeddingConfigFromAi,
  DEFAULT_AI_USER_CONFIG,
  type AiUserConfig,
} from '../services/userConfig';
// 媒体生成（生图/视频）用户 BYOK 配置：按 userId 隔离存取 + 预设拉取/应用
import {
  loadMediaUserConfig,
  saveMediaUserConfig,
  fetchMediaPresets,
  mergeImagePreset,
  mergeVideoPreset,
  DEFAULT_MEDIA_USER_CONFIG,
  type MediaUserConfig,
} from '../services/mediaConfig';
import type { MediaImagePreset, MediaVideoPreset, MediaImageUserConfig, MediaVideoUserConfig } from '../types/media';
// T04073：/api/search/status 的前端契约类型（字段名单一来源，与后端 IndexCoverage 对齐）
import { EMPTY_INDEX_STATUS, type SearchIndexStatus } from '../types/search';
// T02467（PRD §10 C2/C3）：tab 清单、分组与「仅管理员」锁定判定收敛到 utils/configTabs.ts，
// 视图只按它渲染；activeTab 的类型即那一份合法 tab 名，不再各写一遍字面量联合。
import {
  findTabMeta,
  isTabLocked,
  lockedTabLabel,
  navGroupsFor,
  resolveInitialTab,
  type ConfigTabMeta,
  type ConfigTabName,
} from '../utils/configTabs';
// T02467（PRD §10 C1）：字段生效徽标与「待重启清单」，数据源为 GET /api/config/effects
import { badgeFor, indexEffectItems, EFFECT_LEGEND_GROUPS, type ConfigEffectItem } from '../utils/configEffects';
import {
  loadPendingRestart,
  mergePendingRestart,
  pendingRestartSummary,
  restartGuideText,
  savePendingRestart,
  type PendingRestartEntry,
} from '../utils/configPendingRestart';
// T02622（PRD §10 C1）：受控重启通道——服务端做了空闲判定与延迟退出，前端按 bootId 确认结果
import { blockedSummary, requestRestart, waitForBootChange, type RestartActiveState } from '../utils/restartService';
import ConfigSideNav from '../components/ConfigSideNav.vue';
import ConfigEffectTag from '../components/ConfigEffectTag.vue';
import AppModal from '../components/AppModal.vue';
// T02482（PRD D4x）：本地数据保护面板（原内嵌于帮助文档），挂载到「数据备份」页签
import LocalDataBackupPanel from '../components/LocalDataBackupPanel.vue';

const activeTab = ref<ConfigTabName>('config');
const config = ref<ConfigData | null>(null);

// ===== 路径失效告警（T04579 承接 T04558）=====
// 服务端定根后发现绝对路径失效只告警、不改写；这里只负责展示与给「重新选择」指引入口，
// 任何情况下都不自动改写配置值（纠正动作必须由用户在 config.json / 数据迁移页显式完成）。
const pathWarnings = ref<ConfigPathWarning[]>([]);
const showPathGuide = ref(false);
const pathGuideWarning = ref<ConfigPathWarning | null>(null);

const PATH_FIELD_LABELS: Record<string, string> = {
  vaultPath: '知识库目录',
  'auth.usersFilePath': '用户库文件',
  'auth.auditLogPath': '审计日志',
  'urlCrawl.incrementalStatePath': '增量抓取状态',
  'logging.logFilePath': '日志文件',
};

function pathFieldLabel(field: string): string {
  return PATH_FIELD_LABELS[field] ?? field;
}

function openPathGuide(warning: ConfigPathWarning): void {
  pathGuideWarning.value = warning;
  showPathGuide.value = true;
}

function goToMigrateTab(): void {
  showPathGuide.value = false;
  // 系统配置本身仅管理员可达，这里仍按统一闸门判断，避免深链/角色变化留下的残留状态
  if (canOpenTab('migrate')) activeTab.value = 'migrate';
}

// ===== 朗读设置（按用户维度隔离）=====
// 配置由 useTtsStore 统一管理，store 内部按当前登录用户（authStore.user.id）读取/写入本地存储，
// 不同用户命名空间隔离（见 stores/tts.ts + services/ttsConfig.ts）。
const ttsStore = useTtsStore();
const authStore = useAuthStore();
// 模型 store：提供 fetchModels（按 baseUrl+apiKey 拉取服务商真实模型清单）+ 状态
const modelStore = useModelStore();
// 是否为管理员：用于 Config 内敏感 tab（SCHEMA/系统配置/AI 服务/工具/QQ/Prompt）的二次拦截，
// 仅管理员可见可改；「朗读设置」「界面主题」为个人偏好，对所有登录用户开放。
// 注意：authStore.isAdmin 经 Pinia 已解包为 boolean，这里用 computed 重新包一层以便模板 v-if 与脚本 .value 统一。
const isAdmin = computed(() => authStore.isAdmin);

// ===== T02467（PRD §10 C1/C2/C3）：分组导航 · 生效标注 · 无权限 tab 保留 =====

/** 左侧分组导航数据：随角色变化自动重算（登录态切换 / 权限刷新） */
const navGroups = computed(() => navGroupsFor(isAdmin.value));

// 懒挂载语义（复刻原 el-tabs，避免一进页面就渲染 SCHEMA/Prompt IDE 等重内容）：
// 首次切入才挂载，之后用 v-show 保活，切走不丢表单草稿与编辑器状态。
const visitedTabs = ref<ConfigTabName[]>([activeTab.value]);
watch(activeTab, (tab, prev) => {
  if (!visitedTabs.value.includes(tab)) visitedTabs.value.push(tab);
  // T02918 裁决：切页签「提醒不阻断」——照常切换，只把上一页签的未保存项说出来。
  // 为什么不硬拦：配置页的页签常被当作对照查看（照着系统配置填 AI 服务），硬拦会让人寸步难行。
  if (prev && prev !== tab) {
    const fields = tabDirtyFields.value[prev] ?? [];
    if (fields.length > 0) {
      ElMessage.warning(`「${findTabMeta(prev)?.label ?? prev}」还有 ${fields.length} 项改动未保存（${fields.join('、')}）`);
    }
  }
});

// 面板自身的权限闸门：导航已置灰拦一次，这里兜住外部深链（帮助文档直达）与角色变化后的残留状态，
// 避免「非管理员 URL 里带 tab=config 就渲染出系统配置面板」。
function canOpenTab(name: ConfigTabName): boolean {
  const meta = findTabMeta(name);
  return !!meta && !isTabLocked(meta, isAdmin.value);
}

// 点锁定的 tab：给一句解释而不是静默不响应（PRD N6/C3 的同类问题）。
// 不切换 activeTab，也不改用户当前位置 —— 「我刚才那个 tab 怎么没了」必须有答案。
function onLockedTab(tab: ConfigTabMeta): void {
  ElMessage.warning(lockedTabLabel(tab));
}

// 生效登记表来自服务端 GET /api/config/effects（唯一可信源）。
// 拉取失败时 effectsReady 为 false，徽标整体不渲染 —— 宁可少说，也不猜一个「即时」误导用户。
const effectItems = ref<ConfigEffectItem[]>([]);
const effectIndex = computed(() => indexEffectItems(effectItems.value));
const effectsReady = computed(() => effectItems.value.length > 0);
// 图例：整页只解释一次标签含义；按「本页保存 / 改 config.json」分组（configEffects 单一来源）。
const effectLegend = EFFECT_LEGEND_GROUPS;
function uiBadge(key: string) {
  return badgeFor(effectIndex.value.get(key), 'ui');
}
function fileBadge(key: string) {
  return badgeFor(effectIndex.value.get(key), 'file');
}
function effectReason(key: string): string {
  return effectIndex.value.get(key)?.reason ?? '';
}

async function loadConfigEffects(): Promise<void> {
  try {
    const res = await authStore.authFetch(`${API_BASE}/config/effects`);
    if (!res.ok) return;
    const data = (await res.json()) as { items?: ConfigEffectItem[] };
    effectItems.value = Array.isArray(data.items) ? data.items : [];
  } catch (err) {
    console.warn('[config] 生效登记表加载失败，字段徽标暂不显示', err);
  }
}

// 待重启清单：任何一次保存返回 requireRestart 就登记，跨刷新保留，重启后由用户确认清除。
const pendingRestart = ref<PendingRestartEntry[]>(loadPendingRestart(localStorage));
watch(
  pendingRestart,
  (list) => {
    savePendingRestart(list, localStorage);
  },
  { deep: true },
);

function registerRestartHints(
  hints: ReadonlyArray<{ key?: string; label?: string; reason?: string } | string> | undefined,
): void {
  if (!hints || hints.length === 0) return;
  pendingRestart.value = mergePendingRestart(pendingRestart.value, hints);
}

const pendingSummary = computed(() => pendingRestartSummary(pendingRestart.value));
const restartGuide = computed(() => restartGuideText(pendingRestart.value));

/**
 * 保存响应里的需重启字段 → 可读中文名（toast 不再出现 'multipart.fileSize' 这类内部键名，
 * 对齐 PRD X10「技术词进 tooltip」）。优先级：后端 restartHints > 本地登记表 label > 原始 key。
 */
function restartLabel(data: { restartHints?: Array<{ key?: string; label?: string }>; requireRestart?: string[] }): string {
  const hints = data.restartHints ?? [];
  if (hints.length > 0) {
    return hints.map((h) => h.label || (h.key ? effectIndex.value.get(h.key)?.label ?? h.key : '')).filter(Boolean).join('、');
  }
  const keys = data.requireRestart ?? [];
  return keys.map((k) => effectIndex.value.get(k)?.label ?? k).join('、');
}
const showRestartGuide = ref(false);

// 复制重启指引：navigator.clipboard 在非安全上下文/旧内核下不可用，失败时退回选中文本让用户手动复制。
async function copyRestartGuide(): Promise<void> {
  try {
    await navigator.clipboard.writeText(restartGuide.value);
    ElMessage.success('重启指引已复制，粘贴到记事本里照着做即可');
  } catch {
    ElMessage.info('当前环境不允许自动复制，请长按/选下面这段文字手动复制');
  }
}

function markRestarted(): void {
  pendingRestart.value = [];
  ElMessage.success('已清除待重启标记（请确认服务确实重启过，否则改动仍未落地）');
}

// ===== T02622 / PRD §10 C1：一键重启（A 方案）=====
// 成功口径是 bootId 变了，而不是「POST 回了 202」——202 只代表服务端接受，
// 旧进程还没退。弹窗同时承担「进行中 / 被拒绝 / 未重启」三种状态，避免只弹 toast 说不清。
const restarting = ref(false);
const restartNotice = ref('');
const restartError = ref('');
const restartBlocked = ref<RestartActiveState | null>(null);

async function restartServiceNow(): Promise<void> {
  if (restarting.value) return;
  try {
    await ElMessageBox.confirm(
      '重启会中断当前所有连接。服务端会先检查是否有编译/问答/朗读在跑，有则拒绝重启。确认现在重启？',
      '一键重启服务',
      { confirmButtonText: '确认重启', cancelButtonText: '再等等', type: 'warning' },
    );
  } catch {
    return; // 用户取消
  }

  restarting.value = true;
  restartNotice.value = '正在请求服务重启…';
  restartError.value = '';
  restartBlocked.value = null;
  showRestartGuide.value = true;
  try {
    const result = await requestRestart();
    if (result.kind === 'blocked') {
      restartNotice.value = '';
      restartBlocked.value = result.active;
      restartError.value = `${result.message}（${blockedSummary(result.active)}）`;
      ElMessage.warning('有任务在跑，重启被拒绝：详情见弹窗');
      return;
    }
    if (result.kind === 'error') {
      restartNotice.value = '';
      restartError.value = result.message;
      return;
    }

    restartNotice.value = '服务端已接受重启，正在等待新进程上线…';
    const wait = await waitForBootChange(result.bootId);
    if (wait.kind === 'changed') {
      // bootId 变了才是真重启：此时清单里的改动都已生效，可以安全清除并刷新
      pendingRestart.value = [];
      restartNotice.value = '服务已重启，正在刷新页面…';
      ElMessage.success('服务已重启');
      window.setTimeout(() => window.location.reload(), 800);
      return;
    }
    restartNotice.value = '';
    restartError.value = '15 秒内没检测到服务重启（bootId 未变化），改动仍未生效。请按下方指引手动重启。';
  } catch (err) {
    restartNotice.value = '';
    restartError.value = `重启失败：${(err as Error).message}`;
  } finally {
    restarting.value = false;
  }
}

// Edge 神经语音可用音色列表（与后端 EDGE_TTS_VOICES 一致，与 MessageToolbar 保持一致）
const edgeVoices = [
  { shortName: 'zh-CN-XiaoxiaoNeural', label: '晓晓（女·温婉）' },
  { shortName: 'zh-CN-YunyangNeural', label: '云扬（男·播报）' },
  { shortName: 'zh-CN-XiaoyiNeural', label: '晓伊（女·甜美）' },
  { shortName: 'zh-CN-YunxiNeural', label: '云希（男·沉稳）' },
  { shortName: 'zh-CN-XiaochenNeural', label: '晓辰（女·知性）' },
  { shortName: 'zh-CN-YunfengNeural', label: '云枫（男·低沉）' },
  { shortName: 'zh-CN-XiaohanNeural', label: '晓涵（女·温暖）' },
  { shortName: 'zh-CN-YunhaoNeural', label: '云皓（男·活力）' },
  { shortName: 'zh-CN-XiaomengNeural', label: '晓梦（女·清新）' },
  { shortName: 'zh-CN-YunzeNeural', label: '云泽（男·儒雅）' },
];

// 说话风格（提升拟人度，对应后端 ALLOWED_STYLES 白名单子集）
const ttsStyles = [
  { value: 'general', label: '标准' },
  { value: 'narration-relaxed', label: '轻松讲述' },
  { value: 'chat', label: '闲聊' },
  { value: 'newscast', label: '新闻播报' },
  { value: 'newscast-casual', label: '轻松新闻' },
  { value: 'empathetic', label: '共情' },
  { value: 'calm', label: '平静' },
  { value: 'gentle', label: '温柔' },
  { value: 'cheerful', label: '欢快' },
  { value: 'serious', label: '严肃' },
];

// 恢复朗读设置为默认值
function resetTtsConfig(): void {
  ttsStore.setProvider(DEFAULT_TTS_CONFIG.provider);
  ttsStore.setVoice(DEFAULT_TTS_CONFIG.voice);
  ttsStore.setStyle(DEFAULT_TTS_CONFIG.style);
  ttsStore.setRate(DEFAULT_TTS_CONFIG.rate);
  ttsStore.setVolume(DEFAULT_TTS_CONFIG.volume);
  ttsStore.setPitch(DEFAULT_TTS_CONFIG.pitch);
}
const schemaContent = ref<string>('');
const schemaBuffer = ref<string>('');
const editingSchema = ref(false);
const loadingSchema = ref(false);
const loadingConfig = ref(false);
const savingSchema = ref(false);
// §12.3-7 热加载状态
const reloading = ref(false);
const reloadResult = ref<ReloadResult | null>(null);

// §6.X SCHEMA 版本历史
const commits = ref<SchemaCommit[]>([]);
const gitEnabled = ref(false);
const loadingHistory = ref(false);
// 选中的对比基线 commit hash
const selectedFrom = ref<string>('');
// diff 结果
const diffLines = ref<DiffLine[]>([]);
const loadingDiff = ref(false);
const showDiff = ref(false);

// 加载 SCHEMA.md
async function loadSchema() {
  loadingSchema.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/schema`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data: SchemaContent = await res.json();
    schemaContent.value = data.content;
    schemaBuffer.value = data.content;
  } catch (err) {
    ElMessage.error(apiErrorMessage('加载 SCHEMA 失败', err));
  } finally {
    loadingSchema.value = false;
  }
}

// §6.X 加载 SCHEMA 版本历史（git log）
async function loadHistory() {
  loadingHistory.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/schema/history`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    commits.value = data.commits ?? [];
    gitEnabled.value = data.gitEnabled ?? false;
  } catch (err) {
    ElMessage.error(apiErrorMessage('加载版本历史失败', err));
  } finally {
    loadingHistory.value = false;
  }
}

// §6.X 加载版本对比（git diff）
async function loadDiff() {
  if (!selectedFrom.value) return;
  loadingDiff.value = true;
  showDiff.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/schema/diff?from=${encodeURIComponent(selectedFrom.value)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    diffLines.value = data.lines ?? [];
  } catch (err) {
    ElMessage.error(apiErrorMessage('加载版本对比失败', err));
    diffLines.value = [];
  } finally {
    loadingDiff.value = false;
  }
}

// 保存 SCHEMA.md
async function saveSchema() {
  savingSchema.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/schema`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: schemaBuffer.value }),
    });
    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    ElMessage.success('SCHEMA 保存成功，下次编译/问答将使用新规范');
    schemaContent.value = schemaBuffer.value;
    editingSchema.value = false;
    // 保存后刷新版本历史
    await loadHistory();
  } catch (err) {
    ElMessage.error(apiErrorMessage('保存失败', err));
  } finally {
    savingSchema.value = false;
  }
}

// 取消编辑
function cancelEdit() {
  schemaBuffer.value = schemaContent.value;
  editingSchema.value = false;
}

// T02918：SCHEMA 页签的未保存项（编辑器缓冲区 vs 已保存内容）
const { dirtyFields: schemaDirtyFields } = useDirtyFields(
  () => ({ content: schemaContent.value }),
  () => ({ content: schemaBuffer.value }),
  { content: 'SCHEMA 内容' },
);

// 提取为函数以避免模板中出现嵌套三元（S3358）
function diffLinePrefix(type: string): string {
  if (type === 'add') return '+';
  if (type === 'del') return '-';
  return ' ';
}

// 加载配置
async function loadConfig() {
  loadingConfig.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/config`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    config.value = data;
    // T04579：路径失效告警只展示、不自动纠正；缺失/非数组时按「无告警」处理
    pathWarnings.value = Array.isArray(data.pathWarnings) ? (data.pathWarnings as ConfigPathWarning[]) : [];
    // 子智能体开关初始状态与服务端保持一致
    subAgentsEnabled.value = Boolean(data.enableSubAgents);
  } catch (err) {
    ElMessage.error(apiErrorMessage('加载配置失败', err));
  } finally {
    loadingConfig.value = false;
  }
}

// provider 中文名
const PROVIDER_LABELS: Record<string, string> = {
  glm: '智谱 GLM',
  qwen: '通义千问',
  deepseek: 'DeepSeek',
};

// §12.3-7 热加载：重读 config.json 并即时应用到运行中的 adapter。
// 热加载救不了的字段（需重启）由服务端登记表给出，这里只负责登记进页顶待重启清单。
async function reloadConfig() {
  reloading.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/config/reload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as ReloadResult;
    reloadResult.value = data;
    // 热加载无法判断「哪个需重启字段真的变了」（旧值已被覆盖），后端保守返回全部需重启字段，
    // 逐条并入待重启清单由用户确认重启后清除。
    registerRestartHints(data.restartHints ?? data.requireRestart);
    ElMessage.success('配置已热加载');
    // 刷新展示，让用户看到应用后的值
    await loadConfig();
  } catch (err) {
    ElMessage.error(apiErrorMessage('热加载失败', err));
  } finally {
    reloading.value = false;
  }
}

// ===== AI 服务配置 =====

// AI 配置状态
const aiConfig = ref<AiConfig | null>(null);
const aiPresets = ref<LlmPreset[]>([]);
const loadingAi = ref(false);
const savingAi = ref(false);
const testingAi = ref(false);
const aiTestResult = ref<AiTestResult | null>(null);

// T00355：系统配置页「私有配置」Key 状态。判定口径与本用户「AI 服务」页一致——
// aiConfig.apiKeySet 由 loadAiConfig 的 localRealKey 派生（本用户浏览器本地是否存了真实 BYOK 密钥），
// 与「共享 AI 配置」（config.llm.apiKeySet 服务端 config.json）相互独立，避免两处状态口径不一致。
const privateLlmKeySet = computed(() => Boolean(aiConfig.value?.apiKeySet));

// AI 表单（可编辑，与 aiConfig 分离，保存时才同步）
const aiForm = ref({
  provider: '',
  baseUrl: '',
  model: '',
  apiKey: '', // 脱敏值或新输入值
  embeddingModel: '', // FR-20 语义搜索：选填，留空则仅关键词检索
});
// T02918：已保存快照。必须在草稿恢复之前取——恢复出来的草稿与快照的差值就是「未保存」。
const aiFormSaved = ref<typeof aiForm.value | null>(null);
const { dirtyFields: aiFormDirtyFields } = useDirtyFields(
  () => aiFormSaved.value,
  () => aiForm.value,
  { provider: '服务商', baseUrl: 'Base URL', model: '模型', apiKey: 'API Key', embeddingModel: '向量模型' },
);

// ── FR-20 语义索引状态与重建（设置页入口，规格 4）──
// T04073：口径从「已索引 N 页」换成「向量覆盖 N/M 页」——旧写法拿 index_status 行数当全量，
// 既看不见「从未入索引」的页面，也分不清「补算失败」与「压根没配向量模型」，用户据此无法判断该干什么。
const indexStatus = ref<SearchIndexStatus>({ ...EMPTY_INDEX_STATUS });
const rebuildingIndex = ref(false);
// T04535：后端 POST /api/search/rebuild 挂 guards.requireAdmin，而「AI 服务」页签 adminOnly:false——
// 非管理员此前能点到按钮、点完才吃 403。角色判定复用 authStore.isAdmin（内有 role === 'admin'，
// 与后端同一口径），不在本文件另写角色名，避免前后端权限口径各长一套。
const canRebuildIndex = computed(() => isAdmin.value);

async function refreshIndexStatus() {
  try {
    // 向量模型名随查询串携带（不是密钥，仅是模型标识）：后端据此另算「向量缺失或旧模型」页数，缺省则该口径为 null
    const model = aiForm.value.embeddingModel?.trim();
    const query = model ? `?model=${encodeURIComponent(model)}` : '';
    const res = await fetch(`${API_BASE}/search/status${query}`);
    if (res.ok) indexStatus.value = await res.json();
  } catch {
    /* 状态获取失败静默（旧后端无此端点时展示默认 0） */
  }
}

// 模型名是异步填进表单的（预设/本地配置载入），载入后补一次刷新，否则首屏永远拿不到旧模型口径
watch(() => aiForm.value.embeddingModel, () => { void refreshIndexStatus(); });

// 明细串在脚本里拼：三段来源任一缺项时模板里的分隔符会漂，拼串保证「未索引 · 待补 · 旧模型」读起来是一句话
const indexStatusDetail = computed(() => {
  const parts: string[] = [];
  if (indexStatus.value.unindexedPages > 0) parts.push(`未索引 ${indexStatus.value.unindexedPages} 页`);
  if (indexStatus.value.pendingPages > 0) {
    parts.push(indexStatus.value.failedPages > 0
      ? `向量待补 ${indexStatus.value.pendingPages} 页（补算失败 ${indexStatus.value.failedPages} 页）`
      : `向量待补 ${indexStatus.value.pendingPages} 页`);
  }
  if (indexStatus.value.staleModelPages) parts.push(`向量缺失或属旧模型 ${indexStatus.value.staleModelPages} 页`);
  return parts.join(' · ');
});

/** 向量侧可用性提示：模型 / 可用 Key / BaseURL 任一缺失都会让语义路设计性关闭（返回空串表示配置齐备） */
function embeddingIssueOf(form: { embeddingModel?: string; apiKey?: string; baseUrl?: string }): string {
  if (!form.embeddingModel?.trim()) return '未配置 Embedding 模型';
  const rawKey = form.apiKey?.trim() ?? '';
  // 服务端回显的 **** 脱敏值不是可用凭据，按「未配置」处理
  if (!rawKey || rawKey.startsWith('****')) return '未配置可用的 Embedding API Key（服务端脱敏值不能用于外呼）';
  if (!form.baseUrl?.trim()) return '未配置 Base URL';
  return '';
}

async function handleRebuildIndex() {
  // T04535：按钮对非管理员已置灰；入口再拦一次，防止键盘/程序化触发绕过置灰打到 403
  if (!canRebuildIndex.value) return;
  rebuildingIndex.value = true;
  try {
    // embedding 配置随重建请求携带（BYOK）：复用当前表单的 baseUrl/apiKey + embeddingModel。
    // 统一走 embeddingConfigFromAi：服务端回显的 **** 脱敏 key 不是可用凭据，必须按「未配置」处理，
    // 否则重建会把伪 key 发往厂商，整库页面全部计成「补算失败」，用户看到 0/N 却找不到原因。
    const embedding = embeddingConfigFromAi(aiForm.value) ?? undefined;
    // T04531：必须走 apiFetch（注入 Bearer）。后端 POST /api/search/rebuild 挂 guards.requireAdmin，
    // 裸 fetch 不带凭据 → 服务端把已登录用户当游客 → 401「未登录或会话已过期」，
    // 文案经 apiErrorMessage 透出后即「索引重建失败：未登录或会话已过期」——用户视角是"会话失效"，
    // 实为前端未携带 token 的误报（与 T03611 Progress.vue 编译请求同一缺陷类）。
    // 为什么用 apiFetch 而非本文件其余请求惯用的 authStore.authFetch：authFetch 读 Pinia token.value，
    // 页面刷新后会话恢复（App.vue restoreSession）尚未完成时该值可能仍为空，会再制造一次假 401；
    // apiFetch 直读 localStorage 持久化 token，且 401 时统一清理失效会话并广播登录跳转。
    const res = await apiFetch(`${API_BASE}/search/rebuild`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embedding }),
    });
    // 错误响应体可能不是 JSON（反代 502 返回 HTML 等）：解析失败降级为空对象。
    // 这是本分支真正的缺陷面——旧写法 `await res.json()` 在非 JSON 上抛 SyntaxError，
    // 用户看到的失败原因就是「Unexpected token < in JSON…」，真实状态码（网关 502）被彻底盖掉。
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    // 状态码与后端原文一起进消息：apiErrorMessage 靠 "HTTP <code>" 提取状态码，
    // 后端有 error 文案时透出文案、没有时按状态码映射中文，两条信息都不至于互相顶掉
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${data.error ?? ''}`);
    // 重建响应只有索引侧计数（无分母），统一回读状态端点：展示口径与首屏同一条契约，不在此处拼第二份形状
    await refreshIndexStatus();
    const st = indexStatus.value;
    const coverage = `向量覆盖 ${st.coveredPages}/${st.totalPages} 页，待补 ${st.pendingPages} 页`;
    const embeddingIssue = embeddingIssueOf(aiForm.value);
    if (st.failedPages > 0) {
      ElMessage.warning(`索引重建完成，但有 ${st.failedPages} 页向量补算失败：${coverage}`);
    } else if (embeddingIssue && (st.coveredPages < st.totalPages || st.pendingPages > 0)) {
      ElMessage.warning(`关键词索引已重建：${coverage}；${embeddingIssue}，当前仅关键词检索`);
    } else {
      ElMessage.success(`索引重建完成：${coverage}`);
    }
  } catch (err) {
    ElMessage.error(apiErrorMessage('索引重建失败', err));
  } finally {
    rebuildingIndex.value = false;
  }
}

// ── T00315「共享 AI」：管理员全局共享 LLM 配置，供未配置个人 AI 的用户降级使用 ──
// 与服务端 /api/ai/config 对应（requireAdmin，普通用户不可写）；与 aiForm（用户 BYOK）相互独立，
// 各自持久化到不同存储（服务端 config.json 与本地 IndexedDB），互不混用。
const sharedAiForm = ref({
  provider: '',
  baseUrl: '',
  model: '',
  apiKey: '',      // 服务端脱敏回显（**** 开头=未修改），或管理员新输入值
  apiKeySet: false, // 服务端共享是否已配置可用 Key
});
// T02918：共享 AI 的已保存快照（脱敏串视作「当前已保存状态」，用户不改则永远算干净）
const sharedAiFormSaved = ref<typeof sharedAiForm.value | null>(null);
const { dirtyFields: sharedAiDirtyFields } = useDirtyFields(
  () => sharedAiFormSaved.value,
  () => sharedAiForm.value,
  { provider: '共享服务商', baseUrl: '共享 Base URL', model: '共享模型', apiKey: '共享 API Key', apiKeySet: 'Key 状态' },
);
const savingSharedAi = ref(false);

// ── T00319「共享 AI」增强：预设快捷选择 / 获取模型 / 测试连接 ──
// 这些状态均基于 sharedAiForm，独立于用户 BYOK（aiForm）相关的 testingAi/aiTestResult/fetchModelList，
// 避免两区块状态互相干扰。模型列表存独立 sharedModels，而非 modelStore.availableModels（后者供 BYOK 下拉使用）。
const testingSharedAi = ref(false);
const sharedAiTestResult = ref<AiTestResult | null>(null);
const sharedModels = ref<{ id: string }[]>([]);
const sharedModelsLoading = ref(false);
const sharedModelsError = ref('');
// 共享区当前高亮的预设 key（仅用于标签高亮，不改动 sharedAiForm 之外的任何用户 BYOK 状态）
const activeSharedPresetKey = ref('');
// 当前 sharedAiForm.provider 匹配的预设（用于派生 model 输入框 placeholder，与 aiForm 的 matchedPreset 对称）
const matchedSharedPreset = computed(() =>
  aiPresets.value.find(p => p.provider === sharedAiForm.value.provider)
);

// 加载管理员「共享 AI」当前值（GET，Key 脱敏）。
async function loadSharedAi(): Promise<void> {
  try {
    const res = await authStore.authFetch(`${API_BASE}/ai/config`);
    if (!res.ok) return;
    const cfg = await res.json() as { provider?: string; baseUrl?: string; model?: string; apiKeyMasked?: string; apiKeySet?: boolean };
    sharedAiForm.value = {
      provider: cfg.provider ?? '',
      baseUrl: cfg.baseUrl ?? '',
      model: cfg.model ?? '',
      apiKey: cfg.apiKeyMasked ?? '',
      apiKeySet: Boolean(cfg.apiKeySet),
    };
    // T02918：载入即基线
    sharedAiFormSaved.value = cloneSnapshot(sharedAiForm.value);
  } catch {
    // 加载失败不阻断，管理员可手动填写后保存
  }
}

// 保存管理员「共享 AI」（PUT requireAdmin）。apiKey 以 **** 开头视为未修改（复用后端 sanitizeApiKey），空串清除 Key。
async function saveSharedAi(): Promise<void> {
  savingSharedAi.value = true;
  try {
    const cfg = sharedAiForm.value;
    // T00324：随保存补发目标 provider 的 apiKeyRef（取自当前匹配预设）。
    // 为什么必须带上：后端 saveAiConfig 仅在请求体提供 apiKeyRef 时才覆盖，否则保留旧值。
    //   此前共享 AI保存只发 provider/baseUrl/model/apiKey，切换 provider（如填选 Agnes 预设）后
    //   config.json 仍残留旧 provider 的 apiKeyRef，导致"配置看似已保存却不生效、编译用错环境变量 key"。
    const presetApiKeyRef = matchedSharedPreset.value?.apiKeyRef;
    const res = await authStore.authFetch(`${API_BASE}/ai/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: cfg.provider,
        baseUrl: cfg.baseUrl,
        model: cfg.model,
        apiKey: cfg.apiKey,
        ...(presetApiKeyRef ? { apiKeyRef: presetApiKeyRef } : {}),
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json() as { config?: { apiKeySet?: boolean } | undefined };
    ElMessage.success('已保存「共享 AI」配置');
    sharedAiForm.value.apiKeySet = Boolean(data.config?.apiKeySet);
    // T02918：保存后基线前移
    sharedAiFormSaved.value = cloneSnapshot(sharedAiForm.value);
    // 同步 model store 的服务端 Key 状态，保证问答页降级提示口径一致
    modelStore.apiKeySet = sharedAiForm.value.apiKeySet;
  } catch (err) {
    ElMessage.error(apiErrorMessage('保存「共享 AI」失败', err));
  } finally {
    savingSharedAi.value = false;
  }
}

// T00319：把预设模板的 provider/baseUrl/model 应用到共享表单（保留 apiKey/apiKeySet 不变）。
// 与用户 BYOK 的 applyPreset 不同：共享 AI的 Key 由管理员统一维护在服务端，这里不加载/覆盖本地密钥，
// 因此仅填充三个非敏感模板字段，避免把当前共享 Key 改掉或丢失脱敏回显值。
function applySharedPreset(preset: LlmPreset): void {
  if (!aiPresets.value.length) {
    ElMessage.warning('预设列表尚未加载');
    return;
  }
  activeSharedPresetKey.value = preset.key;
  sharedAiForm.value.provider = preset.provider;
  sharedAiForm.value.baseUrl = preset.baseUrl;
  sharedAiForm.value.model = preset.model;
  // 切换预设后旧 baseUrl 对应的模型清单已失效，清空列表与错误提示，避免下拉残留不匹配当前服务的模型
  sharedModels.value = [];
  sharedModelsError.value = '';
  ElMessage.success(`已套用 ${preset.label}，请确认并保存「共享 AI」配置`);
}

// T00319：基于共享表单校验连接（复用 testConnection 的 POST /api/ai/test-connection 模式与脱敏处理）。
// 脱敏串（**** 开头）非真实密钥，发送前清空；并显式声明 useServerKey=true，告知后端「共享场景」：
//   密钥口径是「服务端共享 llm key」（getEffectiveApiKey），而非个人 BYOK，
//   从而避免已保存共享 Key 时被错误地提示「API Key 未设置，请到 AI 服务填个人 key」。
async function testSharedAiConnection(): Promise<void> {
  testingSharedAi.value = true;
  sharedAiTestResult.value = null;
  try {
    const res = await authStore.authFetch(`${API_BASE}/ai/test-connection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: sharedAiForm.value.baseUrl,
        model: sharedAiForm.value.model,
        provider: sharedAiForm.value.provider,
        apiKey: sharedAiForm.value.apiKey.startsWith('****') ? '' : sharedAiForm.value.apiKey,
        useServerKey: true,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const result: AiTestResult = await res.json();
    sharedAiTestResult.value = result;
    if (result.ok) {
      ElMessage.success('共享 AI连接测试通过');
    } else {
      ElMessage.warning('共享 AI连接测试失败');
    }
  } catch (err) {
    sharedAiTestResult.value = { ok: false, detail: (err as Error).message };
    ElMessage.error(apiErrorMessage('共享 AI测试失败', err));
  } finally {
    testingSharedAi.value = false;
  }
}

// 共享 AI测试结果展示文本（计算属性，规避模板内 ref 类型收窄问题，与 testResultText 对称）
const sharedTestResultText = computed(() => {
  const r = sharedAiTestResult.value;
  if (!r) return '';
  return r.ok ? `连接成功（模型: ${r.model || '未知'}）` : r.detail;
});

// T00319：基于共享表单拉取服务商可用模型列表。
// 复用 fetchModelList 思路（POST /api/ai/models + 脱敏 key + 空 baseUrl 拦截），但结果存入独立
// sharedModels，不落入 modelStore.availableModels（后者是用户 BYOK 下拉的数据源，占用会串区）。
async function fetchSharedModelList(): Promise<void> {
  if (!sharedAiForm.value.baseUrl.trim()) {
    ElMessage.warning('请先填写 API Base URL');
    return;
  }
  sharedModelsLoading.value = true;
  sharedModelsError.value = '';
  try {
    const res = await authStore.authFetch(`${API_BASE}/ai/models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: sharedAiForm.value.baseUrl,
        apiKey: sharedAiForm.value.apiKey.startsWith('****') ? '' : sharedAiForm.value.apiKey,
        provider: sharedAiForm.value.provider,
      }),
    });
    const data = (await res.json()) as { ok?: boolean; models?: { id: string }[]; detail?: string };
    if (!data.ok) {
      sharedModelsError.value = data.detail || '获取模型列表失败';
      sharedModels.value = [];
      ElMessage.warning(sharedModelsError.value);
      return;
    }
    sharedModels.value = data.models ?? [];
    if (sharedModels.value.length) {
      ElMessage.success(`已获取 ${sharedModels.value.length} 个可用模型，可从下拉选取`);
    } else {
      sharedModelsError.value = '服务商未返回任何可用模型';
      sharedModels.value = [];
      ElMessage.warning(sharedModelsError.value);
    }
  } catch (err) {
    sharedModelsError.value = err instanceof Error ? err.message : String(err);
    sharedModels.value = [];
    ElMessage.warning(sharedModelsError.value || '获取模型列表失败');
  } finally {
    sharedModelsLoading.value = false;
  }
}

// 当前选中的预设 key（用于按预设持久化配置）
const selectedPresetKey = ref('');

// 表单 placeholder 从当前选中预设派生，避免硬编码 OpenAI 默认值。
// 为什么用 computed：切换预设时 aiForm.provider 变化自动重算 placeholder，
//   无需在 applyPreset/loadAiConfig 中手动同步。
const matchedPreset = computed(() =>
  aiPresets.value.find(p => p.provider === aiForm.value.provider)
);
const aiBaseUrlPlaceholder = computed(() => matchedPreset.value?.baseUrl ?? '请输入 API Base URL');
const aiModelPlaceholder = computed(() => matchedPreset.value?.model ?? '请输入模型名称');

// 按预设持久化：每个 LLM 预设独立保存完整配置（含 apiKey）到按用户命名空间的映射表
// （services/userConfig 的 AiUserConfigMap），切换预设时加载对应预设的已保存配置，
// 实现「各模型 API Key 互不干扰、随模型切换正确返显」。映射表为单一权威源，
// 不再另用 localStorage 缓存（避免双轨不一致）。

// 当前用户 id（未登录视为 guest 命名空间）；用于按用户隔离读写本地配置。
const currentUserId = computed(() => authStore.user?.id || 'guest');

// T01833：AI 服务（BYOK）表单草稿 —— 草稿 key 按预设隔离（切换预设互不串扰），
// apiKey 为敏感字段，仅在勾选「记住」时落盘明文。
const rememberAiKey = ref(false);
const aiDraftApi = useFormDraft(
  computed(() => `karpathy-wiki:config:draft:ai:${currentUserId.value}:${selectedPresetKey.value || 'custom'}`),
  aiForm,
  {
    whitelist: ['provider', 'baseUrl', 'model', 'apiKey', 'embeddingModel'],
    sensitive: ['apiKey'],
    remember: rememberAiKey,
  },
);
// 清空当前账户全部 AI 预设草稿（恢复初始配置时调用）
function clearAllAiDrafts(): void {
  const prefix = `karpathy-wiki:config:draft:ai:${currentUserId.value}:`;
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(prefix)) keys.push(k);
    }
    keys.forEach((k) => localStorage.removeItem(k));
  } catch { /* 静默 */ }
}

// 本地脱敏：仅展示末 4 位，避免明文泄露（与后端 maskSensitive 行为保持一致）。
function maskLocal(key: string): string {
  if (!key) return '';
  if (key.length <= 4) return '*'.repeat(key.length);
  return key.slice(-4).padStart(key.length, '*');
}

// 加载 AI 配置（按用户隔离的本地存储，不再读取服务端共享 config.json）
async function loadAiConfig() {
  // 管理员进入 AI 配置页时一并加载「共享 AI」全局配置（仅 admin 可见/可写）
  if (isAdmin.value) void loadSharedAi();
  loadingAi.value = true;
  try {
    // 初始编辑目标：优先「当前问答选中的预设」（若该预设存在），否则第一个「已保存」的预设，
    // 否则第一个预设，否则空（自定义）。这样用户在问答页切到某预设后打开本页，直接看到该预设的
    // 已保存配置，避免默认打开到别的（常为空的）预设而误以为"配置丢失/未返显"。
    const map = await loadAiUserConfigMap(currentUserId.value);
    const savedKeys = aiPresets.value.map(p => p.key).filter(k => map[k]);
    const activeKey = modelStore.selectedPresetKey;
    const initialKey =
      (activeKey && activeKey !== AUTO_MODEL && aiPresets.value.some(p => p.key === activeKey)
        ? activeKey
        : savedKeys[0]) ?? aiPresets.value[0]?.key ?? '';
    selectedPresetKey.value = initialKey;
    // 传入initialKey对应的预设模板：无保存槽且无 legacy 时将以该预设模板为默认值，
    // 与上方高亮的 selectedPresetKey 标签保持一致（避免首次打开表单停在全局 GLM 默认）。
    const initialPreset = aiPresets.value.find(p => p.key === initialKey);
    const byok = await loadAiUserConfigForPreset(currentUserId.value, initialKey, initialPreset);
    // 回退到服务端配置：浏览器本地 BYOK 未保存（如重新编译/更换访问源后本地槽位丢失），
    // 或已保存但 apiKey 为空（槽位存在但密钥丢失）时，用 /api/ai/config 的服务端配置兜底，
    // 避免「API Key 未返显 / 配置丢失」的错觉。
    // 用户真正保存过完整 BYOK（initialKey 在 savedKeys 中 且 apiKey 非空）时仍以 BYOK 为准。
    let cfg = byok;
    const hasSavedByok = savedKeys.includes(initialKey);
    const hasApiKey = Boolean(byok?.apiKey?.trim());
    // 本地 apiKey 若是脱敏残留（**** 开头，如旧 bug 时期保存的掩码串），按"未保存真实密钥"处理，
    // 也走服务端兜底，避免把无效掩码当真实 key 返显/下发。
    const isMaskedResidue = Boolean(byok?.apiKey?.trim()?.startsWith('****'));
    if (!hasSavedByok || !hasApiKey || isMaskedResidue) {
      try {
        const res = await authStore.authFetch(`${API_BASE}/ai/config`);
        if (res.ok) {
          const srv = await res.json();
          // 仅补缺：BYOK 已有的字段不覆盖（用户本地值优先）；空字段用服务端基线填充
          cfg = {
            provider: cfg.provider || srv.provider,
            baseUrl: cfg.baseUrl || srv.baseUrl,
            model: cfg.model || srv.model,
            // 服务端密钥仅回显脱敏值（**** 开头），保存时按「未修改」处理，不暴露明文
            apiKey: cfg.apiKey?.trim() ? cfg.apiKey : (srv.apiKeyMasked || ''),
          };
        }
      } catch {
        // 服务端不可达时沿用本地 BYOK / 预设默认值，不阻断页面渲染
      }
    }
    aiForm.value = {
      provider: cfg.provider,
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      apiKey: cfg.apiKey,
      embeddingModel: cfg.embeddingModel ?? '',
    };
    // T02918：先记已保存基线，再恢复草稿（下一行之后的 aiDraftApi.restore 会覆盖表单）
    aiFormSaved.value = cloneSnapshot(aiForm.value);
    // 判定「是否已配置」必须以「本用户本地是否存了真实 Key」为准，而非服务端脱敏回填值。
    // 为什么：服务端兜底会把脱敏串（**** 开头，仅服务端基线）回填进 apiKey，若据此置 apiKeySet=true
    //   会显示"Key 已设置"，但问答按 BYOK 只认本用户真实密钥 → 出现"测试连接能通（走服务端 key）但问答失败"。
    const localRealKey = hasSavedByok && hasApiKey && !isMaskedResidue;
    aiConfig.value = { ...deriveAiSummary(cfg), apiKeySet: localRealKey };
    // T01833：已保存配置回填完成后再恢复该预设的未提交草稿（草稿优先于快照）
    aiDraftApi.restore();
  } catch (err) {
    ElMessage.error(apiErrorMessage('加载 AI 配置失败', err));
  } finally {
    loadingAi.value = false;
  }
}

// 由 AiUserConfig 派生本地状态摘要（含本地脱敏 apiKeyMasked）
function deriveAiSummary(cfg: AiUserConfig): AiConfig {
  return {
    provider: cfg.provider,
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    apiKeyRef: '',
    apiKeyMasked: cfg.apiKey ? maskLocal(cfg.apiKey) : '',
    apiKeySet: Boolean(cfg.apiKey),
  };
}

// 加载 LLM 预设列表
async function loadPresets() {
  try {
    const res = await authStore.authFetch(`${API_BASE}/ai/presets`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    aiPresets.value = data.presets ?? [];
  } catch {
    // 预设加载失败不阻断，用户可手动输入
  }
}

// 应用预设：切换标签时加载「该预设已保存」的完整配置（含 API Key），实现按模型独立返显。
// 优先用持久化的按预设槽位；无保存记录则回退预设模板默认值（首次使用，API Key 留空由用户填写）。
// 这是修复「切换模型 API Key 不跟随返显」的关键：apiKey 随预设一并加载，而非保留上一个表单内容。
async function applyPreset(preset: LlmPreset) {
  selectedPresetKey.value = preset.key;
  const cfg = await loadAiUserConfigForPreset(currentUserId.value, preset.key, preset);
  aiForm.value = {
    // 已保存过则取保存值；未保存则回退预设模板默认值
    provider: cfg.provider || preset.provider,
    baseUrl: cfg.baseUrl || preset.baseUrl,
    model: cfg.model || preset.model,
    apiKey: cfg.apiKey, // 该预设已保存的密钥（未保存则为空，由用户填写）
    embeddingModel: cfg.embeddingModel ?? '', // FR-20：embedding 模型随预设独立保存
  };
  aiConfig.value = deriveAiSummary(aiForm.value);
  // T02918：切预设 = 换一份已保存基线；随后恢复该预设的草稿会与基线正确比对
  aiFormSaved.value = cloneSnapshot(aiForm.value);
  // T01833：预设切换后恢复「该预设」的未提交草稿（key 随 selectedPresetKey 变化）
  aiDraftApi.restore();
  // 清空上一预设残留的「服务商可用模型」清单：否则下拉会因模型名不匹配当前预设而显示空白，
  // 造成"模型没返显/配置丢失"的错觉（aiForm.model 文本输入框始终是真实来源）。
  modelStore.availableModels = [];
  ElMessage.success(`已切到 ${preset.label}（请确认或填写你的 API Key）`);
}

// 保存 AI 配置（按用户隔离写入本地 IndexedDB 映射表的「当前预设」槽位，不回传服务端）
async function saveAiConfig() {
  if (!aiForm.value.baseUrl.trim()) {
    ElMessage.warning('请填写 API Base URL');
    return;
  }
  if (!aiForm.value.model.trim()) {
    ElMessage.warning('请填写模型名称');
    return;
  }

  savingAi.value = true;
  try {
    // 安全校验：selectedPresetKey 必须是一个真实存在的预设 key，否则 saveAiUserConfigForPreset
    // 会把配置写入 LEGACY 兼容槽（而非预设槽），导致之后切换预设读不到、表现为"配置丢失"。
    // 空/非法时回退到第一个预设，确保始终落到正确的预设槽位。
    const targetKey =
      selectedPresetKey.value && aiPresets.value.some(p => p.key === selectedPresetKey.value)
        ? selectedPresetKey.value
        : (aiPresets.value[0]?.key ?? '');
    await saveAiUserConfigForPreset(currentUserId.value, targetKey, {
      provider: aiForm.value.provider,
      baseUrl: aiForm.value.baseUrl,
      model: aiForm.value.model,
      // 服务端兜底回显的是脱敏值（**** 开头）；用户未改直接保存时不能把脱敏串当真实密钥写入本地，
      // 否则污染本地 BYOK 槽、后续问答下发无效密钥。脱敏值按"未修改/沿用服务端"处理 → 存空（继承服务端基线）。
      apiKey: aiForm.value.apiKey.startsWith('****') ? '' : aiForm.value.apiKey,
      // FR-20 语义搜索：embedding 模型随预设槽位持久化（BYOK，不回传服务端）
      embeddingModel: aiForm.value.embeddingModel?.trim() || undefined,
    });
    // FR-20：配置变化可能影响 embedding 可用性，刷新索引状态展示
    void refreshIndexStatus();
    // 更新本地派生状态摘要
    aiConfig.value = deriveAiSummary(aiForm.value);
    const label = targetKey ? `模型 ${targetKey}` : '当前模型';
    ElMessage.success(`AI 配置已保存到本地（${label}，仅当前账户可见）`);
    // T01833：保存成功即清除该预设的未提交草稿
    aiDraftApi.clear();
    // T02918：保存后基线前移，AI 页签的标记随之清零
    aiFormSaved.value = cloneSnapshot(aiForm.value);
  } catch (err) {
    ElMessage.error(apiErrorMessage('保存失败', err));
  } finally {
    savingAi.value = false;
  }
}

// 恢复初始配置：将当前账户所有模型的本地 AI 配置重置为默认值（仅影响当前用户，不影响他人）。
const resettingAi = ref(false);
async function resetAiConfig() {
  try {
    await ElMessageBox.confirm(
      '确定将当前账户的 AI 配置恢复为默认值吗？此操作清空你本地所有模型的 provider/baseUrl/model/apiKey，不影响其他账户。',
      '恢复初始配置',
      { confirmButtonText: '确定恢复', cancelButtonText: '取消', type: 'warning' },
    );
  } catch {
    // 用户取消
    return;
  }

  resettingAi.value = true;
  try {
    // 清空整张按预设映射表（含兼容槽），等同于恢复初始配置
    await saveAiUserConfigMap(currentUserId.value, {});
    const def = { ...DEFAULT_AI_USER_CONFIG };
    selectedPresetKey.value = aiPresets.value[0]?.key ?? '';
    aiForm.value = { ...def, embeddingModel: def.embeddingModel ?? '' };
    aiConfig.value = deriveAiSummary(def);
    aiTestResult.value = null;
    // T02918：重置即回到默认基线（表单与快照一致，标记清零）
    aiFormSaved.value = cloneSnapshot(aiForm.value);
    // T01833：本地配置已全部重置，同步清空所有预设的未提交草稿
    clearAllAiDrafts();
    ElMessage.success('已恢复当前账户默认配置');
  } catch (err) {
    ElMessage.error(apiErrorMessage('恢复初始配置失败', err));
  } finally {
    resettingAi.value = false;
  }
}

// 测试 LLM 连接
async function testConnection() {
  testingAi.value = true;
  aiTestResult.value = null;
  try {
    const res = await authStore.authFetch(`${API_BASE}/ai/test-connection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: aiForm.value.baseUrl,
        model: aiForm.value.model,
        // 脱敏值（**** 开头）非真实密钥，发送前清空，避免用掩码串探测连接（后端 BYOK 需真实 key）；与 fetchModelList 口径一致。
        apiKey: aiForm.value.apiKey.startsWith('****') ? '' : aiForm.value.apiKey,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // 使用局部变量收窄类型，避免 ref 在 await 后被认为可能为 null
    const result: AiTestResult = await res.json();
    aiTestResult.value = result;
    if (result.ok) {
      // 说明密钥来源：输入框为空/脱敏时测试走服务端配置（环境变量 / config），
      // 但问答按 BYOK 强制每用户自己的 key，故"测试通过≠问答可用"，
      // 需明确区分三态，避免"测试能通却问答报缺 API 配置"的误导。
      if (aiForm.value.apiKey.startsWith('****')) {
        // 掩码=服务端回显的脱敏串，非真实密钥；保存时会按"未修改"处理存空，直接点保存并不能得到可用 key
        ElMessage.success('连接测试通过（用服务端密钥测通）。问答按每用户独立密钥（BYOK）运行，请在框内填入你自己的 API Key 并点「保存」，否则问答会提示缺少 API 配置');
      } else if (aiForm.value.apiKey.trim()) {
        // 用户已填真实密钥：测试仅验证连通，需点「保存」写入本地，问答才读得到
        ElMessage.success('连接测试成功（将使用你输入的密钥）。请点「保存」写入本地后问答才可用，仅测试不会保存配置');
      } else {
        // 完全没填 key：测试靠服务端共享密钥通过，但服务端 key 不为你提供问答额度
        ElMessage.success('连接测试成功（仅用服务端密钥测通）。请在框内填入你自己的 API Key 并点「保存」，否则问答会提示缺少 API 配置');
      }
    } else {
      ElMessage.warning('连接测试失败');
    }
  } catch (err) {
    aiTestResult.value = { ok: false, detail: (err as Error).message };
    ElMessage.error(apiErrorMessage('测试失败', err));
  } finally {
    testingAi.value = false;
  }
}

// 格式化测试结果文本（计算属性避免模板中类型收窄问题）
const testResultText = computed(() => {
  const r = aiTestResult.value;
  if (!r) return '';
  return r.ok ? `连接成功（模型: ${r.model || '未知'}）` : r.detail;
});

// 测试结果图标已迁移至模板内 el-icon（Check/Close），原 testResultIcon computed 已废弃删除

// 按 API Base URL + API Key 自动获取服务商可用模型列表（FR：AI 服务自动获取模型）。
// 优先用表单当前的 baseUrl（必填）；apiKey 若为脱敏值 **** 则清空（后端回退服务端 key），
// 否则用用户本地真实 key。拉取成功后 models 落入 modelStore.availableModels 供下拉选择。
async function fetchModelList() {
  if (!aiForm.value.baseUrl.trim()) {
    ElMessage.warning('请先填写 API Base URL');
    return;
  }
  const ok = await modelStore.fetchModels({
    baseUrl: aiForm.value.baseUrl,
    apiKey: aiForm.value.apiKey.startsWith('****') ? '' : aiForm.value.apiKey,
    provider: aiForm.value.provider,
  });
  if (ok) {
    ElMessage.success(`已获取 ${modelStore.availableModels.length} 个可用模型，可从下方列表选取`);
  } else {
    ElMessage.warning(modelStore.modelsError || '获取模型列表失败');
  }
}

// ===== 联网搜索配置 =====
// §5.2 webSearch 配置状态：与 LLM 配置独立，用户可单独启用/禁用联网搜索
const webSearchForm = ref({
  provider: 'tavily' as 'tavily' | 'bing',
  apiKey: '',
  maxResults: 5,
});
// T02918：联网搜索的已保存快照（同样在草稿恢复之前取）
const webSearchFormSaved = ref<typeof webSearchForm.value | null>(null);
const { dirtyFields: webSearchDirtyFields } = useDirtyFields(
  () => webSearchFormSaved.value,
  () => webSearchForm.value,
  { provider: '搜索服务商', apiKey: '搜索 API Key', maxResults: '搜索结果数' },
);
// T01833：配置中心草稿持久化 —— 联网搜索表单启用本地草稿，API Key 仅在勾选「记住」时落盘
const rememberSearchKey = ref(false);
const { clear: clearWebSearchDraft, restore: restoreWebSearchDraft } = useFormDraft(
  `karpathy-wiki:config:draft:web-search:${authStore.user?.id || 'guest'}`,
  webSearchForm,
  {
    whitelist: ['provider', 'apiKey', 'maxResults'],
    sensitive: ['apiKey'],
    remember: rememberSearchKey,
  },
);
const webSearchStatus = ref<{
  enabled: boolean;
  apiKeySet: boolean;
  apiKeyMasked: string;
  apiKeyRef: string;
} | null>(null);
const loadingWebSearch = ref(false);
const savingWebSearch = ref(false);
const testingWebSearch = ref(false);
// 联网搜索（搜索引擎）连接测试结果：复用 { ok, detail } 形态，与 AI 测试一致
const webSearchTestResult = ref<{ ok: boolean; detail: string; count?: number } | null>(null);

// 联网搜索 provider 中文标签
const WEB_SEARCH_PROVIDERS: Array<{ value: 'tavily' | 'bing'; label: string; apiKeyUrl: string }> = [
  { value: 'tavily', label: 'Tavily', apiKeyUrl: 'https://tavily.com' },
  { value: 'bing', label: 'Bing', apiKeyUrl: 'https://www.microsoft.com/bing/apis' },
];

async function loadWebSearchConfig() {
  loadingWebSearch.value = true;
  try {
    const cfg = await loadSearchUserConfig(currentUserId.value);
    webSearchForm.value = {
      provider: cfg.provider,
      apiKey: cfg.apiKey,
      maxResults: cfg.maxResults ?? 5,
    };
    // T02918：先记基线，finally 里的 restoreWebSearchDraft 会把草稿叠回来
    webSearchFormSaved.value = cloneSnapshot(webSearchForm.value);
    webSearchStatus.value = {
      enabled: Boolean(cfg.apiKey),
      apiKeySet: Boolean(cfg.apiKey),
      apiKeyMasked: cfg.apiKey ? maskLocal(cfg.apiKey) : '',
      apiKeyRef: '',
    };
  } catch (err) {
    ElMessage.error(apiErrorMessage('加载联网搜索配置失败', err));
  } finally {
    loadingWebSearch.value = false;
    // T01833：已保存配置回填完成后再恢复未提交草稿（草稿优先于快照）
    restoreWebSearchDraft();
  }
}

async function saveWebSearchConfig() {
  savingWebSearch.value = true;
  try {
    await saveSearchUserConfig(currentUserId.value, {
      provider: webSearchForm.value.provider,
      apiKey: webSearchForm.value.apiKey,
      maxResults: webSearchForm.value.maxResults,
    });
    webSearchStatus.value = {
      enabled: Boolean(webSearchForm.value.apiKey),
      apiKeySet: Boolean(webSearchForm.value.apiKey),
      apiKeyMasked: webSearchForm.value.apiKey ? maskLocal(webSearchForm.value.apiKey) : '',
      apiKeyRef: '',
    };
    ElMessage.success('联网搜索配置已保存到本地（仅当前账户可见）');
    clearWebSearchDraft();
    // T02918：保存后基线前移
    webSearchFormSaved.value = cloneSnapshot(webSearchForm.value);
  } catch (err) {
    ElMessage.error(apiErrorMessage('保存失败', err));
  } finally {
    savingWebSearch.value = false;
  }
}

// 测试联网搜索（搜索引擎）连接：向后端 /api/ai/web-search/test 发送当前表单的 provider/apiKey/maxResults，
// 由后端真实打一次对应服务商验证 Key + 网络可用性。前端不持久化即可先验连接。
async function testWebSearchConnection() {
  if (!webSearchForm.value.apiKey.trim()) {
    ElMessage.warning('请先填写搜索引擎 API Key');
    return;
  }
  testingWebSearch.value = true;
  webSearchTestResult.value = null;
  try {
    const res = await authStore.authFetch(`${API_BASE}/ai/web-search/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: webSearchForm.value.provider,
        apiKey: webSearchForm.value.apiKey,
        maxResults: webSearchForm.value.maxResults,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const result = (await res.json()) as { ok: boolean; detail: string; count?: number };
    webSearchTestResult.value = result;
    if (result.ok) {
      ElMessage.success('搜索引擎连接测试成功');
    } else {
      ElMessage.warning('搜索引擎连接测试失败');
    }
  } catch (err) {
    webSearchTestResult.value = { ok: false, detail: (err as Error).message };
    ElMessage.error(apiErrorMessage('测试失败', err));
  } finally {
    testingWebSearch.value = false;
  }
}

// 搜索引擎测试结果文本（计算属性，避免模板类型收窄问题）
const webSearchTestText = computed(() => {
  const r = webSearchTestResult.value;
  if (!r) return '';
  return r.ok ? `连接成功（返回 ${r.count ?? 0} 条结果）` : r.detail;
});

// ===== 图像生成（生图）/视频生成 用户配置（媒体服务，BYOK）=====
// 生图/视频配置不在服务端共享，改为每用户独立（BYOK）：密钥/模型/分辨率/比例/时长等按 userId
// 存本地 IndexedDB，发起生成时随请求体透传后端。本区提供表单编辑 + 预设一键应用 + 连接测试。
const mediaForm = ref<MediaUserConfig>(JSON.parse(JSON.stringify(DEFAULT_MEDIA_USER_CONFIG)) as MediaUserConfig);
// T02918：生图/视频用户配置的已保存快照（按 image/video 两组比对，字段名在组内给出）
const mediaFormSaved = ref<MediaUserConfig | null>(null);
const { dirtyFields: mediaFormDirtyFields } = useDirtyFields(
  () => mediaFormSaved.value,
  () => mediaForm.value,
  { image: '生图配置', video: '视频配置' },
);
const mediaPresets = ref<{ imagePresets: MediaImagePreset[]; videoPresets: MediaVideoPreset[] }>({
  imagePresets: [],
  videoPresets: [],
});
// 预设下拉的 v-model 值：应用后立即置空，让下拉回到"请选择"占位（避免 El 无 v-model 告警 + 残留选中态）
const imagePresetSel = ref('');
const videoPresetSel = ref('');
const savingMedia = ref(false);
const testingImageGen = ref(false);
const imageGenTestResult = ref<{ ok: boolean; detail: string; model?: string } | null>(null);

// 进入配置页加载当前用户媒体配置 + 预设
async function loadMediaSection() {
  const uid = authStore.user?.id || 'guest';
  mediaForm.value = await loadMediaUserConfig(uid);
  // T02918：载入即基线
  mediaFormSaved.value = cloneSnapshot(mediaForm.value);
  // /api/media/presets 已挂 requireAuth，需用 authStore.authFetch（带凭证）拉取；未登录时回退空预设
  mediaPresets.value = await fetchMediaPresets(
    authStore.authFetch as (input: string, init?: RequestInit) => Promise<Response>,
  );
}

// 预设一键应用：把预设的生成参数合并进对应组（保留 baseUrl/apiKey），用户可再手动微调
function applyImagePreset(key: string) {
  const p = mediaPresets.value.imagePresets.find((x) => x.key === key);
  if (!p) return;
  mediaForm.value.image = mergeImagePreset(mediaForm.value.image, p);
  ElMessage.success(`已套用生图预设「${p.label}」，可手动微调后保存`);
}
function applyVideoPreset(key: string) {
  const p = mediaPresets.value.videoPresets.find((x) => x.key === key);
  if (!p) return;
  mediaForm.value.video = mergeVideoPreset(mediaForm.value.video, p);
  ElMessage.success(`已套用视频预设「${p.label}」，可手动微调后保存`);
}
// 预设下拉 change：应用后把 v-model 置空，让下拉回到"请选择"占位
function onImagePresetChange(key: string) {
  applyImagePreset(key);
  imagePresetSel.value = '';
}
function onVideoPresetChange(key: string) {
  applyVideoPreset(key);
  videoPresetSel.value = '';
}

// 保存当前用户的生图/视频配置（写 IndexedDB，不落服务端）
async function saveMediaConfig() {
  const uid = authStore.user?.id || 'guest';
  savingMedia.value = true;
  try {
    await saveMediaUserConfig(uid, mediaForm.value);
    // T02918：保存后基线前移
    mediaFormSaved.value = cloneSnapshot(mediaForm.value);
    ElMessage.success('生图/视频配置已保存（将用于你自己的生成服务）');
  } catch (err) {
    ElMessage.error(apiErrorMessage('保存失败', err));
  } finally {
    savingMedia.value = false;
  }
}

// 生图连接测试：用当前表单里的用户配置（BYOK）做一次真实校验，与生成口径一致。
async function testImageGenConnection() {
  testingImageGen.value = true;
  imageGenTestResult.value = null;
  try {
    const res = await authStore.authFetch(`${API_BASE}/ai/image/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageConfig: mediaForm.value.image || {} }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const result = (await res.json()) as { ok: boolean; detail: string; model?: string };
    imageGenTestResult.value = result;
    if (result.ok) {
      ElMessage.success('图像生成连接测试成功');
    } else {
      ElMessage.warning('图像生成连接测试失败');
    }
  } catch (err) {
    imageGenTestResult.value = { ok: false, detail: (err as Error).message };
    ElMessage.error(apiErrorMessage('测试失败', err));
  } finally {
    testingImageGen.value = false;
  }
}

// 生图测试结果文本
const imageGenTestText = computed(() => {
  const r = imageGenTestResult.value;
  if (!r) return '';
  if (!r.ok) return r.detail;
  return r.model ? `连接成功（模型 ${r.model}）` : '连接成功';
});

// ── T00345 生图/视频：模型厂商预设 + 控制台链接 + 测试/获取模型/官方文档 ──
// 厂商预设/控制台链接/官方文档以常量映射表集中维护，新增厂商只需在此追加一项，便于扩展。
// 选中厂商后自动填充请求地址、默认模型模板与鉴权说明；「获取 API Key」与「官方文档」随厂商动态映射。
interface MediaVendor {
  id: string;
  label: string;
  baseUrl: string;
  imageModel: string;
  videoModel: string;
  apiKeyUrl: string;
  docsUrl: string;
  authNote: string;
}
const MEDIA_VENDORS: MediaVendor[] = [
  {
    id: 'agnes', label: 'Agnes',
    baseUrl: 'https://apihub.agnes-ai.com/v1',
    imageModel: 'agnes-image-2.5-flash', videoModel: 'agnes-video-2.5-flash',
    apiKeyUrl: 'https://apihub.agnes-ai.com',
    docsUrl: 'https://docs.volcengine.com/cn/ai-studio/',
    authNote: 'Agnes 采用 OpenAI 兼容 Bearer Token 鉴权，Key 请在 Agnes 控制台申请。',
  },
  {
    id: 'openai', label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    imageModel: 'gpt-image-1', videoModel: '',
    apiKeyUrl: 'https://platform.openai.com/api-keys',
    docsUrl: 'https://platform.openai.com/docs/guides/image-generation',
    authNote: 'OpenAI 采用 Bearer Token 鉴权，Key 请在 OpenAI Platform 生成。',
  },
  {
    id: 'stability', label: 'Stability AI',
    baseUrl: 'https://api.stability.ai',
    imageModel: 'stable-image-ultra', videoModel: '',
    apiKeyUrl: 'https://platform.stability.ai/account/keys',
    docsUrl: 'https://platform.stability.ai/docs',
    authNote: 'Stability 采用 Authorization: Bearer <Key> 鉴权，Key 请在 Stability 平台生成。',
  },
  {
    id: 'zhipu', label: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    imageModel: 'cogview-3-flash', videoModel: 'cogvideox-flash',
    apiKeyUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    docsUrl: 'https://open.bigmodel.cn/dev/',
    authNote: '智谱采用 OpenAI 兼容 Bearer Token 鉴权，Key 请在智谱开放平台获取。',
  },
];
function vendorById(id: string): MediaVendor | undefined {
  return MEDIA_VENDORS.find((v) => v.id === id);
}
// 脱敏（**** 开头）key 发前端置空，由后端回退服务端共享 key / 环境变量。
function maskedMediaKey(k: string): string {
  return k.startsWith('****') ? '' : k;
}

// 当前选中厂商（各表单独立），用于「获取 API Key」/「官方文档」随厂商动态映射
const imageVendorSel = ref('');
const videoVendorSel = ref('');
const sharedImageVendorSel = ref('');
const sharedVideoVendorSel = ref('');
const imageVendor = computed(() => vendorById(imageVendorSel.value));
const videoVendor = computed(() => vendorById(videoVendorSel.value));
const sharedImageVendor = computed(() => vendorById(sharedImageVendorSel.value));
const sharedVideoVendor = computed(() => vendorById(sharedVideoVendorSel.value));

// 大模型拉到的可用模型列表（各表单独立，避免占用 modelStore.availableModels 与 LLM BYOK 下拉串区）
const mediaImageModels = ref<{ id: string }[]>([]);
const mediaVideoModels = ref<{ id: string }[]>([]);
const sharedImageModels = ref<{ id: string }[]>([]);
const sharedVideoModels = ref<{ id: string }[]>([]);
const loadingMediaImageModels = ref(false);
const loadingMediaVideoModels = ref(false);
const loadingSharedImageModels = ref(false);
const loadingSharedVideoModels = ref(false);

// 生图/视频连接测试结果（AI 服务页视频、共享生图、共享视频各自独立展示）
const videoGenTestResult = ref<{ ok: boolean; detail: string } | null>(null);
const testingVideoGen = ref(false);
const sharedImageGenTestResult = ref<{ ok: boolean; detail: string; model?: string } | null>(null);
const testingSharedImageGen = ref(false);
const sharedVideoGenTestResult = ref<{ ok: boolean; detail: string } | null>(null);
const testingSharedVideoGen = ref(false);

// 应用厂商预设：填充请求地址 + 默认模型模板 + 清空旧模型列表（厂商变了仍展示旧清单会误选）。
// 各表单独立实现：image 落 model，video 落 videoModel，厂商 videoModel 为空（如 OpenAI/Stability）则不覆盖。
function onImageVendorChange(sel: string): void {
  const v = vendorById(sel);
  if (!v) return;
  mediaForm.value.image.baseUrl = v.baseUrl;
  if (v.imageModel) mediaForm.value.image.model = v.imageModel;
  mediaImageModels.value = [];
}
function onVideoVendorChange(sel: string): void {
  const v = vendorById(sel);
  if (!v) return;
  mediaForm.value.video.baseUrl = v.baseUrl;
  if (v.videoModel) mediaForm.value.video.videoModel = v.videoModel;
  mediaVideoModels.value = [];
  videoGenTestResult.value = null;
}
function onSharedImageVendorChange(sel: string): void {
  const v = vendorById(sel);
  if (!v) return;
  sharedImageForm.value.baseUrl = v.baseUrl;
  if (v.imageModel) sharedImageForm.value.model = v.imageModel;
  sharedImageModels.value = [];
  sharedImageGenTestResult.value = null;
}
function onSharedVideoVendorChange(sel: string): void {
  const v = vendorById(sel);
  if (!v) return;
  sharedVideoForm.value.baseUrl = v.baseUrl;
  if (v.videoModel) sharedVideoForm.value.videoModel = v.videoModel;
  sharedVideoModels.value = [];
  sharedVideoGenTestResult.value = null;
}

// 打开厂商官方文档（target=_blank，rel=noopener 防止反向 tab 劫持）
function openDocs(vendorId: string): void {
  const v = vendorById(vendorId);
  if (v?.docsUrl) window.open(v.docsUrl, '_blank', 'noopener');
}

// 拉取生图/视频厂商的可用模型列表（复用后端 POST /api/ai/models：OpenAI 兼容 /models 探测并归一化）。
// 各表单独立落位到对应 ref，避免共用 modelStore.availableModels 与 LLM BYOK 下拉串区。
async function loadMediaModels(baseUrl: string, apiKey: string, out: Ref<{ id: string }[]>, load: Ref<boolean>): Promise<void> {
  if (!baseUrl.trim()) {
    ElMessage.warning('请先填写 API 地址');
    return;
  }
  load.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/ai/models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl, apiKey: maskedMediaKey(apiKey) }),
    });
    const d = await res.json() as { ok?: boolean; models?: { id: string }[]; detail?: string };
    if (!d.ok) {
      out.value = [];
      ElMessage.warning(d.detail || '获取模型列表失败');
      return;
    }
    out.value = d.models ?? [];
    if (out.value.length) {
      ElMessage.success(`已获取 ${out.value.length} 个可用模型，可从下拉选取`);
    } else {
      ElMessage.warning('服务商未返回任何可用模型（可能不支持 /models 接口，请手动填写）');
    }
  } catch (err) {
    out.value = [];
    ElMessage.error(apiErrorMessage('获取模型列表失败', err));
  } finally {
    load.value = false;
  }
}
async function fetchImageModels(): Promise<void> {
  return loadMediaModels(mediaForm.value.image.baseUrl, mediaForm.value.image.apiKey, mediaImageModels, loadingMediaImageModels);
}
async function fetchVideoModels(): Promise<void> {
  return loadMediaModels(mediaForm.value.video.baseUrl, mediaForm.value.video.apiKey, mediaVideoModels, loadingMediaVideoModels);
}
async function fetchSharedImageModels(): Promise<void> {
  return loadMediaModels(sharedImageForm.value.baseUrl, sharedImageForm.value.apiKey, sharedImageModels, loadingSharedImageModels);
}
async function fetchSharedVideoModels(): Promise<void> {
  return loadMediaModels(sharedVideoForm.value.baseUrl, sharedVideoForm.value.apiKey, sharedVideoModels, loadingSharedVideoModels);
}

// 视频连接测试（复用 /api/ai/models 探针：向后端真实打一次 /models 校验 key + 网络）。
// 为什么没有专用视频 test 端点：后端仅对图片提供 /api/ai/image/test，视频采用同一 OpenAI 兼容 /models
//   作为「连通性 + Key 有效性」统一探针，厂商不支持 /models 时给出明确引导。
async function testVideoGenConnection(): Promise<void> {
  const v = mediaForm.value.video;
  if (!v.baseUrl.trim()) {
    ElMessage.warning('请先填写 API 地址');
    return;
  }
  testingVideoGen.value = true;
  videoGenTestResult.value = null;
  try {
    const res = await authStore.authFetch(`${API_BASE}/ai/models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: v.baseUrl, apiKey: maskedMediaKey(v.apiKey) }),
    });
    const d = await res.json() as { ok?: boolean; detail?: string };
    videoGenTestResult.value = d.ok
      ? { ok: true, detail: '视频服务连接正常' }
      : { ok: false, detail: d.detail || '视频服务连接失败' };
    if (d.ok) ElMessage.success('视频生成连接测试成功');
    else ElMessage.warning('视频生成连接测试失败');
  } catch (err) {
    videoGenTestResult.value = { ok: false, detail: (err as Error).message };
    ElMessage.error(apiErrorMessage('测试失败', err));
  } finally {
    testingVideoGen.value = false;
  }
}
const videoGenTestText = computed(() => {
  const r = videoGenTestResult.value;
  if (!r) return '';
  return r.ok ? '连接成功' : r.detail;
});

// 共享生图连接测试：复用后端 /api/ai/image/test 校验共享生图配置（与个人 BYOK 的 testImageGenConnection 对称）。
async function testSharedImageGenConnection(): Promise<void> {
  testingSharedImageGen.value = true;
  sharedImageGenTestResult.value = null;
  try {
    const res = await authStore.authFetch(`${API_BASE}/ai/image/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageConfig: sharedImageForm.value }),
    });
    const d = await res.json() as { ok: boolean; detail: string; model?: string };
    sharedImageGenTestResult.value = d;
    if (d.ok) ElMessage.success('共享生图连接测试成功');
    else ElMessage.warning('共享生图连接测试失败');
  } catch (err) {
    sharedImageGenTestResult.value = { ok: false, detail: (err as Error).message };
    ElMessage.error(apiErrorMessage('测试失败', err));
  } finally {
    testingSharedImageGen.value = false;
  }
}
const sharedImageGenTestText = computed(() => {
  const r = sharedImageGenTestResult.value;
  if (!r) return '';
  if (!r.ok) return r.detail;
  return r.model ? `连接成功（模型 ${r.model}）` : '连接成功';
});

// 共享视频连接测试（探针同 testVideoGenConnection，但用共享视频表单）。
async function testSharedVideoGenConnection(): Promise<void> {
  const v = sharedVideoForm.value;
  if (!v.baseUrl.trim()) {
    ElMessage.warning('请先填写 API 地址');
    return;
  }
  testingSharedVideoGen.value = true;
  sharedVideoGenTestResult.value = null;
  try {
    const res = await authStore.authFetch(`${API_BASE}/ai/models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: v.baseUrl, apiKey: maskedMediaKey(v.apiKey) }),
    });
    const d = await res.json() as { ok?: boolean; detail?: string };
    sharedVideoGenTestResult.value = d.ok
      ? { ok: true, detail: '共享视频服务连接正常' }
      : { ok: false, detail: d.detail || '共享视频服务连接失败' };
    if (d.ok) ElMessage.success('共享视频连接测试成功');
    else ElMessage.warning('共享视频连接测试失败');
  } catch (err) {
    sharedVideoGenTestResult.value = { ok: false, detail: (err as Error).message };
    ElMessage.error(apiErrorMessage('测试失败', err));
  } finally {
    testingSharedVideoGen.value = false;
  }
}
const sharedVideoGenTestText = computed(() => {
  const r = sharedVideoGenTestResult.value;
  if (!r) return '';
  return r.ok ? '连接成功' : r.detail;
});

// ── T00320「共享 AI」增强：管理员全局「共享生图 / 共享视频」配置 ──
// 与「共享模型」（LLM）降级思路一致：供未配置个人生图/视频（BYOK）的用户使用共享配置。
// 存储在后端 config.json 的 media.shared.image/video，走 requireAdmin 的 /api/media/shared
//（普通用户不可读写）；生成优先级：用户 BYOK > 管理员共享(media.shared) > media.agnes 默认兜底。
// 与用户 BYOK 的 mediaForm 相互独立，各自持久化到服务端 config.json 与本地 IndexedDB，互不混用。
const sharedImageForm = ref<MediaImageUserConfig>({ ...DEFAULT_MEDIA_USER_CONFIG.image });
const sharedVideoForm = ref<MediaVideoUserConfig>({ ...DEFAULT_MEDIA_USER_CONFIG.video });
// T02918：共享生图/视频的已保存快照
const sharedImageFormSaved = ref<MediaImageUserConfig | null>(null);
const sharedVideoFormSaved = ref<MediaVideoUserConfig | null>(null);
const { dirtyFields: sharedImageDirtyFields, isDirty: sharedImageDirty } = useDirtyFields(
  () => sharedImageFormSaved.value,
  () => sharedImageForm.value,
  { baseUrl: '共享生图 Base URL', model: '共享生图模型', apiKey: '共享生图 Key', size: '共享生图尺寸', ratio: '共享生图比例', steps: '采样步数', cfgScale: 'CFG', sampler: '采样器', seed: '种子', negativePrompt: '负向提示词' },
);
const { dirtyFields: sharedVideoDirtyFields, isDirty: sharedVideoDirty } = useDirtyFields(
  () => sharedVideoFormSaved.value,
  () => sharedVideoForm.value,
  { baseUrl: '共享视频 Base URL', videoModel: '共享视频模型', apiKey: '共享视频 Key', size: '共享视频尺寸', seconds: '时长', fps: '帧率', motion: '运动强度', seed: '种子', negativePrompt: '负向提示词' },
);
// 服务端共享是否已配置可用 Key（GET 返回 apiKeySet；表单内 apiKey 为脱敏回显 ****…）
const sharedImageKeySet = ref(false);
const sharedVideoKeySet = ref(false);
const savingSharedImage = ref(false);
const savingSharedVideo = ref(false);
// 共享区块的预设下拉 v-model（应用后置空，回到"请选择"占位）
const sharedImagePresetSel = ref('');
const sharedVideoPresetSel = ref('');

// 加载管理员「共享生图/视频」当前值（GET requireAdmin，Key 脱敏）。
async function loadSharedMedia(): Promise<void> {
  try {
    const res = await authStore.authFetch(`${API_BASE}/media/shared`);
    if (!res.ok) return;
    const d = await res.json() as {
      image?: Partial<MediaImageUserConfig> & { apiKeyMasked?: string; apiKeySet?: boolean };
      video?: Partial<MediaVideoUserConfig> & { apiKeyMasked?: string; apiKeySet?: boolean };
    };
    const img = d.image ?? {};
    const vid = d.video ?? {};
    sharedImageForm.value = {
      ...DEFAULT_MEDIA_USER_CONFIG.image,
      baseUrl: img.baseUrl ?? '',
      model: img.model ?? '',
      size: img.size ?? '',
      ratio: img.ratio ?? '',
      steps: img.steps,
      cfgScale: img.cfgScale,
      sampler: img.sampler ?? '',
      seed: img.seed,
      negativePrompt: img.negativePrompt ?? '',
      apiKey: img.apiKeyMasked ?? '',
    };
    sharedImageKeySet.value = Boolean(img.apiKeySet);
    sharedVideoForm.value = {
      ...DEFAULT_MEDIA_USER_CONFIG.video,
      baseUrl: vid.baseUrl ?? '',
      videoModel: vid.videoModel ?? '',
      size: vid.size ?? '',
      seconds: vid.seconds ?? 5,
      fps: vid.fps,
      motion: vid.motion,
      seed: vid.seed,
      negativePrompt: vid.negativePrompt ?? '',
      apiKey: vid.apiKeyMasked ?? '',
    };
    sharedVideoKeySet.value = Boolean(vid.apiKeySet);
    // T02918：载入即基线
    sharedImageFormSaved.value = cloneSnapshot(sharedImageForm.value);
    sharedVideoFormSaved.value = cloneSnapshot(sharedVideoForm.value);
  } catch {
    // 加载失败不阻断，管理员可手动填写后保存
  }
}

// 保存管理员「共享生图」（PUT requireAdmin）。apiKey 以 **** 开头视为未修改（后端复用 sanitize 语义）。
async function saveSharedImage(): Promise<void> {
  savingSharedImage.value = true;
  try {
    const cfg = sharedImageForm.value;
    const res = await authStore.authFetch(`${API_BASE}/media/shared`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        image: {
          baseUrl: cfg.baseUrl,
          apiKey: cfg.apiKey,
          model: cfg.model,
          size: cfg.size,
          ratio: cfg.ratio,
          steps: cfg.steps,
          cfgScale: cfg.cfgScale,
          sampler: cfg.sampler,
          seed: cfg.seed,
          negativePrompt: cfg.negativePrompt,
        },
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json() as { image?: { apiKeyMasked?: string; apiKeySet?: boolean } };
    sharedImageForm.value.apiKey = d.image?.apiKeyMasked ?? sharedImageForm.value.apiKey;
    sharedImageKeySet.value = Boolean(d.image?.apiKeySet);
    // T02918：保存后基线前移
    sharedImageFormSaved.value = cloneSnapshot(sharedImageForm.value);
    ElMessage.success('已保存「共享生图」配置（对所有用户生效）');
  } catch (err) {
    ElMessage.error(apiErrorMessage('保存「共享生图」失败', err));
  } finally {
    savingSharedImage.value = false;
  }
}

// 保存管理员「共享视频」（PUT requireAdmin）。
async function saveSharedVideo(): Promise<void> {
  savingSharedVideo.value = true;
  try {
    const cfg = sharedVideoForm.value;
    const res = await authStore.authFetch(`${API_BASE}/media/shared`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        video: {
          baseUrl: cfg.baseUrl,
          apiKey: cfg.apiKey,
          videoModel: cfg.videoModel,
          size: cfg.size,
          seconds: cfg.seconds,
          fps: cfg.fps,
          motion: cfg.motion,
          seed: cfg.seed,
          negativePrompt: cfg.negativePrompt,
        },
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json() as { video?: { apiKeyMasked?: string; apiKeySet?: boolean } };
    sharedVideoForm.value.apiKey = d.video?.apiKeyMasked ?? sharedVideoForm.value.apiKey;
    sharedVideoKeySet.value = Boolean(d.video?.apiKeySet);
    // T02918：保存后基线前移
    sharedVideoFormSaved.value = cloneSnapshot(sharedVideoForm.value);
    ElMessage.success('已保存「共享视频」配置（对所有用户生效）');
  } catch (err) {
    ElMessage.error(apiErrorMessage('保存「共享视频」失败', err));
  } finally {
    savingSharedVideo.value = false;
  }
}

// 共享生图预设一键应用：把预设生成参数合并进共享表单（保留 baseUrl/apiKey/model 之外参数可微调）。
function onSharedImagePresetChange(key: string) {
  const p = mediaPresets.value.imagePresets.find((x) => x.key === key);
  if (p) {
    sharedImageForm.value = mergeImagePreset(sharedImageForm.value, p);
    ElMessage.success(`已套用共享生图预设「${p.label}」，可微调后保存`);
  }
  sharedImagePresetSel.value = '';
}
// 共享视频预设一键应用。
function onSharedVideoPresetChange(key: string) {
  const p = mediaPresets.value.videoPresets.find((x) => x.key === key);
  if (p) {
    sharedVideoForm.value = mergeVideoPreset(sharedVideoForm.value, p);
    ElMessage.success(`已套用共享视频预设「${p.label}」，可微调后保存`);
  }
  sharedVideoPresetSel.value = '';
}

// ===== 高级配置：运行参数 / 健康检查 / 批量编译 / 日志 =====
// 这些表单补全 config.json 已有但前端缺失的编辑入口，降低用户配置门槛。
// 表单初始值从 GET /api/config 派生，保存时调用 PUT /api/config/{子资源} 落盘。

// 运行参数表单（maxSteps / tokenBudget）
// tokenBudget 默认值与后端 config.json 保持一致（200000），避免回显前显示旧值
const budgetForm = ref({ maxSteps: 20, tokenBudget: 200000 });
const savingBudget = ref(false);

// 健康检查表单（staleDays）
const healthCheckForm = ref({ staleDays: 30 });
const savingHealthCheck = ref(false);

// 批量编译表单（allowedExtensions 逗号分隔输入 + maxBatchSize + maxFileSizeMb）
const batchForm = ref({
  allowedExtensionsText: 'md, txt, pdf, html, json',
  maxBatchSize: 50,
  maxFileSizeMb: 10,
});
const savingBatch = ref(false);

// 日志表单（level / enableRequestLog）
const loggingForm = ref({ level: 'info', enableRequestLog: true });
const savingLogging = ref(false);

// T01833：高级配置 4 表单草稿（服务端 config.json 加载，管理员 tab）——
// 未提交修改按白名单持久化，保存成功后清除；无敏感字段。
const budgetDraftApi = useFormDraft(
  `karpathy-wiki:config:draft:budget:${authStore.user?.id || 'guest'}`,
  budgetForm,
  { whitelist: ['maxSteps', 'tokenBudget'] },
);
const healthCheckDraftApi = useFormDraft(
  `karpathy-wiki:config:draft:health-check:${authStore.user?.id || 'guest'}`,
  healthCheckForm,
  { whitelist: ['staleDays'] },
);
const batchDraftApi = useFormDraft(
  `karpathy-wiki:config:draft:batch:${authStore.user?.id || 'guest'}`,
  batchForm,
  { whitelist: ['allowedExtensionsText', 'maxBatchSize', 'maxFileSizeMb'] },
);
const loggingDraftApi = useFormDraft(
  `karpathy-wiki:config:draft:logging:${authStore.user?.id || 'guest'}`,
  loggingForm,
  { whitelist: ['level', 'enableRequestLog'] },
);
// 服务端快照同步完成后恢复 4 个表单的未提交草稿
function restoreAdvancedDrafts(): void {
  budgetDraftApi.restore();
  healthCheckDraftApi.restore();
  batchDraftApi.restore();
  loggingDraftApi.restore();
}

// 子智能体（多步 Agent）开关：与后端 config.enableSubAgents 对齐。
// 实时切换：开关变化即 PUT /api/config/sub-agents，下次问答即可委派 researcher 子智能体。
const subAgentsEnabled = ref(false);
const savingSubAgents = ref(false);

// 日志级别可选项（与后端 pino logger 级别对齐）
const LOG_LEVEL_OPTIONS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];

// 从 GET /api/config 返回值派生 4 个表单的初始值
function syncAdvancedFormsFromConfig(cfg: ConfigData): void {
  budgetForm.value.maxSteps = cfg.budget.maxSteps;
  budgetForm.value.tokenBudget = cfg.budget.tokenBudget;
  healthCheckForm.value.staleDays = cfg.healthCheck.staleDays;
  batchForm.value.allowedExtensionsText = cfg.batch.allowedExtensions.join(', ');
  batchForm.value.maxBatchSize = cfg.batch.maxBatchSize;
  batchForm.value.maxFileSizeMb = cfg.batch.maxFileSizeMb;
  loggingForm.value.level = cfg.logging.level;
  loggingForm.value.enableRequestLog = cfg.logging.enableRequestLog;
}

// T02918：系统配置页签的未保存项。
// 基线直接取 config.value——四个子保存接口成功后都会写回 config.value.{budget,healthCheck,batch,logging}，
// 因此保存哪一块，哪一块就从标记里消失，不需要另存一份快照再手工同步。
// 子智能体开关不在其中：它 @change 即落盘（saveSubAgents），本来就没有「未保存」状态。
const configTabSavedSnapshot = computed(() => {
  const cfg = config.value;
  if (!cfg) return null;
  return {
    maxSteps: cfg.budget.maxSteps,
    tokenBudget: cfg.budget.tokenBudget,
    staleDays: cfg.healthCheck.staleDays,
    allowedExtensionsText: cfg.batch.allowedExtensions.join(', '),
    maxBatchSize: cfg.batch.maxBatchSize,
    maxFileSizeMb: cfg.batch.maxFileSizeMb,
    logLevel: cfg.logging.level,
    enableRequestLog: cfg.logging.enableRequestLog,
  };
});
const configTabFormSnapshot = computed(() => ({
  maxSteps: budgetForm.value.maxSteps,
  tokenBudget: budgetForm.value.tokenBudget,
  staleDays: healthCheckForm.value.staleDays,
  allowedExtensionsText: batchForm.value.allowedExtensionsText,
  maxBatchSize: batchForm.value.maxBatchSize,
  maxFileSizeMb: batchForm.value.maxFileSizeMb,
  logLevel: loggingForm.value.level,
  enableRequestLog: loggingForm.value.enableRequestLog,
}));
const { dirtyFields: configTabDirtyFields } = useDirtyFields(
  configTabSavedSnapshot,
  configTabFormSnapshot,
  {
    maxSteps: '最大步数',
    tokenBudget: 'Token 预算',
    staleDays: '过期阈值',
    allowedExtensionsText: '允许扩展名',
    maxBatchSize: '最大批量数',
    maxFileSizeMb: '单文件上限',
    logLevel: '日志级别',
    enableRequestLog: '请求日志',
  },
);

// 保存运行参数
async function saveBudget() {
  if (!Number.isInteger(budgetForm.value.maxSteps) || budgetForm.value.maxSteps < 1 || budgetForm.value.maxSteps > 100) {
    ElMessage.warning('最大步数必须为 1-100 的整数');
    return;
  }
  if (!Number.isInteger(budgetForm.value.tokenBudget) || budgetForm.value.tokenBudget < 1000) {
    ElMessage.warning('Token 预算必须为不小于 1000 的整数');
    return;
  }
  savingBudget.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/config/budget`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        maxSteps: budgetForm.value.maxSteps,
        tokenBudget: budgetForm.value.tokenBudget,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.ok) {
      // 同步本地 config 引用，避免只读展示与编辑表单不一致
      if (config.value) {
        config.value.budget = data.config;
      }
      ElMessage.success('运行参数保存成功');
      budgetDraftApi.clear();
    } else {
      throw new Error(data.error || '保存失败');
    }
  } catch (err) {
    ElMessage.error(apiErrorMessage('保存运行参数失败', err));
  } finally {
    savingBudget.value = false;
  }
}

// 保存健康检查配置
async function saveHealthCheck() {
  if (!Number.isInteger(healthCheckForm.value.staleDays) || healthCheckForm.value.staleDays < 1 || healthCheckForm.value.staleDays > 365) {
    ElMessage.warning('过期阈值必须为 1-365 的整数（天）');
    return;
  }
  savingHealthCheck.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/config/health-check`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ staleDays: healthCheckForm.value.staleDays }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.ok) {
      if (config.value) {
        config.value.healthCheck = data.config;
      }
      ElMessage.success('健康检查配置保存成功');
      healthCheckDraftApi.clear();
    } else {
      throw new Error(data.error || '保存失败');
    }
  } catch (err) {
    ElMessage.error(apiErrorMessage('保存健康检查配置失败', err));
  } finally {
    savingHealthCheck.value = false;
  }
}

// 保存批量编译配置
async function saveBatch() {
  // 解析逗号分隔的扩展名列表
  const extensions = batchForm.value.allowedExtensionsText
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(e => e.length > 0);
  if (extensions.length === 0) {
    ElMessage.warning('请至少填写一个允许的扩展名');
    return;
  }
  if (!Number.isInteger(batchForm.value.maxBatchSize) || batchForm.value.maxBatchSize < 1 || batchForm.value.maxBatchSize > 1000) {
    ElMessage.warning('最大批量数必须为 1-1000 的整数');
    return;
  }
  if (!Number.isInteger(batchForm.value.maxFileSizeMb) || batchForm.value.maxFileSizeMb < 1 || batchForm.value.maxFileSizeMb > 1024) {
    ElMessage.warning('单文件大小上限必须为 1-1024 的整数（MB）');
    return;
  }
  savingBatch.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/config/batch`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        allowedExtensions: extensions,
        maxBatchSize: batchForm.value.maxBatchSize,
        maxFileSizeMb: batchForm.value.maxFileSizeMb,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.ok) {
      if (config.value) {
        config.value.batch = data.config;
      }
      // 同步表单的 allowedExtensionsText 为标准化后的值
      batchForm.value.allowedExtensionsText = data.config.allowedExtensions.join(', ');
      const hints = data.restartHints ?? data.requireRestart;
      registerRestartHints(hints);
      const msg = restartLabel(data)
        ? `批量编译配置保存成功（提示：${restartLabel(data)} 需重启服务才完全生效）`
        : '批量编译配置保存成功（扩展名与批量上限即时生效）';
      ElMessage.success(msg);
      batchDraftApi.clear();
    } else {
      throw new Error(data.error || '保存失败');
    }
  } catch (err) {
    ElMessage.error(apiErrorMessage('保存批量编译配置失败', err));
  } finally {
    savingBatch.value = false;
  }
}

// 保存日志配置
async function saveLogging() {
  if (!LOG_LEVEL_OPTIONS.includes(loggingForm.value.level)) {
    ElMessage.warning(`日志级别必须为: ${LOG_LEVEL_OPTIONS.join(', ')}`);
    return;
  }
  savingLogging.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/config/logging`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        level: loggingForm.value.level,
        enableRequestLog: loggingForm.value.enableRequestLog,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.ok) {
      if (config.value) {
        config.value.logging = data.config;
      }
      const hints = data.restartHints ?? data.requireRestart;
      registerRestartHints(hints);
      const msg = restartLabel(data)
        ? `日志配置保存成功（提示：${restartLabel(data)} 需重启服务才完全生效）`
        : '日志配置保存成功（请求日志开关即时生效）';
      ElMessage.success(msg);
      loggingDraftApi.clear();
    } else {
      throw new Error(data.error || '保存失败');
    }
  } catch (err) {
    ElMessage.error(apiErrorMessage('保存日志配置失败', err));
  } finally {
    savingLogging.value = false;
  }
}

// 保存子智能体（多步 Agent）开关：实时切换，无需单独保存按钮。
// PUT /api/config/sub-agents 落盘 + 后端 adapter.updateConfig 热切换（下次问答即生效）。
async function saveSubAgents(enabled: boolean) {
  savingSubAgents.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/config/sub-agents`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.ok) {
      if (config.value) {
        config.value.enableSubAgents = data.enabled;
      }
      subAgentsEnabled.value = data.enabled;
      ElMessage.success(data.enabled ? '已开启子智能体（多步 Agent）' : '已关闭子智能体');
    } else {
      throw new Error(data.error || '保存失败');
    }
  } catch (err) {
    // 失败回滚开关状态，避免 UI 与后端不一致
    subAgentsEnabled.value = !enabled;
    ElMessage.error(apiErrorMessage('子智能体开关保存失败', err));
  } finally {
    savingSubAgents.value = false;
  }
}

// ===== 工具配置：MCP / CLI / 场景路由 =====
// 需求 4：AI 问答支持技能、MCP、CLI 等可配置化调用，根据场景自动调用。
// 表单与后端 GET/PUT /api/tools/config 对齐，保存时调用 PUT 落盘 + adapter 热加载。

// 工具配置表单：深拷贝后端 ToolsConfig，避免编辑过程直接污染原对象
const toolsForm = ref<ToolsConfig>({
  mcpServers: [],
  cliTools: [],
  scenes: [],
  routerMode: 'auto',
});
// T02918：工具配置的已保存快照（按顶层四组比对；组内细节由结构相等递归覆盖）
const toolsFormSaved = ref<ToolsConfig | null>(null);
const { dirtyFields: toolsFormDirtyFields } = useDirtyFields(
  () => toolsFormSaved.value,
  () => toolsForm.value,
  { mcpServers: 'MCP 服务器', cliTools: 'CLI 工具', scenes: '场景路由', routerMode: '路由模式' },
);
const loadingTools = ref(false);
const savingTools = ref(false);
const testingCli = ref(false);
const cliTestResult = ref<{ ok: boolean; output?: string; error?: string } | null>(null);

// 路由模式可选项
const ROUTER_MODE_OPTIONS: Array<{ value: 'keyword' | 'auto'; label: string; desc: string }> = [
  { value: 'auto', label: '自动', desc: 'LLM 自主决策调用所有启用工具（推荐）' },
  { value: 'keyword', label: '关键词', desc: '根据问题关键词匹配场景规则启用对应工具' },
];

// MCP transport 可选项
const MCP_TRANSPORT_OPTIONS: Array<{ value: 'stdio' | 'sse' | 'http'; label: string }> = [
  { value: 'stdio', label: 'stdio（子进程）' },
  { value: 'sse', label: 'sse（流式）' },
  { value: 'http', label: 'http（请求）' },
];

// 新增空白 MCP 服务器条目
function addMcpServer(): void {
  toolsForm.value.mcpServers.push({
    name: `mcp-server-${toolsForm.value.mcpServers.length + 1}`,
    transport: 'stdio',
    command: '',
    args: [],
    url: '',
    env: {},
    enabled: true,
  });
}

// 删除指定 MCP 服务器条目
function removeMcpServer(idx: number): void {
  toolsForm.value.mcpServers.splice(idx, 1);
}

// 新增空白 CLI 工具条目
function addCliTool(): void {
  toolsForm.value.cliTools.push({
    name: `cli-tool-${toolsForm.value.cliTools.length + 1}`,
    command: '',
    argsTemplate: '',
    description: '',
    timeoutMs: 30000,
    enabled: true,
  });
}

// 删除指定 CLI 工具条目
function removeCliTool(idx: number): void {
  toolsForm.value.cliTools.splice(idx, 1);
}

// 新增空白场景规则条目
function addScene(): void {
  toolsForm.value.scenes.push({
    name: `scene-${toolsForm.value.scenes.length + 1}`,
    keywords: [],
    tools: [],
    enabled: true,
  });
}

// 删除指定场景规则条目
function removeScene(idx: number): void {
  toolsForm.value.scenes.splice(idx, 1);
}

// 加载工具配置（按用户隔离的本地存储）
async function loadToolsConfig(): Promise<void> {
  loadingTools.value = true;
  try {
    const cfg = await loadToolsUserConfig(currentUserId.value);
    // 深拷贝避免编辑过程污染原对象
    toolsForm.value = {
      mcpServers: (cfg.mcpServers ?? []).map(s => ({ ...s, args: [...(s.args ?? [])], env: s.env ? { ...s.env } : undefined })),
      cliTools: (cfg.cliTools ?? []).map(t => ({ ...t })),
      scenes: (cfg.scenes ?? []).map(sc => ({ ...sc, keywords: [...sc.keywords], tools: [...sc.tools] })),
      routerMode: cfg.routerMode ?? 'auto',
    };
    // T02918：载入即基线
    toolsFormSaved.value = cloneSnapshot(toolsForm.value);
  } catch (err) {
    ElMessage.error(apiErrorMessage('加载工具配置失败', err));
  } finally {
    loadingTools.value = false;
  }
}

// 保存工具配置
async function saveToolsConfig(): Promise<void> {
  // JSON 模式下保存前先应用 JSON 到表单，避免用户编辑的 JSON 未 parse 就保存
  // 为什么需要：用户可能编辑 JSON 后直接点保存，未点"应用 JSON"按钮，此时 JSON 文本与表单状态不一致
  if (mcpEditMode.value === 'json') {
    if (!applyMcpJsonToForm()) {
      ElMessage.warning(mcpJsonError.value || 'JSON 解析失败，请修正后再保存');
      return;
    }
  }
  // 校验 MCP 服务器条目名称唯一且非空
  const mcpNames = toolsForm.value.mcpServers.map(s => s.name.trim());
  if (mcpNames.some(n => !n)) {
    ElMessage.warning('MCP 服务器名称不能为空');
    return;
  }
  if (new Set(mcpNames).size !== mcpNames.length) {
    ElMessage.warning('MCP 服务器名称不能重复');
    return;
  }
  // 校验 CLI 工具名称唯一且非空
  const cliNames = toolsForm.value.cliTools.map(t => t.name.trim());
  if (cliNames.some(n => !n)) {
    ElMessage.warning('CLI 工具名称不能为空');
    return;
  }
  if (new Set(cliNames).size !== cliNames.length) {
    ElMessage.warning('CLI 工具名称不能重复');
    return;
  }
  // 校验 stdio MCP 必须填 command
  const stdioMissingCmd = toolsForm.value.mcpServers.find(s => s.enabled && s.transport === 'stdio' && !s.command?.trim());
  if (stdioMissingCmd) {
    ElMessage.warning(`MCP 服务器 "${stdioMissingCmd.name}" 为 stdio 模式但未填写 command`);
    return;
  }
  // 校验 sse/http MCP 必须填 url
  const remoteMissingUrl = toolsForm.value.mcpServers.find(s => s.enabled && (s.transport === 'sse' || s.transport === 'http') && !s.url?.trim());
  if (remoteMissingUrl) {
    ElMessage.warning(`MCP 服务器 "${remoteMissingUrl.name}" 为 ${remoteMissingUrl.transport} 模式但未填写 url`);
    return;
  }

  savingTools.value = true;
  try {
    // 按用户隔离写入本地 IndexedDB，不回传服务端（每个用户使用自己配置的工具，互不干扰）
    await saveToolsUserConfig(currentUserId.value, toolsForm.value);
    // T02918：JSON 模式保存前已把 JSON 应用进表单，基线取保存后的整份表单
    toolsFormSaved.value = cloneSnapshot(toolsForm.value);
    ElMessage.success('工具配置已保存到本地（仅当前账户可见），下次问答将使用新配置');
  } catch (err) {
    ElMessage.error(apiErrorMessage('保存工具配置失败', err));
  } finally {
    savingTools.value = false;
  }
}

// 测试 CLI 工具执行（用第一条启用的 CLI 工具的 command 作为冒烟测试）
async function testCliTool(idx: number): Promise<void> {
  const entry = toolsForm.value.cliTools[idx];
  if (!entry) return;
  testingCli.value = true;
  cliTestResult.value = null;
  try {
    const res = await authStore.authFetch(`${API_BASE}/tools/test-cli`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        command: entry.command,
        argsTemplate: entry.argsTemplate ?? '',
        timeoutMs: entry.timeoutMs ?? 30000,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    cliTestResult.value = {
      ok: data.ok === true,
      output: data.output,
      error: data.error,
    };
    if (data.ok) {
      ElMessage.success(`CLI 工具 "${entry.name}" 执行成功`);
    } else {
      ElMessage.warning(`CLI 工具 "${entry.name}" 执行失败：${data.error ?? '未知错误'}`);
    }
  } catch (err) {
    cliTestResult.value = { ok: false, error: (err as Error).message };
    ElMessage.error(apiErrorMessage('CLI 测试失败', err));
  } finally {
    testingCli.value = false;
  }
}

// ===== MCP JSON 编辑模式 =====
// 需求 2：双模式 UI——保留表单模式 + 新增 JSON 编辑模式（Claude Desktop 格式兼容）。
// 为什么需要：JSON 模式便于批量导入/导出 MCP 配置，支持复杂场景（多 server、env 注入），
//   且与 Claude Desktop 配置格式兼容，用户可直接复用现有配置文件。
// JSON 格式（Claude Desktop 兼容）：
//   { "mcpServers": { "name": { "command": "npx", "args": ["-y", "xxx"], "env": { "KEY": "val" } } } }
// 表单格式（项目内部）：McpServerEntry[]（含 transport/enabled/timeoutMs 等扩展字段）
// 转换策略：JSON 模式仅编辑 stdio 类型 MCP（Claude Desktop 格式不支持 sse/http），
//   表单模式保留全部字段编辑能力；切换模式时双向同步 stdio server 配置。

// MCP 配置编辑模式：'form' 表单模式 | 'json' JSON 编辑模式
const mcpEditMode = ref<'form' | 'json'>('form');
// JSON 编辑器内容（字符串，保存时 parse 为对象）
const mcpJsonText = ref('');
// JSON 解析错误提示（空串表示无错误）
const mcpJsonError = ref('');

// 将表单中的 MCP 服务器列表序列化为 Claude Desktop 格式 JSON 字符串
// 为什么仅序列化 stdio：Claude Desktop 格式不支持 sse/http，非 stdio 配置在 JSON 模式下不可见
// 为什么过滤 enabled=false：Claude Desktop 格式无 enabled 字段，禁用的 server 不写入 JSON
function serializeMcpToJson(servers: McpServerEntry[]): string {
  const mcpServers: Record<string, { command: string; args?: string[]; env?: Record<string, string> }> = {};
  for (const s of servers) {
    // 仅序列化 stdio 类型且 enabled 的 server，保持 JSON 与 Claude Desktop 格式一致
    if (s.transport === 'stdio' && s.enabled && s.command?.trim()) {
      mcpServers[s.name] = {
        command: s.command,
        ...(s.args && s.args.length > 0 ? { args: s.args } : {}),
        ...(s.env && Object.keys(s.env).length > 0 ? { env: s.env } : {}),
      };
    }
  }
  return JSON.stringify({ mcpServers }, null, 2);
}

// T02918：JSON 模式下编辑的是文本，toolsForm 尚未被改写；用户改 JSON 也必须点亮「工具配置」标记。
// 对照物是「已保存快照序列化后的 JSON」而不是当前表单，否则表单本身有未保存改动时会把两条口径混在一起。
const toolsJsonDirty = computed(() => {
  if (mcpEditMode.value !== 'json' || !toolsFormSaved.value) return false;
  return mcpJsonText.value.trim() !== serializeMcpToJson(toolsFormSaved.value.mcpServers).trim();
});

// 切换到 JSON 模式时从表单状态生成 JSON 文本
function switchToMcpJsonMode(): void {
  mcpJsonText.value = serializeMcpToJson(toolsForm.value.mcpServers);
  mcpJsonError.value = '';
  mcpEditMode.value = 'json';
  // T02834：「看不见」不能是「被删除」的前奏——禁用态 stdio 不写进 JSON（Claude Desktop 格式无
  // enabled 键），切走前点名条数，避免用户把「JSON 里没有」误读成「已被删除」
  const hidden = toolsForm.value.mcpServers.filter((s) => s.transport === 'stdio' && s.enabled === false).length;
  if (hidden > 0) {
    ElMessage.info(`${hidden} 个已禁用的服务器不会出现在 JSON 中（Claude Desktop 格式限制），切回表单模式时将原样保留`);
  }
}

// 切换回表单模式时尝试 parse JSON 并合并到表单
// 为什么用 try/catch 包裹 JSON.parse：用户可能正在编辑 JSON（语法不完整），parse 失败时给出友好提示而非阻断
function switchToMcpFormMode(): void {
  applyMcpJsonToForm();
  mcpEditMode.value = 'form';
}

// 解析 JSON 文本并合并到表单的 mcpServers 数组
// 合并策略：
//   1. JSON 中的 server 按 name 合并到表单（覆盖同名 stdio server 的 command/args/env）
//   2. 表单中已有的 sse/http server 保持不变（JSON 模式不编辑这些类型）
//   3. JSON 中新增的 server 追加到表单末尾，transport 默认 stdio，enabled 默认 true
function applyMcpJsonToForm(): boolean {
  mcpJsonError.value = '';
  const text = mcpJsonText.value.trim();
  if (!text) {
    // 空文本视为清空所有启用的 stdio server；禁用态 stdio 本就不在 JSON 里（T02834），
    // 「清空」不能顺带走删不掉它们——与 mergeMcpJsonIntoServers 的豁免口径一致
    toolsForm.value.mcpServers = toolsForm.value.mcpServers.filter(s => s.transport !== 'stdio' || s.enabled === false);
    return true;
  }
  let parsed: McpJsonFile;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    mcpJsonError.value = `JSON 解析失败：${(err as Error).message}`;
    return false;
  }
  if (!parsed.mcpServers || typeof parsed.mcpServers !== 'object') {
    mcpJsonError.value = 'JSON 格式错误：缺少 mcpServers 字段或不是对象';
    return false;
  }
  // 合并口径抽到 utils/mcpConfigMode.ts（stdio 以 JSON 为权威源重建，
  // 并按 name 带回 JSON 格式里没有的 timeoutMs / triggerKeywords / placeholderTools）
  const merged = mergeMcpJsonIntoServers(toolsForm.value.mcpServers, parsed);
  if (merged.error) {
    mcpJsonError.value = merged.error;
    return false;
  }
  toolsForm.value.mcpServers = merged.servers;
  return true;
}

// JSON 模式下点击"应用 JSON"按钮：解析 JSON 并校验，成功后提示用户可切换回表单模式或直接保存
function applyMcpJson(): void {
  if (applyMcpJsonToForm()) {
    ElMessage.success('JSON 已解析并应用到表单，切换到表单模式可查看详情');
  } else {
    ElMessage.warning(mcpJsonError.value || 'JSON 解析失败');
  }
}

// ============================================================
// QQ 导入子系统配置（noise_rules/privacy_patterns/extract_model 等）
// ============================================================

// 噪声规则元信息：NR-1~NR-6 的中文描述，便于前端表单展示
// 为什么独立常量而非后端返回：规则 ID 是稳定契约，描述文案属于 UI 层关注点
const NOISE_RULE_META: Array<{ key: string; label: string }> = [
  { key: 'NR-1', label: '过滤系统通知（入群/退群/红包等）' },
  { key: 'NR-2', label: '过滤纯表情/图片消息' },
  { key: 'NR-3', label: '过滤连续短消息（≤3 字）' },
  { key: 'NR-4', label: '合并同一人连续发言' },
  { key: 'NR-5', label: '过滤 URL 占比过高的消息' },
  { key: 'NR-6', label: '过滤@全体/@机器人触发消息' },
];

// 脱敏规则元信息：key 与后端 privacy_patterns 对齐
const PRIVACY_PATTERN_META: Array<{ key: string; label: string; placeholder: string }> = [
  { key: 'phone', label: '手机号', placeholder: '1[3-9]\\d{9}' },
  { key: 'id_card', label: '身份证号', placeholder: '\\d{17}[\\dXx]' },
  { key: 'email', label: '邮箱', placeholder: '[\\w.-]+@[\\w.-]+\\.\\w+' },
  { key: 'card', label: '银行卡号', placeholder: '\\d{16,19}' },
  { key: 'qq', label: 'QQ 号', placeholder: '(?<=QQ|扣扣|qq号|企鹅)\\s*[0-9]{5,11}' },
];

const qqConfig = reactive<QqConfigData>({
  noise_rules: {},
  privacy_patterns: {},
  max_batch_size: 20,
  chunk_threshold: 200,
  extract_model: '',
  extract_base_url: '',
  extract_token_budget: 50000,
});
// T01833：QQ 导入配置启用本地草稿（无非敏感 key，全字段白名单持久化）
const qqConfigRef = ref(qqConfig);
const { clear: clearQqDraft, restore: restoreQqDraft } = useFormDraft(
  `karpathy-wiki:config:draft:qq:${authStore.user?.id || 'guest'}`,
  qqConfigRef,
  {
    whitelist: ['noise_rules', 'privacy_patterns', 'max_batch_size', 'chunk_threshold', 'extract_model', 'extract_base_url', 'extract_token_budget'],
    onRestore(draft) {
      // reactive 对象需要逐字段赋值，避免破坏引用
      if (draft.noise_rules) qqConfig.noise_rules = { ...draft.noise_rules };
      if (draft.privacy_patterns) qqConfig.privacy_patterns = { ...draft.privacy_patterns };
      if (typeof draft.max_batch_size === 'number') qqConfig.max_batch_size = draft.max_batch_size;
      if (typeof draft.chunk_threshold === 'number') qqConfig.chunk_threshold = draft.chunk_threshold;
      if (typeof draft.extract_model === 'string') qqConfig.extract_model = draft.extract_model;
      if (typeof draft.extract_base_url === 'string') qqConfig.extract_base_url = draft.extract_base_url;
      if (typeof draft.extract_token_budget === 'number') qqConfig.extract_token_budget = draft.extract_token_budget;
    },
  },
);
const loadingQqConfig = ref(false);
const savingQqConfig = ref(false);
const patternValidation = computed(() => {
  const result: Record<string, boolean | null> = {};
  for (const p of PRIVACY_PATTERN_META) {
    const input = qqConfig.privacy_patterns[p.key];
    if (!input || !input.trim()) { result[p.key] = null; }
    else { try { new RegExp(input); result[p.key] = true; } catch { result[p.key] = false; } }
  }
  return result;
});
// T02918：QQ 配置的未保存判定改用统一 composable（原来是一段 JSON.stringify 的 deep watch）。
// reactive 对象不能直接 structuredClone（Proxy 不可克隆），这里显式摊平成普通对象作为快照/表单视图。
function qqConfigSnapshot(): QqConfigData {
  return {
    noise_rules: { ...qqConfig.noise_rules },
    privacy_patterns: { ...qqConfig.privacy_patterns },
    max_batch_size: qqConfig.max_batch_size,
    chunk_threshold: qqConfig.chunk_threshold,
    extract_model: qqConfig.extract_model,
    extract_base_url: qqConfig.extract_base_url,
    extract_token_budget: qqConfig.extract_token_budget,
  };
}
const qqConfigSaved = ref<QqConfigData | null>(null);
const { dirtyFields: qqDirtyFields, isDirty: qqConfigDirty } = useDirtyFields(
  () => qqConfigSaved.value,
  () => qqConfigSnapshot(),
  {
    noise_rules: '噪声规则',
    privacy_patterns: '脱敏规则',
    max_batch_size: '批量上限',
    chunk_threshold: '分块阈值',
    extract_model: '提取模型',
    extract_base_url: '提取 Base URL',
    extract_token_budget: 'Token 预算',
  },
);

async function loadQqConfig() {
  loadingQqConfig.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/qq-ingest/config`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const qq = data.qq as QqConfigData;
    // 逐字段赋值而非 Object.assign：reactive 需保留引用才能触发响应式更新
    qqConfig.noise_rules = { ...qq.noise_rules };
    qqConfig.privacy_patterns = { ...qq.privacy_patterns };
    qqConfig.max_batch_size = qq.max_batch_size;
    qqConfig.chunk_threshold = qq.chunk_threshold;
    qqConfig.extract_model = qq.extract_model;
    qqConfig.extract_base_url = qq.extract_base_url;
    qqConfig.extract_token_budget = qq.extract_token_budget;
  } catch (err) {
    ElMessage.error(apiErrorMessage('加载 QQ 配置失败', err));
  } finally {
    loadingQqConfig.value = false;
    qqConfigSaved.value = qqConfigSnapshot();
    // T01833：已保存快照记入后再恢复未提交草稿（恢复值与快照的差异会正确置脏）
    restoreQqDraft();
  }
}

async function saveQqConfigForm() {
  // 前端预校验：privacy_patterns 是用户自定义正则，提交前 try/catch 编译防止后端运行时崩溃
  for (const [key, pattern] of Object.entries(qqConfig.privacy_patterns)) {
    if (!pattern) continue;
    try {
      // eslint-disable-next-line no-new
      new RegExp(pattern);
    } catch (err) {
      ElMessage.error(`脱敏正则「${key}」无效：${(err as Error).message}`);
      return;
    }
  }
  // 数值字段范围校验
  if (qqConfig.max_batch_size < 1 || qqConfig.max_batch_size > 200) {
    ElMessage.warning('批量上限应在 1~200 之间');
    return;
  }
  if (qqConfig.chunk_threshold < 50 || qqConfig.chunk_threshold > 2000) {
    ElMessage.warning('分块阈值应在 50~2000 之间');
    return;
  }
  if (qqConfig.extract_token_budget < 0 || qqConfig.extract_token_budget > 1000000) {
    ElMessage.warning('Token 预算应在 0~1000000 之间（0 表示回退全局）');
    return;
  }

  savingQqConfig.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/qq-ingest/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ qq: qqConfig }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    ElMessage.success('QQ 配置保存成功');
    qqConfigSaved.value = qqConfigSnapshot();
    clearQqDraft();
  } catch (err) {
    ElMessage.error(apiErrorMessage('保存 QQ 配置失败', err));
  } finally {
    savingQqConfig.value = false;
  }
}

function resetQqConfig() {
  ElMessageBox.confirm('确认重置 QQ 配置为默认值？', '重置确认', { type: 'warning' })
    .then(() => {
      // 重置为 SRS §6.2 默认值
      qqConfig.noise_rules = Object.fromEntries(NOISE_RULE_META.map((r) => [r.key, true]));
      qqConfig.privacy_patterns = Object.fromEntries(
        PRIVACY_PATTERN_META.map((p) => [p.key, p.placeholder.replace(/\\\\/g, '\\')]),
      );
      qqConfig.max_batch_size = 20;
      qqConfig.chunk_threshold = 200;
      qqConfig.extract_model = 'glm-4-plus';
      qqConfig.extract_base_url = '';
      qqConfig.extract_token_budget = 50000;
      ElMessage.info('已重置为默认值（需点击保存才生效）');
    })
    .catch(() => { /* 用户取消 */ });
}

// ============================================================
// FR-14-2 Prompt IDE：编辑 prompts/*.md + 即时预览 + 试运行
// AC-14-4: 编辑 prompts/compile.md 等并即时预览渲染结果
// AC-14-5: 输入测试资料，执行 compile 一次，查看输出
// ============================================================

const promptFiles = ref<PromptFile[]>([]);
const currentPromptName = ref<string>('');
const promptContent = ref<string>('');
// 保存时的原始内容：用于脏检测（编辑器内容与已保存内容对比）
const promptContentSaved = ref<string>('');
const loadingPrompts = ref(false);
const savingPrompt = ref(false);

// 试运行状态
const testInput = ref<string>('');
const testRunning = ref(false);
const testEvents = ref<PromptTestRunEvent[]>([]);
const testPages = ref<Array<{ path: string; title: string }>>([]);
const testError = ref<string | null>(null);
let testAbortController: AbortController | null = null;

// 当前选中的 prompt 元信息（用于显示 label/description）
const currentPromptMeta = computed<PromptFile | null>(() =>
  promptFiles.value.find((p) => p.name === currentPromptName.value) ?? null,
);

// 编辑器内容是否脏（未保存）
// T02918：与其它页签同一口径（已保存内容 vs 当前编辑内容），只是内容本身是字符串。
const { dirtyFields: promptDirtyFields, isDirty: promptDirty } = useDirtyFields(
  () => ({ content: promptContentSaved.value }),
  () => ({ content: promptContent.value }),
  { content: '提示词内容' },
);

// 加载 prompt 文件列表
async function loadPromptList(): Promise<void> {
  loadingPrompts.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/prompts`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    promptFiles.value = data.prompts ?? [];
    // 默认选中第一个 prompt（compile.md 优先，便于试运行）
    if (promptFiles.value.length > 0 && !currentPromptName.value) {
      const compile = promptFiles.value.find((p) => p.name === 'compile.md');
      await selectPrompt(compile?.name ?? promptFiles.value[0].name);
    }
  } catch (err) {
    ElMessage.error(apiErrorMessage('加载 prompt 列表失败', err));
    promptFiles.value = [];
  } finally {
    loadingPrompts.value = false;
  }
}

// 切换选中的 prompt 文件
async function selectPrompt(name: string): Promise<void> {
  if (testRunning.value) {
    ElMessage.warning('试运行进行中，请先停止再切换 prompt');
    return;
  }
  if (promptDirty.value) {
    try {
      await ElMessageBox.confirm('当前 prompt 有未保存的修改，确定放弃？', '未保存更改', { type: 'warning' });
    } catch { return; }
  }
  currentPromptName.value = name;
  try {
    const res = await authStore.authFetch(`${API_BASE}/prompts/${encodeURIComponent(name)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    promptContent.value = data.content ?? '';
    promptContentSaved.value = data.content ?? '';
  } catch (err) {
    ElMessage.error(apiErrorMessage('加载 prompt 内容失败', err));
    promptContent.value = '';
    promptContentSaved.value = '';
  }
}

// 保存当前编辑的 prompt 文件
async function savePrompt(): Promise<void> {
  if (!currentPromptName.value) return;
  savingPrompt.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/prompts/${encodeURIComponent(currentPromptName.value)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: promptContent.value }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    promptContentSaved.value = promptContent.value;
    ElMessage.success('Prompt 已保存，下次 compile/query 将使用新内容');
  } catch (err) {
    ElMessage.error(apiErrorMessage('保存 prompt 失败', err));
  } finally {
    savingPrompt.value = false;
  }
}

// 试运行：用编辑器中的 prompt 执行 compile，SSE 流式接收结果
async function runTest(): Promise<void> {
  if (!currentPromptName.value) return;
  if (currentPromptName.value !== 'compile.md') {
    ElMessage.warning('当前仅支持 compile.md 的试运行');
    return;
  }
  if (!testInput.value.trim()) {
    ElMessage.warning('请输入测试资料');
    return;
  }
  if (promptDirty.value) {
    ElMessage.warning('请先保存 prompt 修改后再试运行（试运行读取已保存的 prompt 文件）');
    return;
  }

  // 重置状态
  testEvents.value = [];
  testPages.value = [];
  testError.value = null;
  testRunning.value = true;
  testAbortController = new AbortController();

  try {
    const res = await authStore.authFetch(`${API_BASE}/prompts/test-run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        promptName: currentPromptName.value,
        promptContent: promptContent.value,
        testInput: testInput.value,
      }),
      signal: testAbortController.signal,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }

    // 消费 SSE 流：按事件类型路由到对应状态
    await consumeSSE(
      res,
      (eventType: string, parsed: PromptTestRunEvent) => {
        if (eventType === 'progress' || eventType === 'page' || eventType === 'done') {
          testEvents.value.push(parsed);
          // 收集生成的页面
          if (eventType === 'page' && parsed.data?.path && parsed.data?.title) {
            testPages.value.push({
              path: parsed.data.path,
              title: parsed.data.title,
            });
          }
        } else if (eventType === 'error') {
          testError.value = parsed.message || '试运行出错';
          testEvents.value.push(parsed);
        }
      },
      testAbortController.signal,
    );
    if (!testError.value) {
      ElMessage.success(`试运行完成，共生成 ${testPages.value.length} 个页面`);
    }
  } catch (err: unknown) {
    // AbortError 是用户主动停止的正常路径，不显示错误
    if ((err as Error).name === 'AbortError') return;
    testError.value = (err as Error).message;
    ElMessage.error(apiErrorMessage('试运行失败', err));
  } finally {
    testRunning.value = false;
    testAbortController = null;
  }
}

// 停止试运行
function stopTest(): void {
  if (testAbortController) {
    testAbortController.abort();
    testRunning.value = false;
  }
}

// 清空试运行结果
function clearTestResult(): void {
  testEvents.value = [];
  testPages.value = [];
  testError.value = null;
}

// ===== T02918：逐页签未保存标记 =====
// 只有「有编辑表单 + 显式保存动作」的页签才可能进入这张表：
//   tts / theme 改完即时生效到本地（无未保存态），backup / migrate 是一次性动作，均不参与。
const tabDirtyFields = computed<Partial<Record<ConfigTabName, string[]>>>(() => {
  const toolsJsonFields = toolsJsonDirty.value ? ['MCP 服务器（JSON 文本）'] : [];
  return {
    schema: schemaDirtyFields.value,
    config: configTabDirtyFields.value,
    mcp: mcpFormDirtyFields.value,
    ai: [...aiFormDirtyFields.value, ...webSearchDirtyFields.value, ...mediaFormDirtyFields.value],
    sharedAi: [...sharedAiDirtyFields.value, ...sharedImageDirtyFields.value, ...sharedVideoDirtyFields.value],
    tools: [...toolsFormDirtyFields.value, ...toolsJsonFields],
    qq: qqDirtyFields.value,
    prompts: promptDirtyFields.value,
  };
});
const dirtyTabNames = computed<ConfigTabName[]>(() =>
  (Object.keys(tabDirtyFields.value) as ConfigTabName[]).filter(
    (name) => (tabDirtyFields.value[name] ?? []).length > 0,
  ),
);
const dirtyTabSummary = computed(() =>
  dirtyTabNames.value
    .map((name) => {
      const fields = tabDirtyFields.value[name] ?? [];
      return `${findTabMeta(name)?.label ?? name}：${fields.join('、')}`;
    })
    .join('；'),
);

function hasUnsavedChanges(): boolean {
  return dirtyTabNames.value.length > 0;
}

// 刷新/关标签前的原生提示：标记只读不写盘，用户没点保存就一定不能悄悄丢
function onBeforeUnload(event: BeforeUnloadEvent): void {
  if (!hasUnsavedChanges()) return;
  event.preventDefault();
  event.returnValue = '';
}

onMounted(async () => {
  window.addEventListener('beforeunload', onBeforeUnload);
  // 生效登记表与角色无关，所有用户都要看到自己那批字段的生效方式；先拉，失败只影响徽标。
  void loadConfigEffects();
  // T02455（PRD D1x）：消费帮助文档「可点击直达」的 tab 指令（sessionStorage 一次性传递，
  // 复用 karpathy:jumpPath 既有模式）。T02467：合法 tab 清单改由 configTabs 单一来源给出，
  // 且经 resolveInitialTab 校验角色 —— 非管理员被深链到管理员 tab 时不再静默落进去。
  let preferred: string | null = null;
  try {
    const raw = sessionStorage.getItem('karpathy:navigate-tab');
    if (raw) {
      sessionStorage.removeItem('karpathy:navigate-tab');
      const nav = JSON.parse(raw) as { view?: string; tab?: string };
      if (nav.view === 'config') preferred = nav.tab ?? null;
    }
  } catch {
    // 隐私模式 / 解析失败：忽略，保持默认 tab
  }
  const initial = resolveInitialTab(preferred, isAdmin.value);
  activeTab.value = initial;
  visitedTabs.value = [initial];
  if (preferred && preferred !== initial) {
    ElMessage.info(
      findTabMeta(preferred)
        ? '该配置项仅管理员可修改，已停在你可以编辑的位置'
        : '没有对应的配置页签，已停在默认位置',
    );
  }
  // 个人配置（AI 服务 / 搜索引擎 / 工具）按用户隔离存储在本地，对所有登录用户加载与展示；
  // 不再依赖服务端共享 config.json，避免越权与多余请求，且各用户配置互不可见。
  // 先加载预设列表，loadAiConfig 依赖 aiPresets 匹配当前 provider
  await loadPresets();
  loadAiConfig();
  loadWebSearchConfig();
  loadToolsConfig();
  // 媒体生成（生图/视频）用户配置同样按用户隔离，所有登录用户可编辑，故置于管理员提前 return 之前
  loadMediaSection();
  if (!isAdmin.value) {
    // 非管理员：跳过敏感 admin 接口（SCHEMA/系统配置/历史/QQ/Prompt）。
    // T02467：落点已由 resolveInitialTab 决定（个人偏好），此处不再改写 activeTab ——
    // 原来那句 activeTab.value='tts' 就是「静默跳 tab」的来源，只保留 return。
    return;
  }
  loadSchema();
  // loadConfig 完成后同步派生 4 个高级表单的初始值
  await loadConfig();
  if (config.value) {
    syncAdvancedFormsFromConfig(config.value);
  }
  // T01833：服务端快照同步完成后恢复高级配置未提交草稿
  restoreAdvancedDrafts();
  loadHistory();
  loadQqConfig();
  // T00320「共享 AI」：管理员全局「共享生图/视频」配置（requireAdmin），随配置页一并加载
  loadSharedMedia();
  // FR-14-2 Prompt IDE：加载 prompt 文件列表，与其它配置并行加载
  // 为什么放在 onMounted 而非 watch activeTab：避免切换 tab 时首次加载延迟，影响用户体验
  loadPromptList();
  // FR-20 语义搜索：加载索引状态（设置页展示已索引/待补页面数）
  void refreshIndexStatus();
});

// T02918 裁决：离开配置页「提醒不阻断」——照常离开，只在离开那一刻说清楚还有哪些页签没存。
onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', onBeforeUnload);
  if (hasUnsavedChanges()) {
    ElMessage.warning(`配置页还有 ${dirtyTabNames.value.length} 个页签的改动尚未保存（${dirtyTabSummary.value}）`);
  }
});

// 进入 AI 服务 tab 时，若当前 selectedPresetKey 为空/非法（如 aiPresets 晚于 loadAiConfig 加载、
// 或用户在问答页切换预设后才打开本页），自动重新选中有效预设，避免以空 key 保存而误入 LEGACY 槽。
// 仅在 selectedPresetKey 无效时重选，不覆盖用户已手动选中的预设，也不丢弃已填写的表单。
watch(activeTab, (tab) => {
  if (tab !== 'ai') return;
  const valid = selectedPresetKey.value && aiPresets.value.some(p => p.key === selectedPresetKey.value);
  if (valid) return;
  const activeKey = modelStore.selectedPresetKey;
  const fallback =
    (activeKey && activeKey !== AUTO_MODEL && aiPresets.value.some(p => p.key === activeKey)
      ? activeKey
      : aiPresets.value[0]?.key) ?? '';
  if (fallback && fallback !== selectedPresetKey.value) {
    void applyPreset(aiPresets.value.find(p => p.key === fallback)!);
  }
});

// ===== MCP 对外接口配置（仅管理员） =====
// 为什么独立于「工具配置」帮助：工具配置管理本应用作为 MCP 客户端去连外部服务器（mcpServers）；
// 这里管理的是本应用对外的 /mcp 端点（供外部 AI Agent 接入），userToken/adminToken 即权限，须管理员配置。
const mcpForm = ref({
  enabled: false,
  endpointPath: '/mcp',
  name: 'karpathy-wiki',
  version: '1.0.0',
  authenticated: false,
  // 输入框初始回显后端脱敏掩码（****末4位）；保存时原样回传，后端按「未修改」处理
  userToken: '',
  adminToken: '',
});
// T02918：MCP 接口配置的已保存快照（脱敏 token 原样作为基线）
const mcpFormSaved = ref<typeof mcpForm.value | null>(null);
const { dirtyFields: mcpFormDirtyFields, isDirty: mcpFormDirty } = useDirtyFields(
  () => mcpFormSaved.value,
  () => mcpForm.value,
  { enabled: 'MCP 开关', endpointPath: '端点路径', name: '服务名', version: '版本', authenticated: '鉴权开关', userToken: '用户 Token', adminToken: '管理员 Token' },
);
const mcpSaving = ref(false);
const mcpLoading = ref(false);

async function loadMcpConfig() {
  mcpLoading.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/config/mcp`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json();
    mcpForm.value = {
      enabled: d.enabled ?? false,
      endpointPath: d.endpointPath ?? '/mcp',
      name: d.name ?? 'karpathy-wiki',
      version: d.version ?? '1.0.0',
      authenticated: d.authenticated ?? false,
      userToken: d.userTokenMasked || '',
      adminToken: d.adminTokenMasked || '',
    };
    // T02918：载入即基线
    mcpFormSaved.value = cloneSnapshot(mcpForm.value);
  } catch (err) {
    ElMessage.error(apiErrorMessage('加载 MCP 接口配置失败', err));
  } finally {
    mcpLoading.value = false;
  }
}

async function saveMcpConfig() {
  mcpSaving.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/config/mcp`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: mcpForm.value.enabled,
        endpointPath: mcpForm.value.endpointPath,
        name: mcpForm.value.name,
        version: mcpForm.value.version,
        authenticated: mcpForm.value.authenticated,
        // 掩码(****)原样回传 → 后端视为未修改；清空 → 后端写入空串清除
        userToken: mcpForm.value.userToken,
        adminToken: mcpForm.value.adminToken,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json();
    const cfg = d.config;
    // 用后端返回的最新掩码回显，避免展示用户刚输入的明文 token
    mcpForm.value.userToken = cfg.userTokenMasked || '';
    mcpForm.value.adminToken = cfg.adminTokenMasked || '';
    // T02918：保存后基线前移（用后端最新掩码，而不是用户刚输入的明文）
    mcpFormSaved.value = cloneSnapshot(mcpForm.value);
    ElMessage.success('MCP 接口配置已保存（外部 Agent 立即按新配置连接）');
  } catch (err) {
    ElMessage.error(apiErrorMessage('保存 MCP 接口配置失败', err));
  } finally {
    mcpSaving.value = false;
  }
}

// 切入「MCP 接口」tab 时加载最新配置。
// T02918：仅在没有未保存改动时重载——否则切走再切回会把用户刚填的 Token/端点静默冲掉。
watch(activeTab, (tab) => {
  if (tab === 'mcp' && isAdmin.value && !mcpFormDirty.value) void loadMcpConfig();
});

// 切入「共享 AI」tab 时重载管理员全局「共享生图/视频」配置（管理员可能在其它设备改了 config.json）。
// T02918：共享生图/视频有未保存改动时不重载，理由同上。
watch(activeTab, (tab) => {
  if (tab === 'sharedAi' && isAdmin.value && !sharedImageDirty.value && !sharedVideoDirty.value) {
    void loadSharedMedia();
  }
});

// ===== 数据迁移（T00332）：配置整体导出 / 导入 =====
// 供更换服务器/环境迁移使用，仅管理员可见（全局危险操作）。
// 导出：GET /api/config/export（后端已对密钥脱敏），前端包装为 JSON 下载。
// 导入：POST /api/config/import { data, mode }，overwrite 模式弹二次确认（后端会先备份 config.json.bak）。
const exporting = ref(false);
const importing = ref(false);
const importMode = ref<'merge' | 'overwrite'>('merge');
const importFile = ref<File | null>(null);
const selectedFileName = ref('');
const importFileInput = ref<HTMLInputElement | null>(null);
const importResult = ref<{
  ok: boolean;
  mode: string;
  applied: number;
  skipped: number;
  failed: number;
  details: string[];
  // T02467：导入真的覆盖到「需重启」字段时后端逐字段比对回来（不是「导入=一定得重启」）
  requireRestart?: string[];
  restartHints?: Array<{ key?: string; label?: string; reason?: string }>;
} | null>(null);

// 导出配置：拉取脱敏 JSON 后触发浏览器下载
async function exportConfig() {
  exporting.value = true;
  try {
    const res = await authStore.authFetch(`${API_BASE}/config/export`);
    if (!res.ok) {
      const err = await res.json().catch(() => null);
      throw new Error(err?.error || `HTTP ${res.status}`);
    }
    const data = await res.json();
    // 文件名优先取后端 Content-Disposition 的权威名，否则用默认名兜底
    let filename = `karpathy-wiki-config-${Date.now()}.json`;
    const cd = res.headers.get('content-disposition') || '';
    const m = /filename="?([^"]+)"?/i.exec(cd);
    if (m) filename = m[1] || filename;
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    ElMessage.success('配置已导出（含完整配置项，密钥已脱敏，不含明文 Key）');
  } catch (err) {
    ElMessage.error(apiErrorMessage('导出配置失败', err));
  } finally {
    exporting.value = false;
  }
}

// 选择导入文件：校验扩展名 .json 与大小上限 50MB（与后端 bodyLimit 兜底一致）
function onImportFileSelected(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0] ?? null;
  // 每次选择后清空 input，允许重复选择同一文件
  input.value = '';
  if (!file) return;
  if (!file.name.toLowerCase().endsWith('.json')) {
    ElMessage.warning('请选择 .json 格式的「配置导出」文件');
    selectedFileName.value = '';
    importFile.value = null;
    importResult.value = null;
    return;
  }
  if (file.size > 50 * 1024 * 1024) {
    ElMessage.warning('文件超过 50MB 上限，无法导入');
    selectedFileName.value = '';
    importFile.value = null;
    importResult.value = null;
    return;
  }
  importFile.value = file;
  selectedFileName.value = file.name;
  importResult.value = null;
}

// 执行导入；覆盖模式需先二次确认
async function importConfig() {
  const file = importFile.value;
  if (!file) {
    ElMessage.warning('请先选择要导入的「配置导出」文件');
    return;
  }
  if (importMode.value === 'overwrite') {
    try {
      await ElMessageBox.confirm(
        '「覆盖」模式将整体替换当前全部配置项（后端会先自动备份旧配置到 config.json.bak，写入失败可回滚）。确定继续吗？',
        '覆盖导入确认',
        { confirmButtonText: '确定覆盖导入', cancelButtonText: '取消', type: 'warning' },
      );
    } catch {
      // 用户取消
      return;
    }
  }
  importing.value = true;
  importResult.value = null;
  try {
    const text = await file.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      ElMessage.error('文件不是合法的 JSON，请确认所选文件为「配置导出」生成的 .json 文件');
      return;
    }
    const res = await authStore.authFetch(`${API_BASE}/config/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: parsed, mode: importMode.value }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
    importResult.value = d;
    // 迁移会一次覆盖多项：把其中「需重启」的字段登记进页顶待重启清单，而不是只在 toast 里一闪
    registerRestartHints(d.restartHints ?? d.requireRestart);
    const restartPart = d.restartHints?.length || d.requireRestart?.length
      ? `；${restartLabel(d)} 需重启服务才完全生效`
      : '';
    if (d.failed > 0) {
      ElMessage.warning(`导入完成：应用 ${d.applied} 项，失败/忽略 ${d.failed} 项${restartPart}`);
    } else {
      ElMessage.success(`配置导入成功：应用 ${d.applied} 项${restartPart}`);
    }
  } catch (err) {
    ElMessage.error(apiErrorMessage('导入配置失败', err));
  } finally {
    importing.value = false;
  }
}
</script>

<template>
  <div class="config-page">
    <div class="glass-card config-card">
      <!-- 不对称装饰块：旋转青蓝渐变 -->
      <div class="card-deco"></div>

      <div class="config-head">
        <div class="head-text">
          <h2 class="head-title grad-text">配置中心</h2>
          <p class="head-tip">按「个人偏好 / AI 服务 / 系统」分组；每项旁边的标签说明它保存后什么时候生效</p>
          <!-- 生效方式图例：登记表取到才显示，取不到时不摆半成品说明 -->
          <p v-if="effectsReady" class="effect-legend" role="note" aria-label="配置生效方式图例">
            <span class="effect-legend-lead">字段旁的标签含义</span>
            <span v-for="group in effectLegend" :key="group.key" class="effect-legend-group">
              <span class="effect-legend-group-label">{{ group.label }}</span>
              <span
                v-for="b in group.badges"
                :key="b.label"
                class="effect-legend-item"
                :class="`effect-legend-item--${b.tone}`"
                :data-tip="b.tip"
              >{{ b.label }}</span>
            </span>
          </p>
        </div>
      </div>

      <!-- T02918：未保存汇总常驻页顶——不必滚到某个保存按钮才知道「刚才改了东西」 -->
      <div v-if="dirtyTabNames.length > 0" class="unsaved-bar" role="status" aria-live="polite">
        <span class="unsaved-icon" aria-hidden="true">!</span>
        <div class="unsaved-body">
          <div class="unsaved-title">{{ dirtyTabNames.length }} 个页签有未保存改动（{{ dirtyTabSummary }}）</div>
          <div class="unsaved-desc">改动只留在本页表单里，不会自动写入；请到对应页签点保存，或刷新前确认放弃。</div>
        </div>
      </div>

      <!-- T02467（PRD §10 C1）：页顶待重启汇总——改完就走的人不会被提醒，这里常驻 -->
      <div v-if="pendingRestart.length > 0" class="pending-restart-bar" role="status" aria-live="polite">
        <span class="pending-icon" aria-hidden="true">!</span>
        <div class="pending-body">
          <div class="pending-title">{{ pendingSummary }}</div>
          <ul class="pending-list">
            <li v-for="item in pendingRestart" :key="item.key">
              <button type="button" class="pending-item" :data-tip="item.reason || '点击看为什么要重启'" @click="showRestartGuide = true">{{ item.label }}</button>
            </li>
          </ul>
        </div>
        <div class="pending-actions">
          <button v-if="isAdmin" type="button" class="neon-btn-primary pending-btn" :disabled="restarting" @click="restartServiceNow">{{ restarting ? '重启中…' : '一键重启' }}</button>
          <button type="button" class="neon-btn pending-btn" @click="showRestartGuide = true">怎么重启</button>
          <button type="button" class="neon-btn pending-btn" @click="markRestarted">我已重启，清除</button>
        </div>
      </div>
      <div class="config-layout">
        <ConfigSideNav v-model="activeTab" :groups="navGroups" :dirty-tabs="dirtyTabNames" @locked="onLockedTab" />
        <div class="config-panels">
        <!-- SCHEMA 编辑器 -->
        <section
          v-if="visitedTabs.includes('schema') && canOpenTab('schema')"
          v-show="activeTab === 'schema'"
          class="config-panel"
          role="tabpanel"
          aria-label="SCHEMA 规范"
        >
          <div class="schema-section">
            <div class="action-bar">
              <span class="section-desc">页面规范文件，控制 AI 编译时的页面结构与约束</span>
              <ConfigEffectTag :badge="uiBadge('schema')" :reason="effectReason('schema')" compact />
              <div class="actions">
                <IconActionButton
                  v-if="!editingSchema"
                  name="编辑"
                  desc="进入 SCHEMA 规范编辑模式"
                  label="编辑"
                  :icon="EditPen"
                  size="small"
                  class="neon-btn"
                  @click="editingSchema = true"
                />
                <template v-else>
                  <IconActionButton
                    name="保存"
                    desc="保存 SCHEMA 规范文件"
                    label="保存"
                    :icon="Select"
                    size="small"
                    class="neon-btn-primary"
                    :loading="savingSchema"
                    @click="saveSchema"
                  />
                  <IconActionButton
                    name="取消"
                    desc="退出 SCHEMA 编辑模式并放弃修改"
                    label="取消"
                    :icon="Close"
                    size="small"
                    class="neon-btn"
                    @click="cancelEdit"
                  />
                </template>
              </div>
            </div>
      <StateBlock v-if="loadingSchema" state="loading" loading-text="正在读取结构规范…" />

            <el-input
              v-else-if="editingSchema"
              v-model="schemaBuffer"
              type="textarea"
              :rows="24"
              resize="none"
              class="schema-editor"
            />

            <pre v-else class="schema-view">{{ schemaContent }}</pre>

            <!-- §6.X 版本历史（Git log） -->
            <div class="history-section">
              <div class="history-head">
                <span class="section-desc">// 版本历史（Git）</span>
                <IconActionButton
                  name="刷新"
                  desc="刷新 SCHEMA 版本历史（Git 提交记录）"
                  :icon="Refresh"
                  size="small"
                  class="neon-btn"
                  text
                  :loading="loadingHistory"
                  @click="loadHistory"
                />
              </div>
      <div v-if="!gitEnabled" class="history-disabled">
                Vault 未启用 Git，无法查看版本历史。在 Vault 目录执行 <code>git init</code> 即可启用。
              </div>
      <StateBlock v-else-if="commits.length === 0" state="empty" compact empty-title="暂无提交记录"
                empty-desc="Vault 还没有 Git 提交，结构规范改动不会留历史。" />
      <div v-else class="commit-list">
                <div
                  v-for="c in commits"
                  :key="c.hash"
                  class="commit-item"
                  :class="{ selected: selectedFrom === c.hash }"
                  @click="selectedFrom = c.hash"
                >
                  <div class="commit-hash">{{ c.hash.slice(0, 8) }}</div>
      <div class="commit-info">
                    <div class="commit-message">{{ c.message }}</div>
      <div class="commit-meta">{{ c.author }} · {{ c.date }}</div>
                  </div>
                </div>
              </div>

              <!-- 版本对比 -->
              <div v-if="gitEnabled && commits.length > 0" class="diff-section">
                <div class="diff-bar">
                  <span class="section-desc">
                    对比：{{ selectedFrom ? selectedFrom.slice(0, 8) : '选择基线' }} → HEAD
                  </span>
                  <IconActionButton
                    name="对比"
                    desc="对比所选基线版本与当前 HEAD 的差异"
                    label="对比"
                    :icon="Files"
                    size="small"
                    class="neon-btn-primary"
                    :disabled="!selectedFrom"
                    :loading="loadingDiff"
                    @click="loadDiff"
                  />
                </div>
      <div v-if="showDiff && !loadingDiff" class="diff-result">
                  <StateBlock v-if="diffLines.length === 0" state="empty" compact empty-title="无差异"
                empty-desc="这次提交与上一版内容相同。" />
      <div v-else class="diff-lines">
                    <div
                      v-for="(line, idx) in diffLines"
                      :key="idx"
                      class="diff-line"
                      :class="line.type"
                    >
                      <span class="line-prefix">
                        {{ diffLinePrefix(line.type) }}
                      </span>
                      <span class="line-content">{{ line.content }}</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- 系统配置 -->
        <section
          v-if="visitedTabs.includes('config') && canOpenTab('config')"
          v-show="activeTab === 'config'"
          class="config-panel"
          role="tabpanel"
          aria-label="系统配置"
        >
          <div class="config-section">
            <!-- T04579：定根后失效的绝对路径（服务端只告警不改写）→ 顶部警示条 + 「重新选择」指引 -->
            <div v-if="pathWarnings.length > 0" class="key-warning path-warning" data-testid="path-warning">
              <div class="warning-icon">!</div>
              <div class="warning-text path-warning-text">
                <strong>配置里有 {{ pathWarnings.length }} 个路径在磁盘上不存在</strong>
                <p>可能由换盘、换机器或目录被移动导致。本页只做提示，不会自动改写配置值。</p>
                <ul class="path-warning-list">
                  <li v-for="warning in pathWarnings" :key="warning.field" class="path-warning-item">
                    <span class="path-warning-main">
                      <span class="path-warning-field">{{ pathFieldLabel(warning.field) }}</span>
                      <code class="path-warning-path">{{ warning.path }}</code>
                      <span class="path-warning-reason">{{ warning.reason }}</span>
                    </span>
                    <button type="button" class="neon-btn path-warning-action" @click="openPathGuide(warning)">重新选择</button>
                  </li>
                </ul>
              </div>
            </div>

            <!-- §12.3-7 热加载操作栏 -->
            <div class="reload-bar">
              <span class="section-desc">直接改 config.json 后点这里，运行时参数无需重启即可应用；标了「需重启服务」的字段仍要重启</span>
              <IconActionButton
                name="热加载配置"
                desc="热加载 config.json，无需重启服务即可应用运行时参数"
                label="热加载"
                :icon="RefreshRight"
                size="small"
                class="neon-btn-primary"
                :loading="reloading"
                @click="reloadConfig"
              />
            </div>

            <!-- 热加载结果反馈 -->
            <div v-if="reloadResult" class="reload-result">
              <div class="reload-applied">
                <strong>已应用：</strong>
                <span class="applied-tag">model: {{ reloadResult.applied.model }}</span>
                <span class="applied-tag">maxSteps: {{ reloadResult.applied.maxSteps }}</span>
                <span class="applied-tag">tokenBudget: {{ reloadResult.applied.tokenBudget }}</span>
                <span class="applied-tag">staleDays: {{ reloadResult.applied.staleDays }}</span>
              </div>
      <div v-if="reloadResult.requireRestart.length > 0" class="reload-warn">
                ! 以下字段变更需重启服务才能生效：{{ restartLabel(reloadResult) || reloadResult.requireRestart.join('、') }}
              </div>
            </div>
      <StateBlock v-if="loadingConfig" state="loading" loading-text="正在读取系统配置…" />
      <div v-else-if="config" class="config-grid">
              <!-- LLM 配置 -->
              <div class="config-block hover-glow">
                <h3 class="block-title"><span class="block-bracket">[</span> LLM 模型 <span class="block-bracket">]</span></h3>
                <div class="config-row">
                  <span class="config-label">服务商</span>
                  <span class="config-value">{{ PROVIDER_LABELS[config.llm.provider] || config.llm.provider }}
                  <ConfigEffectTag :badge="fileBadge('llm.provider')" :reason="effectReason('llm.provider')" compact /></span>
                </div>
      <div class="config-row">
                  <span class="config-label">模型</span>
                  <!-- 展示 AI 服务实际配置的模型名，与「AI 服务」页签保持一致；
                        userConfig 中的 BYOK 模型为权威值，config.llm.model 仅为加载空窗期兜底，
                        避免系统配置信息栏停留在 config.json 的陈旧模型版本。 -->
                  <span class="config-value">{{ aiForm.model || config.llm.model }}
                  <ConfigEffectTag :badge="fileBadge('llm.model')" :reason="effectReason('llm.model')" compact /></span>
                </div>
      <div class="config-row">
                  <span class="config-label">API 地址</span>
                  <span class="config-value">{{ config.llm.baseUrl }}
                  <ConfigEffectTag :badge="fileBadge('llm.baseUrl')" :reason="effectReason('llm.baseUrl')" compact /></span>
                </div>
      <div class="config-row">
                  <span class="config-label">私有配置 Key</span>
                  <span class="config-value">
                    <!-- T00355：私有配置 = 本用户浏览器本地 BYOK，口径与「AI 服务」页一致 -->
                    <span class="key-badge key-badge-private">私有</span>
                    <span :class="['key-status', privateLlmKeySet ? 'set' : 'unset']">
                      {{ privateLlmKeySet ? '已设置' : '未设置' }}
                    </span>
                    <ConfigEffectTag :badge="uiBadge('ai')" :reason="effectReason('ai')" compact />
                  </span>
                </div>
      <div class="config-row">
                  <span class="config-label">共享 AI 配置 Key</span>
                  <span class="config-value">
                    <!-- T00355：共享 AI 配置 = 服务端 config.json 提供的 Key（env/config.json），供未配 BYOK 时降级 -->
                    <span class="key-badge key-badge-shared">共享</span>
                    <span :class="['key-status', config.llm.apiKeySet ? 'set' : 'unset']">
                      {{ config.llm.apiKeySet ? '已设置' : '未设置' }}
                    </span>
                    <code class="env-name">{{ config.llm.apiKeyRef }}</code>
                    <ConfigEffectTag :badge="fileBadge('llm.apiKeyRef')" :reason="effectReason('llm.apiKeyRef')" compact />
                  </span>
                </div>
              </div>

              <!-- 运行参数 -->
              <div class="config-block hover-glow">
                <h3 class="block-title"><span class="block-bracket">[</span> 运行参数 <span class="block-bracket">]</span></h3>
                <div class="config-row">
                  <span class="config-label">引擎</span>
                  <span class="config-value">{{ config.adapter }}
                  <ConfigEffectTag :badge="fileBadge('adapter')" :reason="effectReason('adapter')" compact /></span>
                </div>
      <div class="config-row">
                  <span class="config-label">最大步数</span>
                  <span class="config-value">{{ config.budget.maxSteps }}
                  <ConfigEffectTag :badge="fileBadge('budget.maxSteps')" :reason="effectReason('budget.maxSteps')" compact /></span>
                </div>
      <div class="config-row">
                  <span class="config-label">Token 预算</span>
                  <span class="config-value">{{ config.budget.tokenBudget }}
                  <ConfigEffectTag :badge="fileBadge('budget.tokenBudget')" :reason="effectReason('budget.tokenBudget')" compact /></span>
                </div>
      <div class="config-row">
                  <span class="config-label">本地模式</span>
                  <span class="config-value">{{ config.localOnly ? '开启' : '关闭' }}
                  <ConfigEffectTag :badge="fileBadge('localOnly')" :reason="effectReason('localOnly')" compact /></span>
                </div>
              </div>

              <!-- 服务配置 -->
              <div class="config-block hover-glow">
                <h3 class="block-title"><span class="block-bracket">[</span> 服务 <span class="block-bracket">]</span></h3>
                <div class="config-row">
                  <span class="config-label">监听地址</span>
                  <span class="config-value">{{ config.server.host }}
                  <ConfigEffectTag :badge="fileBadge('server.host')" :reason="effectReason('server.host')" compact /></span>
                </div>
      <div class="config-row">
                  <span class="config-label">端口</span>
                  <span class="config-value">{{ config.server.port }}
                  <ConfigEffectTag :badge="fileBadge('server.port')" :reason="effectReason('server.port')" compact /></span>
                </div>
      <div class="config-row">
                  <span class="config-label">Vault 路径</span>
                  <span class="config-value">{{ config.vaultPath }}
                  <ConfigEffectTag :badge="fileBadge('vaultPath')" :reason="effectReason('vaultPath')" compact /></span>
                </div>
      <div class="config-row">
                  <span class="config-label">过期阈值</span>
                  <span class="config-value">{{ config.healthCheck.staleDays }} 天
                  <ConfigEffectTag :badge="fileBadge('healthCheck.staleDays')" :reason="effectReason('healthCheck.staleDays')" compact /></span>
                </div>
              </div>

              <!-- API Key 提示：仅当「私有配置」与「共享 AI 配置」都未设置时才告警，
                   任一生效即可编译，避免仅在共享未配置时误报 -->
              <div v-if="!config.llm.apiKeySet && !privateLlmKeySet" class="key-warning">
                <div class="warning-icon">!</div>
      <div class="warning-text">
                  <strong>LLM API Key 未设置</strong>
                  <p>请设置环境变量 <code>{{ config.llm.apiKeyRef }}</code> 后重启服务（共享 AI 配置），或在本页「AI 服务」页签填写本用户的「私有配置」Key，否则编译与问答将返回 401 错误。</p>
                </div>
              </div>
            </div>

            <!-- 高级配置编辑区：补全 budget/healthCheck/batch/logging 的前端编辑入口 -->
            <div class="advanced-config">
              <div class="section-header">
                <span class="section-desc">// 高级配置（在这里保存会同时写入 config.json 并同步运行时；每项旁的标签说明它什么时候生效）</span>
              </div>

              <!-- 运行参数编辑 -->
              <div class="config-block hover-glow">
                <h3 class="block-title"><span class="block-bracket">[</span> 运行参数 <span class="block-bracket">]</span></h3>
                <div class="form-row">
                  <label class="form-label" for="cfg-max-steps">最大步数</label>
                  <el-input
                    id="cfg-max-steps"
                    v-model.number="budgetForm.maxSteps"
                    type="number"
                    :min="1"
                    :max="100"
                    class="form-input"
                  />
                  <ConfigEffectTag :badge="uiBadge('budget.maxSteps')" :reason="effectReason('budget.maxSteps')" compact />
                </div>
                <div class="form-row">
                  <label class="form-label" for="cfg-token-budget">Token 预算</label>
                  <el-input
                    id="cfg-token-budget"
                    v-model.number="budgetForm.tokenBudget"
                    type="number"
                    :min="1000"
                    :step="1000"
                    class="form-input"
                  />
                  <ConfigEffectTag :badge="uiBadge('budget.tokenBudget')" :reason="effectReason('budget.tokenBudget')" compact />
                </div>
                <div class="ai-actions">
                  <IconActionButton
                    name="保存"
                    desc="保存 Token 预算配置"
                    label="保存"
                    :icon="Select"
                    class="neon-btn-primary"
                    :loading="savingBudget"
                    @click="saveBudget"
                  />
                </div>
              </div>

              <!-- 健康检查编辑 -->
              <div class="config-block hover-glow">
                <h3 class="block-title"><span class="block-bracket">[</span> 健康检查 <span class="block-bracket">]</span></h3>
                <div class="form-row">
                  <label class="form-label" for="cfg-stale-days">过期阈值（天）</label>
                  <el-input
                    id="cfg-stale-days"
                    v-model.number="healthCheckForm.staleDays"
                    type="number"
                    :min="1"
                    :max="365"
                    class="form-input"
                  />
                  <ConfigEffectTag :badge="uiBadge('healthCheck.staleDays')" :reason="effectReason('healthCheck.staleDays')" compact />
                </div>
                <div class="ai-actions">
                  <IconActionButton
                    name="保存"
                    desc="保存健康检查（过期阈值）配置"
                    label="保存"
                    :icon="Select"
                    class="neon-btn-primary"
                    :loading="savingHealthCheck"
                    @click="saveHealthCheck"
                  />
                </div>
              </div>

              <!-- 子智能体（多步 Agent）开关 -->
              <div class="config-block hover-glow">
                <h3 class="block-title"><span class="block-bracket">[</span> 子智能体（多步 Agent）<span class="block-bracket">]</span></h3>
                <div class="form-row form-row-inline">
                  <label class="form-label" for="cfg-sub-agents">启用 researcher 子智能体</label>
                  <el-switch
                    id="cfg-sub-agents"
                    v-model="subAgentsEnabled"
                    :loading="savingSubAgents"
                    active-text="开启"
                    inactive-text="关闭"
                    @change="saveSubAgents"
                  />
                  <ConfigEffectTag :badge="uiBadge('enableSubAgents')" :reason="effectReason('enableSubAgents')" compact />
                </div>
                <p class="block-hint">
                  开启后，主问答可委派 <code>spawn_researcher</code> 子智能体在隔离上下文独立检索/研读知识库，返回聚焦结论后由父智能体综合作答。
                  实时生效，无需重启；配置持久化至 config.json。
                </p>
              </div>

              <!-- 批量编译编辑 -->
              <div class="config-block hover-glow">
                <h3 class="block-title"><span class="block-bracket">[</span> 批量编译 <span class="block-bracket">]</span></h3>
                <div class="form-row">
                  <label class="form-label" for="cfg-allowed-exts">允许的扩展名</label>
                  <el-input
                    id="cfg-allowed-exts"
                    v-model="batchForm.allowedExtensionsText"
                    placeholder="md, txt, pdf, html, json"
                    class="form-input"
                  />
                  <ConfigEffectTag :badge="uiBadge('batch.allowedExtensions')" :reason="effectReason('batch.allowedExtensions')" compact />
                </div>
                <div class="form-row">
                  <label class="form-label" for="cfg-max-batch">最大批量数</label>
                  <el-input
                    id="cfg-max-batch"
                    v-model.number="batchForm.maxBatchSize"
                    type="number"
                    :min="1"
                    :max="1000"
                    class="form-input"
                  />
                  <ConfigEffectTag :badge="uiBadge('batch.maxBatchSize')" :reason="effectReason('batch.maxBatchSize')" compact />
                </div>
                <div class="form-row">
                  <label class="form-label" for="cfg-max-file-size">单文件上限（MB）</label>
                  <el-input
                    id="cfg-max-file-size"
                    v-model.number="batchForm.maxFileSizeMb"
                    type="number"
                    :min="1"
                    :max="1024"
                    class="form-input"
                  />
                  <ConfigEffectTag :badge="uiBadge('multipart.fileSize')" :reason="effectReason('multipart.fileSize')" compact />
                </div>
                <div class="ai-actions">
                  <IconActionButton
                    name="保存"
                    desc="保存批量编译配置（扩展名 / 批量上限 / 单文件上限）"
                    label="保存"
                    :icon="Select"
                    class="neon-btn-primary"
                    :loading="savingBatch"
                    @click="saveBatch"
                  />
                </div>
              </div>

              <!-- 日志配置编辑 -->
              <div class="config-block hover-glow">
                <h3 class="block-title"><span class="block-bracket">[</span> 日志 <span class="block-bracket">]</span></h3>
                <div class="form-row">
                  <label class="form-label" for="cfg-log-level">日志级别</label>
                  <el-select
                    id="cfg-log-level"
                    v-model="loggingForm.level"
                    class="form-input"
                  >
                    <el-option
                      v-for="lvl in LOG_LEVEL_OPTIONS"
                      :key="lvl"
                      :label="lvl"
                      :value="lvl"
                    />
                  </el-select>
                  <ConfigEffectTag :badge="uiBadge('logging.level')" :reason="effectReason('logging.level')" compact />
                </div>
                <div class="form-row">
                  <label class="form-label" for="cfg-req-log">记录请求日志</label>
                  <el-switch
                    id="cfg-req-log"
                    v-model="loggingForm.enableRequestLog"
                  />
                  <ConfigEffectTag :badge="uiBadge('logging.enableRequestLog')" :reason="effectReason('logging.enableRequestLog')" compact />
                </div>
                <div class="ai-actions">
                  <IconActionButton
                    name="保存"
                    desc="保存日志配置（级别 / 请求日志开关）"
                    label="保存"
                    :icon="Select"
                    class="neon-btn-primary"
                    :loading="savingLogging"
                    @click="saveLogging"
                  />
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- 数据迁移（仅管理员）：配置整体导出 / 导入，便于更换服务器/环境迁移。全局危险操作，仅 admin。 -->
        <section
          v-if="visitedTabs.includes('migrate') && canOpenTab('migrate')"
          v-show="activeTab === 'migrate'"
          class="config-panel"
          role="tabpanel"
          aria-label="数据迁移"
        >
          <div class="config-section">
            <div class="section-header">
              <span class="section-desc">// 导出 / 导入全部配置（含完整配置项）。导出的文件已对 API Key 等密钥脱敏，不含明文密钥；导入沿用当前已配置的真实密钥。导入若覆盖到需重启的字段，会逐字段列进页顶「待重启清单」。</span>
            </div>

            <!-- 导出功能区 -->
            <div class="config-block hover-glow">
              <h3 class="block-title"><span class="block-bracket">[</span> 导出 <span class="block-bracket">]</span></h3>
              <div class="form-row">
                <label class="form-label" for="migrate-export">导出当前全部配置</label>
                <IconActionButton
                  id="migrate-export"
                  name="导出配置"
                  desc="将当前全部配置导出为 .json 文件（密钥已脱敏）"
                  label="导出"
                  :icon="Download"
                  size="small"
                  class="neon-btn"
                  :loading="exporting"
                  @click="exportConfig"
                />
              </div>
              <p class="block-hint">生成 .json 文件，可保存用于更换服务器 / 环境时迁移。文件包含全部配置项，密钥字段以 **** 掩码呈现，不含明文 Key。</p>
            </div>

            <!-- 导入功能区 -->
            <div class="config-block hover-glow">
              <h3 class="block-title"><span class="block-bracket">[</span> 导入 <span class="block-bracket">]</span></h3>
              <div class="form-row">
                <label class="form-label" for="migrate-file">选择导出文件（.json，≤50MB）</label>
                <div class="migrate-file-row">
                  <input
                    id="migrate-file"
                    ref="importFileInput"
                    type="file"
                    accept=".json,application/json"
                    class="migrate-file-input"
                    @change="onImportFileSelected"
                  />
                  <label
                    for="migrate-file"
                    class="migrate-file-trigger btn-like icon-action-btn"
                    aria-label="选择文件"
                    data-tip="选择文件 - 选择要导入的「配置导出」.json 文件（≤50MB）"
                  >
                    <el-icon :size="14"><FolderOpened /></el-icon>
                    <span class="migrate-file-trigger-text">选择文件</span>
                  </label>
                  <span class="migrate-file-name">{{ selectedFileName || '未选择文件' }}</span>
                </div>
              </div>
              <div class="form-row form-row-inline">
                <label class="form-label" for="migrate-mode">导入模式</label>
                <el-radio-group id="migrate-mode" v-model="importMode">
                  <el-radio value="merge">合并（仅补齐缺失项，已有配置保持不变）</el-radio>
                  <el-radio value="overwrite">覆盖（整体替换现有配置，含二次确认）</el-radio>
                </el-radio-group>
              </div>
              <div class="form-row">
                <IconActionButton
                  name="开始导入"
                  desc="按所选模式导入所选文件中的配置"
                  label="导入"
                  :icon="Upload"
                  size="small"
                  class="neon-btn-primary"
                  :disabled="!importFile"
                  :loading="importing"
                  @click="importConfig"
                />
              </div>
              <p class="block-hint">「覆盖」模式会先备份旧配置到 config.json.bak 再写入，写入失败可回滚；「合并」模式只新增当前缺失的配置项。</p>
            </div>

            <!-- 导入结果摘要 -->
            <div v-if="importResult" class="migrate-result" :class="{ ok: importResult.ok, warn: importResult.failed > 0 }">
              <div class="result-title">
                导入完成：应用 {{ importResult.applied }} 项，跳过 {{ importResult.skipped }} 项，失败/忽略 {{ importResult.failed }} 项
              </div>
              <div v-if="importResult.details.length > 0" class="result-details">
                <div v-for="(item, idx) in importResult.details" :key="idx" class="result-detail-item">{{ item }}</div>
              </div>
            </div>
          </div>
        </section>

        <!-- MCP 对外接口（仅管理员）：对外的 /mcp 端点，供外部 AI Agent 接入。
             与「工具配置」区别：工具配置是本应用作为 MCP 客户端连外部服务器；这里是暴露本库给外部 Agent。 -->
        <section
          v-if="visitedTabs.includes('mcp') && canOpenTab('mcp')"
          v-show="activeTab === 'mcp'"
          class="config-panel"
          role="tabpanel"
          aria-label="MCP 接口"
        >
          <div class="config-section">
            <div class="advanced-config">
              <div class="section-header">
                <span class="section-desc">// MCP 对外接口（userToken 读 / adminToken 写，供外部 Agent 接入）</span>
                <ConfigEffectTag :badge="uiBadge('mcp')" :reason="effectReason('mcp')" compact />
                <span class="effect-scope-note">开关 / Token 即时生效；端点路径需重启</span>
                <el-button size="small" class="neon-btn-primary" :loading="mcpSaving" data-tip="保存 MCP 对外接口配置（保存后外部 Agent 立即生效）" @click="saveMcpConfig">
                  保存
                </el-button>
              </div>
              <StateBlock v-if="mcpLoading" state="loading" loading-text="正在读取 MCP 接口配置…" />
              <template v-else>
                <div class="config-block hover-glow">
                  <h3 class="block-title"><span class="block-bracket">[</span> 开关 <span class="block-bracket">]</span></h3>
                  <div class="form-row form-row-inline">
                    <label class="form-label" for="mcp-enabled">启用 /mcp 端点</label>
                    <el-switch id="mcp-enabled" v-model="mcpForm.enabled" active-text="启用" inactive-text="关闭" />
                  </div>
                  <div class="form-row form-row-inline">
                    <label class="form-label" for="mcp-auth">强制鉴权</label>
                    <el-switch id="mcp-auth" v-model="mcpForm.authenticated" active-text="开启（需 Bearer Token）" inactive-text="关闭（未配 token 时内网开放）" />
                  </div>
                  <p class="block-hint">开启强制鉴权且未配置任何 token 时，端点将拒绝无凭据请求（返回 401）；关闭时若未配置 token 则对内网开放全部工具。</p>
                </div>

                <div class="config-block hover-glow">
                  <h3 class="block-title"><span class="block-bracket">[</span> 端点信息 <span class="block-bracket">]</span></h3>
                  <div class="form-row">
                    <label class="form-label" for="mcp-name">名称</label>
                    <el-input id="mcp-name" v-model="mcpForm.name" class="form-input" placeholder="karpathy-wiki" />
                  </div>
                  <div class="form-row">
                    <label class="form-label" for="mcp-version">版本</label>
                    <el-input id="mcp-version" v-model="mcpForm.version" class="form-input" placeholder="1.0.0" />
                  </div>
                  <div class="form-row">
                    <label class="form-label" for="mcp-path">端点路径</label>
                    <el-input id="mcp-path" v-model="mcpForm.endpointPath" class="form-input" placeholder="/mcp" />
                  </div>
                  <p class="block-hint">端点路径修改需<b>重启服务</b>生效。外部 Agent 连接地址：<code>http://&lt;host&gt;:{后端端口}{{ mcpForm.endpointPath }}</code>。</p>
                </div>

                <div class="config-block hover-glow">
                  <h3 class="block-title"><span class="block-bracket">[</span> Token <span class="block-bracket">]</span></h3>
                  <div class="form-row">
                    <label class="form-label" for="mcp-user-token">读 Token（userToken）</label>
                    <el-input id="mcp-user-token" v-model="mcpForm.userToken" type="password" show-password class="form-input" placeholder="输入新值以覆盖；留空则清除" />
                  </div>
                  <p class="block-hint">查询/检索类工具（列页/读页/全文检索/问答等）需携带此 token：<code>Authorization: Bearer &lt;token&gt;</code>。</p>
                  <div class="form-row">
                    <label class="form-label" for="mcp-admin-token">写 Token（adminToken）</label>
                    <el-input id="mcp-admin-token" v-model="mcpForm.adminToken" type="password" show-password class="form-input" placeholder="输入新值以覆盖；留空则清除" />
                  </div>
                  <p class="block-hint">写/维护类工具（写页/建页/删页/编译/打标签等）需 adminToken；未设置时写工具回退 userToken。Token 即权限，请务必保密。</p>
                </div>
              </template>
            </div>
          </div>
        </section>

        <!-- AI 服务配置：按用户维度隔离，仅当前账户可见 -->
        <section
          v-if="visitedTabs.includes('ai') && canOpenTab('ai')"
          v-show="activeTab === 'ai'"
          class="config-panel"
          role="tabpanel"
          aria-label="AI 服务"
        >
          <!-- T00320 迁移说明：原「共享模型配置」（shared-ai-section）已整体迁至独立「共享 AI」Tab，
               本「AI 服务」页签现为纯用户 BYOK（个人 LLM 配置），与共享配置解耦互不混用。 -->
          <div class="ai-section">
            <div class="section-header">
              <span class="section-desc">// AI 服务（LLM）</span>
              <ConfigEffectTag :badge="uiBadge('ai')" :reason="effectReason('ai')" compact />
              <span class="user-badge">当前账户：{{ authStore.user?.username || '游客' }}</span>
            </div>
            <div class="tts-note">
              以下配置仅对当前登录账户生效，按用户独立存储在本地并相互隔离；你的 API Key 仅存于本浏览器，
              每次问答使用你自己的密钥，避免与他人共用额度、互相限流。切换账户后此处显示各自独立的设置，互不可见。
            </div>
            <!-- 预设快捷选择 -->
            <div class="preset-bar">
              <span class="section-desc">// LLM 预设</span>
              <div class="preset-tags" data-testid="ai-preset-tags">
                <span
                  v-for="preset in aiPresets"
                  :key="preset.key"
                  class="preset-tag"
                  :class="{ active: selectedPresetKey === preset.key }"
                  :title="preset.description || preset.model"
                  @click="applyPreset(preset)"
                >
                  {{ preset.label }}
                </span>
              </div>
            </div>
      <StateBlock v-if="loadingAi" state="loading" loading-text="正在读取 AI 服务配置…" />
      <div v-else class="ai-form">
              <!-- 配置表单 -->
              <div class="config-block hover-glow">
                <h3 class="block-title"><span class="block-bracket">[</span> 模型配置 <span class="block-bracket">]</span></h3>
                <div class="form-row">
                  <label class="form-label" for="ai-base-url">API Base URL</label>
                  <el-input
                    id="ai-base-url"
                    v-model="aiForm.baseUrl"
                    placeholder="https://api.openai.com/v1"
                    class="form-input"
                  />
                </div>
      <div class="form-row">
                  <label class="form-label" for="ai-api-key">API Key</label>
                  <el-input
                    id="ai-api-key"
                    v-model="aiForm.apiKey"
                    type="password"
                    show-password
                    placeholder="输入 API Key（****表示已设置）"
                    class="form-input"
                  />
                </div>
      <div class="form-row">
                  <label class="form-label"></label>
                  <!-- T01833：草稿脱敏开关 —— 勾选后 API Key 才会随本地草稿落盘明文（按预设独立记忆） -->
                  <el-checkbox v-model="rememberAiKey" class="form-checkbox">
                    在本地草稿中记住 API Key（未勾选时不落盘明文）
                  </el-checkbox>
                </div>
      <div class="form-row">
                  <label class="form-label" for="ai-model">模型</label>
                  <div class="model-input-row">
                    <el-input
                      id="ai-model"
                      v-model="aiForm.model"
                      :placeholder="aiModelPlaceholder"
                      class="form-input"
                    />
                    <el-button
                      class="neon-btn model-fetch-btn"
                      data-tip="从 API Base URL 拉取服务商可用模型列表"
                      :loading="modelStore.modelsLoading"
                      @click="fetchModelList"
                    >
                      <el-icon class="btn-icon"><List /></el-icon>
                    </el-button>
                  </div>
                  <el-select
                    v-if="modelStore.availableModels.length"
                    :model-value="aiForm.model"
                    class="model-select"
                    placeholder="从服务商可用模型中选取"
                    filterable
                    @update:model-value="(v: string) => (aiForm.model = v)"
                  >
                    <el-option
                      v-for="m in modelStore.availableModels"
                      :key="m.id"
                      :label="m.id"
                      :value="m.id"
                    />
                  </el-select>
                  <p v-if="modelStore.modelsError" class="model-error">{{ modelStore.modelsError }}</p>
                </div>
                <!-- FR-20 语义搜索：embedding 模型（可选）。留空时语义检索自动关闭；
                     baseUrl/apiKey 复用上方 LLM 配置（OpenAI 兼容服务同域名提供 /embeddings） -->
                <div class="form-row">
                  <label class="form-label" for="ai-embedding-model">Embedding 模型</label>
                  <el-input
                    id="ai-embedding-model"
                    v-model="aiForm.embeddingModel"
                    placeholder="选填，如 text-embedding-3-small；留空则仅关键词检索"
                    class="form-input"
                  />
                </div>
              </div>

              <!-- FR-20 索引重建（语义搜索）：T04073 展示「向量覆盖 N/M 页」与待补来源，重建走 BYOK embedding -->
              <div class="form-row">
                <label class="form-label">语义索引</label>
                <div class="model-input-row">
                  <div class="index-status-col">
                    <span class="index-status" data-testid="search-index-status">
                      向量覆盖 {{ indexStatus.coveredPages }}/{{ indexStatus.totalPages }} 页（{{ indexStatus.totalChunks }} 块）
                    </span>
                    <span v-if="indexStatusDetail" class="form-hint" data-testid="search-index-detail">{{ indexStatusDetail }}</span>
                    <!-- T04535：非管理员看到置灰按钮时要有可操作的说明，而不是点了才知道 403 -->
                    <span v-if="!canRebuildIndex" class="form-hint" data-testid="rebuild-index-admin-hint">仅管理员可重建语义索引，请联系管理员</span>
                  </div>
                  <el-button
                    class="neon-btn"
                    data-testid="rebuild-index-btn"
                    :disabled="!canRebuildIndex"
                    :data-tip="canRebuildIndex ? '重建知识库语义索引（含向量计算，耗时取决于页面数）' : '仅管理员可重建语义索引'"
                    :loading="rebuildingIndex"
                    @click="handleRebuildIndex"
                  >重建索引</el-button>
                </div>
              </div>

              <!-- 操作按钮 -->
              <div class="ai-actions">
                <el-button class="neon-btn" data-tip="用当前配置向 LLM 服务商发起连通性测试" :loading="testingAi" @click="testConnection">
                  <el-icon class="btn-icon"><Connection /></el-icon><span class="btn-label">测试连接</span>
                </el-button>
                <el-button class="neon-btn-primary" data-tip="保存当前账户的 LLM 配置（Base URL / Key / 模型）" :loading="savingAi" @click="saveAiConfig">
                  <el-icon class="btn-icon"><Check /></el-icon><span class="btn-label">保存</span>
                </el-button>
                <el-button
                  class="neon-btn"
                  data-tip="将当前账户 LLM 配置恢复为默认值"
                  :loading="resettingAi"
                  @click="resetAiConfig"
                  style="margin-left: auto;"
                >
                  <el-icon class="btn-icon"><Refresh /></el-icon><span class="btn-label">恢复默认</span>
                </el-button>
              </div>

              <!-- 测试结果 -->
              <div v-if="aiTestResult" class="test-result" :class="{ ok: aiTestResult.ok, fail: !aiTestResult.ok }">
                <el-icon class="result-icon"><component :is="aiTestResult.ok ? Check : Close" /></el-icon>
                <span class="result-text">{{ testResultText }}</span>
              </div>

              <!-- 当前状态摘要 -->
              <div v-if="aiConfig" class="ai-status">
                <div class="status-row">
                  <span class="status-label">当前状态</span>
                  <span class="status-value">
                    <span :class="['key-status', aiConfig.apiKeySet ? 'set' : 'unset']">
                      {{ aiConfig.apiKeySet ? 'Key 已设置' : 'Key 未设置' }}
                    </span>
                    <span v-if="aiConfig.apiKeyMasked" class="masked-key">{{ aiConfig.apiKeyMasked }}</span>
                  </span>
                </div>
      <div v-if="!aiConfig.apiKeySet" class="key-hint">
                  <span class="hint-icon">?</span>
                  <span>请在本页面填写你的 API Key（仅保存在本浏览器，不会上传服务器）</span>
                </div>
              </div>
            </div>

            <!-- §5.2 联网搜索配置：与 LLM 配置独立，支持 tavily/bing 两个 provider -->
            <div class="web-search-section">
              <div class="section-header">
                <span class="section-desc">// 联网搜索</span>
                <span v-if="webSearchStatus" :class="['key-status', webSearchStatus.apiKeySet ? 'set' : 'unset']">
                  {{ webSearchStatus.apiKeySet ? '已启用' : '未配置 Key' }}
                </span>
              </div>
      <StateBlock v-if="loadingWebSearch" state="loading" loading-text="正在读取联网搜索配置…" />
      <div v-else class="ai-form">
                <div class="config-block hover-glow">
                  <h3 class="block-title"><span class="block-bracket">[</span> 搜索引擎 <span class="block-bracket">]</span></h3>
                  <div class="form-row">
                    <label class="form-label" for="ws-provider">Provider</label>
                    <div class="preset-tags" id="ws-provider">
                      <span
                        v-for="p in WEB_SEARCH_PROVIDERS"
                        :key="p.value"
                        class="preset-tag"
                        :class="{ active: webSearchForm.provider === p.value }"
                        @click="webSearchForm.provider = p.value"
                      >{{ p.label }}</span>
                    </div>
                  </div>
      <div class="form-row">
                    <label class="form-label" for="ws-api-key">API Key</label>
                    <el-input
                      id="ws-api-key"
                      v-model="webSearchForm.apiKey"
                      type="password"
                      show-password
                      placeholder="输入联网搜索 API Key"
                      class="form-input"
                    />
                  </div>
      <div class="form-row">
                    <label class="form-label"></label>
                    <!-- T01833：草稿脱敏开关 —— 勾选后 API Key 才会随本地草稿落盘明文 -->
                    <el-checkbox v-model="rememberSearchKey" class="form-checkbox">
                      在本地草稿中记住 API Key（未勾选时不落盘明文）
                    </el-checkbox>
                  </div>
      <div class="form-row">
                    <label class="form-label" for="ws-max-results">最大结果数</label>
                    <el-input
                      id="ws-max-results"
                      v-model.number="webSearchForm.maxResults"
                      type="number"
                      :min="1"
                      :max="20"
                      class="form-input"
                    />
                  </div>
                </div>
      <div class="ai-actions">
                  <IconActionButton
                    name="测试连接"
                    desc="向搜索引擎服务发起连通性测试"
                    label="测试连接"
                    :icon="Connection"
                    class="neon-btn"
                    :loading="testingWebSearch"
                    @click="testWebSearchConnection"
                  />
                  <IconActionButton
                    name="保存配置"
                    desc="保存联网搜索配置（Base URL / Key / 模型）"
                    label="保存"
                    :icon="Select"
                    class="neon-btn-primary"
                    :loading="savingWebSearch"
                    @click="saveWebSearchConfig"
                  />
                </div>
                <!-- 搜索引擎连接测试结果 -->
                <div v-if="webSearchTestResult" class="test-result" :class="{ ok: webSearchTestResult.ok, fail: !webSearchTestResult.ok }">
                  <el-icon class="result-icon"><component :is="webSearchTestResult.ok ? Check : Close" /></el-icon>
                  <span class="result-text">{{ webSearchTestText }}</span>
                </div>
      <div v-if="webSearchStatus && !webSearchStatus.apiKeySet" class="key-hint">
                  <span class="hint-icon">?</span>
                  <span>未配置 API Key 时，知识库问答点击"联网搜索"将仅使用本地知识库。请在上方填写你的搜索引擎 Key（仅存本浏览器）</span>
                </div>
              </div>
            </div>

            <!-- 图像生成（生图）连接测试：媒体配置为服务端统一配置，非 BYOK，仅做连通性自检 -->
            <div class="web-search-section">
              <div class="section-header">
                <span class="section-desc">// 生图 / 视频 服务（BYOK · 按用户隔离）</span>
                <span class="user-badge">当前账户：{{ authStore.user?.username || '游客' }}</span>
              </div>
              <div class="config-block hover-glow">
                <h3 class="block-title"><span class="block-bracket">[</span> 生图服务 <span class="block-bracket">]</span></h3>
                <p class="key-hint">
                  <span class="hint-icon">i</span>
                  <span>在此配置你自己专用的生图服务（API 地址 / Key / 模型 / 分辨率 / 比例）。密钥按账户隔离仅存本机，生成时优先使用你的配置，避免共享额度排队。</span>
                </p>
                <div class="form-row">
                  <span class="form-label">模型厂商</span>
                  <el-select v-model="imageVendorSel" placeholder="选择厂商自动填充地址与模型" size="small" class="flex-1" @change="onImageVendorChange">
                    <el-option v-for="v in MEDIA_VENDORS" :key="v.id" :label="v.label" :value="v.id" />
                  </el-select>
                </div>
                <div class="form-row">
                  <span class="form-label">场景预设</span>
                  <el-select v-model="imagePresetSel" placeholder="一键套用生图场景预设" size="small" class="flex-1" @change="onImagePresetChange">
                    <el-option v-for="p in mediaPresets.imagePresets" :key="p.key" :label="p.label" :value="p.key" />
                  </el-select>
                </div>
                <div class="form-row">
                  <span class="form-label">API 地址</span>
                  <el-input v-model="mediaForm.image.baseUrl" size="small" placeholder="https://apihub.agnes-ai.com/v1" class="flex-1" />
                </div>
                <div class="form-row">
                  <span class="form-label">API Key</span>
                  <el-input v-model="mediaForm.image.apiKey" type="password" show-password size="small" placeholder="你的生图 API Key（仅存本地）" class="flex-1" />
                  <a v-if="imageVendor?.apiKeyUrl" class="media-external-link" :href="imageVendor.apiKeyUrl" target="_blank" rel="noopener">获取 API Key</a>
                </div>
                <p v-if="imageVendor?.authNote" class="key-hint">
                  <span class="hint-icon">i</span>
                  <span>{{ imageVendor.authNote }}</span>
                </p>
                <div class="form-row">
                  <span class="form-label">模型</span>
                  <el-input v-model="mediaForm.image.model" size="small" placeholder="如 agnes-image-2.1-flash" class="flex-1" />
                </div>
                <el-select
                  v-if="mediaImageModels.length"
                  :model-value="mediaForm.image.model"
                  class="model-select"
                  placeholder="从服务商可用模型中选取"
                  filterable
                  size="small"
                  @update:model-value="(v: string) => (mediaForm.image.model = v)"
                >
                  <el-option v-for="m in mediaImageModels" :key="m.id" :label="m.id" :value="m.id" />
                </el-select>
                <div class="form-row">
                  <span class="form-label">分辨率</span>
                  <el-input v-model="mediaForm.image.size" size="small" placeholder="如 1024x768" class="flex-1" />
                  <span class="form-label form-label--sep">比例</span>
                  <el-input v-model="mediaForm.image.ratio" size="small" placeholder="如 16:9" class="flex-1" />
                </div>
                <div class="form-row">
                  <span class="form-label">负面词</span>
                  <el-input v-model="mediaForm.image.negativePrompt" size="small" placeholder="避免出现的内容（可选）" class="flex-1" />
                </div>
                <!-- 预留扩展参数：预设一键套用后这些值会落到表单里，这里暴露为可手调控件（不填则不发送） -->
                <div class="form-row">
                  <span class="form-label">步数</span>
                  <el-input-number v-model="mediaForm.image.steps" :min="1" :max="150" size="small" style="flex:1" />
                  <span class="form-label form-label--sep">CFG</span>
                  <el-input-number v-model="mediaForm.image.cfgScale" :min="1" :max="30" :step="0.5" size="small" style="flex:1" />
                  <span class="form-label form-label--sep">采样器</span>
                  <el-input v-model="mediaForm.image.sampler" size="small" placeholder="如 DPM++ 2M Karras（可选）" class="flex-1" />
                </div>
                <div class="form-row">
                  <span class="form-label">随机种子</span>
                  <el-input-number v-model="mediaForm.image.seed" :min="-1" :max="999999999" size="small" style="flex:1" />
                  <span class="form-hint">-1 / 留空 = 每次随机</span>
                </div>
                <div class="ai-actions">
                  <el-button class="neon-btn" data-tip="用当前配置校验你的生图 API 是否可用、网络是否通畅" :loading="testingImageGen" @click="testImageGenConnection">
                    <el-icon class="btn-icon"><Connection /></el-icon><span class="btn-label">测试</span>
                  </el-button>
                  <el-button class="neon-btn" data-tip="从生图 API 地址拉取可用模型列表" :loading="loadingMediaImageModels" @click="fetchImageModels">
                    <el-icon class="btn-icon"><List /></el-icon><span class="btn-label">拉取模型</span>
                  </el-button>
                  <el-button class="neon-btn" data-tip="打开所选厂商的官方在线文档/配置指南" :disabled="!imageVendorSel" @click="openDocs(imageVendorSel)">
                    <el-icon class="btn-icon"><Document /></el-icon><span class="btn-label">文档</span>
                  </el-button>
                </div>
                <div v-if="imageGenTestResult" class="test-result" :class="{ ok: imageGenTestResult.ok, fail: !imageGenTestResult.ok }">
                  <el-icon class="result-icon"><component :is="imageGenTestResult.ok ? Check : Close" /></el-icon>
                  <span class="result-text">{{ imageGenTestText }}</span>
                </div>
              </div>

              <div class="config-block hover-glow" style="margin-top: 12px;">
                <h3 class="block-title"><span class="block-bracket">[</span> 视频服务 <span class="block-bracket">]</span></h3>
                <p class="key-hint">
                  <span class="hint-icon">i</span>
                  <span>在此配置你自己专用的视频生成服务（API 地址 / Key / 模型 / 尺寸 / 时长）。配置按账户隔离仅存本机，生成视频时优先使用。</span>
                </p>
                <div class="form-row">
                  <span class="form-label">模型厂商</span>
                  <el-select v-model="videoVendorSel" placeholder="选择厂商自动填充地址与模型" size="small" class="flex-1" @change="onVideoVendorChange">
                    <el-option v-for="v in MEDIA_VENDORS" :key="v.id" :label="v.label" :value="v.id" />
                  </el-select>
                </div>
                <div class="form-row">
                  <span class="form-label">场景预设</span>
                  <el-select v-model="videoPresetSel" placeholder="一键套用视频场景预设" size="small" class="flex-1" @change="onVideoPresetChange">
                    <el-option v-for="p in mediaPresets.videoPresets" :key="p.key" :label="p.label" :value="p.key" />
                  </el-select>
                </div>
                <div class="form-row">
                  <span class="form-label">API 地址</span>
                  <el-input v-model="mediaForm.video.baseUrl" size="small" placeholder="https://apihub.agnes-ai.com/v1" class="flex-1" />
                </div>
                <div class="form-row">
                  <span class="form-label">API Key</span>
                  <el-input v-model="mediaForm.video.apiKey" type="password" show-password size="small" placeholder="你的视频 API Key（仅存本地）" class="flex-1" />
                  <a v-if="videoVendor?.apiKeyUrl" class="media-external-link" :href="videoVendor.apiKeyUrl" target="_blank" rel="noopener">获取 API Key</a>
                </div>
                <p v-if="videoVendor?.authNote" class="key-hint">
                  <span class="hint-icon">i</span>
                  <span>{{ videoVendor.authNote }}</span>
                </p>
                <div class="form-row">
                  <span class="form-label">模型</span>
                  <el-input v-model="mediaForm.video.videoModel" size="small" placeholder="如 agnes-video-2.5-flash" class="flex-1" />
                </div>
                <el-select
                  v-if="mediaVideoModels.length"
                  :model-value="mediaForm.video.videoModel"
                  class="model-select"
                  placeholder="从服务商可用模型中选取"
                  filterable
                  size="small"
                  @update:model-value="(v: string) => (mediaForm.video.videoModel = v)"
                >
                  <el-option v-for="m in mediaVideoModels" :key="m.id" :label="m.id" :value="m.id" />
                </el-select>
                <div class="form-row">
                  <span class="form-label">尺寸</span>
                  <el-input v-model="mediaForm.video.size" size="small" placeholder="如 1280x720" class="flex-1" />
                  <span class="form-label form-label--sep">时长(s)</span>
                  <el-input-number v-model="mediaForm.video.seconds" :min="1" :max="60" size="small" style="flex: 1" />
                </div>
                <div class="form-row">
                  <span class="form-label">负面词</span>
                  <el-input v-model="mediaForm.video.negativePrompt" size="small" placeholder="避免出现的内容（可选）" class="flex-1" />
                </div>
                <!-- 预留扩展参数：帧率/运动强度/种子，可手调（不填则不发送） -->
                <div class="form-row">
                  <span class="form-label">帧率</span>
                  <el-input-number v-model="mediaForm.video.fps" :min="1" :max="60" size="small" style="flex:1" />
                  <span class="form-label form-label--sep">运动</span>
                  <el-input-number v-model="mediaForm.video.motion" :min="0" :max="10" size="small" style="flex:1" />
                  <span class="form-label form-label--sep">种子</span>
                  <el-input-number v-model="mediaForm.video.seed" :min="-1" :max="999999999" size="small" style="flex:1" />
                </div>
                <div class="ai-actions">
                  <el-button class="neon-btn" data-tip="探测视频服务商连通性（通过 /models 列表与 Key 校验）" :loading="testingVideoGen" @click="testVideoGenConnection">
                    <el-icon class="btn-icon"><Connection /></el-icon><span class="btn-label">测试</span>
                  </el-button>
                  <el-button class="neon-btn" data-tip="从视频 API 地址拉取可用模型列表" :loading="loadingMediaVideoModels" @click="fetchVideoModels">
                    <el-icon class="btn-icon"><List /></el-icon><span class="btn-label">拉取模型</span>
                  </el-button>
                  <el-button class="neon-btn" data-tip="打开所选厂商的官方在线文档/配置指南" :disabled="!videoVendorSel" @click="openDocs(videoVendorSel)">
                    <el-icon class="btn-icon"><Document /></el-icon><span class="btn-label">文档</span>
                  </el-button>
                </div>
                <div v-if="videoGenTestResult" class="test-result" :class="{ ok: videoGenTestResult.ok, fail: !videoGenTestResult.ok }">
                  <el-icon class="result-icon"><component :is="videoGenTestResult.ok ? Check : Close" /></el-icon>
                  <span class="result-text">{{ videoGenTestText }}</span>
                </div>
              </div>

              <div class="ai-actions" style="margin-top: 12px;">
                <el-button class="neon-btn-primary" data-tip="将生图/视频配置保存到你的本地账户" :loading="savingMedia" @click="saveMediaConfig">
                  <el-icon class="btn-icon"><Check /></el-icon><span class="btn-label">保存</span>
                </el-button>
              </div>
            </div>
          </div>
        </section>

        <!-- T00320 共享 AI：管理员全局配置区（共享模型 / 共享生图 / 共享视频），紧邻「AI 服务」。
             普通用户不可见、不可切换（v-if isAdmin），与 mcp/qq/prompts 等 admin Tab 权限一致。
             设计动机：全局共享配置供未配置个人（BYOK）的用户降级使用，与「共享模型」降级思路一致；
             管理员统一维护，改动对所有用户生效。 -->
        <section
          v-if="visitedTabs.includes('sharedAi') && canOpenTab('sharedAi')"
          v-show="activeTab === 'sharedAi'"
          class="config-panel"
          role="tabpanel"
          aria-label="共享 AI"
        >
          <div class="ai-section">
            <div class="section-header">
              <span class="section-desc">// 共享 AI（管理员全局）</span>
              <ConfigEffectTag :badge="uiBadge('sharedAi')" :reason="effectReason('sharedAi')" compact />
              <span class="user-badge">全部用户共享</span>
            </div>
            <div class="tts-note">
              此处集中维护管理员全局的「共享模型 / 共享生图 / 共享视频」，供未配置个人（BYOK）配置的用户降级使用。
              普通用户在「AI 服务」页配好各自的专属配置后会优先使用个人配置。改动对所有用户生效，请谨慎填写。
            </div>

            <!-- 区块1：共享模型配置（T00315/T00319，由原「AI 服务」页顶部原样迁移） -->
            <div class="config-block hover-glow">
              <h3 class="block-title"><span class="block-bracket">[</span> 共享模型配置 <span class="block-bracket">]</span></h3>
              <div class="form-row">
                <label class="form-label">LLM 预设</label>
                <div class="preset-tags" data-testid="shared-preset-tags">
                  <span
                    v-for="preset in aiPresets"
                    :key="preset.key"
                    class="preset-tag"
                    :class="{ active: activeSharedPresetKey === preset.key }"
                    :title="preset.description || preset.model"
                    @click="applySharedPreset(preset)"
                  >{{ preset.label }}</span>
                </div>
              </div>
              <div class="form-row">
                <label class="form-label" for="shared-ai-provider">Provider</label>
                <el-input id="shared-ai-provider" v-model="sharedAiForm.provider" class="form-input" />
              </div>
              <div class="form-row">
                <label class="form-label" for="shared-ai-base-url">API Base URL</label>
                <el-input id="shared-ai-base-url" v-model="sharedAiForm.baseUrl" class="form-input" />
              </div>
              <div class="form-row">
                <label class="form-label" for="shared-ai-model">模型名称</label>
                <div class="model-input-row">
                  <el-input id="shared-ai-model" v-model="sharedAiForm.model" :placeholder="matchedSharedPreset?.model ?? '请输入模型名称'" class="form-input" />
                  <el-button
                    class="neon-btn model-fetch-btn"
                    data-tip="从共享 API Base URL 拉取服务商可用模型列表"
                    :loading="sharedModelsLoading"
                    @click="fetchSharedModelList"
                  >
                    <el-icon class="btn-icon"><List /></el-icon>
                  </el-button>
                </div>
                <el-select
                  v-if="sharedModels.length"
                  :model-value="sharedAiForm.model"
                  class="model-select"
                  placeholder="从服务商可用模型中选取"
                  filterable
                  @update:model-value="(v: string) => (sharedAiForm.model = v)"
                >
                  <el-option v-for="m in sharedModels" :key="m.id" :label="m.id" :value="m.id" />
                </el-select>
                <p v-if="sharedModelsError" class="model-error">{{ sharedModelsError }}</p>
              </div>
              <div class="form-row">
                <label class="form-label" for="shared-ai-api-key">API Key</label>
                <el-input
                  id="shared-ai-api-key"
                  v-model="sharedAiForm.apiKey"
                  type="password"
                  show-password
                  class="form-input"
                  placeholder="显示 **** 表示已配置；留空保存可清除 Key"
                />
              </div>
              <div class="ai-actions">
                <el-button class="neon-btn" data-tip="用共享配置向 LLM 服务商发起连通性测试" :loading="testingSharedAi" @click="testSharedAiConnection">
                  <el-icon class="btn-icon"><Connection /></el-icon><span class="btn-label">测试连接</span>
                </el-button>
                <el-button class="neon-btn-primary" data-tip="保存管理员共享 AI配置（对所有用户生效）" :loading="savingSharedAi" @click="saveSharedAi">
                  <el-icon class="btn-icon"><Check /></el-icon><span class="btn-label">保存</span>
                </el-button>
              </div>
              <div v-if="sharedAiTestResult" class="test-result" :class="{ ok: sharedAiTestResult.ok, fail: !sharedAiTestResult.ok }">
                <el-icon class="result-icon"><component :is="sharedAiTestResult.ok ? Check : Close" /></el-icon>
                <span class="result-text">{{ sharedTestResultText }}</span>
              </div>
            </div>

            <!-- 区块2：共享生图配置（T00320 新增，管理员全局，供未配个人生图的用户降级使用） -->
            <div class="config-block hover-glow" style="margin-top: 12px;">
              <h3 class="block-title">
                <span class="block-bracket">[</span> 共享生图配置
                <span class="user-badge" :class="{ ok: sharedImageKeySet }" style="margin-left: 6px;">
                  {{ sharedImageKeySet ? '已配置 Key' : '未配置 Key' }}
                </span>
                <span class="block-bracket">]</span>
              </h3>
              <p class="key-hint">
                <span class="hint-icon">i</span>
                <span>管理员统一维护的全局生图服务。未在「AI 服务」配置个人生图 Key 的用户生成图片时自动降级使用这里的配置。</span>
              </p>
              <div class="form-row">
                <span class="form-label">模型厂商</span>
                <el-select v-model="sharedImageVendorSel" placeholder="选择厂商自动填充地址与模型" size="small" class="flex-1" @change="onSharedImageVendorChange">
                  <el-option v-for="v in MEDIA_VENDORS" :key="v.id" :label="v.label" :value="v.id" />
                </el-select>
              </div>
              <div class="form-row">
                <span class="form-label">场景预设</span>
                <el-select v-model="sharedImagePresetSel" placeholder="一键套用生图场景预设（仅生成参数）" size="small" class="flex-1" @change="onSharedImagePresetChange">
                  <el-option v-for="p in mediaPresets.imagePresets" :key="p.key" :label="p.label" :value="p.key" />
                </el-select>
              </div>
              <div class="form-row">
                <span class="form-label">API 地址</span>
                <el-input v-model="sharedImageForm.baseUrl" size="small" placeholder="https://apihub.agnes-ai.com/v1" class="flex-1" />
              </div>
              <div class="form-row">
                <span class="form-label">API Key</span>
                <el-input v-model="sharedImageForm.apiKey" type="password" show-password size="small" placeholder="显示 **** 表示已配置；留空保存可清除" class="flex-1" />
                <a v-if="sharedImageVendor?.apiKeyUrl" class="media-external-link" :href="sharedImageVendor.apiKeyUrl" target="_blank" rel="noopener">获取 API Key</a>
              </div>
              <p v-if="sharedImageVendor?.authNote" class="key-hint">
                <span class="hint-icon">i</span>
                <span>{{ sharedImageVendor.authNote }}</span>
              </p>
              <div class="form-row">
                <span class="form-label">模型</span>
                <el-input v-model="sharedImageForm.model" size="small" placeholder="如 agnes-image-2.1-flash" class="flex-1" />
              </div>
              <el-select
                v-if="sharedImageModels.length"
                :model-value="sharedImageForm.model"
                class="model-select"
                placeholder="从服务商可用模型中选取"
                filterable
                size="small"
                @update:model-value="(v: string) => (sharedImageForm.model = v)"
              >
                <el-option v-for="m in sharedImageModels" :key="m.id" :label="m.id" :value="m.id" />
              </el-select>
              <div class="form-row">
                <span class="form-label">分辨率</span>
                <el-input v-model="sharedImageForm.size" size="small" placeholder="如 1024x768" class="flex-1" />
                <span class="form-label form-label--sep">比例</span>
                <el-input v-model="sharedImageForm.ratio" size="small" placeholder="如 16:9" class="flex-1" />
              </div>
              <div class="form-row">
                <span class="form-label">负面词</span>
                <el-input v-model="sharedImageForm.negativePrompt" size="small" placeholder="避免出现的内容（可选）" class="flex-1" />
              </div>
              <div class="form-row">
                <span class="form-label">步数</span>
                <el-input-number v-model="sharedImageForm.steps" :min="1" :max="150" size="small" style="flex:1" />
                <span class="form-label form-label--sep">CFG</span>
                <el-input-number v-model="sharedImageForm.cfgScale" :min="1" :max="30" :step="0.5" size="small" style="flex:1" />
                <span class="form-label form-label--sep">采样器</span>
                <el-input v-model="sharedImageForm.sampler" size="small" placeholder="如 DPM++ 2M Karras（可选）" class="flex-1" />
              </div>
              <div class="form-row">
                <span class="form-label">随机种子</span>
                <el-input-number v-model="sharedImageForm.seed" :min="-1" :max="999999999" size="small" style="flex:1" />
                <span class="form-hint">-1 / 留空 = 每次随机</span>
              </div>
              <div class="ai-actions">
                <el-button class="neon-btn" data-tip="用当前共享生图配置校验 API 是否可用" :loading="testingSharedImageGen" @click="testSharedImageGenConnection">
                  <el-icon class="btn-icon"><Connection /></el-icon><span class="btn-label">测试</span>
                </el-button>
                <el-button class="neon-btn" data-tip="从共享生图 API 地址拉取可用模型列表" :loading="loadingSharedImageModels" @click="fetchSharedImageModels">
                  <el-icon class="btn-icon"><List /></el-icon><span class="btn-label">拉取模型</span>
                </el-button>
                <el-button class="neon-btn" data-tip="打开所选厂商的官方在线文档/配置指南" :disabled="!sharedImageVendorSel" @click="openDocs(sharedImageVendorSel)">
                  <el-icon class="btn-icon"><Document /></el-icon><span class="btn-label">文档</span>
                </el-button>
                <el-button class="neon-btn-primary" data-tip="保存管理员共享生图配置（对所有用户生效）" :loading="savingSharedImage" @click="saveSharedImage">
                  <el-icon class="btn-icon"><Check /></el-icon><span class="btn-label">保存</span>
                </el-button>
              </div>
              <div v-if="sharedImageGenTestResult" class="test-result" :class="{ ok: sharedImageGenTestResult.ok, fail: !sharedImageGenTestResult.ok }">
                <el-icon class="result-icon"><component :is="sharedImageGenTestResult.ok ? Check : Close" /></el-icon>
                <span class="result-text">{{ sharedImageGenTestText }}</span>
              </div>
            </div>

            <!-- 区块3：共享视频配置（T00320 新增，管理员全局，供未配个人视频的用户降级使用） -->
            <div class="config-block hover-glow" style="margin-top: 12px;">
              <h3 class="block-title">
                <span class="block-bracket">[</span> 共享视频配置
                <span class="user-badge" :class="{ ok: sharedVideoKeySet }" style="margin-left: 6px;">
                  {{ sharedVideoKeySet ? '已配置 Key' : '未配置 Key' }}
                </span>
                <span class="block-bracket">]</span>
              </h3>
              <p class="key-hint">
                <span class="hint-icon">i</span>
                <span>管理员统一维护的全局视频生成服务。未在「AI 服务」配置个人视频 Key 的用户生成视频时自动降级使用这里的配置。</span>
              </p>
              <div class="form-row">
                <span class="form-label">场景预设</span>
                <el-select v-model="sharedVideoPresetSel" placeholder="一键套用视频场景预设（仅生成参数）" size="small" class="flex-1" @change="onSharedVideoPresetChange">
                  <el-option v-for="p in mediaPresets.videoPresets" :key="p.key" :label="p.label" :value="p.key" />
                </el-select>
              </div>
              <div class="form-row">
                <span class="form-label">模型厂商</span>
                <el-select v-model="sharedVideoVendorSel" placeholder="选择厂商自动填充地址与模型" size="small" class="flex-1" @change="onSharedVideoVendorChange">
                  <el-option v-for="v in MEDIA_VENDORS" :key="v.id" :label="v.label" :value="v.id" />
                </el-select>
              </div>
              <div class="form-row">
                <span class="form-label">API 地址</span>
                <el-input v-model="sharedVideoForm.baseUrl" size="small" placeholder="https://apihub.agnes-ai.com/v1" class="flex-1" />
              </div>
              <div class="form-row">
                <span class="form-label">API Key</span>
                <el-input v-model="sharedVideoForm.apiKey" type="password" show-password size="small" placeholder="显示 **** 表示已配置；留空保存可清除" class="flex-1" />
                <a v-if="sharedVideoVendor?.apiKeyUrl" class="media-external-link" :href="sharedVideoVendor.apiKeyUrl" target="_blank" rel="noopener">获取 API Key</a>
              </div>
              <p v-if="sharedVideoVendor?.authNote" class="key-hint">
                <span class="hint-icon">i</span>
                <span>{{ sharedVideoVendor.authNote }}</span>
              </p>
              <div class="form-row">
                <span class="form-label">模型</span>
                <el-input v-model="sharedVideoForm.videoModel" size="small" placeholder="如 agnes-video-2.5-flash" class="flex-1" />
              </div>
              <el-select
                v-if="sharedVideoModels.length"
                :model-value="sharedVideoForm.videoModel"
                class="model-select"
                placeholder="从服务商可用模型中选取"
                filterable
                size="small"
                @update:model-value="(v: string) => (sharedVideoForm.videoModel = v)"
              >
                <el-option v-for="m in sharedVideoModels" :key="m.id" :label="m.id" :value="m.id" />
              </el-select>
              <div class="form-row">
                <span class="form-label">尺寸</span>
                <el-input v-model="sharedVideoForm.size" size="small" placeholder="如 1280x720" class="flex-1" />
                <span class="form-label form-label--sep">时长(s)</span>
                <el-input-number v-model="sharedVideoForm.seconds" :min="1" :max="60" size="small" style="flex: 1" />
              </div>
              <div class="form-row">
                <span class="form-label">负面词</span>
                <el-input v-model="sharedVideoForm.negativePrompt" size="small" placeholder="避免出现的内容（可选）" class="flex-1" />
              </div>
              <div class="form-row">
                <span class="form-label">帧率</span>
                <el-input-number v-model="sharedVideoForm.fps" :min="1" :max="60" size="small" style="flex:1" />
                <span class="form-label form-label--sep">运动</span>
                <el-input-number v-model="sharedVideoForm.motion" :min="0" :max="10" size="small" style="flex:1" />
                <span class="form-label form-label--sep">种子</span>
                <el-input-number v-model="sharedVideoForm.seed" :min="-1" :max="999999999" size="small" style="flex:1" />
              </div>
              <div class="ai-actions">
                <el-button class="neon-btn" data-tip="探测共享视频服务商连通性（通过 /models 列表与 Key 校验）" :loading="testingSharedVideoGen" @click="testSharedVideoGenConnection">
                  <el-icon class="btn-icon"><Connection /></el-icon><span class="btn-label">测试</span>
                </el-button>
                <el-button class="neon-btn" data-tip="从共享视频 API 地址拉取可用模型列表" :loading="loadingSharedVideoModels" @click="fetchSharedVideoModels">
                  <el-icon class="btn-icon"><List /></el-icon><span class="btn-label">拉取模型</span>
                </el-button>
                <el-button class="neon-btn" data-tip="打开所选厂商的官方在线文档/配置指南" :disabled="!sharedVideoVendorSel" @click="openDocs(sharedVideoVendorSel)">
                  <el-icon class="btn-icon"><Document /></el-icon><span class="btn-label">文档</span>
                </el-button>
                <el-button class="neon-btn-primary" data-tip="保存管理员共享视频配置（对所有用户生效）" :loading="savingSharedVideo" @click="saveSharedVideo">
                  <el-icon class="btn-icon"><Check /></el-icon><span class="btn-label">保存</span>
                </el-button>
              </div>
              <div v-if="sharedVideoGenTestResult" class="test-result" :class="{ ok: sharedVideoGenTestResult.ok, fail: !sharedVideoGenTestResult.ok }">
                <el-icon class="result-icon"><component :is="sharedVideoGenTestResult.ok ? Check : Close" /></el-icon>
                <span class="result-text">{{ sharedVideoGenTestText }}</span>
              </div>
            </div>
          </div>
        </section>

        <!-- 朗读设置：按用户维度隔离，仅当前账户可见 -->
        <section
          v-if="visitedTabs.includes('tts') && canOpenTab('tts')"
          v-show="activeTab === 'tts'"
          class="config-panel"
          role="tabpanel"
          aria-label="朗读设置"
        >
          <div class="tts-config-section">
            <div class="section-header">
              <span class="section-desc">// 朗读偏好（TTS）</span>
              <ConfigEffectTag :badge="uiBadge('tts')" :reason="effectReason('tts')" compact />
              <span class="user-badge">当前账户：{{ authStore.user?.username || '游客' }}</span>
            </div>
            <div class="tts-note">
              以下配置仅对当前登录账户生效，按用户独立存储在本地并相互隔离；切换账户后此处显示各自独立的设置，互不可见。
            </div>

            <!-- 语音引擎 -->
            <div class="config-block hover-glow">
              <h3 class="block-title"><span class="block-bracket">[</span> 语音引擎 <span class="block-bracket">]</span></h3>
              <div class="form-row">
                <span class="form-label">引擎</span>
                <div class="preset-tags">
                  <span
                    class="preset-tag"
                    :class="{ active: ttsStore.providerName === 'edge' }"
                    @click="ttsStore.setProvider('edge')"
                  >神经语音（Edge）</span>
                  <span
                    class="preset-tag"
                    :class="{ active: ttsStore.providerName === 'browser' }"
                    @click="ttsStore.setProvider('browser')"
                  >浏览器原生</span>
                </div>
              </div>
            </div>

            <!-- 音色 -->
            <div v-if="ttsStore.providerName === 'edge'" class="config-block hover-glow">
              <h3 class="block-title"><span class="block-bracket">[</span> 音色 <span class="block-bracket">]</span></h3>
              <div class="voice-grid">
                <button
                  v-for="v in edgeVoices"
                  :key="v.shortName"
                  class="preset-tag"
                  :class="{ active: ttsStore.currentVoice === v.shortName }"
                  @click="ttsStore.setVoice(v.shortName)"
                >{{ v.label }}</button>
              </div>
            </div>

            <!-- 说话风格 -->
            <div v-if="ttsStore.providerName === 'edge'" class="config-block hover-glow">
              <h3 class="block-title"><span class="block-bracket">[</span> 说话风格 <span class="block-bracket">]</span></h3>
              <div class="voice-grid">
                <button
                  v-for="s in ttsStyles"
                  :key="s.value"
                  class="preset-tag"
                  :class="{ active: ttsStore.currentStyle === s.value }"
                  @click="ttsStore.setStyle(s.value)"
                >{{ s.label }}</button>
              </div>
            </div>

            <!-- 朗读微调：语速 / 音量 / 音调 -->
            <div v-if="ttsStore.providerName === 'edge'" class="config-block hover-glow">
              <h3 class="block-title"><span class="block-bracket">[</span> 朗读微调 <span class="block-bracket">]</span></h3>
              <div class="form-row slider-row">
                <span class="form-label">语速</span>
                <el-slider
                  :model-value="ttsStore.rate"
                  :min="0.5"
                  :max="2"
                  :step="0.05"
                  class="tts-slider"
                  @change="(v: number) => ttsStore.setRate(v)"
                />
                <span class="slider-val">{{ ttsStore.rate.toFixed(2) }}x</span>
              </div>
              <div class="form-row slider-row">
                <span class="form-label">音量</span>
                <el-slider
                  :model-value="ttsStore.currentVolume"
                  :min="-30"
                  :max="30"
                  :step="1"
                  class="tts-slider"
                  @change="(v: number) => ttsStore.setVolume(v)"
                />
                <span class="slider-val">{{ ttsStore.currentVolume >= 0 ? '+' : '' }}{{ ttsStore.currentVolume }}%</span>
              </div>
              <div class="form-row slider-row">
                <span class="form-label">音调</span>
                <el-slider
                  :model-value="ttsStore.currentPitch"
                  :min="-10"
                  :max="10"
                  :step="1"
                  class="tts-slider"
                  @change="(v: number) => ttsStore.setPitch(v)"
                />
                <span class="slider-val">{{ ttsStore.currentPitch >= 0 ? '+' : '' }}{{ ttsStore.currentPitch }}Hz</span>
              </div>
            </div>

            <div class="ai-actions">
              <IconActionButton
                name="恢复默认"
                desc="将朗读偏好（引擎 / 音色 / 语速 / 音量 / 音调）恢复为默认值"
                label="恢复默认"
                :icon="RefreshLeft"
                class="neon-btn"
                @click="resetTtsConfig"
              />
            </div>
          </div>
        </section>

        <!-- 工具配置：MCP / CLI / 场景路由（按用户隔离） -->
        <section
          v-if="visitedTabs.includes('tools') && canOpenTab('tools')"
          v-show="activeTab === 'tools'"
          class="config-panel"
          role="tabpanel"
          aria-label="工具配置"
        >
          <div class="tools-section">
            <div class="section-header">
              <span class="section-desc">// 扩展工具（MCP / CLI / 场景路由）</span>
              <ConfigEffectTag :badge="uiBadge('tools')" :reason="effectReason('tools')" compact />
              <span class="user-badge">当前账户：{{ authStore.user?.username || '游客' }}</span>
            </div>
            <div class="tts-note">
              以下工具配置仅对当前登录账户生效，按用户独立存储在本地并相互隔离；切换账户后此处显示各自独立的设置，互不可见。
            </div>

            <StateBlock v-if="loadingTools" state="loading" loading-text="正在读取工具配置…" />
            <div v-else class="tools-form">
              <!-- 路由模式 -->
              <div class="config-block hover-glow">
                <h3 class="block-title"><span class="block-bracket">[</span> 路由模式 <span class="block-bracket">]</span></h3>
                <div class="form-row">
                  <span class="form-label">模式</span>
                  <div class="preset-tags" role="radiogroup" aria-label="路由模式">
                    <span
                      v-for="m in ROUTER_MODE_OPTIONS"
                      :key="m.value"
                      class="preset-tag"
                      :class="{ active: toolsForm.routerMode === m.value }"
                      @click="toolsForm.routerMode = m.value"
                    >{{ m.label }}</span>
                  </div>
                </div>
                <div class="router-desc">
                  {{ ROUTER_MODE_OPTIONS.find(m => m.value === toolsForm.routerMode)?.desc }}
                </div>
              </div>

              <!-- MCP 服务器配置 -->
              <div class="config-block hover-glow">
                <div class="block-header">
                  <h3 class="block-title"><span class="block-bracket">[</span> MCP 服务器 <span class="block-bracket">]</span></h3>
                  <!-- 模式切换：表单模式 / JSON 编辑模式 -->
                  <div class="mcp-mode-switch">
                    <span
                      class="preset-tag"
                      :class="{ active: mcpEditMode === 'form' }"
                      @click="mcpEditMode === 'json' && switchToMcpFormMode()"
                    >表单模式</span>
                    <span
                      class="preset-tag"
                      :class="{ active: mcpEditMode === 'json' }"
                      @click="mcpEditMode === 'form' && switchToMcpJsonMode()"
                    >JSON 模式</span>
                  </div>
                </div>

                <!-- 表单模式：逐条编辑 MCP 服务器 -->
                <template v-if="mcpEditMode === 'form'">
                  <div class="block-header sub-header">
                    <el-button size="small" class="neon-btn" data-tip="新增一条 MCP 服务器配置" @click="addMcpServer">+ 新增</el-button>
                  </div>
                  <div v-if="toolsForm.mcpServers.length === 0" class="empty-hint">
                    暂无 MCP 服务器配置。点击 "新增" 添加，或切换到 JSON 模式批量导入。
                  </div>
                  <div v-else class="entry-list">
                    <div v-for="(server, idx) in toolsForm.mcpServers" :key="idx" class="entry-item">
                      <div class="entry-row">
                        <el-input
                          v-model="server.name"
                          placeholder="服务器名称（唯一）"
                          class="form-input entry-name"
                        />
                        <el-select v-model="server.transport" class="form-input entry-transport" placeholder="传输方式">
                          <el-option
                            v-for="t in MCP_TRANSPORT_OPTIONS"
                            :key="t.value"
                            :label="t.label"
                            :value="t.value"
                          />
                        </el-select>
                        <el-switch v-model="server.enabled" />
                        <el-button size="small" class="neon-btn-danger" data-tip="删除此 MCP 服务器配置" @click="removeMcpServer(idx)">删除</el-button>
                      </div>
                      <div v-if="server.transport === 'stdio'" class="entry-row">
                        <el-input
                          v-model="server.command"
                          placeholder="command（如 npx）"
                          class="form-input"
                        />
                        <el-input
                          :model-value="server.args?.join(' ') ?? ''"
                          placeholder="args（空格分隔）"
                          class="form-input"
                          @update:model-value="(val: string) => server.args = val.split(/\s+/).filter(Boolean)"
                        />
                      </div>
                      <div v-else class="entry-row">
                        <el-input
                          v-model="server.url"
                          placeholder="url（如 https://example.com/mcp）"
                          class="form-input"
                        />
                      </div>
                    </div>
                  </div>
                </template>

                <!-- JSON 模式：Claude Desktop 兼容格式批量编辑 -->
                <template v-else>
                  <div class="mcp-json-hint">
                    Claude Desktop 兼容格式，仅编辑 stdio 类型服务器。格式示例：
                    <pre class="mcp-json-example">{
  "mcpServers": {
    "firecrawl-mcp": {
      "command": "npx",
      "args": ["-y", "firecrawl-mcp"],
      "env": { "FIRECRAWL_API_KEY": "fc-xxx" }
    }
  }
}</pre>
                  </div>
                  <el-input
                    v-model="mcpJsonText"
                    type="textarea"
                    :rows="14"
                    resize="none"
                    class="mcp-json-editor"
                    placeholder='{"mcpServers": {}}'
                  />
                  <div v-if="mcpJsonError" class="mcp-json-error">
                    <span class="hint-icon">!</span>
                    <span>{{ mcpJsonError }}</span>
                  </div>
                  <div class="mcp-json-actions">
                    <el-button size="small" class="neon-btn-primary" data-tip="校验并应用 JSON 模式的 MCP 服务器配置" @click="applyMcpJson">应用 JSON</el-button>
                    <el-button size="small" class="neon-btn" data-tip="切换到 MCP 表单逐条编辑模式" @click="switchToMcpFormMode">切换到表单模式</el-button>
                  </div>
                </template>
              </div>

              <!-- CLI 工具配置 -->
              <div class="config-block hover-glow">
                <div class="block-header">
                  <h3 class="block-title"><span class="block-bracket">[</span> CLI 工具 <span class="block-bracket">]</span></h3>
                  <el-button size="small" class="neon-btn" data-tip="新增一条 CLI 工具配置" @click="addCliTool">+ 新增</el-button>
                </div>
                <div v-if="toolsForm.cliTools.length === 0" class="empty-hint">
                  暂无 CLI 工具配置。仅白名单命令可执行（如 ping/nslookup/whoami 等）。
                </div>
                <div v-else class="entry-list">
                  <div v-for="(tool, idx) in toolsForm.cliTools" :key="idx" class="entry-item">
                    <div class="entry-row">
                      <el-input
                        v-model="tool.name"
                        placeholder="工具名称（唯一）"
                        class="form-input entry-name"
                      />
                      <el-input
                        v-model="tool.command"
                        placeholder="command（如 ping）"
                        class="form-input"
                      />
                      <el-switch v-model="tool.enabled" />
                      <el-button size="small" class="neon-btn-danger" data-tip="删除此 CLI 工具配置" @click="removeCliTool(idx)">删除</el-button>
                    </div>
                    <div class="entry-row">
                      <el-input
                        v-model="tool.argsTemplate"
                        placeholder='argsTemplate（如 "{host} -n 4"，{host} 为占位符）'
                        class="form-input"
                      />
                      <el-input
                        v-model.number="tool.timeoutMs"
                        type="number"
                        :min="1000"
                        :step="1000"
                        placeholder="超时（ms）"
                        class="form-input entry-timeout"
                      />
                    </div>
                    <div class="entry-row">
                      <el-input
                        v-model="tool.description"
                        placeholder="工具描述（供 LLM 决策使用）"
                        class="form-input"
                      />
                      <el-button
                        size="small"
                        class="neon-btn"
                        :loading="testingCli"
                        data-tip="执行该 CLI 工具白名单命令做连通性测试"
                        @click="testCliTool(idx)"
                      >测试</el-button>
                    </div>
                  </div>
                </div>
                <div v-if="cliTestResult" class="cli-test-result" :class="{ ok: cliTestResult.ok, fail: !cliTestResult.ok }">
                  <pre v-if="cliTestResult.output">{{ cliTestResult.output }}</pre>
                  <pre v-if="cliTestResult.error" class="error-output">{{ cliTestResult.error }}</pre>
                </div>
              </div>

              <!-- 场景规则配置（仅在 keyword 模式下生效） -->
              <div class="config-block hover-glow" :class="{ disabled: toolsForm.routerMode !== 'keyword' }">
                <div class="block-header">
                  <h3 class="block-title"><span class="block-bracket">[</span> 场景规则 <span class="block-bracket">]</span></h3>
                  <IconActionButton
                    name="新增"
                    desc="新增一条场景路由规则"
                    label="新增"
                    :icon="Plus"
                    size="small"
                    class="neon-btn"
                    :disabled="toolsForm.routerMode !== 'keyword'"
                    @click="addScene"
                  />
                </div>
                <div v-if="toolsForm.routerMode !== 'keyword'" class="empty-hint">
                  场景规则仅在「关键词」路由模式下生效。切换到关键词模式后可配置规则。
                </div>
                <div v-else-if="toolsForm.scenes.length === 0" class="empty-hint">
                  暂无场景规则。点击 "新增" 添加（关键词命中时启用对应工具）。
                </div>
                <div v-else class="entry-list">
                  <div v-for="(scene, idx) in toolsForm.scenes" :key="idx" class="entry-item">
                    <div class="entry-row">
                      <el-input
                        v-model="scene.name"
                        placeholder="场景名称（如 network_diag）"
                        class="form-input entry-name"
                      />
                      <el-switch v-model="scene.enabled" />
                      <el-button size="small" class="neon-btn-danger" data-tip="删除此场景路由规则" @click="removeScene(idx)">删除</el-button>
                    </div>
                    <div class="entry-row">
                      <el-input
                        :model-value="scene.keywords.join(', ')"
                        placeholder='关键词（逗号分隔，如 "ping, 网络, 延迟"）'
                        class="form-input"
                        @update:model-value="(val: string) => scene.keywords = val.split(',').map(k => k.trim()).filter(Boolean)"
                      />
                    </div>
                    <div class="entry-row">
                      <el-input
                        :model-value="scene.tools.join(', ')"
                        placeholder='工具名（逗号分隔，如 "ping, nslookup"）'
                        class="form-input"
                        @update:model-value="(val: string) => scene.tools = val.split(',').map(t => t.trim()).filter(Boolean)"
                      />
                    </div>
                  </div>
                </div>
              </div>

              <!-- 保存按钮 -->
              <div class="ai-actions">
                <IconActionButton
                  name="保存工具配置"
                  desc="保存 MCP / CLI / 场景路由等工具配置"
                  label="保存"
                  :icon="Select"
                  class="neon-btn-primary"
                  :loading="savingTools"
                  @click="saveToolsConfig"
                />
              </div>
            </div>
          </div>
        </section>

        <section
          v-if="visitedTabs.includes('theme') && canOpenTab('theme')"
          v-show="activeTab === 'theme'"
          class="config-panel"
          role="tabpanel"
          aria-label="界面主题"
        >
          <section class="theme-section">
            <div class="theme-copy">
              <span class="section-tag">// APPEARANCE</span>
              <h3>选择界面主题</h3>
              <p>主题会立即应用并自动保存，下次打开仍保持当前选择。<ConfigEffectTag :badge="uiBadge('theme')" :reason="effectReason('theme')" compact /></p>
            </div>
            <ThemeSwitcher embedded />
          </section>
          <BubbleSettingsPanel />
        </section>

        <!-- T02482（PRD D4x）：数据备份——原帮助文档「本地数据保护」表单的新家。
             面板无服务端配置项，不挂生效徽标（uiBadge 无登记项时本来就隐藏，这里直接省略）。 -->
        <section
          v-if="visitedTabs.includes('backup') && canOpenTab('backup')"
          v-show="activeTab === 'backup'"
          class="config-panel"
          role="tabpanel"
          aria-label="数据备份"
        >
          <div class="section-header">
            <span class="section-desc">// 本地数据保护（解锁 / 导出备份 / 导入恢复）</span>
            <span class="user-badge">当前账户：{{ authStore.user?.username || '游客' }}</span>
          </div>
          <LocalDataBackupPanel />
        </section>

        <section
          v-if="visitedTabs.includes('qq') && canOpenTab('qq')"
          v-show="activeTab === 'qq'"
          class="config-panel"
          role="tabpanel"
          aria-label="QQ 导入"
        >
          <section v-loading="loadingQqConfig" class="qq-section">
            <div class="section-header">
              <div>
                <span class="section-tag">// QQ INGEST</span>
                <h3>QQ 聊天记录导入配置</h3>
                <p>配置噪声过滤规则、PII 脱敏正则与抽取模型参数。<ConfigEffectTag :badge="uiBadge('qq')" :reason="effectReason('qq')" compact /></p>
              </div>
              <IconActionButton
                name="重置默认"
                desc="将 QQ 导入配置（噪声过滤 / 脱敏 / 抽取参数）恢复为默认值"
                label="重置"
                :icon="RefreshLeft"
                size="small"
                @click="resetQqConfig"
              />
            </div>

            <!-- 噪声过滤规则：NR-1~NR-6 开关 -->
            <div class="qq-block">
              <h4 class="block-title">噪声过滤规则</h4>
              <div class="noise-rules">
                <div
                  v-for="rule in NOISE_RULE_META"
                  :key="rule.key"
                  class="noise-rule-item"
                >
                  <el-switch
                    v-model="qqConfig.noise_rules[rule.key]"
                  />
                  <span class="rule-label">
                    <code>{{ rule.key }}</code> {{ rule.label }}
                  </span>
                </div>
              </div>
            </div>

            <!-- PII 脱敏正则 -->
            <div class="qq-block">
              <h4 class="block-title">
                PII 脱敏正则
                <span class="block-hint">（留空禁用该类脱敏，正则错误将阻塞流水线）</span>
              </h4>
              <div class="privacy-patterns">
                <div
                  v-for="p in PRIVACY_PATTERN_META"
                  :key="p.key"
                  class="pattern-row"
                >
                  <label class="pattern-label">{{ p.label }}</label>
                  <el-input
                    v-model="qqConfig.privacy_patterns[p.key]"
                    :placeholder="p.placeholder"
                    size="small"
                    class="pattern-input"
                    :class="{
                      'pattern-valid': patternValidation[p.key] === true,
                      'pattern-invalid': patternValidation[p.key] === false
                    }"
                  />
                  <span v-if="patternValidation[p.key] === true" class="pattern-status valid" title="regex valid">OK</span>
                  <span v-else-if="patternValidation[p.key] === false" class="pattern-status invalid" title="regex syntax error">ERR</span>
                </div>
              </div>
            </div>

            <!-- 抽取模型参数 -->
            <div class="qq-block">
              <h4 class="block-title">抽取模型参数</h4>
              <div class="extract-grid">
                <div class="form-row">
                  <label>抽取模型</label>
                  <el-input
                    v-model="qqConfig.extract_model"
                    placeholder="glm-4-plus"
                    size="small"
                  />
                </div>
                <div class="form-row">
                  <label>抽取 baseUrl</label>
                  <el-input
                    v-model="qqConfig.extract_base_url"
                    placeholder="留空则回退到全局 llm.baseUrl"
                    size="small"
                  />
                </div>
                <div class="form-row">
                  <label>Token 预算</label>
                  <el-input-number
                    v-model="qqConfig.extract_token_budget"
                    :min="0"
                    :max="1000000"
                    :step="10000"
                    size="small"
                  />
                  <span class="form-hint">0 表示回退全局 budget.tokenBudget</span>
                </div>
              </div>
            </div>

            <!-- 批量与分块参数 -->
            <div class="qq-block">
              <h4 class="block-title">批量与分块参数</h4>
              <div class="extract-grid">
                <div class="form-row">
                  <label>批量上限</label>
                  <el-input-number
                    v-model="qqConfig.max_batch_size"
                    :min="1"
                    :max="200"
                    size="small"
                  />
                  <span class="form-hint">单次批量编译的最大文件数</span>
                </div>
                <div class="form-row">
                  <label>分块阈值</label>
                  <el-input-number
                    v-model="qqConfig.chunk_threshold"
                    :min="50"
                    :max="2000"
                    :step="50"
                    size="small"
                  />
                  <span class="form-hint">长文本按消息条数分块</span>
                </div>
              </div>
            </div>

            <div class="qq-actions">
              <span v-if="qqConfigDirty" class="dirty-indicator">未保存</span>
              <IconActionButton
                name="保存 QQ 配置"
                desc="保存 QQ 导入配置（噪声过滤 / 脱敏 / 抽取参数）"
                label="保存"
                :icon="Select"
                variant="primary"
                :loading="savingQqConfig"
                :disabled="!qqConfigDirty"
                @click="saveQqConfigForm"
              />
            </div>
          </section>
        </section>

        <!-- FR-14-2 Prompt IDE：编辑 prompts/*.md + 即时预览 + 试运行 -->
        <!-- AC-14-4: 编辑 prompts/compile.md 等并即时预览渲染结果 -->
        <!-- AC-14-5: 输入测试资料，执行 compile 一次，查看输出 -->
        <section
          v-if="visitedTabs.includes('prompts') && canOpenTab('prompts')"
          v-show="activeTab === 'prompts'"
          class="config-panel"
          role="tabpanel"
          aria-label="Prompt IDE"
        >
          <div class="prompt-ide-section">
            <!-- 顶部：prompt 文件列表（横向卡片，避免挤占编辑器宽度） -->
            <div class="prompt-list-container">
              <div class="section-header">
                <span class="section-desc">// Prompt 文件列表</span>
              <ConfigEffectTag :badge="uiBadge('prompts')" :reason="effectReason('prompts')" compact />
              </div>
              <StateBlock v-if="loadingPrompts" state="loading" loading-text="正在读取 Prompt 文件列表…" />
              <StateBlock
                v-else-if="promptFiles.length === 0"
                state="empty"
                empty-title="暂无可用 Prompt 文件"
                empty-desc="这里列出知识库中可编辑的提示词文件；为空说明还没有这类文件"
              >
                <template #action>
                  <el-button class="neon-btn" size="small" @click="loadPromptList()">重新读取</el-button>
                </template>
              </StateBlock>
              <div v-else class="prompt-list">
                <div
                  v-for="file in promptFiles"
                  :key="file.name"
                  class="prompt-item"
                  :class="{ active: currentPromptName === file.name }"
                  @click="selectPrompt(file.name)"
                >
                  <div class="prompt-label">{{ file.label }}</div>
                  <div class="prompt-desc">{{ file.description }}</div>
                </div>
              </div>
            </div>

            <!-- 中间：编辑器 -->
            <div class="prompt-editor-container">
              <div class="action-bar">
                <div class="prompt-meta">
                  <h3 class="prompt-title">{{ currentPromptMeta?.label || '未选择' }}</h3>
                  <p class="prompt-desc">{{ currentPromptMeta?.description || '请从上方选择一个 prompt 文件' }}</p>
                </div>
                <div class="actions">
                  <span v-if="promptDirty" class="dirty-indicator">未保存</span>
                  <IconActionButton
                    name="保存"
                    desc="保存当前 prompt 文件内容"
                    label="保存"
                    :icon="Select"
                    size="small"
                    class="neon-btn"
                    :loading="savingPrompt"
                    :disabled="!currentPromptName || !promptDirty"
                    @click="savePrompt"
                  />
                </div>
              </div>

              <div v-if="!currentPromptName" class="editor-placeholder">
                请从上方选择一个 prompt 文件进行编辑
              </div>
              <el-input
                v-else
                v-model="promptContent"
                type="textarea"
                :rows="16"
                resize="none"
                class="schema-editor"
                placeholder="prompt 内容"
              />
            </div>

            <!-- 右侧：预览 -->
            <div class="prompt-preview-container">
              <div class="action-bar">
                <span class="section-desc">// 预览</span>
              </div>
              <div class="preview-content">
                <MarkdownRenderer :content="promptContent" />
              </div>
            </div>

            <!-- 底部：试运行 -->
            <div class="test-run-section">
              <div class="section-header">
                <span class="section-desc">// 试运行（仅 compile.md）</span>
                <div class="test-actions">
                  <IconActionButton
                    name="清空结果"
                    desc="清空试运行的输出事件与生成页面"
                    label="清空"
                    :icon="Delete"
                    size="small"
                    class="neon-btn"
                    :disabled="testEvents.length === 0 && testPages.length === 0 && !testError"
                    @click="clearTestResult"
                  />
                  <IconActionButton
                    :name="testRunning ? '停止' : '开始试运行'"
                    :desc="testRunning ? '中止当前正在进行的试运行' : '用测试资料运行一次 compile 预览结果'"
                    :label="testRunning ? '停止' : '试运行'"
                    :icon="VideoPlay"
                    size="small"
                    class="neon-btn-primary"
                    :loading="testRunning"
                    :disabled="!currentPromptName || currentPromptName !== 'compile.md'"
                    @click="testRunning ? stopTest() : runTest()"
                  />
                </div>
              </div>

              <el-input
                v-model="testInput"
                type="textarea"
                :rows="4"
                resize="none"
                class="test-input"
                placeholder="输入测试资料（将作为原始内容传入 compile）"
                :disabled="testRunning"
              />

              <div class="test-results">
                <div v-if="testError" class="test-error">{{ testError }}</div>
                <div v-else-if="testRunning" class="test-running">正在运行…</div>
                <div v-else-if="testEvents.length === 0 && testPages.length === 0" class="test-empty">
                  试运行结果将显示在这里
                </div>
                <div v-else>
                  <div class="test-events">
                    <div v-for="(event, idx) in testEvents" :key="idx" class="event-item">
                      <div class="event-step">{{ event.step }}</div>
                      <div class="event-message">{{ event.message }}</div>
                    </div>
                  </div>

                  <div v-if="testPages.length > 0" class="test-pages">
                    <div class="pages-title">生成页面：</div>
                    <div class="pages-list">
                      <div v-for="page in testPages" :key="page.path" class="page-item">
                        {{ page.title }} ({{ page.path }})
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>
        </div>
      </div>
    </div>

    <!-- T04579：路径失效后的「重新选择」指引。浏览器拿不到服务端绝对路径，
         故这里不提供假目录选择器，只给两条可落地的修正路径，且绝不代写配置。 -->
    <AppModal v-model="showPathGuide" title="重新选择配置路径" width="520px">
      <div class="path-guide">
        <p class="path-guide-lead">路径由服务端持有，浏览器无法直接选择服务器上的目录。请任选一种方式修正：</p>
        <p v-if="pathGuideWarning" class="path-guide-current">
          当前失效项：<strong>{{ pathFieldLabel(pathGuideWarning.field) }}</strong>
          <code>{{ pathGuideWarning.path }}</code>（{{ pathGuideWarning.reason }}）
        </p>
        <ol class="path-guide-steps">
          <li>编辑服务端 config.json 中对应字段为新路径，回到本页点「热加载配置」；标了「需重启服务」的字段仍需重启。</li>
          <li>或在「数据迁移」页导入修正后的配置导出文件（覆盖模式会先把旧配置备份到 config.json.bak）。</li>
        </ol>
      </div>
      <template #footer>
        <el-button size="small" @click="showPathGuide = false">知道了</el-button>
        <el-button size="small" type="primary" @click="goToMigrateTab">去数据迁移</el-button>
      </template>
    </AppModal>

    <!-- T02467 + T02622（PRD §10 C1）：重启指引与受控重启入口。
         服务端的三道门（确认 / 空闲判定 / 延迟退出）不替代这里的手动路径：
         装机版自拉起失败、开发模式没有监听进程时都会超时，界面必须如实说「没重启」并给步骤。 -->
    <AppModal v-model="showRestartGuide" title="这些改动需要重启服务" width="560px">
      <div class="restart-guide">
        <p class="restart-guide-lead">以下改动已写入配置文件，但运行时还在用旧值：</p>
        <ul class="restart-guide-list">
          <li v-for="item in pendingRestart" :key="item.key">
            <strong>{{ item.label }}</strong>
            <span class="restart-guide-reason">{{ item.reason }}</span>
          </li>
        </ul>
        <p v-if="restartNotice" class="restart-guide-notice" role="status">{{ restartNotice }}</p>
        <p v-if="restartError" class="restart-guide-alert" role="alert">
          {{ restartError }}
          <span v-if="restartBlocked" class="restart-guide-blocked">
            （编译 {{ restartBlocked.compile }} · 问答 {{ restartBlocked.query }}<template v-if="restartBlocked.tts > 0"> · 朗读 {{ restartBlocked.tts }}</template><template v-if="restartBlocked.queuedCompile > 0"> · 排队 {{ restartBlocked.queuedCompile }}</template>）
          </span>
        </p>
        <pre class="restart-guide-steps">{{ restartGuide }}</pre>
        <p class="restart-guide-note">
          一键重启会先检查是否有正在进行的编译、问答或朗读任务，有则拒绝并列名；重启成功后本清单会自动清除。
        </p>
      </div>
      <template #footer>
        <el-button size="small" :disabled="restarting" @click="showRestartGuide = false">知道了</el-button>
        <el-button size="small" :disabled="restarting" @click="copyRestartGuide">复制指引</el-button>
        <el-button size="small" :disabled="restarting" @click="markRestarted">我已手动重启，清除</el-button>
        <el-button v-if="isAdmin" size="small" type="primary" :loading="restarting" @click="restartServiceNow">立即重启服务</el-button>
      </template>
    </AppModal>
  </div>
</template>

<style scoped>
.config-page {
  display: flex;
  flex-direction: column;
}

.config-card {
  position: relative;
  padding: 24px 28px;
  overflow: hidden;
}

/* 不对称装饰块：旋转青蓝渐变 */
.card-deco {
  position: absolute;
  bottom: -50px;
  right: -40px;
  width: 220px;
  height: 220px;
  background: var(--grad-cool);
  filter: blur(60px);
  opacity: 0.3;
  transform: rotate(-18deg);
  border-radius: 50%;
  pointer-events: none;
  z-index: 0;
}

.config-head {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 16px;
  margin-bottom: 20px;
}

.head-text {
  flex: 1;
}

.head-tag {
  display: inline-block;
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.18em;
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  text-transform: uppercase;
  margin-bottom: 2px;
}

.head-title {
  margin: 0 0 2px;
  font-family: var(--font-display);
  font-size: 18px;
  font-weight: 900;
  letter-spacing: 0.02em;
}

.head-tip {
  margin: 0;
  color: var(--text-soft);
  font-size: 12px;
}

/* 生效方式图例（页头一次说清，字段旁只留短词） */
.effect-legend {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 10px;
  margin: 6px 0 0;
}

.effect-legend-lead {
  font-size: 11px;
  color: var(--text-muted, #6b7280);
}

.effect-legend-group {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding-left: 10px;
  border-left: 1px solid var(--border-glass);
}

.effect-legend-group-label {
  font-size: 11px;
  color: var(--text-muted, #6b7280);
  white-space: nowrap;
}

.effect-legend-item {
  padding: 1px 8px;
  border-radius: 999px;
  border: 1px solid transparent;
  font-size: 11px;
  white-space: nowrap;
  cursor: help;
}

/* 页面级徽标只表达主体生效方式；MCP 这种「一部分即时、一部分需重启」的页面
   在头部补一句字段范围，避免与端点路径下方的重启提示看起来互相矛盾。 */
.effect-scope-note {
  font-size: 11px;
  color: var(--text-dim);
  white-space: nowrap;
}

/* T04509：图例三档与 ConfigEffectTag 同一族语义徽章 → 前景/tint 面走 --on-badge-<色>-* 配对。
   描边色属装饰口径（T04468），本单不动。 */
.effect-legend-item--instant {
  color: var(--on-badge-green-fg);
  background: var(--on-badge-green-bg);
  border-color: rgba(29, 122, 95, 0.28);
}

.effect-legend-item--reload {
  color: var(--on-badge-amber-fg);
  background: var(--on-badge-amber-bg);
  border-color: rgba(217, 154, 24, 0.32);
}

.effect-legend-item--restart {
  color: var(--on-badge-red-fg);
  background: var(--on-badge-red-bg);
  border-color: rgba(179, 38, 30, 0.3);
}

/* T02467：左侧分组导航 + 右侧面板（替代原「11 项单行 el-tabs」，横向溢出截断问题随之消失） */
.config-layout {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: flex-start;
  gap: 18px;
}

.config-panels {
  flex: 1;
  min-width: 0;
}

.config-panel {
  min-width: 0;
}

/* T02918：未保存汇总条。与待重启条同形但用警示黄，避免和「需重启」的红色混淆 */
.unsaved-bar {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin-bottom: 16px;
  padding: 10px 14px;
  border: 1px solid rgba(217, 154, 24, 0.35);
  border-left-width: 3px;
  border-radius: 10px;
  background: rgba(217, 154, 24, 0.08);
}

.unsaved-icon {
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
  margin-top: 1px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  background: var(--on-disc-amber-bg);
  color: var(--on-disc-amber-fg);
  font-size: 12px;
  font-weight: 700;
}

.unsaved-body {
  flex: 1;
  min-width: 0;
}

.unsaved-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-base);
}

.unsaved-desc {
  margin-top: 4px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-muted, #6b7280);
}

/* 待重启汇总条：改完就走的人不会被提醒，这里常驻到用户确认已重启 */
.pending-restart-bar {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin-bottom: 16px;
  padding: 10px 14px;
  border: 1px solid var(--danger-readable);
  border-left-width: 3px;
  border-radius: 10px;
  background: var(--accent-danger-a10);
}

.pending-icon {
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
  margin-top: 1px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  background: var(--on-disc-red-bg);
  color: var(--on-disc-red-fg);
  font-size: 12px;
  font-weight: 700;
}

.pending-body {
  flex: 1;
  min-width: 0;
}

.pending-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-base);
}

.pending-list {
  list-style: none;
  margin: 6px 0 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.pending-item {
  padding: 2px 8px;
  border: 1px dashed rgba(220, 76, 90, 0.4);  border-radius: 999px;
  background: transparent;
  /* T04509：压在卡片底（含 hover 的红 tint 面）的危险语义文字 → 红族 readable，逐主题实算 */
  color: var(--danger-readable);
  font-size: 12px;
  cursor: pointer;
}

.pending-item:hover {
  background: rgba(220, 76, 90, 0.08);
}

.pending-actions {
  flex: 0 0 auto;
  display: flex;
  gap: 8px;
}

.pending-btn {
  font-size: 12px;
}

/* 重启指引弹窗 */
.restart-guide-lead {
  margin: 0 0 6px;
  font-size: 13px;
  color: var(--text-soft);
}

.restart-guide-list {
  margin: 0 0 12px;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}

.restart-guide-reason {
  display: block;
  color: var(--text-soft);
  line-height: 1.5;
}

/* 重启进行中 / 被拒绝 / 未重启：三种状态都要留在弹窗里，不能只弹 toast */
.restart-guide-notice,
.restart-guide-alert {
  margin: 0 0 12px;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.6;
}

.restart-guide-notice {
  /* T04530：--warning-accent 是填充色口径，浅底主题原色压浅黄底只有 ~2.1 → 走 readable 档 */
  color: var(--warning-readable, var(--warning-accent, var(--warning, #d29922)));
  background: var(--warning-accent-soft, rgba(210, 153, 34, 0.1));
  border: 1px solid var(--warning-accent-border, rgba(210, 153, 34, 0.35));
}

.restart-guide-alert {
  /* T04530：--danger 是填充色口径，深底压 8% 红底只有 ~4.3 → 走 readable 档 */
  color: var(--danger-readable, var(--danger, #f85149));
  background: rgba(248, 81, 73, 0.08);
  border: 1px solid rgba(248, 81, 73, 0.35);
}

.restart-guide-blocked {
  opacity: 0.85;
}

.restart-guide-steps {
  margin: 0;
  padding: 12px 14px;
  border-radius: 8px;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  color: var(--text-base);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.7;
  white-space: pre-wrap;
  user-select: text;
}

.restart-guide-note {
  margin: 10px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-soft);
}

/* T02916：二级导航 + 表单两列在 901-1100 的侧栏壳下已放不下（内容列 ≈656-856px），
   与 ConfigSideNav.vue 同档改判到 laptop(1100)，避免「900 视口比 1000 视口宽松」的倒挂。 */
@media (max-width: 1100px) {
  .config-layout {
    flex-direction: column;
    /* 侧栏壳把导航移到顶部后，column 方向的 flex-start 会让面板按内容固有宽度撑开：
       AI 服务的预设条/表单 min-content 约 1196px，直接冲出卡片。这里强制两端铺满。 */
    align-items: stretch;
    gap: 14px;
  }
  .pending-restart-bar {
    flex-wrap: wrap;
  }
}

.theme-section {
  display: grid;
  grid-template-columns: minmax(220px, 0.7fr) minmax(320px, 1.3fr);
  gap: 24px;
  align-items: start;
  padding: 22px;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-card);
}

.theme-copy h3 {
  margin: 8px 0;
  color: var(--text-bright);
}

.theme-copy p {
  margin: 0;
  color: var(--text-soft);
  line-height: 1.7;
}

.section-tag {
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.1em;
}

.schema-section,
.config-section {
  min-height: 400px;
}

.action-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 16px;
}

.section-desc {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-dim);
  letter-spacing: 0.02em;
}

.actions {
  display: flex;
  gap: 8px;
}

/* 霓虹按钮：透明底 */
.neon-btn {
  background: var(--bg-glass) !important;
  border: 1px solid var(--purple-readable) !important;
  color: var(--text-bright) !important;
  font-family: var(--font-mono) !important;
  letter-spacing: 0.05em;
  transition: all 0.3s ease !important;
}

.neon-btn:hover:not(.is-disabled) {
  border-color: var(--accent-readable, var(--neon-cyan, #00f5ff)) !important;
  box-shadow: var(--glow-cyan) !important;
  color: var(--accent-readable, var(--neon-cyan, #00f5ff)) !important;
}

/* 主按钮：渐变填充 */
.neon-btn-primary {
  background: var(--grad-fire) !important;
  border: none !important;
  color: var(--text-bright) !important;
  font-family: var(--font-mono) !important;
  font-weight: 700;
  letter-spacing: 0.05em;
  transition: all 0.3s ease !important;
}

.neon-btn-primary:hover:not(.is-disabled) {
  box-shadow: var(--glow-magenta) !important;
  transform: translateY(-1px);
}

/* SCHEMA 编辑器：暗色背景 + 霓虹边框 */
.schema-editor :deep(.el-textarea__inner) {
  font-family: var(--font-mono);
  font-size: 13px;
  line-height: 1.8;
  background: var(--bg-scene) !important;
  color: var(--text-bright) !important;
  border: 1px solid var(--accent-readable) !important;
  border-radius: var(--radius-input) !important;
}

.schema-editor :deep(.el-textarea__inner):focus {
  border-color: var(--accent-readable, var(--neon-cyan, #00f5ff)) !important;
  box-shadow: 0 0 16px var(--accent-cyan-a30) !important;
}

.schema-view {
  margin: 0;
  padding: 18px 24px;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-card);
  font-size: 13px;
  line-height: 1.8;
  color: var(--text-base);
  font-family: var(--font-mono);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 500px;
  overflow-y: auto;
}

.config-grid {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.config-block {
  padding: 18px 22px;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-card);
  transition: all 0.3s ease;
}

.block-title {
  margin: 0 0 14px;
  font-family: var(--font-display);
  font-size: 15px;
  font-weight: 700;
  color: var(--text-bright);
  letter-spacing: 0.05em;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--accent-readable);
}

.block-bracket {
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  text-shadow: 0 0 8px var(--accent-cyan-a50);
}

.config-row {
  display: flex;
  padding: 6px 0;
  font-size: 13px;
}

.config-label {
  width: 120px;
  color: var(--text-dim);
  font-family: var(--font-mono);
  font-size: 12px;
  letter-spacing: 0.04em;
  flex-shrink: 0;
}

.config-value {
  color: var(--text-base);
  font-weight: 500;
  display: flex;
  align-items: center;
  gap: 8px;
  font-family: var(--font-mono);
}

.key-status {
  padding: 2px 12px;
  border-radius: var(--radius-pill);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.05em;
  border: 1px solid;
}

.key-status.set {
  background: var(--accent-cyan-a15);
  border-color: var(--accent-readable);
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

.key-status.unset {
  background: var(--accent-pink-a15);
  border-color: var(--pink-readable);
  color: var(--purple-readable, var(--neon-magenta));
  box-shadow: 0 0 10px var(--accent-pink-a30);
}

/* T00355：系统配置页区分「私有配置」与「共享 AI 配置」两套 Key 状态的徽标 */
.key-badge {
  padding: 1px 8px;
  border-radius: var(--radius-pill);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.05em;
  border: 1px solid;
}

.key-badge-private {
  background: var(--accent-purple-a15);
  border-color: var(--purple-readable);
  color: var(--purple-readable, var(--neon-purple));
}

.key-badge-shared {
  background: var(--accent-cyan-a15);
  border-color: var(--accent-readable);
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

.env-name {
  padding: 2px 10px;
  background: var(--accent-purple-a12);
  border: 1px solid var(--purple-readable);
  border-radius: 6px;
  font-size: 11px;
  font-family: var(--font-mono);
  color: var(--purple-readable, var(--neon-purple));
}

.key-warning {
  display: flex;
  gap: 14px;
  padding: 16px 20px;
  background: linear-gradient(135deg, var(--accent-pink-a18), var(--accent-pink-a05));
  border: 1px solid var(--pink-readable);
  border-radius: var(--radius-card);
  box-shadow: 0 0 24px var(--accent-pink-a15);
}

.warning-icon {
  font-size: 26px;
  color: var(--purple-readable, var(--neon-magenta));
  text-shadow: 0 0 12px var(--neon-magenta);
}

.warning-text strong {
  color: var(--purple-readable, var(--neon-magenta));
  font-family: var(--font-mono);
  font-size: 14px;
  letter-spacing: 0.04em;
}

.warning-text p {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--text-base);
  line-height: 1.6;
  font-family: var(--font-mono);
}

.warning-text code {
  padding: 2px 8px;
  background: var(--accent-cyan-a12);
  border: 1px solid var(--accent-readable);
  border-radius: 6px;
  font-size: 11px;
  font-family: var(--font-mono);
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

/* T04579：路径失效列表（外观复用 .key-warning，这里只排列表与指引弹窗） */
.path-warning-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 10px 0 0;
  padding: 0;
  list-style: none;
}

.path-warning-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 12px;
  background: var(--bg-glass);
  border-radius: 6px;
}

.path-warning-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.path-warning-field {
  font-family: var(--font-mono);
  font-size: 12px;
}

.path-warning-path {
  overflow-wrap: anywhere;
}

.path-warning-reason {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-dim);
}

.path-warning-action {
  flex: none;
  padding: 4px 12px;
  font-size: 12px;
}

.path-guide-lead,
.path-guide-current {
  margin: 0 0 10px;
  color: var(--text-base);
  overflow-wrap: anywhere;
}

.path-guide-current code {
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--bg-glass);
}

.path-guide-steps {
  margin: 0;
  padding-left: 20px;
  color: var(--text-base);
  line-height: 1.7;
}

.reload-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 16px;
  padding: 12px 18px;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-card);
}

.reload-result {
  margin-bottom: 16px;
  padding: 14px 18px;
  background: linear-gradient(135deg, var(--accent-cyan-a12), var(--accent-cyan-a03));
  border: 1px solid var(--accent-readable);
  border-radius: var(--radius-card);
}

.reload-applied {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  font-family: var(--font-mono);
  color: var(--text-base);
}

.reload-applied strong {
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

.applied-tag {
  padding: 2px 12px;
  background: var(--accent-cyan-a10);
  border: 1px solid var(--accent-readable);
  border-radius: var(--radius-pill);
  font-size: 11px;
  font-family: var(--font-mono);
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

.reload-warn {
  margin-top: 10px;
  font-size: 12px;
  font-family: var(--font-mono);
  color: var(--pink-readable, var(--neon-magenta));
}

/* §6.X 版本历史与 diff */
.history-section {
  margin-top: 20px;
  padding: 16px 20px;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-card);
}

.history-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
}

.history-disabled {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-soft);
  padding: 10px 0;
  line-height: 1.7;
}

.history-disabled code {
  padding: 2px 8px;
  background: var(--accent-purple-a12);
  border: 1px solid var(--purple-readable);
  border-radius: 6px;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--purple-readable, var(--neon-purple));
}

.history-empty {
  font-family: var(--font-mono);
  font-size: 13px;
  color: var(--neon-lime);
  padding: 10px 0;
}

.commit-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 240px;
  overflow-y: auto;
}

.commit-item {
  display: flex;
  gap: 12px;
  padding: 9px 12px;
  background: var(--accent-purple-a06);
  border: 1px solid var(--purple-readable);
  border-radius: 8px;
  cursor: pointer;
  transition: all 0.25s ease;
}

.commit-item:hover {
  background: var(--accent-cyan-a10);
  border-color: var(--accent-readable);
  transform: translateX(4px);
}

.commit-item.selected {
  background: var(--accent-pink-a12);
  border-color: var(--pink-readable);
  box-shadow: 0 0 12px var(--accent-pink-a25);
}

.commit-hash {
  font-size: 11px;
  font-family: var(--font-mono);
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  background: var(--accent-cyan-a10);
  border: 1px solid var(--accent-readable);
  padding: 2px 8px;
  border-radius: 6px;
  flex-shrink: 0;
  align-self: flex-start;
}

.commit-info {
  flex: 1;
  min-width: 0;
}

.commit-message {
  font-size: 13px;
  color: var(--text-base);
  margin-bottom: 2px;
}

.commit-meta {
  font-size: 11px;
  font-family: var(--font-mono);
  color: var(--text-dim);
}

.diff-section {
  margin-top: 16px;
}

.diff-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 10px;
}

.diff-result {
  padding: 12px 16px;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: 10px;
  max-height: 300px;
  overflow-y: auto;
}

.diff-empty {
  text-align: center;
  font-family: var(--font-mono);
  font-size: 13px;
  color: var(--neon-lime);
  padding: 16px 0;
}

.diff-lines {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.diff-line {
  display: flex;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.6;
}

.diff-line.add {
  background: var(--accent-cyan-a12);
}

.diff-line.del {
  background: var(--accent-pink-a12);
}

.line-prefix {
  width: 22px;
  text-align: center;
  flex-shrink: 0;
  font-weight: 700;
}

.diff-line.add .line-prefix {
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

.diff-line.del .line-prefix {
  color: var(--purple-readable, var(--neon-magenta));
}

.line-content {
  flex: 1;
  white-space: pre-wrap;
  word-break: break-all;
  color: var(--text-base);
}

/* ===== 朗读设置（按用户维度隔离）样式 ===== */
.tts-config-section {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-height: 360px;
}

.tts-note {
  margin: 0;
  padding: 10px 14px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-soft);
  background: var(--accent-purple-a06);
  border: 1px solid var(--purple-readable);
  border-left: 3px solid var(--accent-readable, var(--neon-cyan, #00f5ff));
  border-radius: var(--radius-card);
}

.user-badge {
  padding: 3px 12px;
  font-family: var(--font-mono);
  font-size: 12px;
  letter-spacing: 0.04em;
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  background: var(--accent-cyan-a10);
  border: 1px solid var(--accent-readable);
  border-radius: 999px;
  white-space: nowrap;
}

.voice-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 4px;
}

.slider-row {
  align-items: center;
}

.tts-slider {
  flex: 1;
  margin: 0 4px;
}

.slider-val {
  min-width: 56px;
  text-align: right;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-bright);
}

/* ===== AI 服务配置样式 ===== */
.ai-section {
  min-height: 400px;
}

/* 模型输入框 + 获取列表按钮 一行排列 */
.model-input-row {
  display: flex;
  gap: 8px;
  align-items: center;
}
/* T04073：覆盖率主行 + 待补来源明细行上下排布，避免把三段计数塞进同一行挤掉重建按钮 */
.index-status-col {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.model-input-row .form-input {
  flex: 1;
}
.model-fetch-btn {
  flex: none;
  white-space: nowrap;
}
/* 图标按钮：让 el-icon 在按钮内垂直水平居中（用于 T00319 共享 AI 图标化按钮） */
.btn-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  vertical-align: middle;
}
/* 关键动作补可见文案：纯图标按钮只能靠悬浮提示识别「测试/保存/恢复默认」 */
.btn-label {
  margin-left: 6px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}
/* 服务商真实模型下拉：占满整行，可搜索 */
.model-select {
  width: 100%;
  margin-top: 8px;
}
.model-error {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--danger, #f56c6c);
}
/* 生图/视频表单「获取 API Key」外链（T00345）：内联在 API Key 输入行右侧 */
.media-external-link {
  flex: none;
  margin-left: 8px;
  font-size: 12px;
  color: var(--accent, #4f7cff);
  white-space: nowrap;
  text-decoration: none;
}
.media-external-link:hover {
  text-decoration: underline;
}

.preset-bar {
  display: flex;
  align-items: flex-start;
  gap: 16px;
  margin-bottom: 18px;
  padding: 14px 18px;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-card);
}

.preset-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  flex: 1;
}

.preset-tag {
  padding: 4px 14px;
  background: var(--accent-purple-a06);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-pill);
  font-size: 12px;
  font-family: var(--font-mono);
  color: var(--text-soft);
  cursor: pointer;
  transition: all 0.25s ease;
  letter-spacing: 0.03em;
}

.preset-tag:hover {
  border-color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  background: var(--accent-cyan-a10);
  box-shadow: var(--glow-cyan);
}

.preset-tag.active {
  background: var(--accent-cyan-a15);
  border-color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  box-shadow: 0 0 12px var(--accent-cyan-a30);
}

.ai-form {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.form-row {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 6px 0;
}

/* flex-1 是生图/视频一行多控件的自适应占位；此前模板引用了类但样式缺失，
   el-input 默认 flex:0 0 auto，1024 窄屏下分辨率/比例两个输入固定 240px 直接冲出面板。 */
.flex-1 {
  flex: 1 1 0;
  min-width: 0;
}

.form-label {
  width: 120px;
  flex-shrink: 0;
  color: var(--text-dim);
  font-family: var(--font-mono);
  font-size: 12px;
  letter-spacing: 0.04em;
}

/* 同行第二个及后续标签不占 120px 主标签宽度，把空间让给输入控件 */
.form-label--sep {
  width: auto;
}

.form-input {
  flex: 1;
}

.form-input :deep(.el-input__wrapper) {
  background: var(--bg-scene) !important;
  border: 1px solid var(--purple-readable) !important;
  border-radius: var(--radius-input) !important;
  box-shadow: none !important;
  transition: all 0.3s ease !important;
}

.form-input :deep(.el-input__wrapper:hover) {
  border-color: var(--accent-readable, var(--neon-cyan, #00f5ff)) !important;
}

.form-input :deep(.el-input__wrapper.is-focus) {
  border-color: var(--accent-readable, var(--neon-cyan, #00f5ff)) !important;
  box-shadow: 0 0 12px var(--accent-cyan-a30) !important;
}

.form-input :deep(.el-input__inner) {
  color: var(--text-bright) !important;
  font-family: var(--font-mono) !important;
  font-size: 13px !important;
}

.ai-actions {
  display: flex;
  gap: 12px;
  justify-content: flex-end;
}

.test-result {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 18px;
  border-radius: var(--radius-card);
  font-family: var(--font-mono);
  font-size: 13px;
}

.test-result.ok {
  background: linear-gradient(135deg, var(--accent-cyan-a12), var(--accent-cyan-a03));
  border: 1px solid var(--accent-readable);
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

.test-result.fail {
  background: linear-gradient(135deg, var(--accent-pink-a12), var(--accent-pink-a03));
  border: 1px solid var(--pink-readable);
  color: var(--purple-readable, var(--neon-magenta));
}

.result-icon {
  font-size: 18px;
  font-weight: 900;
  text-shadow: 0 0 10px currentColor;
}

.ai-status {
  padding: 14px 18px;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-card);
}

.status-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 4px 0;
}

.status-label {
  color: var(--text-dim);
  font-family: var(--font-mono);
  font-size: 12px;
  letter-spacing: 0.04em;
}

.status-value {
  display: flex;
  align-items: center;
  gap: 8px;
}

.masked-key {
  padding: 2px 10px;
  background: var(--accent-purple-a12);
  border: 1px solid var(--purple-readable);
  border-radius: 6px;
  font-size: 11px;
  font-family: var(--font-mono);
  color: var(--purple-readable, var(--neon-purple));
}

.key-hint {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  font-size: 12px;
  color: var(--pink-readable, var(--neon-magenta));
  font-family: var(--font-mono);
}

.hint-icon {
  font-size: 16px;
}

.key-hint code {
  padding: 2px 8px;
  background: var(--accent-cyan-a12);
  border: 1px solid var(--accent-readable);
  border-radius: 6px;
  font-size: 11px;
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

/* §5.2 联网搜索配置区块 */
.web-search-section {
  margin-top: 24px;
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.section-header {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
  padding: 10px 0;
}

/* 工具配置区块标题：与现有 config-block 分隔，含描述与提示 */
.section-hint {
  font-size: 12px;
  color: var(--text-soft);
  margin-left: auto;
}

/* 危险按钮：删除条目使用 */
.neon-btn-danger {
  background: var(--bg-glass) !important;
  border: 1px solid var(--pink-readable) !important;
  color: var(--text-bright) !important;
  font-family: var(--font-mono) !important;
  letter-spacing: 0.05em;
  transition: all 0.3s ease !important;
}

.neon-btn-danger:hover:not(.is-disabled) {
  border-color: var(--pink-readable, var(--neon-magenta)) !important;
  color: var(--pink-readable, var(--neon-magenta)) !important;
}

/* 区块标题栏：标题 + 操作按钮横向排列 */
.block-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 14px;
}

/* 子标题栏：仅含操作按钮的次级标题栏（如 MCP 表单模式下的"新增"按钮行） */
.sub-header {
  margin-bottom: 10px;
}

/* MCP 模式切换标签组 */
.mcp-mode-switch {
  display: flex;
  gap: 6px;
}

/* MCP JSON 编辑器提示文本 */
.mcp-json-hint {
  font-size: 12px;
  color: var(--text-soft);
  margin-bottom: 10px;
  line-height: 1.6;
}

.mcp-json-example {
  margin-top: 8px;
  padding: 10px;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: 6px;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-dim);
  overflow-x: auto;
}

.mcp-json-editor {
  font-family: var(--font-mono);
  font-size: 12px;
}

.mcp-json-error {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
  padding: 8px 10px;
  background: var(--accent-magenta-a10);
  border: 1px solid var(--pink-readable);
  border-radius: 6px;
  color: var(--pink-readable, var(--neon-magenta));
  font-size: 12px;
}

.mcp-json-actions {
  display: flex;
  gap: 8px;
  margin-top: 10px;
}

/* 条目列表：多个 MCP/CLI/Scene 配置项垂直堆叠 */
.entry-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.entry-item {
  padding: 12px;
  border: 1px dashed var(--accent-readable);
  border-radius: 10px;
  background: var(--bg-scene);
}

/* 条目内一行：多个输入框 + 开关 + 按钮横向排列，自动换行 */
.entry-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 8px;
  flex-wrap: wrap;
}

.entry-row:last-child {
  margin-bottom: 0;
}

.entry-name {
  flex: 1 1 160px;
  min-width: 140px;
}

.entry-transport {
  flex: 0 0 160px;
}

.entry-timeout {
  flex: 0 0 140px;
}

/* 空状态提示 */
.empty-hint {
  color: var(--text-dim);
  font-size: 12px;
  padding: 16px;
  text-align: center;
  border: 1px dashed var(--accent-readable);
  border-radius: 8px;
}

/* 路由模式说明文本 */
.router-desc {
  margin-top: 8px;
  font-size: 12px;
  color: var(--text-soft);
  padding-left: 4px;
}

/* CLI 测试结果输出 */
.cli-test-result {
  margin-top: 12px;
  padding: 10px;
  border-radius: 8px;
  background: var(--bg-scene);
  border: 1px solid var(--accent-readable);
  font-family: var(--font-mono);
  font-size: 12px;
  max-height: 240px;
  overflow-y: auto;
}

.cli-test-result pre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-all;
}

.cli-test-result.ok {
  border-color: var(--accent-readable);
}

.cli-test-result.fail {
  border-color: var(--pink-readable);
}

.cli-test-result .error-output {
  color: var(--pink-readable, var(--neon-magenta));
}

/* 禁用态：场景规则在非 keyword 模式下灰显 */
.config-block.disabled {
  opacity: 0.5;
  pointer-events: none;
}

.config-block.disabled .block-header {
  pointer-events: none;
}

/* ============================================================
 * QQ 导入配置 Tab 样式
 * 复用现有 CSS 变量保持视觉一致
 * ============================================================ */

.qq-section {
  display: flex;
  flex-direction: column;
  gap: 24px;
  padding: 8px 4px;
}

.qq-section .section-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
  padding-bottom: 14px;
  border-bottom: 1px dashed var(--purple-readable);
}

.qq-section .section-tag {
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  letter-spacing: 2px;
  display: block;
  margin-bottom: 4px;
}

.qq-section h3 {
  margin: 0 0 4px;
  font-family: var(--font-display);
  font-size: 18px;
  color: var(--text-bright);
}

.qq-section p {
  margin: 0;
  font-size: 12px;
  color: var(--text-soft);
}

.qq-block {
  padding: 16px 18px;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-card);
}


.block-hint {
  font-size: 11px;
  color: var(--text-dim);
  font-weight: 400;
  font-family: var(--font-mono);
}

/* 噪声规则列表 */
.noise-rules {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.noise-rule-item {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 12px;
  background: var(--accent-purple-a05);
  border: 1px solid var(--purple-readable);
  border-radius: 8px;
}

.rule-label {
  font-size: 12px;
  color: var(--text-base);
}

.rule-label code {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  background: var(--accent-cyan-a10);
  padding: 2px 6px;
  border-radius: 4px;
  margin-right: 6px;
}

/* 脱敏正则表单 */
.privacy-patterns {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.pattern-row {
  display: flex;
  align-items: center;
  gap: 12px;
}

.pattern-label {
  width: 80px;
  font-size: 12px;
  color: var(--text-base);
  flex-shrink: 0;
}

.pattern-input {
  flex: 1;
}

.pattern-input :deep(.el-input__inner) {
  font-family: var(--font-mono);
  font-size: 12px;
}

/* 抽取模型参数表单 */
.extract-grid {
  display: flex;
  flex-direction: column;
  gap: 14px;
}


.form-row label {
  width: 110px;
  font-size: 12px;
  color: var(--text-base);
  flex-shrink: 0;
}

.form-row .el-input,
.form-row .el-input-number {
  width: 240px;
  flex-shrink: 0;
}

.form-row-inline label {
  width: auto;
  flex-shrink: 1;
}

.form-hint {
  font-size: 11px;
  color: var(--text-dim);
  font-family: var(--font-mono);
}

.qq-actions {
  display: flex;
  justify-content: flex-end;
  padding-top: 8px;
  border-top: 1px dashed var(--purple-readable);
  gap: 10px;
  align-items: center;
}

/* 脏表单指示器 */
.dirty-indicator {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--purple-readable, var(--neon-magenta));
  padding: 4px 10px;
  background: var(--accent-pink-a10);
  border: 1px solid var(--pink-readable);
  border-radius: var(--radius-pill);
  letter-spacing: 0.03em;
}

/* 正则校验状态指示器 */
.pattern-status {
  flex-shrink: 0;
  width: 24px;
  text-align: center;
  font-size: 11px;
  font-weight: 700;
  font-family: var(--font-mono);
}
.pattern-status.valid {
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}
.pattern-status.invalid { color: var(--pink-readable, var(--neon-pink)); }

.pattern-input.pattern-valid :deep(.el-input__inner) {
  border-color: var(--accent-readable) !important;
  box-shadow: 0 0 4px var(--accent-cyan-a20) !important;
}
.pattern-input.pattern-invalid :deep(.el-input__inner) {
  border-color: var(--pink-readable) !important;
  box-shadow: 0 0 4px var(--accent-pink-a30) !important;
}

/* ============================================================
   FR-14-2 Prompt IDE 样式
   为什么用 CSS 变量：遵循项目硬约束（主题切换适配）
   布局：左列表 + 中编辑器 + 右预览 三栏 grid，底部试运行跨三列
   ============================================================ */

.prompt-ide-section {
  display: grid;
  /* 列表横向铺满顶部；编辑/预览两栏共享剩余宽度。
     原 240 + 1fr + 1fr 在 1440 下每栏仅 ~300px，Markdown 每行被切成 20 余字，不适合编辑。 */
  grid-template-columns: minmax(0, 1.35fr) minmax(280px, 1fr);
  grid-template-rows: auto auto auto;
  gap: 16px;
  margin-top: 8px;
}

.prompt-list-container,
.prompt-editor-container,
.prompt-preview-container {
  background: var(--bg-card);
  border: var(--border-glass);
  border-radius: var(--radius-input);
  padding: 14px 16px;
  backdrop-filter: var(--blur);
  min-height: 420px;
  max-height: 600px;
  overflow-y: auto;
}

/* 文件列表改为顶部横排；编辑器/预览各占一列，避免三栏把正文压成窄条 */
.prompt-list-container {
  grid-column: 1 / -1;
  display: flex;
  flex-direction: column;
  min-height: auto;
  max-height: none;
}

.prompt-editor-container {
  grid-column: 1;
  min-height: 520px;
}

.prompt-preview-container {
  grid-column: 2;
  min-height: 520px;
}

.test-run-section {
  grid-column: 1 / -1;
  background: var(--bg-card);
  border: var(--border-glass);
  border-radius: var(--radius-input);
  padding: 14px 16px;
  backdrop-filter: var(--blur);
}

@media (max-width: 1100px) {
  .prompt-ide-section {
    grid-template-columns: minmax(0, 1fr);
  }
  .prompt-editor-container,
  .prompt-preview-container {
    grid-column: 1 / -1;
    min-height: 380px;
    max-height: 520px;
  }
}


.prompt-list {
  display: flex;
  flex-direction: row;
  flex-wrap: wrap;
  gap: 8px;
}

.prompt-item {
  flex: 1 1 180px;
  min-width: 160px;
  padding: 10px 12px;
  border-radius: var(--radius-input);
  border: 1px solid transparent;
  cursor: pointer;
  transition: all 0.2s ease;
}

.prompt-item:hover {
  background: var(--accent-cyan-a10);
  border-color: var(--accent-readable);
}

.prompt-item.active {
  background: var(--accent-purple-a20);
  border-color: var(--purple-readable);
}

.prompt-item .prompt-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-base);
  margin-bottom: 4px;
}

.prompt-item .prompt-desc {
  font-size: 11px;
  color: var(--text-soft);
  line-height: 1.4;
}

.prompt-editor-container .action-bar,
.prompt-preview-container .action-bar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
  padding-bottom: 8px;
  border-bottom: 1px dashed var(--border-glass);
}

.prompt-meta {
  flex: 1;
  min-width: 0;
}

.prompt-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-bright);
  margin: 0 0 4px 0;
}

.prompt-editor-container .prompt-desc,
.prompt-preview-container .prompt-desc {
  font-size: 12px;
  color: var(--text-soft);
  margin: 0;
  line-height: 1.4;
}


.editor-placeholder {
  padding: 48px 16px;
  text-align: center;
  color: var(--text-soft);
  font-size: 13px;
}

.preview-content {
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-base);
  overflow-y: auto;
  max-height: 500px;
}

.test-actions {
  display: flex;
  gap: 8px;
}

.test-input {
  margin-bottom: 12px;
}

.test-results {
  min-height: 80px;
  padding: 12px;
  background: var(--bg-scene);
  border-radius: var(--radius-input);
  border: var(--border-glass);
  font-size: 13px;
}

.test-error {
  color: var(--purple-readable, var(--neon-pink));
  padding: 8px;
  background: var(--accent-pink-a10);
  border-radius: var(--radius-input);
}

.test-running {
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  padding: 8px;
}

.test-empty {
  color: var(--text-soft);
  text-align: center;
  padding: 16px;
}

.test-events {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 12px;
}

.event-item {
  padding: 8px 10px;
  background: var(--bg-card);
  border-left: 3px solid var(--accent-readable);
  border-radius: var(--radius-input);
  font-size: 12px;
}

.event-step {
  font-weight: 600;
  color: var(--text-base);
  margin-bottom: 2px;
}

.event-message {
  color: var(--text-soft);
  line-height: 1.4;
}

.test-pages {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px dashed var(--border-glass);
}

.pages-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-base);
  margin-bottom: 6px;
}

.pages-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.page-item {
  padding: 4px 8px;
  font-size: 12px;
  color: var(--text-soft);
  background: var(--bg-card);
  border-radius: var(--radius-input);
}

/* ===== 数据迁移（T00332）===== */
.migrate-file-row {
  display: flex;
  align-items: center;
  gap: 12px;
}

/* 隐藏原生文件选择框，仅保留其触发能力 */
.migrate-file-input {
  display: none;
}

/* 用仿按钮样式触发文件选择（label 指向隐藏 input） */
.migrate-file-trigger {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-width: 104px;
  white-space: nowrap;
  padding: 6px 14px;
  font-size: 12px;
  font-family: var(--font-mono);
  color: var(--text-bright);
  background: var(--bg-card);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-input);
  cursor: pointer;
  transition: all 0.2s;
}

.migrate-file-trigger:hover {
  border-color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

.migrate-file-name {
  font-size: 12px;
  color: var(--text-soft);
  max-width: 280px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.migrate-result {
  margin-top: 16px;
  padding: 12px 16px;
  border-radius: var(--radius-input);
  border: 1px solid var(--purple-readable);
  background: var(--bg-card);
}

.migrate-result.ok {
  border-color: var(--success, #67c23a);
}

.migrate-result.warn {
  border-color: var(--warning, #e6a23c);
}

.result-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-bright);
}

.result-details {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.result-detail-item {
  font-size: 12px;
  color: var(--text-soft);
  font-family: var(--font-mono);
}
</style>
