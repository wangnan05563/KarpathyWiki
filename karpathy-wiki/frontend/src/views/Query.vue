<script setup lang="ts">
import { API_BASE, resolveMediaUrl } from '../utils/apiBase';
import { ref, computed, nextTick, watch, onMounted, onBeforeUnmount } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Promotion, VideoPause, Menu, Loading } from '@element-plus/icons-vue';
// T01629：统一弹窗（居中对话框 / 遮罩 / 动效规格全站一致）
import AppModal from '../components/AppModal.vue';
import ConversationSidebar from '../components/ConversationSidebar.vue';
import AttachmentUploader from '../components/AttachmentUploader.vue';
import InputToolbar from '../components/InputToolbar.vue';
// T02478（PRD X7）：发送/停止这对主 CTA 改为「图标 + 文字」，不再走纯图标按钮组件
// FR-23 思考过程折叠：模型 <think> 内容面板（纯文本渲染，会话级展开记忆）
import ThinkFoldPanel from '../components/ThinkFoldPanel.vue';
// FR-21 引用溯源：[n] 角标解析 + 引用浮层（chunk 原文/高亮/打开页面）
import CitationText from '../components/CitationText.vue';
import CitationModal from '../components/CitationModal.vue';
import ThinkingBlock from '../components/ThinkingBlock.vue';
// T05743 P1：豆包同款消息气泡（四类块 + 流光 + 打字机），仅用于流式中的 assistant 轮
import MessageBubble from '../components/message/MessageBubble.vue';
import { readBubbleMode, type BubbleMode } from '../utils/bubbleMode';
// 意图澄清卡片：问题有歧义时后端中断提问，列出解读选项供用户确认后继续
import ClarifyCard from '../components/ClarifyCard.vue';
// §X-1 步骤级追踪面板：渲染每步耗时分解，定位长耗时瓶颈
import QueryTracePanel from '../components/QueryTracePanel.vue';
import ModelSelector from '../components/ModelSelector.vue';
import RefsList from '../components/RefsList.vue';
import MessageToolbar from '../components/MessageToolbar.vue';
// T02824：消息级朗读（FR-QRY-06）——MessageToolbar 的朗读按钮驱动 ttsStore，
// 底部迷你控制器随 state 浮现（TtsController 自带 v-if，idle 时不占位）
import TtsController from '../components/TtsController.vue';
// FR-09-2 多模态输出卡片：渲染 mindmap/faq/timeline 结构化输出
import MultimodalOutputCard from '../components/MultimodalOutputCard.vue';
// T00265：消息气泡右下角上下文占用徽章（圆环进度 + 悬浮详情 + 压缩）
import ContextUsageBadge from '../components/ContextUsageBadge.vue';
import { useQueryStore, ALL_OUTPUT_MODES, OUTPUT_MODE_LABELS, type OutputMode, ALL_MIDDLEWARES, MIDDLEWARE_LABELS, type Middleware } from '../stores/query';
import { useAuthStore } from '../stores/auth';
import { useConversationsStore, getLastActiveConversationId, setLastActiveConversationId } from '../stores/conversations';
import { useModelStore } from '../stores/model';
import { useAttachmentsStore } from '../stores/attachments';
// 消息输入框个人偏好（按用户隔离）：字体大小 / 主题 / 快捷回复 / 历史偏好 / 回车发送 / 紧凑模式
import { useInputBoxSettings } from '../stores/inputBoxSettings';
import { dbGet, CHAT_STORES } from '../services/chatDb';
// 按用户隔离配置（BYOK 代理）：每次请求携带当前用户的 AI/搜索/工具配置，
// 后端用其覆盖服务端共享配置，密钥仅存客户端、不落服务端磁盘。
import {
  loadAiUserConfigForPreset,
  loadSearchUserConfig,
  loadToolsUserConfig,
  // T04066 问答语义检索：由已解析的 aiCfg 派生 embedding 配置（与搜索页同一判定口径）
  embeddingConfigFromAi,
  type AiUserConfig,
} from '../services/userConfig';
// 媒体生成（生图/视频）用户 BYOK 配置：生图/视频生成时随请求透传用户自己的配置
import { loadMediaUserConfig } from '../services/mediaConfig';
import { apiErrorMessage } from '../utils/apiError';
import { renderMarkdown } from '../utils/markdown';
import { AUTO_MODEL, resolveAutoPresetForUser } from '../utils/autoModel';
import { FOLLOWUP_LABEL } from '../utils/labels';
import { consumeQuerySSEResumable } from '../utils/sse';
import { decideEnqueue, takeQueued, type ChatQueue } from '../utils/chatQueue';
import { useChatAutoScroll } from '../composables/useChatAutoScroll';
import type { Attachment, Reference, LlmPreset, ChatMessage } from '../types';
import { STORAGE_KEYS } from '../constants/storageKeys';

// F-3.2 图片点击放大预览：v-html 内容不经过 Vue 编译，无法绑定 Vue 事件，需事件委托
// 参考 MarkdownRenderer.vue 同款实现模式：监听根元素 click，target.tagName === 'IMG' 触发预览
const previewSrc = ref('');
const previewVisible = ref(false);
const handleImgClick = (e: MouseEvent) => {
  const target = e.target as HTMLElement;
  if (target.tagName === 'IMG') {
    e.preventDefault();
    previewSrc.value = (target as HTMLImageElement).src;
    previewVisible.value = true;
  }
};

// F-3.7 代码块复制：事件委托捕获 .code-copy-btn 点击，从兄弟 pre > code 取 textContent
// 为什么从 DOM 取而非 data 属性：避免长代码 HTML 转义/属性大小限制
async function copyCodeToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && globalThis.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}
const handleCodeCopyClick = async (e: MouseEvent) => {
  const target = e.target as HTMLElement;
  // 命中复制按钮或其子节点
  const btn = target.closest('[data-action="copy-code"]') as HTMLElement | null;
  if (!btn) return;
  e.preventDefault();
  // 从兄弟 pre > code 取原始代码
  const wrapper = btn.closest('.code-block-wrapper');
  const codeEl = wrapper?.querySelector('pre code');
  if (!codeEl) return;
  const code = codeEl.textContent || '';
  const ok = await copyCodeToClipboard(code);
  ElMessage[ok ? 'success' : 'warning'](ok ? '已复制代码' : '复制失败，请手动选择');
};

// F-3.8 [1] 引用编号锚点点击：事件委托捕获 .ref-anchor 点击，阻止默认导航，改为平滑滚动到 ref 卡片
// 为什么阻止默认：默认 #ref-N 会跳到 id=ref-N 元素但无滚动动画，体验突兀
// 为什么需要展开折叠：ref 卡片可能折叠隐藏，需先展开 RefsList 再滚动
const handleRefAnchorClick = (e: MouseEvent) => {
  const target = e.target as HTMLElement;
  const anchor = target.closest('.ref-anchor') as HTMLElement | null;
  if (!anchor) return;
  e.preventDefault();
  const refNum = anchor.dataset.ref;
  if (!refNum) return;
  // 找到本条 assistant 消息对应的 refs-list（位于同一消息容器内）
  const msgContainer = anchor.closest('.msg-bubble, .message');
  if (!msgContainer) return;
  const refsList = msgContainer.querySelector('.refs-list');
  if (!refsList) return;
  // 若 refs-list 已折叠，先展开（点击 toggleExpanded 等价行为）
  // 为什么用属性检查：Vue 渲染的 .refs-body v-if="expanded" 不在 DOM 时需触发展开
  let refsBody = refsList.querySelector('.refs-body');
  if (!refsBody) {
    // 折叠态：点击 header 触发 toggleExpanded
    const header = refsList.querySelector('.refs-header') as HTMLElement | null;
    header?.click();
  }
  // 等 Vue 重新渲染 refs-body 后再滚动（nextTick 等价）
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const targetEl = msgContainer.querySelector(`#ref-${refNum}`) as HTMLElement | null;
      targetEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      // 闪烁高亮目标卡片，让用户感知跳转位置
      if (targetEl) {
        targetEl.classList.add('ref-flash');
        setTimeout(() => targetEl.classList.remove('ref-flash'), 1500);
      }
    });
  });
};

// §2.1 Query.vue 完整重构：集成侧栏/模型选择/附件/工具栏/思考块/引用列表/追问。
// 设计参考：知识库问答AI对话流详细设计说明书 §2.1.2 / §2.1.3
const store = useQueryStore();
const authStore = useAuthStore();
const conversationsStore = useConversationsStore();
// 输入框个人偏好 store（按用户隔离）：字体大小 / 主题 / 快捷回复 / 历史偏好 / 回车发送 / 紧凑模式
const inputBoxStore = useInputBoxSettings();

// 登录态变化（登录 / 登出 / 切换账户 / restoreSession 完成）后重新按 owner 隔离加载会话，
// 避免挂载时 auth 尚未就绪导致侧栏停在未过滤快照（多账户隔离防御）。
// 顺序与移动端 MobileShell.vue 对齐：① 先清空内存问答缓冲（messages + currentThreadId），
// 阻断上一账户问答在窗口残留可见与 threadId 串台；② 再 resetSession() 作废会话作用域
// （currentConversationId / scopedOwnerId）；③ 最后 loadConversations() 按新 ownerId 隔离加载。
// ① 为移动端同源修复的防御性双保险（resetSession 内部虽已调 useQueryStore().reset()，
// 桌面端显式补一行 store.reset() 防止后续重构误删内部调用导致回退）。
watch(
  () => authStore.user?.id,
  async () => {
    // ① 清空内存问答窗口（与移动端 queryStore.reset() 对齐）
    store.reset();
    try {
      conversationsStore.resetSession();
      await conversationsStore.loadConversations();
    } catch {
      // IndexedDB 不可用时静默降级
    }
    // 输入框偏好同样按用户隔离：账户切换 / 登出时先同步重置为默认，再按新 userId 异步加载
    // （applyForUser 内部自带重置 + 竞态防护，阻断上一账户字体/主题/快捷回复残留到下一账户）
    inputBoxStore.applyForUser(authStore.user?.id);
  },
);
const modelStore = useModelStore();
const attachmentsStore = useAttachmentsStore();

// FR-12 AI 伙伴预设：从 /api/ai/config 加载 skills 列表与当前 activeSkill
const skills = ref<Array<{ id: string; name: string; description?: string; enabled?: boolean }>>([]);
const activeSkillId = ref(localStorage.getItem(STORAGE_KEYS.ACTIVE_SKILL) || '');

async function loadSkills() {
  try {
    const res = await authStore.authFetch(`${API_BASE}/ai/config`);
    if (!res.ok) return;
    const cfg = await res.json() as { skills?: typeof skills.value; activeSkill?: string };
    skills.value = cfg.skills?.filter((s) => s.enabled) ?? [];
    // 优先用后端保存的 activeSkill；后端无记录时回退本地 localStorage（保证刷新后保留选择）
    const saved = cfg.activeSkill ?? (localStorage.getItem(STORAGE_KEYS.ACTIVE_SKILL) || '');
    // T02917：被禁用的伙伴不得继续显示为「已选」——后端此时也不会加载它的指令
    activeSkillId.value = skills.value.some((s) => s.id === saved) ? saved : '';
  } catch { /* skills 加载失败不阻断主流程 */ }
}

async function handleSkillChange(skillId: string) {
  try {
    await authStore.authFetch(`${API_BASE}/ai/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activeSkill: skillId }),
    });
    const preset = skills.value.find((s) => s.id === skillId);
    if (preset) {
      ElMessage.success(`AI 伙伴：${preset.name}`);
    } else {
      ElMessage.success('已切换到默认模式');
    }
    // 持久化当前 AI 伙伴选择，跨刷新保留
    try {
      if (skillId) localStorage.setItem(STORAGE_KEYS.ACTIVE_SKILL, skillId);
      else localStorage.removeItem(STORAGE_KEYS.ACTIVE_SKILL);
    } catch { /* 写入失败静默降级 */ }
  } catch (err) {
    ElMessage.error('伙伴切换失败：' + (err as Error).message);
    // 回滚 UI
    activeSkillId.value = '';
  }
}

// F-3.10 progress 事件展示文案：后端 step 英文枚举 → 前端中文友好提示
const searchProgressLabel = computed(() => {
  const step = store.searchProgress?.step;
  if (step === 'searching') return '正在联网搜索...';
  if (step === 'fetching') return '正在抓取网页...';
  if (step === 'done') return '联网搜索完成';
  return step || '';
});

const inputQuestion = ref('');
const chatBodyRef = ref<HTMLDivElement | null>(null);
// T05743 P1：气泡模式开关。默认 v2（旧后端也能看到新气泡）；
// localStorage 置 legacy 或 URL ?bubble=legacy 可一键回滚到旧渲染，便于线上排障。
// T05745 P3：解析逻辑抽到 utils/bubbleMode.ts，与 FloatingChat/MobileQuery 共用。
const bubbleMode = ref<BubbleMode>(readBubbleMode());
// done 后 currentTurn 保留 700ms；同一 id 的消息先隐藏，避免「淡出气泡 + 已落库气泡」双份渲染
function isFadingMessage(msg: ChatMessage): boolean {
  return bubbleMode.value === 'v2' && !!store.currentTurn && msg.id === store.currentTurn.id;
}
let abortController: AbortController | null = null;
// 编辑重发：正在编辑的消息索引与其草稿文本；editingIdx===idx 时该 user 气泡渲染为可编辑态
const editingIdx = ref<number | null>(null);
const editingText = ref('');
// Nit2：编辑态 textarea 的组件内 ref，替代全局 document.querySelector 聚焦（FR-044 选择器稳定性）。
// focus 标为可选：el-input 经 defineExpose 暴露 focus（真机有效）；测试中对 ElementPlus 组件 stub 时，
// 实例无 focus 方法，用 ?.focus?.() 静默跳过，避免 nextTick 回调抛 Unhandled Rejection。
const editInputRef = ref<{ focus?: () => void } | null>(null);
// 主输入框 ref：首屏自动聚焦、点击空态建议/追问后回焦，减少一次多余点击。
const queryInputRef = ref<{ focus?: () => void } | null>(null);

function applySuggestion(text: string) {
  inputQuestion.value = text;
  void nextTick(() => queryInputRef.value?.focus?.());
}

// 问答超时机制：LLM 长时间无响应时自动中断，避免用户卡在"正在思考"
// 为什么 120 秒：覆盖 MCP 扩展工具加载（最多 30s，已并行优化）+ LLM 首字节延迟（5-15s）
//   + 深度思考模式推理时间（30-60s），同时避免无限等待。
// 历史：原 60s 阈值在 MCP 服务器串行加载时（2×30s=60s）刚好被触发，
//   导致 AI 实际有回复但前端已超时中断，用户感知"AI 未回复信息"。
const QUESTION_TIMEOUT_MS = 120_000;
let questionTimeoutId: ReturnType<typeof setTimeout> | null = null;
// 意图澄清：用户选择解读后正在重发确认后的问答（ClarifyCard 显示加载态，禁重复点击）
const clarifyResending = ref(false);
// T02462（Q2）：流式期间排队的下一问。组件内用 ref 适配纯函数 ChatQueue 接口，
// 既保持模板响应式（显示排队提示），又把入队/出队决策交给可单测的 util。
const queuedQuestion = ref<string | null>(null);
const chatQueue: ChatQueue = {
  get queued() {
    return queuedQuestion.value;
  },
  set queued(v: string | null) {
    queuedQuestion.value = v;
  },
};
// 澄清选择处理：携澄清上下文重发同一问题（不重复 push user 消息）。
// 后端会基于确认的意图继续；若仍歧义且轮次未耗尽会再次下发新卡片覆盖，否则正常产出答案。
function handleClarifySelect(choiceIndex: number) {
  const clarification = store.currentClarification;
  if (!clarification || clarifyResending.value) return;
  clarifyResending.value = true;
  // 立刻重发。失败/中止时 store 侧会清卡片（handleError/stopLoading），此处复位 resending
  const question = clarification.question;
  sendQuestion(question, {
    clarifyId: clarification.id,
    choiceIndex,
    threadId: clarification.threadId ?? null,
  }).catch(() => {
    clarifyResending.value = false;
  });
}
// 放弃澄清（换个问法）：清卡片并解除 loading，用户可重新输入
function handleClarifyDismiss() {
  clarifyResending.value = false;
  store.clearClarification();
}
// 以"最近一次收到 SSE 数据"为基准的滑动窗口超时：
// 每次重置都清空旧定时器并重启一个 120s 定时器；只要连续 120s 无任何数据才触发超时中断。
// 调用点：请求发起时（resetQuestionTimeout）+ SSE 每收到一个数据块（经由 consumeQuerySSE 的 onActivity）。
function resetQuestionTimeout() {
  if (questionTimeoutId) clearTimeout(questionTimeoutId);
  questionTimeoutId = setTimeout(() => {
    if (abortController && !abortController.signal.aborted) {
      abortReason = 'timeout';
      abortController.abort();
    }
  }, QUESTION_TIMEOUT_MS);
}
// 标记本次中断的原因，供 finally 分支区分用户停止 / 超时 / 正常完成 / 编辑重发
let abortReason: 'user' | 'timeout' | 'edit' | null = null;
// 编辑重发：当前回复被终止后，需丢弃被编辑的 user 消息及其后续并重发的缓存
let pendingResendQuestion: string | null = null;
let pendingResendIdx: number | null = null;
// S3 兜底定时器阈值：abort 后等待 sendQuestion.finally 消费 pendingResend 的最长时间，
// 超时则主动触发重发。不宜过短（正常 abort→finally 通常数百毫秒内完成），也不宜过长（否则失效观感明显）。
const EDIT_RESEND_FALLBACK_MS = 3000;
// S3 兜底定时器句柄：编辑重发走「abort 后等 finally」时，若传输层吞掉中断致 finally 未执行，
// 此定时器主动触发重发，避免编辑功能静默失效；在 triggerResend 内被清理（幂等）。
let editResendFallbackTimer: ReturnType<typeof setTimeout> | null = null;

// F-3.11 二态侧栏：expanded(280px) / hidden(0,完全隐藏，仅浮动展开按钮)
// 为什么改二态：原三态 expanded→collapsed→hidden 需点两次才能完全折叠，
//   用户需求"折叠一步到位"——一次点击直接从展开到完全隐藏，释放全部水平空间给聊天区
// 状态持久化到 localStorage，刷新后保留
type SidebarState = 'expanded' | 'hidden';
const sidebarState = ref<SidebarState>(
  (localStorage.getItem(STORAGE_KEYS.SIDEBAR_STATE) as SidebarState) || 'expanded'
);
function setSidebarState(state: SidebarState) {
  sidebarState.value = state;
  localStorage.setItem(STORAGE_KEYS.SIDEBAR_STATE, state);
}
// 二态循环：expanded ↔ hidden，一次点击即折叠到位
function toggleSidebar() {
  setSidebarState(sidebarState.value === 'expanded' ? 'hidden' : 'expanded');
}
// F-3.11 Ctrl+B 快捷键：全局监听，二态切换（expanded ↔ hidden）
// 为什么用 keydown 而非 keystroke：Ctrl+B 是浏览器默认"加粗"快捷键，需 preventDefault 屏蔽
function handleGlobalKeydown(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.key === 'b') {
    e.preventDefault();
    toggleSidebar();
  }
}

// F-3.4 工具栏模式（SRS F-3.4 工具清单）
// v3.2 移除 web/deep 独立按钮：与中间件多选 web_search/deep_thinking 重复，统一由中间件配置
// v3.1 调整：移除"更多"下拉（more 工具与 secondaryTools 整体删去）。
//   AI 伙伴选择器挪到高级设置面板，避免"点开工具再下拉"的二次操作。工具栏视觉更清爽。
// v3.0.0 范围：
//   - fast/write/translate：mode 字段传递，后端按需处理
//   - ppt/image：设置 outputMode 为 ppt/image，走 query SSE 流生成
//   - video：打开独立视频生成对话框（异步任务，不走 SSE 流）
const activeMode = ref('');
const toolbarTools = [
  { key: 'fast', label: '快速' },
  { key: 'write', label: '帮我写作' },
  { key: 'ppt', label: 'PPT 生成' },
  { key: 'image', label: '图像生成' },
  { key: 'video', label: '视频生成' },
  { key: 'translate', label: '翻译' },
];
// FR-09-2 多模态输出模式：默认 'normal'，可选 'mindmap' / 'faq' / 'timeline' / 'image' / 'ppt'
// 为什么独立于 activeMode：activeMode 控制 LLM 行为（web/deep），outputMode 控制输出结构化格式
// 两者正交：用户可同时选 'deep' + 'mindmap' 深度思考并输出思维导图
// v3 扩展：image 走 Agnes Image API 生成图像，ppt 走 LLM 生成 Marp Markdown
const outputMode = ref<'normal' | 'mindmap' | 'faq' | 'timeline' | 'image' | 'ppt'>(
  (localStorage.getItem(STORAGE_KEYS.OUTPUT_MODE) as
    | 'normal' | 'mindmap' | 'faq' | 'timeline' | 'image' | 'ppt'
    | null) || 'normal',
);
const outputModeOptions = [
  { value: 'normal', label: '普通' },
  { value: 'mindmap', label: '思维导图' },
  { value: 'faq', label: 'FAQ' },
  { value: 'timeline', label: '时间线' },
  { value: 'image', label: '图像' },
  { value: 'ppt', label: 'PPT' },
] as const;
function handleOutputModeChange(val: 'normal' | 'mindmap' | 'faq' | 'timeline' | 'image' | 'ppt') {
  outputMode.value = val;
  // 持久化思维导图/FAQ 等多模态模式到 localStorage，跨刷新保留（避免"设置没保存"的观感）
  try {
    localStorage.setItem(STORAGE_KEYS.OUTPUT_MODE, val);
  } catch { /* 写入失败静默降级 */ }
}
// v2: 多输出模式多选切换。点击复选框/下拉项时切换模式。
// 为什么用 stopPropagation：避免 el-dropdown-item 默认行为与 checkbox 冲突（重复触发）
function handleToggleOutputMode(mode: OutputMode) {
  store.toggleOutputMode(mode);
}
// v2: 提示用户当前开启了哪些模式，鼠标 hover trigger 按钮时显示
const outputModesTooltip = computed(() => {
  const enabled = store.outputModes
    .map((m) => OUTPUT_MODE_LABELS[m])
    .join('、');
  return `已开启：${enabled || '（无）'}`;
});
// 中间件多选切换：与 handleToggleOutputMode 模式一致，委托 store.toggleMiddleware
function handleToggleMiddleware(mw: Middleware) {
  store.toggleMiddleware(mw);
}
// 中间件 tooltip：提示用户当前启用了哪些中间件
const middlewaresTooltip = computed(() => {
  const enabled = store.middlewares
    .map((m) => MIDDLEWARE_LABELS[m])
    .join('、');
  return `已启用：${enabled || '（无）'}`;
});
// 点击同一工具切换为关闭；点击不同工具切换为该模式
// v3 扩展：ppt/image 工具联动 outputMode（设置后发送问答时透传到后端），
//          video 工具打开独立对话框（不走 SSE 流，异步轮询任务状态）
function handleSelectMode(mode: string) {
  // video 走独立对话框，不切换 activeMode
  if (mode === 'video') {
    videoDialogVisible.value = true;
    return;
  }
  // ppt/image 工具：联动 outputMode，再次点击关闭时恢复 normal
  if (mode === 'ppt' || mode === 'image') {
    if (activeMode.value === mode) {
      // 再次点击关闭：恢复 normal
      activeMode.value = '';
      outputMode.value = 'normal';
    } else {
      activeMode.value = mode;
      outputMode.value = mode;
    }
    return;
  }
  activeMode.value = activeMode.value === mode ? '' : mode;
}

// v3 视频生成对话框：独立于 query SSE 流，走 POST /api/media/video + 轮询 GET /api/media/video/:taskId
// 为什么独立：视频生成需数分钟，超出 query SSE 60 秒超时，走异步任务 + 前端轮询
const videoDialogVisible = ref(false);
const videoPrompt = ref('');
const videoTaskId = ref('');
const videoStatus = ref<'idle' | 'queued' | 'processing' | 'completed' | 'failed'>('idle');
const videoProgress = ref(0);
const videoUrl = ref('');
const videoError = ref('');
let videoPollTimer: ReturnType<typeof setInterval> | null = null;

// 提交视频生成任务：POST /api/media/video 创建任务，成功后启动轮询
// 会话级一次性友好提示 flag：仅当用户未配置个人视频服务时提示一次，避免每次生成都打扰
let mediaVideoHintShown = false;
// 生图一次性提示 flag：仅当用户未配置个人生图服务时提示一次，避免每次生图都打扰
let mediaImageHintShown = false;
// LLM 未配置一次性提示 flag：问答已改为纯 BYOK，未配置个人 API 时后端会拒绝请求。
// 仅提示一次避免每次问答都重复打扰，提示文案直接指向配置入口，不再暗示可降级共享。
let missingAiHintShown = false;
async function submitVideoTask() {
  const prompt = videoPrompt.value.trim();
  if (!prompt) {
    ElMessage.warning('请输入视频描述');
    return;
  }
  videoStatus.value = 'queued';
  videoProgress.value = 0;
  videoError.value = '';
  videoUrl.value = '';
  videoTaskId.value = '';

  // 视频 BYOK：用户已配置个人视频服务则透传（model/key/尺寸/时长），否则后端回退服务端共享配置。
  // 为什么每次读取不缓存：取最新配置，用户改完「配置中心 → AI 服务」后下次生成即生效。
  const uid = authStore.user?.id || 'guest';
  const mediaCfg = await loadMediaUserConfig(uid);
  const videoConfig = mediaCfg.video.apiKey ? mediaCfg.video : undefined;
  if (!videoConfig && !mediaVideoHintShown) {
    mediaVideoHintShown = true;
    ElMessage.warning('当前未配置个人视频服务，将使用系统共享配置（可能有排队或调用限制）。建议在「配置中心 → AI 服务」配置你自己的视频服务以获得更稳定的体验。');
  }

  try {
    const resp = await authStore.authFetch(`${API_BASE}/media/video`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, ...(videoConfig ? { mediaConfig: { video: videoConfig } } : {}) }),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || `HTTP ${resp.status}`);
    }
    videoTaskId.value = data.taskId;
    videoStatus.value = data.status || 'processing';
    // 启动轮询（5 秒间隔，与后端 60/min 限流匹配）
    startVideoPolling();
  } catch (err) {
    videoStatus.value = 'failed';
    videoError.value = err instanceof Error ? err.message : String(err);
    ElMessage.warning(apiErrorMessage('视频生成任务创建失败', err));
  }
}

// 轮询视频任务状态：GET /api/media/video/:taskId
// 为什么用 setInterval 而非递归 setTimeout：轮询间隔固定，setInterval 语义更清晰
function startVideoPolling() {
  stopVideoPolling();
  videoPollTimer = setInterval(async () => {
    if (!videoTaskId.value) return;
    try {
      const resp = await authStore.authFetch(`${API_BASE}/media/video/${videoTaskId.value}`);
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${resp.status}`);
      }
      videoStatus.value = data.status;
      videoProgress.value = data.progress ?? 0;
      if (data.status === 'completed' && data.url) {
        videoUrl.value = data.url;
        stopVideoPolling();
      } else if (data.status === 'failed') {
        videoError.value = data.error || '视频生成失败';
        stopVideoPolling();
      }
    } catch (err) {
      // 轮询单次失败不终止，继续重试（网络抖动场景）
      videoError.value = err instanceof Error ? err.message : String(err);
    }
  }, 5000);
}

function stopVideoPolling() {
  if (videoPollTimer) {
    clearInterval(videoPollTimer);
    videoPollTimer = null;
  }
}

// 关闭视频对话框：停止轮询并重置状态
function closeVideoDialog() {
  stopVideoPolling();
  videoDialogVisible.value = false;
  videoPrompt.value = '';
  videoTaskId.value = '';
  videoStatus.value = 'idle';
  videoProgress.value = 0;
  videoUrl.value = '';
  videoError.value = '';
}

// 重置视频对话框状态但保持对话框打开：允许用户在完成后点击"重新生成"
// 为什么独立于 closeVideoDialog：closeVideoDialog 会关闭对话框，而重新生成需保持打开
function resetVideoDialog() {
  stopVideoPolling();
  videoTaskId.value = '';
  videoStatus.value = 'idle';
  videoProgress.value = 0;
  videoUrl.value = '';
  videoError.value = '';
}

// 附件 id 列表（绑定 AttachmentUploader，提交后清空）
const pendingAttachmentIds = ref<string[]>([]);
function handleAddAttachment(id: string) {
  pendingAttachmentIds.value.push(id);
}
function handleRemoveAttachment(id: string) {
  pendingAttachmentIds.value = pendingAttachmentIds.value.filter(i => i !== id);
}

// 自动贴底滚动（流式输出场景）：逐 token 滚动输出 + 自动下拉展示。
// 新消息（用户问题 / 完成答案）强制贴底；流式令牌尊重用户上滑暂停，避免与用户争夺滚动位置。
const { scrollToBottom } = useChatAutoScroll(chatBodyRef, () => store.isLoading);
watch(() => store.messages.length, () => scrollToBottom(true));
watch(
  () => [store.streamingAnswer, store.currentThinking.length, store.currentTurn?.updatedAt ?? 0],
  () => scrollToBottom(),
);

// Blob 转 dataURL（base64）：用于把附件内嵌到 SSE 请求体
// 为什么用 dataURL 而非裸 base64：后端可直接识别 mimeType 并落盘或转发
function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// §5.2 收集附件：从 IndexedDB 读取 blob，转 base64，返回后端期望格式
async function collectAttachments(): Promise<Array<{ data: string; mimeType: string; filename: string }>> {
  const result: Array<{ data: string; mimeType: string; filename: string }> = [];
  for (const id of pendingAttachmentIds.value) {
    const record = await dbGet<Attachment>(CHAT_STORES.attachments, id);
    if (record) {
      const dataUrl = await blobToDataUrl(record.blob);
      result.push({
        data: dataUrl,
        mimeType: record.mimeType,
        filename: record.filename,
      });
    }
  }
  return result;
}

// 统一 msg.refs 为 Reference[]，兼容 v1 string[] 与 v2 Reference[]
// 后端 refs 已解析为文件相对路径（如 concepts/llm-wiki.md），title 取 basename 去 .md 后缀展示
function normalizeRefs(refs: string[] | Reference[] | undefined): Reference[] {
  if (!refs || refs.length === 0) return [];
  if (typeof refs[0] === 'string') {
    return (refs as string[]).map((path, i) => ({
      path,
      // 路径形式（带 .md）取 basename 去后缀作 title；裸页面名原样使用
      title: (path.split('/').pop() || path).replace(/\.md$/, ''),
      snippet: '',
      source: 'vault' as const,
      citeIndex: i + 1,
    }));
  }
  return refs as Reference[];
}

// FR-21 引用溯源（T01755）：浮层状态与打开逻辑
// citePagePath 取 refs[slot-1]（refs 数组下标 = [n]-1，与后端 citationSink 槽位登记一致）
const citeOpen = ref(false);
const citeSlot = ref(0);
const citePagePath = ref('');
const citeQuery = ref('');

// 高亮词取该条回答前最近一条 user 消息（即触发本次回答的问题）
function openCitation(n: number, msgIdx: number) {
  const msg = store.messages[msgIdx];
  if (!msg) return;
  const paths = normalizeRefs(msg.refs).map((r) => r.path);
  if (n < 1 || n > paths.length) return;
  citeSlot.value = n;
  citePagePath.value = paths[n - 1] ?? '';
  citeQuery.value = '';
  for (let i = msgIdx - 1; i >= 0; i--) {
    if (store.messages[i].role === 'user') {
      citeQuery.value = store.messages[i].content;
      break;
    }
  }
  citeOpen.value = true;
}

// 流式阶段的角标点击：refs 来自 store.currentRefs，问题取输入框当前值之前的 store 无存档，
// 故用最近一条 user 消息（bufSubmitQuestion 已把问题写入 messages）
function openLiveCitation(n: number) {
  const paths = store.currentRefs.map((r) => r.path);
  if (n < 1 || n > paths.length) return;
  citeSlot.value = n;
  citePagePath.value = paths[n - 1] ?? '';
  citeQuery.value = '';
  for (let i = store.messages.length - 1; i >= 0; i--) {
    if (store.messages[i].role === 'user') {
      citeQuery.value = store.messages[i].content;
      break;
    }
  }
  citeOpen.value = true;
}

// 「打开页面」跳转 Browse：复用 RefsList 的 karpathy:jump-vault 事件通道（App.vue 监听），
// 不引入第二套跳转机制（项目无 vue-router，跨视图切换靠该 CustomEvent + sessionStorage）
function handleCitationOpenPage(path: string) {
  sessionStorage.setItem('karpathy:jumpPath', path);
  globalThis.dispatchEvent(new CustomEvent('karpathy:jump-vault', { detail: { path } }));
}

/** 加载用户配置（AI 模型、搜索、工具） */
async function loadQueryUserConfigs(
  uid: string,
  modelStore: any,
): Promise<{ aiCfg: AiUserConfig | null; searchCfg: any; toolsCfg: any }> {
  let aiCfg: AiUserConfig | null = null;
  if (modelStore.selectedPresetKey === AUTO_MODEL) {
    const resolved = await resolveAutoPresetForUser(uid, modelStore.presets);
    aiCfg = resolved.config;
  } else {
    const activePreset = modelStore.presets.find((p: { key: string }) => p.key === modelStore.selectedPresetKey);
    aiCfg = await loadAiUserConfigForPreset(uid, modelStore.selectedPresetKey, activePreset);
  }
  const [searchCfg, toolsCfg] = await Promise.all([
    loadSearchUserConfig(uid),
    loadToolsUserConfig(uid),
  ]);
  return { aiCfg, searchCfg, toolsCfg };
}

// buildQueryBody 及其私有辅助函数的入参（抽出命名，便于拆分后的辅助函数共享同一类型）
interface QueryBodyOptions {
  question: string;
  history: any;
  attachments: any;
  activeThreadId: string | null;
  activeMode: { value: string | null };
  outputMode: { value: string };
  store: any;
  authStore: any;
  modelStore: any;
  // 意图澄清续答：用户选择解读后重发同一问题，携带 clarifyId + choiceIndex
  // threadId：澄清中断时后端随 clarify 事件附带，续答必须带回同一线程（后端归属校验）
  clarify?: { clarifyId: string; choiceIndex: number; threadId?: string | null } | null;
}

// 请求体基础字段（同步段）：历史/线程/澄清续答/模式/附件/输出模式/流式与中间件
// 为什么只拆同步段：BYOK 配置段含 await，留在 buildQueryBody 内以保持原有微任务时序
function appendQueryBaseFields(body: Record<string, unknown>, opts: QueryBodyOptions) {
  const { history, attachments, activeThreadId, activeMode, outputMode, store, clarify } = opts;
  if (history && history.length > 0) {
    body.history = history;
  }
  // 澄清续答优先使用 clarify 附带的 threadId（首轮中断时 activeThreadId 可能为 null，
  // 若续答时仍传 null 后端会新建线程，导致 clarifyId 归属校验失败、轮次计数失效）
  const threadIdForBody = clarify?.threadId ?? activeThreadId;
  if (threadIdForBody) {
    body.threadId = threadIdForBody;
  }
  // 意图澄清续答透传：后端据此解析用户确认的意图并注入 prompt（非法/过期时按新提问处理）
  if (clarify) {
    body.clarifyId = clarify.clarifyId;
    body.choiceIndex = clarify.choiceIndex;
  }
  if (activeMode.value) {
    body.mode = activeMode.value;
    if (activeMode.value === 'web') {
      body.webSearch = true;
    }
  }
  if (attachments.length > 0) {
    body.attachments = attachments;
  }
  if (outputMode.value !== 'normal') {
    body.outputMode = outputMode.value;
  }
  if (store.outputModes.length > 0 && store.outputModes.length < ALL_OUTPUT_MODES.length) {
    body.outputModes = [...store.outputModes];
  }
  body.stream = store.streamMode;
  body.middlewares = [...store.middlewares];
}

async function buildQueryBody(
  opts: QueryBodyOptions,
): Promise<Record<string, unknown>> {
  const { question, outputMode, authStore, modelStore } = opts;
  const body: Record<string, unknown> = { question };
  appendQueryBaseFields(body, opts);

  const uid = authStore.user?.id || 'guest';
  const { aiCfg, searchCfg, toolsCfg } = await loadQueryUserConfigs(uid, modelStore);
  if (aiCfg?.apiKey) {
    body.llmConfig = aiCfg;
  }
  // T04066 问答语义检索：用户配置了个人 embeddingModel 时随问答请求携带 embedding 配置
  // （BYOK，与 llmConfig 同模式，密钥不落服务端磁盘）。未配置则不下发该字段，
  // 后端 search_pages 保持现有关键词扫描——问答行为与改造前完全一致。
  const embeddingCfg = embeddingConfigFromAi(aiCfg);
  if (embeddingCfg) {
    body.embedding = embeddingCfg;
  }
  // 问答为纯 BYOK：没有个人 AI 配置时请求必然被后端拒绝，不能再提示「将使用共享 AI」。
  // 一次性提示直接说明后果并给出配置入口，避免用户在发送后才发现无法问答。
  if (!aiCfg?.apiKey && !missingAiHintShown) {
    missingAiHintShown = true;
    ElMessage.warning(
      '当前未配置个人 AI 服务，发送后会返回配置错误。' +
        '请前往「配置中心 → AI 服务」填写服务商、Base URL、模型与 API Key。',
    );
  }
  if (searchCfg?.apiKey) {
    body.searchConfig = searchCfg;
  }
  const hasOwnTools =
    (toolsCfg.mcpServers?.length ?? 0) > 0 ||
    (toolsCfg.cliTools?.length ?? 0) > 0 ||
    (toolsCfg.scenes?.length ?? 0) > 0;
  if (hasOwnTools) {
    body.toolsConfig = toolsCfg;
  }
  // 生图 BYOK：outputMode='image' 时透传用户自己的生图配置（baseUrl/key/model/size 等）。
  // 未配置时后端回退服务端 media.agnes；此处对未配置用户给一次性引导提示。
  if (outputMode.value === 'image') {
    const mediaCfg = await loadMediaUserConfig(uid);
    if (mediaCfg.image.apiKey) {
      body.imageConfig = mediaCfg.image;
    } else if (!mediaImageHintShown) {
      mediaImageHintShown = true;
      ElMessage.warning('当前未配置个人生图服务，将使用系统共享配置（可能有排队或调用限制）。建议在「配置中心 → AI 服务」配置你自己的生图服务。');
    }
  }
  return body;
}

async function handleQueryFinally(
  abortReason: string | null,
  store: any,
  conversationsStore: any,
  pendingResendQuestion: string | null,
  pendingResendIdx: number | null,
  triggerResend: (idx: number, q: string) => void,
) {
  if (abortReason && store.isLoading) {
    store.stopLoading(abortReason);
    if (abortReason === 'user') {
      ElMessage.info('已停止回答');
    } else if (abortReason === 'timeout') {
      ElMessage.warning('问答超时（' + (QUESTION_TIMEOUT_MS / 1000) + '秒无响应），请检查网络或模型配置');
    }
    if (abortReason !== 'edit') {
      await conversationsStore.persistConversation(store.messages);
    }
  }
  if (pendingResendQuestion !== null && pendingResendIdx !== null) {
    const q = pendingResendQuestion;
    const i = pendingResendIdx;
    pendingResendQuestion = null;
    pendingResendIdx = null;
    triggerResend(i, q);
  }
}

async function sendQuestion(question: string, clarify?: { clarifyId: string; choiceIndex: number; threadId?: string | null } | null) {
  abortController = new AbortController();
  const ac = abortController;
  abortReason = null;
  store.beginStreaming();
  const activeThreadId = store.currentThreadId;
  const relyOnServerMemory = inputBoxStore.settings.historyPreference === 'rely';
  const history = relyOnServerMemory
    ? undefined
    : store.messages.map((m) => ({ role: m.role, content: m.content }));

  resetQuestionTimeout();

  const attachments = await collectAttachments();
  attachmentsStore.flush();
  pendingAttachmentIds.value = [];

  const body = await buildQueryBody({ question, history, attachments, activeThreadId, activeMode, outputMode, store, authStore, modelStore, clarify });

  try {
    const writer = store.getSessionWriter();
    const initialFetch = () =>
      authStore.authFetch(API_BASE + '/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
    const resumeFetch = (runId: string, threadId: string | null) =>
      authStore.authFetch(API_BASE + '/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resume: runId, threadId: threadId ?? undefined }),
        signal: ac.signal,
      });
    await consumeQuerySSEResumable(initialFetch, resumeFetch, writer, ac.signal, resetQuestionTimeout);
    await conversationsStore.persistConversation(store.messagesWithStreaming());
  } catch (err: unknown) {
    if ((err as Error).name !== 'AbortError') {
      const msg = (err as Error).message;
      store.handleError(msg);
      // FR-22 BYOK 400：缺密钥/配置无效是确定性错误，重试无意义——按 CODING-BYOK 呈现
      // 配置引导（error 级别）而非普通失败提示，且不回落服务端密钥。错误消息随
      // handleError 落入消息体（含完整指引原文），用户配置好后可直接点消息下方"重试"。
      if (msg.includes('配置中心 → AI 服务')) {
        ElMessage.error(msg);
      } else {
        ElMessage.warning(apiErrorMessage('问答失败', err));
      }
    }
  } finally {
    if (questionTimeoutId) {
      clearTimeout(questionTimeoutId);
      questionTimeoutId = null;
    }
    // 澄清重发流程结束（无论成功产出答案 / 再次中断 / 失败），复位重发加载态
    clarifyResending.value = false;
    await handleQueryFinally(
      abortReason, store, conversationsStore,
      pendingResendQuestion, pendingResendIdx, triggerResend,
    );
    // T02462（Q2/R-C4-1）：在 abortReason 置空前捕获「是否被用户停止」，供下方排队路由判断
    const stoppedByUser = abortReason === 'user';
    abortReason = null;
    abortController = null;
    // T02462（Q2）：当前回答结束，处理流式期间排队的下一问
    const queued = takeQueued(chatQueue);
    if (queued && !pendingResendQuestion) {
      // R-C4-1：被用户停止的回答，排队消息不直接自动发送，需用户确认
      if (stoppedByUser) {
        confirmSendQueuedAfterStop(queued);
      } else {
        sendQuestion(queued);
      }
    }
  }
}
function handleStop() {
  if (!abortController || !store.isLoading) return;
  abortReason = 'user';
  abortController.abort();
  // FR-22 可恢复流式模式：后端 run 与请求解耦，仅本地 abort 不会终止上游 LLM 调用，
  // 须显式通知后端取消该 run（内联模式无独立 run，后端随连接断开自动终止）。
  const managerRunId = store.getSessionWriter().managerRunId;
  if (managerRunId) {
    authStore.authFetch(API_BASE + '/query/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: managerRunId }),
    }).catch(() => { /* 停止通知失败不阻断前端停止；60s LLM 超时兜底 */ });
  }
}

// FR-RM-09 断点续答：流式过程中持续落盘中间态，使刷新/切页后状态不丢失。// 为什么组件内 watch：组件卸载（切页）时 watch 自动停止；但切页时后台流仍通过 sendQuestion 的
// finally 在完成后落盘完整答案，且刷新前的防抖已落盘过「用户问题 + streaming 标记」，
// 重载据此自动续答（重新生成），故组件内 watch 已满足需求，无需脱离组件生命周期。
let persistDebounceTimer: number | null = null;
function schedulePersistInProgress() {
  if (persistDebounceTimer !== null) clearTimeout(persistDebounceTimer);
  persistDebounceTimer = window.setTimeout(() => {
    persistDebounceTimer = null;
    // 仅当仍处于生成中才落盘（避免完成后重复写）
    if (store.isLoading) {
      conversationsStore.persistConversation(store.messagesWithStreaming());
    }
  }, 1500);
}

// 切页/卸载前最佳努力落盘一次中间态（刷新或关闭标签页时触发 pagehide）
function flushPersistOnHide() {
  if (store.isLoading) {
    conversationsStore.persistConversation(store.messagesWithStreaming());
  }
}

// FR-RM-09 续答：重载后若上次会话最后一条为「生成中(streaming)」，重新发起同一问题补全回答。
// 实现：移除持久化的 streaming 占位（messagesWithStreaming 写入的中间态），复用最后一条用户问题重发。
// 说明：真·从断点续写不可行（LLM 无服务端流式检查点），故采用「重新生成完整回答」替换占位，符合用户选择。
function resumeLastAnswer() {
  const msgs = store.messages;
  if (!msgs.length) return;
  // 移除末尾 streaming 占位，避免与续答生成的新回答重复
  const last = msgs[msgs.length - 1];
  if (last.role === 'assistant' && last.status === 'streaming') {
    store.removeMessage(msgs.length - 1);
  }
  // 取最后一条用户问题作为续答输入
  let question: string | undefined;
  for (let i = store.messages.length - 1; i >= 0; i--) {
    if (store.messages[i].role === 'user') {
      question = store.messages[i].content;
      break;
    }
  }
  if (!question) return;
  // T02462（Q4/R-C4-3）：自动恢复实为整段「重新生成」而非真续写，显式告知用户并提示重新计费
  ElMessage.info('检测到上次回答未完成，正在为你重新生成（将重新消耗一次问答额度）');
  sendQuestion(question);
}

// FR-RM-09 重载恢复：首屏（store 为空）时加载上次活跃会话；若其最后一条为 streaming 则自动续答（重新生成）。
// 切页后 SPA 重挂载且后台仍有活跃流（store.isLoading）时直接跳过，避免打断/重复续答。
// 安全加固（跨账户泄漏防御）：localStorage 的 LAST_ACTIVE_CONVERSATION 是 per-origin 共享的，
// 切换账户后可能残留上一用户的会话 ID。必须校验该会话的 ownerId 归属当前用户，
// 否则切换账户后新用户会通过此路径加载上一用户的问答内容到窗口。
async function maybeResumeOnLoad() {
  if (store.isLoading) return;
  const lastId = getLastActiveConversationId();
  if (!lastId) return;
  const rec = conversationsStore.conversations.find((c) => c.id === lastId);
  if (!rec) return;
  // 所有权校验：仅恢复归属当前用户的会话，防止上一用户残留 ID 导致跨账户加载
  if (rec.ownerId !== undefined && rec.ownerId !== authStore.user?.id) {
    // 清除残留的跨账户引用，避免每次重载都触发此无效查找
    setLastActiveConversationId(null);
    return;
  }
  await conversationsStore.selectConversation(lastId);
  const msgs = store.messages;
  const last = msgs[msgs.length - 1];
  if (last && last.role === 'assistant' && last.status === 'streaming') {
    resumeLastAnswer();
  }
}

function handleSubmit() {
  const q = inputQuestion.value.trim();
  if (!q) return;
  // T02462（Q2）：流式生成中允许排队下一问——入队后清空输入框，当前回答结束自动发送
  if (store.isLoading) {
    decideEnqueue(chatQueue, true, q);
    inputQuestion.value = '';
    ElMessage.info('已排队，将在当前回答结束后发送');
    return;
  }
  store.submitQuestion(q);
  // FR-RM-09：立即落盘用户问题，确保新会话在首个 token 到达前也能在刷新后恢复
  conversationsStore.persistConversation(store.messagesWithStreaming());
  inputQuestion.value = '';
  sendQuestion(q);
}

// T02462（Q2/R-C4-1）：取消排队——清空排队问题，不发送。
function cancelQueued() {
  const had = takeQueued(chatQueue);
  if (had) ElMessage.info('已取消排队，问题未发送');
}

// T02462（Q2/R-C4-1）：当前回答被用户停止时，排队消息不自动发送，需用户确认后再发。
function confirmSendQueuedAfterStop(queued: string) {
  ElMessageBox.confirm(
    `已停止当前回答。排队的问题「${queued}」是否现在发送？`,
    '发送排队问题',
    { confirmButtonText: '发送', cancelButtonText: '放弃', type: 'warning' },
  )
    .then(() => sendQuestion(queued))
    .catch(() => {
      /* 用户放弃：排队问题已不再保留，不发送 */
    });
}

function handleKeydown(e: KeyboardEvent) {
  // 回车发送偏好（按用户隔离）：enterSends=true 时 Enter 发送、Shift+Enter 换行；
  // 否则保持默认 Ctrl/⌘+Enter 发送。输入法组合态（如中文拼音上屏）绝不触发发送。
  if (e.isComposing) return;
  if (inputBoxStore.settings.enterSends) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    handleSubmit();
  }
}

function handleNewSession() {
  store.reset();
  inputQuestion.value = '';
  conversationsStore.startNewConversation();
}

// ── 输入框个人偏好（按用户隔离）UI 逻辑 ──
// 占位符随"回车发送"偏好变化：开启时提示 Enter 发送 / Shift+Enter 换行，否则提示 Ctrl/⌘+Enter 发送
const inputPlaceholder = computed(() =>
  inputBoxStore.settings.enterSends
    ? '输入问题，Enter 发送 / Shift+Enter 换行…'
    : '输入问题，Ctrl+Enter 发送…',
);

// 快捷回复：点击填入输入框并聚焦
function applyQuickReply(text: string) {
  inputQuestion.value = text;
  nextTick(() => {
    const ta = document.querySelector<HTMLTextAreaElement>('.input-area textarea');
    ta?.focus();
  });
}

// 偏好设置对话框：本地草稿，打开时从 store 同步，保存时一次性持久化（避免滑块拖动频繁写盘）
const ibSettingsVisible = ref(false);
const draftFontSize = ref(14);
const draftTheme = ref<'default' | 'sepia' | 'midnight'>('default');
const draftCompact = ref(false);
const draftEnterSends = ref(false);
const draftHistoryPreference = ref<'send' | 'rely'>('send');
const draftQuickReplies = ref<string[]>([]);
const newQuickReply = ref('');

function openIbSettings() {
  const s = inputBoxStore.settings;
  draftFontSize.value = s.fontSize;
  draftTheme.value = s.inputTheme;
  draftCompact.value = s.compact;
  draftEnterSends.value = s.enterSends;
  draftHistoryPreference.value = s.historyPreference;
  draftQuickReplies.value = [...s.quickReplies];
  newQuickReply.value = '';
  ibSettingsVisible.value = true;
}

function addQuickReply() {
  const t = newQuickReply.value.trim();
  if (!t) return;
  if (draftQuickReplies.value.includes(t)) {
    newQuickReply.value = '';
    return;
  }
  draftQuickReplies.value.push(t);
  newQuickReply.value = '';
}

function removeQuickReply(i: number) {
  draftQuickReplies.value.splice(i, 1);
}

async function saveIbSettings() {
  await inputBoxStore.update({
    fontSize: draftFontSize.value,
    inputTheme: draftTheme.value,
    compact: draftCompact.value,
    enterSends: draftEnterSends.value,
    historyPreference: draftHistoryPreference.value,
    quickReplies: [...draftQuickReplies.value],
  });
  ibSettingsVisible.value = false;
  ElMessage.success('输入框偏好已保存');
}

async function resetIbSettings() {
  await inputBoxStore.resetToDefaults();
  openIbSettings(); // 重新填充草稿为默认值
  ElMessage.success('已恢复默认输入框偏好');
}

async function handleSelectConversation(id: string) {
  await conversationsStore.selectConversation(id);
}

async function archiveMessage(idx: number) {
  const msg = store.messages[idx];
  // §归档改为内容驱动：只要是非已归档的 assistant 消息即可归档（不再要求 sessionId/messageIndex）
  if (!msg || msg.role !== 'assistant' || msg.archived) return;
  // 关联问题：向后回溯到最近一条 user 消息（与 handleRegenerate 同逻辑）
  let question = '';
  for (let i = idx - 1; i >= 0; i--) {
    if (store.messages[i].role === 'user') {
      question = store.messages[i].content;
      break;
    }
  }
  // refs 规整为字符串数组（msg.refs 可能是 Reference[] 或 string[]；Reference.path 可选，需兜底）
  const refStrings: string[] = (msg.refs ?? [])
    .map((r) => (typeof r === 'string' ? r : r.path))
    .filter((r): r is string => !!r);
  // 为什么用 authFetch 而非裸 fetch：归档接口受认证保护，需带 Authorization 头
  // 否则 401 会被前端统一提示"归档失败，请检查后端服务"，掩盖真实原因
  try {
    const res = await authStore.authFetch(`${API_BASE}/query/archive`, {
      method: 'POST',
      // 内容驱动：直接把 question/answer/refs/ts 交给后端落盘 vault，
      // 不再依赖服务端 session 持久化（threadsPersist=false 默认部署下也能归档）。
      // threadId/sessionId/messageIndex 仍带上，供分组命名与旧客户端/threadsPersist=true 回退路径使用。
      body: JSON.stringify({
        threadId: msg.threadId ?? msg.sessionId,
        sessionId: msg.sessionId,
        messageIndex: msg.messageIndex,
        question,
        answer: msg.content,
        refs: refStrings,
        ts: msg.createdAt,
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    const data = await res.json();
    ElMessage.success(`已归档到 ${data.path}`);
    store.markArchived(idx);
  } catch (err: unknown) {
    // 区分错误类型给出准确提示，避免一律"请检查后端服务"误导用户
    const msg = (err as Error).message || '';
    if (msg.includes('不存在') || msg.includes('过期')) {
      ElMessage.warning('该问答已过期（后端会话已清理），无法归档');
    } else if (msg.includes('Failed to fetch') || msg.includes('NetworkError')) {
      ElMessage.error('网络错误，请检查后端服务是否运行');
    } else {
      ElMessage.warning(`归档失败：${msg}`);
    }
  }
}

// F-3.13 重新生成 / 超时重发共用核心：复用该消息对应的 user 问题，丢弃原 assistant 回答，触发新问答
// 为什么不直接重发：SRS 要求"重新生成产生新 sessionId"，所以必须重新走完整 SSE 流程
// 策略：找到 idx 之前最近一条 user 消息内容 → removeMessagesFrom(idx) 丢弃 assistant 回答 → sendQuestion
// 返回 true 表示已成功定位原始问题并触发重发；false 表示找不到 user 问题（调用方负责提示）
function resendFromUserQuestion(idx: number): boolean {
  if (store.isLoading) return false;
  // 找到当前 assistant 消息对应的 user 问题（按 idx-1 回溯）
  // 兼容 user 消息可能不在 idx-1 的场景（如归档消息），向下回溯到第一个 user 消息
  let userIdx = -1;
  for (let i = idx - 1; i >= 0; i--) {
    if (store.messages[i].role === 'user') {
      userIdx = i;
      break;
    }
  }
  if (userIdx < 0) return false;
  const question = store.messages[userIdx].content;
  // 丢弃从 idx 开始的所有消息（assistant 回答 + 可能的后续追问）
  // 保留 user 问题，让用户看到"重新生成/重发"的上下文
  store.removeMessagesFrom(idx);
  sendQuestion(question);
  return true;
}

// F-3.13 重新生成：复用该消息对应的 user 问题，丢弃原 assistant 回答，触发新问答
function handleRegenerate(idx: number) {
  if (store.isLoading) {
    ElMessage.warning('回答生成中，请稍后');
    return;
  }
  if (!resendFromUserQuestion(idx)) {
    ElMessage.warning('未找到原始问题，无法重新生成');
  }
}

// 超时重发：针对超时中断（msg.timedOut）的 assistant 消息，复用原始 user 问题重新发起问答。
// 语义即用户要求的"在原消息基础上重新思考"——保留原问题、丢弃超时产生的部分/失败答案、重新走完整 SSE。
// 与 handleRegenerate 共用 resendFromUserQuestion，仅在入口与提示文案上区分（明确这是超时后的确认重发）。
function handleResend(idx: number) {
  if (store.isLoading) {
    ElMessage.warning('回答生成中，请稍后');
    return;
  }
  if (resendFromUserQuestion(idx)) {
    ElMessage.info('正在原问题基础上重新思考…');
  } else {
    ElMessage.warning('未找到原始问题，无法重发');
  }
}

// 删除单条消息：用户点击工具栏删除按钮时调用
// 为什么独立于 handleRegenerate：删除是手动清理单条内容，不影响其他消息；重新生成是批量丢弃+重发
// 持久化由后续 conversationsStore.persistConversation 统一处理（避免每次删除都写盘）
function handleRemoveMessage(idx: number) {
  store.removeMessage(idx);
  ElMessage.success('已删除消息');
  // 异步持久化：不阻塞 UI 反馈
  conversationsStore.persistConversation(store.messages);
}

// 编辑重发统一入口：丢弃 idx 起的尾部（含被编辑的 user 消息），重插编辑后的 user 消息并重新流式回答。
// 为什么抽成独立函数：Case A（无活跃流，直接重发）、Case B（流式 abort 后由 finally 重发）、
// 以及 S3 的 abort 兜底定时器三处共用同一逻辑，避免三份拷贝漂移（S4：统一以 messagesWithStreaming 取源）。
function triggerResend(i: number, q: string) {
  if (i < 0 || i >= store.messages.length) return;
  // 防御：若仍有在途流（如兜底定时器触发而 finally 尚未跑），先停止以固化状态机（edit 不追加/不提示）
  if (store.isLoading) store.stopLoading('edit');
  // 清理 S3 兜底定时器（若 pendingResend 由 finally 正常消费，timer 已是 null；若由兜底触发，清掉自身，避免重复重发）
  if (editResendFallbackTimer) {
    clearTimeout(editResendFallbackTimer);
    editResendFallbackTimer = null;
  }
  store.removeMessagesFrom(i);
  // 编辑重发：被编辑的 user 消息已被 removeMessagesFrom 丢弃，必须 submitQuestion 重新插入，否则对话里只剩悬空答案
  store.submitQuestion(q);
  // FR-RM-09：立即落盘编辑后的用户问题，确保刷新/切页后可恢复（与 Case A 对称，消除 S2 路径不落盘缺口）
  conversationsStore.persistConversation(store.messagesWithStreaming());
  sendQuestion(q);
}

// 编辑 user 消息：将气泡切换为可编辑态，预填当前内容
function handleEditMessage(idx: number) {
  const msg = store.messages[idx];
  if (!msg || msg.role !== 'user') return;
  editingIdx.value = idx;
  editingText.value = msg.content;
  // 自动聚焦编辑框，提升重发效率；用组件内 ref 而非全局 document.querySelector，
  // 避免多编辑态（理论不应出现）误聚焦首个，且 v-if 未挂载时更可预测（FR-044 选择器稳定性）
  nextTick(() => {
    editInputRef.value?.focus?.();
  });
}

// 取消编辑：退出可编辑态，草稿清空（不改原消息）
function handleCancelEdit() {
  editingIdx.value = null;
  editingText.value = '';
}

// 确认编辑并重发：终止当前 AI 回复（若正在生成），丢弃被编辑的 user 消息及其后续，重新触发思考
// 竞态处理：AI 正在生成时不能直接 removeMessagesFrom（会与 sendQuestion 的流式状态交错），
// 而是标记 pendingResend 并 abort 当前回复，待 sendQuestion 的 finally 清理后再丢弃+重发。
function handleConfirmEdit() {
  const idx = editingIdx.value;
  if (idx === null) return;
  const newText = editingText.value.trim();
  editingIdx.value = null;
  editingText.value = '';
  if (!newText) {
    ElMessage.warning('内容不能为空');
    return;
  }
  // 注意：不再因「内容未变」而跳过重发。按钮语义为「编辑并重新发送」——用户点击「确认发送」
  // 即表达重发意图，无论是否修改内容都应触发新一轮思考（用户可能仅想让 AI 重新作答）。
  // 此前 `if (newText === original) return` 会在「未改内容就确认」时直接 return，导致 sendQuestion
  // 不被调用、连请求都不发、AI 毫无反应且无任何错误提示，表现为「编辑重发不生效」。
  // 能否安全 abort 当前在途流：必须同时满足「正在生成」且存在活跃 abortController。
  // 注意：若上一次回答以错误结束（sendQuestion 的 catch 分支仅 handleError、未 stopLoading），
  // 会残留 isLoading=true 但 abortController=null 的卡死态。此时若走「abort 后等 finally 重发」
  // 分支，abort() 是空操作、finally 永不触发，重发永远不执行——编辑功能彻底失效。
  // 故只要没有活跃 abortController，就直接截断+重发（同时覆盖空闲态与错误卡死态）。
  // 直接以「正在生成 且 存在活跃 abortController」判定；TS 据此在下方收窄为非空，
  // 免去 `abortController!.abort()` 的非空断言（更干净）。
  if (!store.isLoading || !abortController) {
    triggerResend(idx, newText);
    return;
  }
  // 正在生成且存在活跃流：终止当前回复，待 finally 清理后再丢弃并重发
  // （上方 !abortController 守卫已保证此处 abortController 非空，TS 自然收窄）
  pendingResendQuestion = newText;
  pendingResendIdx = idx;
  abortReason = 'edit';
  abortController.abort();
  // S3 兜底：若 abort 因传输层吞掉中断（后端/代理不尊重 AbortSignal）而未能让
  // sendQuestion 的 finally 执行，pendingResend 将永不消费，编辑功能静默失效。
  // 一次性超时主动兜底：超时后若 pendingResend 仍未被 finally 消费，则主动触发重发。
  editResendFallbackTimer = setTimeout(() => {
    // finally 已消费（pendingResend 已清空）则无需兜底，避免与 finally 重发重复
    if (pendingResendQuestion === null || pendingResendIdx === null) return;
    const q = pendingResendQuestion;
    const i = pendingResendIdx;
    pendingResendQuestion = null;
    pendingResendIdx = null;
    triggerResend(i, q);
  }, EDIT_RESEND_FALLBACK_MS);
}

// 工具栏高级设置面板：齿轮按钮点击展开/收起，集中展示输出相关非高频设置
// 为什么用 mousedown 而非 click 关闭：click 事件在 element-plus 内部触发顺序不稳定，
// mousedown 触发早于下拉/选择等组件内部的 click 监听，避免面板内点击被先关闭再打开
const advancedOpen = ref(false);
const advancedPanelRef = ref<HTMLDivElement | null>(null);
// 多选下拉可见性：用 el-popover + trigger="manual" 完全手动控制
// 为什么不用 el-dropdown：el-dropdown 内置 outside-click 检测（基于 pointerdown + contains），
//   即使设 :hide-on-click="false" 与 @pointerdown.stop 仍会在某些边缘场景关闭菜单；
//   el-popover 的 trigger="manual" 把可见性完全交给外部 ref，从机制上根除自动关闭问题
const outputModesOpen = ref(false);
const middlewaresOpen = ref(false);
// 两个 popover 互斥：同时只允许一个打开，避免视觉重叠与交互混乱
function toggleOutputModes() {
  outputModesOpen.value = !outputModesOpen.value;
  if (outputModesOpen.value) middlewaresOpen.value = false;
}
function toggleMiddlewares() {
  middlewaresOpen.value = !middlewaresOpen.value;
  if (middlewaresOpen.value) outputModesOpen.value = false;
}
// el-popover 容器样式：teleport 到 body 后 scoped 样式无法选中，
// 用 :popper-style 属性内联传递，确保主题适配背景与圆角
const multiSelectPopperStyle = {
  padding: '8px 4px',
  background: 'var(--bg-card, #fff)',
  border: '1px solid var(--border-soft, rgba(0, 0, 0, 0.08))',
  boxShadow: '0 8px 24px rgba(0, 0, 0, 0.12)',
  borderRadius: '10px',
};
// 列表容器样式：垂直排列 checkbox，留出足够点击区域
const multiSelectListStyle = {
  display: 'flex',
  flexDirection: 'column' as const,
  gap: '4px',
  padding: '4px 8px',
};
function handleToggleAdvanced() {
  advancedOpen.value = !advancedOpen.value;
}
// §click outside 关闭：点击面板外部任意位置收起高级设置
// 为什么用 capture: true 捕获阶段监听：避免被 element-plus 内部 stopPropagation 吞掉
function handleAdvancedOutsideClick(e: MouseEvent) {
  if (!advancedOpen.value) return;
  const target = e.target as Node | null;
  const targetEl = target as HTMLElement | null;
  // el-popover / el-select 的下拉面板均 teleport 到 body（不在 advancedPanelRef 内），
  // 优先检查是否点击在这类弹层内：弹层内点击不关闭面板，让 checkbox / option 正常选中。
  // 为什么用 .el-popper 统一覆盖：el-popover 内容是 .multi-select-popover（.el-popper 子类），
  //   el-select 下拉是 .el-select__popper（同为 .el-popper），两者都 teleport 到 body；
  //   若不豁免，点击"AI 伙伴 / 思维导图"等 el-select 选项时会被误判为面板外点击，
  //   导致面板闪退并打断选择（表现为"设置保存未生效"）。
  if (targetEl?.closest('.el-popper')) return;
  // 面板内点击：不关闭面板，但需要关闭已打开的 popover（点击 trigger 按钮除外，由 trigger 自己 toggle）
  if (advancedPanelRef.value?.contains(target)) {
    // 点击 trigger 按钮时让 @click 自己处理切换，不在此处关闭
    if (targetEl?.closest('.output-modes-trigger') || targetEl?.closest('.middlewares-trigger')) return;
    outputModesOpen.value = false;
    middlewaresOpen.value = false;
    return;
  }
  // 齿轮按钮自身点击不关闭（否则 toggle 会被两个监听器抵消）
  if (targetEl?.closest('.advanced-toggle')) return;
  // 面板外点击：关闭面板与两个 popover
  advancedOpen.value = false;
  outputModesOpen.value = false;
  middlewaresOpen.value = false;
}

// FR-RM-09：流式每收到分片即防抖落盘中间态（1.5s），保证刷新/切页时部分答案不丢失。
// 组件卸载（切页）时此 watch 自动停止；但切页期间后台流完成时会通过 sendQuestion 的 finally 落盘完整答案，
// 且刷新前防抖已落盘「用户问题 + streaming 标记」，重载据此自动续答，故组件内 watch 已足够。
watch(
  () => store.streamingAnswer,
  () => {
    if (store.isLoading) schedulePersistInProgress();
  },
);

onMounted(async () => {
  // FR-12 加载 AI 伙伴列表
  loadSkills();
  // 输入框偏好：首屏按当前登录用户加载（auth watch 仅在 id 变化时触发，挂载时若已登录不会触发，故此处补一次）
  inputBoxStore.applyForUser(authStore.user?.id);
  try {
    await conversationsStore.loadConversations();
  } catch {
    // IndexedDB 不可用时静默降级，仅内存态
  }
  // FR-RM-09 断点续答：首屏恢复上次活跃会话并在需要时自动续答（后台仍有活跃流则跳过）
  try {
    await maybeResumeOnLoad();
  } catch {
    // 续答失败不阻断首屏加载
  }
  // F-3.2 注册图片点击事件委托：监听聊天区，捕获 v-html 中 img 的点击
  chatBodyRef.value?.addEventListener('click', handleImgClick);
  // F-3.7 注册代码块复制事件委托：捕获 .code-copy-btn 点击
  chatBodyRef.value?.addEventListener('click', handleCodeCopyClick);
  // F-3.8 注册引用编号锚点点击事件委托：捕获 .ref-anchor 点击
  chatBodyRef.value?.addEventListener('click', handleRefAnchorClick);
  // F-3.11 注册全局 Ctrl+B 快捷键：globalThis 监听，三态循环切换
  globalThis.addEventListener('keydown', handleGlobalKeydown);
  // §高级设置面板：全局 mousedown 捕获阶段监听，外部点击关闭
  globalThis.addEventListener('mousedown', handleAdvancedOutsideClick, true);
  // FR-RM-09：注册 pagehide 最佳努力落盘（刷新/关闭标签页时持久化中间态）
  window.addEventListener('pagehide', flushPersistOnHide);
  // 首屏聚焦主输入框：进入问答页即可直接输入；移动端壳在 MobileQuery 内单独处理。
  await nextTick();
  queryInputRef.value?.focus?.();
});

onBeforeUnmount(() => {
  // FR-RM-09：切页不再中断 SSE 流——后台继续生成（用户选择「后台继续生成」）。
  // 仅卸载事件委托与 pagehide 监听，避免内存泄漏；流本身由模块级 abortController 独立存活。
  // F-3.2 / F-3.7 / F-3.8 卸载事件委托，避免内存泄漏
  chatBodyRef.value?.removeEventListener('click', handleImgClick);
  chatBodyRef.value?.removeEventListener('click', handleCodeCopyClick);
  chatBodyRef.value?.removeEventListener('click', handleRefAnchorClick);
  // F-3.11 卸载 Ctrl+B 监听
  globalThis.removeEventListener('keydown', handleGlobalKeydown);
  // §高级设置面板：卸载全局监听
  globalThis.removeEventListener('mousedown', handleAdvancedOutsideClick, true);
  // FR-RM-09：卸载 pagehide 监听
  window.removeEventListener('pagehide', flushPersistOnHide);
});
</script>

<template>
  <div class="query-page">
    <!-- 隐藏态浮动展开按钮，hidden 状态下显示在左上角 -->
    <button
      v-if="sidebarState === 'hidden'"
      class="sidebar-show-btn"
      title="展开侧栏（Ctrl+B）"
      @click="setSidebarState('expanded')"
    >
      <el-icon><Menu /></el-icon>
    </button>
    <ConversationSidebar
      :state="sidebarState"
      @toggle="toggleSidebar"
      @new-session="handleNewSession"
      @select="handleSelectConversation"
      @collapse="setSidebarState('hidden')"
    />
    <div class="glass-card query-card fade-up">
      <div class="card-deco"></div>
      <!-- 移除 query-head 顶部行（标题/ModelSelector），最大化问答框视野；ModelSelector 移到下方按钮行 -->

      <div ref="chatBodyRef" class="chat-body">
        <div v-if="store.messages.length === 0 && !store.streamingAnswer" class="chat-empty">
<p class="empty-tip">还没有对话，试试问个问题吧</p>
          <div class="empty-suggestions">
            <button type="button" class="suggestion-chip" @click="applySuggestion('什么是 LLM Wiki？')">
              什么是 LLM Wiki？
            </button>
            <button type="button" class="suggestion-chip" @click="applySuggestion('知识库中有哪些页面？')">
              知识库中有哪些页面？
            </button>
          </div>
        </div>

        <template v-for="(msg, idx) in store.messages" :key="msg.id || idx">
          <div v-if="!isFadingMessage(msg)" class="msg-row" :class="msg.role">
            <!-- 仅 user 消息保留"ME"头像；assistant 消息靠左对齐已足够区分双方，去除图标保持简洁 -->
            <div v-if="msg.role === 'user'" class="msg-avatar">
              <div class="user-avatar">ME</div>
            </div>
            <div class="msg-content-wrapper" :class="[msg.role, (msg.role === 'user' && editingIdx === idx) ? 'editing' : '']">
      <div class="msg-bubble" :class="[msg.role, msg.status === 'interrupted' ? 'status-interrupted' : '', msg.status === 'error' ? 'status-error' : '']">
              <ThinkingBlock v-if="msg.thinking && msg.thinking.length > 0" :steps="msg.thinking" />
              <!-- FR-23 思考过程折叠：模型 <think> 内容面板置于回答顶部；无思考时 v-if 不渲染（零渲染） -->
              <ThinkFoldPanel v-if="msg.modelThinking" :thinking="msg.modelThinking" :panel-key="msg.id" />
              <!-- 编辑态：user 消息切换为可编辑 textarea + 确认/取消（终止当前回复后重发） -->
              <div v-if="msg.role === 'user' && editingIdx === idx" class="msg-edit" @click.stop>
                <el-input
                  ref="editInputRef"
                  v-model="editingText"
                  type="textarea"
                  :autosize="{ minRows: 2, maxRows: 10 }"
                  placeholder="编辑你的问题后重新发送…"
                  @keydown.ctrl.enter="handleConfirmEdit"
                  @keydown.esc="handleCancelEdit"
                />
                <div class="msg-edit-actions">
                  <button class="edit-btn confirm" data-testid="confirm-edit" title="确认发送（Ctrl+Enter）" @click="handleConfirmEdit">确认发送</button>
                  <button class="edit-btn cancel" data-testid="cancel-edit" title="取消编辑（Esc）" @click="handleCancelEdit">取消</button>
                </div>
              </div>
              <template v-else>
              <!-- FR-21 引用溯源：正文经 CitationText 解析 [n] 角标（非法编号保留文本），点击角标开浮层 -->
              <CitationText
                :html="renderMarkdown(msg.content)"
                :refs="normalizeRefs(msg.refs).map((r) => r.path ?? '')"
                @cite="(n: number) => openCitation(n, idx)"
              />
              <!-- FR-09-2 多模态输出卡片：在主答案之后、追问之前渲染 mindmap/faq/timeline -->
              <MultimodalOutputCard v-if="msg.multimodal" :output="msg.multimodal" />
              <!-- v3 图像生成卡片：通过 SSE image 事件推送，独立于 multimodal -->
              <MultimodalOutputCard
                v-if="msg.image"
                :output="{ type: 'image', content: msg.image.alt, imageUrl: msg.image.url }"
              />
              <!-- v3 PPT 生成卡片：通过 SSE ppt 事件推送，Marp Markdown 渲染为幻灯片 -->
              <MultimodalOutputCard
                v-if="msg.ppt"
                :output="{ type: 'ppt', content: msg.ppt.title, pptMarkdown: msg.ppt.markdown, pptxUrl: msg.ppt.pptxUrl }"
              />
              <!-- F-3.12 联想提问位置迁移：从 refs 下方移到 refs 上方，紧贴答案末尾，符合阅读流 -->
              <div v-if="msg.followups && msg.followups.length > 0" class="msg-followups">
                <span class="followups-label">{{ FOLLOWUP_LABEL }}</span>
                <div class="followups-track">
                  <button
                    v-for="(f, i) in msg.followups"
                    :key="i"
                    type="button"
                    class="followup-chip"
                    :title="`点击继续追问：${f}`"
                    @click="applySuggestion(f)"
                  >
                    {{ f }}
                    <!-- F-3.12 CSS tooltip：hover 200ms 内淡入，无需 JS 库 -->
                    <span class="chip-tooltip" aria-hidden="true">点击继续追问</span>
                  </button>
                </div>
              </div>
              <RefsList v-if="normalizeRefs(msg.refs).length > 0" :refs="normalizeRefs(msg.refs)" />
              <!-- §X-1 步骤级追踪面板：答案完成后展示每步耗时分解（定位长耗时瓶颈） -->
              <QueryTracePanel v-if="msg.runId" :run-id="msg.runId" />
              </template>
              <!-- T04177：上下文占用徽章原先挂在这里（气泡内 absolute 右下角），
                   既挡住气泡正文，又把「当前会话」的占用数画在每一条历史气泡上。
                   现改挂到下方按钮行的发送按钮左侧，单实例、语义归位。 -->
            </div>
              <!-- F-3.7 / F-3.13 工具栏：气泡外部下方显示，hover 气泡时淡入，避免挡住气泡内文字
                   §归档按钮迁移：原气泡内 msg-actions 文字按钮已移除，统一收纳到下方悬停工具栏
                   （MessageToolbar 的 archive 图标按钮），减少气泡内视觉噪音、与复制/重生成等操作同位 -->
              <MessageToolbar
                v-if="!(msg.role === 'user' && editingIdx === idx)"
                :role="msg.role"
                :content="msg.content"
                :msg-id="msg.id"
                :created-at="msg.createdAt"
                :can-regenerate="!store.isLoading"
                :can-archive="msg.role === 'assistant'"
                :archived="!!msg.archived"
                @regenerate="handleRegenerate(idx)"
                @remove="handleRemoveMessage(idx)"
                @edit="handleEditMessage(idx)"
                @archive="archiveMessage(idx)"
              />
              <!-- 超时重发入口：超时中断的 assistant 消息常驻显示"确认重发"按钮，
                   区别于 hover 工具栏的"重新生成"，让超时失败态有明确的恢复动作。
                   点击后在原 user 问题基础上重新思考（复用问题 + 丢弃超时答案 + 重新 SSE）。 -->
              <div
                v-if="msg.role === 'assistant' && msg.timedOut"
                class="timeout-resend"
                @click.stop
              >
                <span class="timeout-resend-tip">回答因超时中断，结果可能不完整</span>
                <button
                  class="resend-btn"
                  data-testid="confirm-resend"
                  title="重新发起问答并生成完整回答"
                  @click="handleResend(idx)"
                >确认重发</button>
              </div>
              <!-- FR-22 失败重试入口：请求失败（网络/超时/5xx）的消息常驻"重试"按钮。
                   为什么常驻而非 hover：失败态的唯一恢复动作是用户手动重试（不做后台自动重试），
                   必须一眼可见；与超时重发共用 resendFromUserQuestion（丢弃失败答案+原问题重发）。
                   BYOK 400 的错误文案已含「配置中心 → AI 服务」指引，改完配置回来直接点重试。 -->
              <div
                v-if="msg.role === 'assistant' && msg.status === 'error'"
                class="timeout-resend"
                @click.stop
              >
                <span class="timeout-resend-tip">回答失败，已保留错误信息，可修改后重试</span>
                <button
                  class="resend-btn"
                  data-testid="error-retry"
                  title="重新发起问答"
                  @click="handleResend(idx)"
                >重试</button>
              </div>
            </div>
          </div>
        </template>

        <!-- 流式输出中的 assistant 答案（T05743 P1：v2 走新气泡，legacy 保留旧渲染） -->
        <div
          v-if="bubbleMode === 'v2' && store.currentTurn && !store.currentClarification"
          class="msg-row assistant"
        >
          <MessageBubble :turn="store.currentTurn" />
        </div>
        <div v-else-if="store.streamingAnswer || store.isLoading || store.currentClarification" class="msg-row assistant">
          <div class="msg-bubble assistant" :class="{ streaming: !!store.streamingAnswer, loading: store.isLoading && !store.streamingAnswer }">
            <!-- 意图澄清：问题存在歧义时后端中断回答，渲染解读选项卡片等待用户确认（替代加载态） -->
            <ClarifyCard
              v-if="store.currentClarification"
              :clarification="store.currentClarification"
              :loading="clarifyResending"
              @select="handleClarifySelect"
              @dismiss="handleClarifyDismiss"
            />
            <template v-else>
              <ThinkingBlock v-if="store.currentThinking.length > 0" :steps="store.currentThinking" :live="store.isLoading" />
              <!-- FR-23 流式折叠面板：模型 <think> 内容实时跟随（live 呼吸点）；无思考输出时不渲染 -->
              <ThinkFoldPanel v-if="store.modelThinking" :thinking="store.modelThinking" live />
              <div v-if="store.searchProgress" class="search-progress">
                {{ searchProgressLabel }}
                <span v-if="store.searchProgress.count">（{{ store.searchProgress.count }} 条）</span>
              </div>
              <!-- F-3.1 加载态：首字节前显示 3 圆点脉动 + "正在思考…" 文案；首字节后切换为流式答案 -->
              <div v-if="store.isLoading && !store.streamingAnswer && store.currentThinking.length === 0" class="loading-dots">
                <span class="dot"></span>
                <span class="dot"></span>
                <span class="dot"></span>
                <span class="loading-text">正在思考…</span>
              </div>
              <!-- FR-21 流式阶段同样经 CitationText 解析 [n]（refs 取 currentRefs 实时槽位） -->
              <CitationText
                :html="renderMarkdown(store.streamingAnswer || '')"
                :refs="store.currentRefs.map((r) => r.path ?? '')"
                @cite="openLiveCitation"
              />
              <!-- FR-09-2 流式阶段预览 multimodal：done 之前到达的结构化输出 -->
              <MultimodalOutputCard v-if="store.currentMultimodal" :output="store.currentMultimodal" />
              <RefsList v-if="store.currentRefs.length > 0" :refs="store.currentRefs" />
            </template>
          </div>
        </div>
      </div>

      <!-- T02463（Q9/R-C3-3）：输入条上方常驻当前模型名与来源（个人/共享），可点击切换，与编译进度页一致 -->
      <div class="input-model-context">
        <ModelSelector />
      </div>

      <!-- 输入区：单行 textarea + 按钮行同行，缩小垂直间距
           输入框偏好（按用户隔离）通过 CSS 变量与 class 注入：字体大小 / 主题 / 紧凑模式 -->
      <div
        class="input-area"
        :class="['ib-theme-' + inputBoxStore.settings.inputTheme, { 'ib-compact': inputBoxStore.settings.compact }]"
        :style="{ '--input-font-size': inputBoxStore.settings.fontSize + 'px' }"
      >
        <!-- 快捷回复：用户个人预设，点击直接填入输入框（按用户隔离） -->
        <div v-if="inputBoxStore.settings.quickReplies.length" class="quick-replies">
          <button
            v-for="(qr, qi) in inputBoxStore.settings.quickReplies"
            :key="qi"
            type="button"
            class="quick-reply-chip"
            :title="qr"
            @click="applyQuickReply(qr)"
          >{{ qr }}</button>
        </div>
        <el-input
          ref="queryInputRef"
          v-model="inputQuestion"
          type="textarea"
          :rows="1"
          :autosize="{ minRows: 1, maxRows: 6 }"
          :placeholder="inputPlaceholder"
          resize="none"
          @keydown="handleKeydown"
        />
        <!-- T02462（Q2）：流式生成中不再禁用输入框，提示用户可预输入并排队 -->
        <p v-if="store.isLoading" class="queue-hint">
          <template v-if="queuedQuestion">
            已排队「{{ queuedQuestion }}」，将在当前回答结束后发送
            <button type="button" class="queue-cancel" @click="cancelQueued">取消排队</button>
          </template>
          <template v-else>
            回答生成中，按 Enter 可排队下一问，将在结束后自动发送
          </template>
        </p>
        <!-- 按钮行：左侧附件+工具栏+高级设置，右侧模型选择+发送，全部同行紧凑布局
             v3.1：v3.0 中"更多"下拉的联网/深度思考与 AI 伙伴选择器已统一挪到高级设置面板
             只保留高频操作（附件 / 工具 / 设置 / 模型 / 发送）以减少视觉负担 -->
        <div class="button-bar">
          <div class="left-buttons">
            <AttachmentUploader
              :attachments="pendingAttachmentIds"
              :icon-only="true"
              @add="handleAddAttachment"
              @remove="handleRemoveAttachment"
            />
            <InputToolbar
              :tools="toolbarTools"
              :active-mode="activeMode"
              :icon-only="true"
              @select="handleSelectMode"
            />
            <!-- 高级设置入口齿轮按钮：点击展开/收起下方面板，承载输出相关非高频设置
                 为什么用齿轮图标：通用"设置"语义，用户无需文字提示即可识别
                 为什么 active 旋转 90°：视觉反馈，区分展开/收起状态 -->
            <button
              type="button"
              class="advanced-toggle"
              :class="{ active: advancedOpen }"
              title="高级设置"
              aria-label="高级设置"
              @click="handleToggleAdvanced"
            >
              <svg class="advanced-icon" width="16" height="16" viewBox="0 0 24 24" fill="none">
                <circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.8"/>
                <path
                  d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"
                  stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"
                />
              </svg>
            </button>
            <!-- 输入框偏好入口：齿轮滑块图标，点击打开"输入框偏好设置"对话框
                 为什么独立按钮：输入偏好（字体/主题/快捷回复/历史/回车发送）与输出相关高级设置正交，
                 并入高级面板会混淆两类设置；独立入口更聚焦、易发现 -->
            <button
              type="button"
              class="ib-settings-toggle"
              title="输入框偏好"
              aria-label="输入框偏好"
              @click="openIbSettings"
            >
              <svg class="ib-settings-icon" width="16" height="16" viewBox="0 0 24 24" fill="none">
                <path d="M4 7h10M18 7h2M4 12h2M10 12h10M4 17h7M15 17h5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
                <circle cx="16" cy="7" r="2.2" stroke="currentColor" stroke-width="1.6"/>
                <circle cx="8" cy="12" r="2.2" stroke="currentColor" stroke-width="1.6"/>
                <circle cx="13" cy="17" r="2.2" stroke="currentColor" stroke-width="1.6"/>
              </svg>
            </button>
          </div>
          <div class="right-buttons">
            <!-- T04177：上下文占用徽章移到发送按钮左侧（原挂在每条 AI 气泡内右下角，absolute 压正文）。
                 数据仍来自 query store 的 SSE done 事件（governor.inputTokens + maxTokens），
                 按当前会话取数——单实例正好对上「本会话当前占用」这个语义 -->
            <ContextUsageBadge
              :thread-id="store.currentThreadId"
              :input-tokens="store.contextInputTokens"
              :max-tokens="store.contextMaxTokens"
            />
            <!-- T02478（PRD X7 回归）：输入提交是本页主 CTA，规则要求「主 CTA 必须带文字，
                 纯图标仅限高频工具栏」。此前只有纸飞机图标 + tooltip，补「发送」文字（图标保留） -->
            <el-button
              v-if="!store.isLoading"
              type="primary"
              class="send-btn"
              :disabled="!inputQuestion.trim()"
              title="发送"
              data-tip="发送问题，基于 vault 知识库检索并生成回答"
              @click="handleSubmit"
            >
              <el-icon><Promotion /></el-icon>
              <span>发送</span>
            </el-button>
            <!-- 停止与发送是同一 CTA 的另一状态，同样带文字 -->
            <el-button
              v-else
              type="danger"
              class="stop-btn"
              title="停止生成"
              data-tip="中断当前回答"
              aria-label="停止生成 - 中断当前回答"
              @click="handleStop"
            >
              <el-icon><VideoPause /></el-icon>
              <span>停止</span>
            </el-button>
          </div>
        </div>
        <Transition name="advanced-panel">
          <div v-if="advancedOpen" ref="advancedPanelRef" class="advanced-panel" @mousedown.stop>
            <el-select
              v-model="activeSkillId"
              size="small"
              class="advanced-skill-select"
              placeholder="AI 伙伴"
              :disabled="store.isLoading"
              @change="handleSkillChange"
            >
              <el-option label="默认（无预设）" value="" />
              <el-option
                v-for="s in skills"
                :key="s.id"
                :label="s.name"
                :value="s.id"
              />
            </el-select>
            <el-select
              v-model="outputMode"
              size="small"
              class="output-mode-select"
              @change="handleOutputModeChange"
            >
              <el-option
                v-for="opt in outputModeOptions"
                :key="opt.value"
                :label="opt.label"
                :value="opt.value"
              />
            </el-select>
            <el-popover
              :visible="outputModesOpen"
              placement="bottom"
              :width="200"
              trigger="manual"
              popper-class="multi-select-popover"
              :popper-style="multiSelectPopperStyle"
              :show-arrow="false"
            >
              <template #reference>
                <el-button
                  size="small"
                  class="output-modes-trigger"
                  :title="outputModesTooltip"
                  @click="toggleOutputModes"
                >
                  <span class="output-modes-label">输出模式</span>
                  <span class="output-modes-count">{{ store.outputModes.length }}/{{ ALL_OUTPUT_MODES.length }}</span>
                </el-button>
              </template>
              <div class="multi-select-list" :style="multiSelectListStyle">
                <el-checkbox
                  v-for="mode in ALL_OUTPUT_MODES"
                  :key="mode"
                  :model-value="store.outputModes.includes(mode)"
                  @change="handleToggleOutputMode(mode)"
                >
                  {{ OUTPUT_MODE_LABELS[mode] }}
                </el-checkbox>
              </div>
            </el-popover>
            <!-- 中间件多选下拉：控制 query workflow 各功能模块的启用/禁用
                 为什么放在输出模式之后、流式开关之前：中间件是更高层的功能开关，
                 涵盖联网搜索/深度思考/扩展工具/追问建议/真流式，与输出模式正交
                 为什么用 popover+checkbox 组合：与 output-modes-trigger 风格一致，
                 且 trigger="manual" 完全规避 outside-click 自动关闭 -->
            <el-popover
              :visible="middlewaresOpen"
              placement="bottom"
              :width="200"
              trigger="manual"
              popper-class="multi-select-popover"
              :popper-style="multiSelectPopperStyle"
              :show-arrow="false"
            >
              <template #reference>
                <el-button
                  size="small"
                  class="middlewares-trigger"
                  :title="middlewaresTooltip"
                  @click="toggleMiddlewares"
                >
                  <span class="middlewares-label">中间件</span>
                  <span class="middlewares-count">{{ store.middlewares.length }}/{{ ALL_MIDDLEWARES.length }}</span>
                </el-button>
              </template>
              <div class="multi-select-list" :style="multiSelectListStyle">
                <el-checkbox
                  v-for="mw in ALL_MIDDLEWARES"
                  :key="mw"
                  :model-value="store.middlewares.includes(mw)"
                  @change="handleToggleMiddleware(mw)"
                >
                  {{ MIDDLEWARE_LABELS[mw] }}
                </el-checkbox>
              </div>
            </el-popover>
            <!-- §真流式输出开关：开=LLM 逐 token 推送（减少等待），关=按句切分假流式 -->
            <el-tooltip
              :content="store.streamMode ? '真流式输出（点击关闭）' : '假流式输出（点击开启真流式）'"
              placement="top"
            >
              <div class="stream-mode-toggle">
                <span class="stream-mode-label">流式</span>
                <el-switch
                  :model-value="store.streamMode"
                  size="small"
                  @change="store.toggleStreamMode()"
                />
              </div>
            </el-tooltip>
          </div>
        </Transition>
      </div>
      <!-- 输入框偏好设置对话框：按用户隔离的个人输入框设置（字体/主题/快捷回复/历史/回车发送/紧凑）
           每次打开从当前用户 store 同步草稿，保存时一次性持久化到 'usercfg::inputbox::<userId>' 命名空间 -->
      <AppModal
        v-model="ibSettingsVisible"
        title="输入框偏好设置"
        width="480px"
      >
        <div class="ib-settings-body">
          <div class="ib-field">
            <label class="ib-label">输入框字体大小</label>
            <div class="ib-slider-row">
              <el-slider v-model="draftFontSize" :min="12" :max="22" :step="1" style="flex:1" />
              <span class="ib-slider-value">{{ draftFontSize }}px</span>
            </div>
          </div>
          <div class="ib-field">
            <label class="ib-label">输入框主题</label>
            <el-radio-group v-model="draftTheme">
              <el-radio value="default">默认</el-radio>
              <el-radio value="sepia">暖色</el-radio>
              <el-radio value="midnight">暗色</el-radio>
            </el-radio-group>
          </div>
          <div class="ib-field ib-inline">
            <span class="ib-label">紧凑模式（缩小内边距与行高）</span>
            <el-switch v-model="draftCompact" />
          </div>
          <div class="ib-field ib-inline">
            <span class="ib-label">回车发送（关闭时 Ctrl/⌘+Enter 发送）</span>
            <el-switch v-model="draftEnterSends" />
          </div>
          <div class="ib-field">
            <label class="ib-label">历史记录偏好</label>
            <el-radio-group v-model="draftHistoryPreference">
              <el-radio value="send">发送时携带本地历史</el-radio>
              <el-radio value="rely">依赖服务端线程记忆</el-radio>
            </el-radio-group>
          </div>
          <div class="ib-field">
            <label class="ib-label">快捷回复（点击填入输入框）</label>
            <div class="ib-qr-list">
              <div v-for="(qr, qi) in draftQuickReplies" :key="qi" class="ib-qr-item">
                <span class="ib-qr-text" :title="qr">{{ qr }}</span>
                <button type="button" class="ib-qr-del" title="删除" @click="removeQuickReply(qi)">×</button>
              </div>
              <div v-if="draftQuickReplies.length === 0" class="ib-qr-empty">暂无快捷回复</div>
            </div>
            <div class="ib-qr-add">
              <el-input
                v-model="newQuickReply"
                size="small"
                placeholder="输入快捷回复内容，回车添加"
                @keyup.enter="addQuickReply"
              />
              <el-button size="small" type="primary" data-tip="将上方输入的文本添加为一条快捷回复" @click="addQuickReply">添加</el-button>
            </div>
          </div>
        </div>
        <template #footer>
          <el-button data-tip="将隔离浏览器设置恢复为系统默认值" @click="resetIbSettings">恢复默认</el-button>
          <el-button data-tip="放弃本次修改并关闭设置" @click="ibSettingsVisible = false">取消</el-button>
          <el-button type="primary" data-tip="保存隔离浏览器设置更改" @click="saveIbSettings">保存</el-button>
        </template>
      </AppModal>
    </div>
    <!-- F-3.2 图片点击放大预览：通过事件委托捕获 v-html 中的 img 点击触发 -->
    <el-image-viewer
      v-if="previewVisible"
      :url-list="[previewSrc]"
      @close="previewVisible = false"
    />
    <!-- v3 视频生成对话框：独立于 query SSE 流，走 POST /api/media/video + 轮询 -->
    <!-- 为什么独立对话框：视频生成需数分钟，走 SSE 流会触发 60s 超时，独立对话框 + 轮询更稳定 -->
    <AppModal
      v-model="videoDialogVisible"
      title="视频生成"
      width="560px"
      @close="closeVideoDialog"
    >
      <div class="video-dialog-body">
        <!-- 输入区：仅在 idle 或 failed 状态显示，允许用户（重新）提交 -->
        <div v-if="videoStatus === 'idle' || videoStatus === 'failed'" class="video-input-section">
          <el-input
            v-model="videoPrompt"
            type="textarea"
            :rows="3"
            placeholder="描述你想生成的视频内容，例如：一只猫在草地上奔跑"
            maxlength="500"
            show-word-limit
          />
          <el-button
            type="primary"
            class="video-submit-btn"
            data-tip="根据提示词调用模型生成一段视频（通常需 1-5 分钟）"
            @click="submitVideoTask"
          >
            生成视频
          </el-button>
          <div v-if="videoError" class="video-error-tip">{{ videoError }}</div>
        </div>
        <!-- 进行中状态：显示进度条与状态文案 -->
        <div v-else-if="videoStatus === 'queued' || videoStatus === 'processing'" class="video-progress-section">
          <div class="video-status-text">
            <el-icon class="is-loading"><Loading /></el-icon>
            <span>{{ videoStatus === 'queued' ? '任务排队中…' : '视频生成中…' }}</span>
          </div>
          <el-progress :percentage="videoProgress" :stroke-width="10" :duration="1" />
          <div class="video-tip">
            {{ videoStatus === 'queued' ? '任务已提交，正在排队（通常 1-5 分钟）' : '视频生成中（通常 1-5 分钟）' }}，
            可关闭对话框，后台继续生成
          </div>
        </div>
        <!-- 完成状态：显示视频播放器与下载链接 -->
        <div v-else-if="videoStatus === 'completed'" class="video-result-section">
          <video
            v-if="videoUrl"
            :src="resolveMediaUrl(videoUrl)"
            controls
            class="video-player"
          />
          <div class="video-actions">
            <a v-if="videoUrl" :href="resolveMediaUrl(videoUrl)" target="_blank" rel="noopener" class="video-download-link">
              下载视频
            </a>
            <el-button size="small" data-tip="重置视频对话框，重新填写提示词生成新视频" @click="resetVideoDialog">重新生成</el-button>
          </div>
        </div>
      </div>
      <template #footer>
        <el-button data-tip="关闭视频生成对话框" @click="closeVideoDialog">关闭</el-button>
      </template>
    </AppModal>
    <!-- FR-21 引用溯源浮层（T01755）：点击正文 [n] 角标展示被引页 chunk 原文 -->
    <CitationModal
      v-model:open="citeOpen"
      :page-path="citePagePath"
      :slot-num="citeSlot"
      :query="citeQuery"
      @open-page="handleCitationOpenPage"
    />
    <TtsController />
  </div>
</template>

<style scoped>
/* 自适应全屏：撑满父容器（App.vue 的 .content 是 flex:1 + min-height:0），让聊天区获得最大可视高度
   关键：每个 flex 子项都要 min-height: 0，否则会被内容撑大导致滚动失效 */
.query-page {
  display: flex;
  flex-direction: row;
  flex: 1;
  min-height: 0;
  height: 100%;
  position: relative;
}

/* F-3.11 隐藏态浮动展开按钮：fixed 在左上角，hidden 态时可见
   为什么用 fixed 而非 absolute：sidebar 宽度 0 后按钮需脱离布局流，避免挤压主区 */
.sidebar-show-btn {
  position: absolute;
  top: 12px;
  left: 12px;
  z-index: 20;
  width: 32px;
  height: 32px;
  border-radius: 8px;
  border: 1px solid var(--accent-readable);
  background: var(--accent-cyan-a10, rgba(0, 245, 255, 0.1));
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  cursor: pointer;
  font-size: 16px;
  backdrop-filter: var(--blur);
  transition: all 0.2s ease;
}
.sidebar-show-btn:hover {
  background: var(--accent-cyan-a20, rgba(0, 245, 255, 0.2));
  border-color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

.query-card {
  flex: 1;
  min-height: 0;
  padding: 20px 28px;
  display: flex;
  flex-direction: column;
  position: relative;
  overflow: hidden;
}

.card-deco {
  position: absolute;
  bottom: -60px;
  left: -60px;
  width: 260px;
  height: 260px;
  background: var(--grad-aurora);
  opacity: 0.08;
  transform: rotate(-20deg);
  border-radius: 40px;
  pointer-events: none;
}

/* 顶部 head 行已移除（ModelSelector 下沉到按钮行），最大化聊天区域视野 */
/* min-height: 0 是关键：flex 子项默认 min-height: auto = 内容最小高度，
   会让 chat-body 即使设了 overflow:auto + flex:1 也无法滚动（被内容撑大） */
.chat-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 4px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  position: relative;
  z-index: 1;
  /* 滚动条样式：让滚动条更明显，用户能直观看到可滚动 */
  scrollbar-width: thin;
  scrollbar-color: var(--accent-purple-a30) transparent;
}
.chat-body::-webkit-scrollbar {
  width: 6px;
}
.chat-body::-webkit-scrollbar-track {
  background: transparent;
}
.chat-body::-webkit-scrollbar-thumb {
  background: var(--accent-purple-a30);
  border-radius: 3px;
}
.chat-body::-webkit-scrollbar-thumb:hover {
  background: var(--neon-purple);
}

.chat-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 18px;
}

.empty-tip {
  margin: 0;
  color: var(--text-soft);
  font-size: 14px;
  font-family: var(--font-mono);
}

.empty-suggestions {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  justify-content: center;
}

.suggestion-chip {
  appearance: none;
  padding: 8px 16px;
  background: var(--accent-purple-a08, rgba(176, 38, 255, 0.08));
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-pill);
  font-size: 13px;
  line-height: 1.4;
  color: var(--text-base);
  cursor: pointer;
  transition: all 0.3s ease;
  font-family: var(--font-body);
}

.suggestion-chip:hover,
.suggestion-chip:focus-visible {
  background: var(--accent-purple-a18, rgba(176, 38, 255, 0.18));
  border-color: var(--purple-readable, var(--neon-purple));
  color: var(--purple-readable, var(--accent-readable, var(--neon-cyan, #00f5ff)));
  transform: translateY(-2px);
  box-shadow: var(--glow-purple);
}
.suggestion-chip:focus-visible {
  /* 焦点环跟随当前可读前景（上面已把 color 切到紫 readable），不额外引入描边 token 消费点。 */
  outline: 2px solid currentColor;
  outline-offset: 2px;
}

.msg-row {
  display: flex;
  gap: 12px;
  align-items: flex-start;
}

.msg-row.user {
  flex-direction: row-reverse;
}

.msg-avatar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}

/* 内容包装器：气泡 + 工具栏垂直排列，让工具栏显示在气泡外部下方
   为什么需要 wrapper：msg-row 是 flex 横向布局（avatar + bubble），
   不用 wrapper 的话工具栏会被当作 flex 第三项横向排列
   用户气泡单独收窄到 55%：用户消息通常简短，沿用 75% 会显得气泡空旷、
   文字稀疏，55% 与输入框 820px 视觉节奏更协调 */
.msg-content-wrapper {
  display: flex;
  flex-direction: column;
  min-width: 0;
  max-width: 75%;
}
.msg-content-wrapper.user {
  align-items: flex-end;
  /* §用户气泡宽度恢复 100%：撑满可用宽度，高度通过 padding/line-height 收窄减少占用空间 */
  max-width: 100%;
}
.msg-content-wrapper.assistant {
  /* §AI 气泡撑满可用宽度：避免长内容（代码/表格/长段）在 75% 宽度内被迫横向滚动
     覆盖父级 .msg-content-wrapper 的 max-width: 75%，让 LLM 回复自适应屏幕宽度 */
  align-items: flex-start;
  max-width: 100%;
}

.msg-content-wrapper.editing {
  /* 编辑态：user 编辑气泡撑满问答区宽度，给用户输入更宽的视野方便编辑
     flex:1 1 100% 让 wrapper 在 .msg-row(flex 行) 中横向填满（减去头像）；
     align-items:stretch 抵消 .msg-content-wrapper.user 的 flex-end，让内层气泡撑满宽度；
     .msg-edit 已是 width:100% 自动跟随撑满 */
  flex: 1 1 100%;
  max-width: 100%;
  align-items: stretch;
}
/* 编辑态气泡放宽上下内边距（原 user 气泡 padding 仅 2px 过窄），让 textarea 不贴边、输入更舒适 */
.msg-content-wrapper.editing .msg-bubble.user {
  padding: 10px 12px;
}

/* 超时重发入口：常驻显示（不经 hover 工具栏），明确给出超时失败态的恢复动作。
   采用暖色警示色（amber）与主题霓虹色区分，提示"此条回答因超时中断"。 */
.timeout-resend {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 6px;
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--warning-accent-soft, rgba(255, 159, 28, 0.10));
  border: 1px solid var(--warning-accent-border, rgba(255, 159, 28, 0.35));
}
.timeout-resend-tip {
  font-size: 12px;
  color: var(--warning-readable, var(--warning-accent-hover, #ffb84d));
  font-family: var(--font-mono, monospace);
}
.resend-btn {
  padding: 4px 14px;
  border-radius: 6px;
  border: none;
  background: var(--warning-accent, #ff9f1c);
  color: var(--warning-accent-ink, #1a1205);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.2s ease;
}
.resend-btn:hover {
  background: var(--warning-accent-hover, #ffb347);
  box-shadow: 0 0 8px var(--warning-accent-border, rgba(255, 159, 28, 0.5));
}
.resend-btn:active {
  transform: translateY(1px);
}

/* §用户头像收窄：从 36px 收到 30px，每条用户消息行减少约 6px 垂直占用，
   累积为更多阅读回复内容的视野（气泡高度收窄的核心杠杆是头像高度，
   因为 .msg-row 用 align-items: flex-start，行高 = max(头像, 气泡)） */
.user-avatar {
  width: 30px;
  height: 30px;
  border-radius: 50%;
  /* T04472：头像与用户气泡同面同语义，直接复用 T04447 已实算达标的配对 token
     （原先 background: var(--grad-fire) + color: #fff 在 7/8 主题跌破 AA，最差 macaron 1.49） */
  background: var(--on-fire-bg);
  color: var(--on-fire-fg);
  text-shadow: var(--bubble-user-text-shadow);
  font-size: 10px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
  font-family: var(--font-mono);
  box-shadow: var(--glow-magenta);
}

/* 消息气泡：不对称圆角 + 渐变；紧凑 padding 减少行间留白，让同屏看到更多内容
   max-width 由父级 .msg-content-wrapper 控制，气泡自身撑满父级即可
   v2 优化：padding 从 10px 14px 收紧到 8px 12px；font-size 14 → 13.5px，
   让用户消息在屏幕中更紧凑，留出更多空间展示 AI 回复 */
.msg-bubble {
  padding: 8px 12px;
  border-radius: 14px;
  font-size: 13.5px;
  line-height: 1.55;
  color: var(--text-base);
  position: relative;
}

.msg-bubble.assistant {
  /* §AI 气泡撑满 wrapper：避免内容在 75% 父级宽度内被迫横向滚动，width: 100% 让气泡跟随 wrapper 宽度自适应屏幕 */
  width: 100%;
  background: var(--accent-cyan-a06, rgba(0, 245, 255, 0.06));
  border: 1px solid var(--accent-readable);
  border-top-left-radius: 4px;
  backdrop-filter: var(--blur);
}

/* T00261：AI 回复气泡内 FAQ 问答对（常被模型包进代码块）背景跟随主题，
   避免全局 style.css 的近黑 pre 背景 rgba(5,0,16,0.6) 在气泡内形成突兀黑色块；
   用 --bg-card（浅色主题为浅色、深色主题为深色）实现「与主题背景一致」，
   而非 --bg-elevated（仅 light-business 定义，其他浅色主题会回退成暗色） */
.msg-bubble.assistant :deep(.markdown-body pre) {
  background: var(--bg-card, rgba(247, 248, 250, 0.9));
  border-color: var(--border-color, rgba(128, 128, 128, 0.25));
}

.msg-bubble.assistant :deep(.markdown-body pre code) {
  color: var(--text-base);
  background: transparent;
}

.msg-bubble.assistant::before {
  content: '';
  position: absolute;
  top: 0; left: 0; right: 0;
  height: 1px;
  background: linear-gradient(90deg, var(--neon-cyan), transparent);
}

/* FR-22 终态视觉区分（T01737）：已中断/已失败的气泡左侧加状态色竖条。
   为什么只用边条不整块变色：interrupted 是用户主动行为（非错误），轻提示即可；
   error 用 --danger 强提示。颜色消费 T01728 语义变量，暗色/多主题自动适配。 */
.msg-bubble.assistant.status-interrupted {
  border-left: 3px solid var(--warning, #e6a23c);
}

.msg-bubble.assistant.status-error {
  border-left: 3px solid var(--danger, #f56c6c);
}

.msg-bubble.user {
  background: var(--bubble-user-bg);
  border-top-right-radius: 4px;
  /* T04447：底 / 前景 / 阴影一律走气泡专用 token。
     旧注释「强制白色 + 强阴影确保任意主题可读」经实测不成立——白字压 --grad-fire 在 8 主题里
     7 个不达 AA 4.5:1（最差 macaron 1.49），实算不看 text-shadow。取值口径见 style.css。 */
  color: var(--bubble-user-fg);
  text-shadow: var(--bubble-user-text-shadow);
  box-shadow: 0 4px 20px var(--accent-pink-a30, rgba(255, 0, 110, 0.3));
  /* §高度收窄（续）：头像收到 30px 后，气泡自身再收紧行高 1.2→1.1，
     多行用户问题（用户常输入多行）每行再省约 1.3px，单行气泡更贴文字 */
  padding: 2px 12px;
  line-height: 1.1;
  font-size: 13px;
}

/* §修复：用户气泡内的 .msg-content.markdown-body 会被全局 style.css 中
   .markdown-body { color: var(--text-base) } 覆盖（特异性 0,1,0 vs 颜色继承优先级），
   必须在 .msg-bubble.user 下用 :deep 提高特异性，强制气泡前景 token 覆盖主题文字色。
   为什么不用 !important：scoped + :deep 已经把特异性提升到 0,3,0 足以压过全局规则 */
.msg-bubble.user :deep(.msg-content),
.msg-bubble.user :deep(.markdown-body),
.msg-bubble.user :deep(.markdown-body p),
.msg-bubble.user :deep(.markdown-body strong) {
  color: var(--bubble-user-fg);
  text-shadow: var(--bubble-user-text-shadow);
}

/* 流式输出时的脉动效果 */
.msg-bubble.streaming {
  animation: neon-pulse 1.5s ease-in-out infinite;
}

.msg-content {
  /* 关键：去掉 white-space: pre-wrap，避免 LLM 输出中的 \n\n 被保留为视觉空行
     markdown-it 已经用 <p> 标签处理段落分隔，配合 normal 空白让段落紧凑 */
  white-space: normal;
  word-break: break-word;
}

/* 用户纯文本消息需要保留原始换行（用户可能输入多行问题）
   用 pre-wrap 让换行符成为 <br> 等效，避免 markdown 解析影响用户内容 */
.msg-bubble.user .msg-content {
  white-space: pre-wrap;
}

.search-progress {
  margin: 4px 0 8px;
  padding: 4px 10px;
  background: var(--accent-cyan-a08, rgba(0, 245, 255, 0.08));
  border-left: 2px solid var(--accent-readable, var(--neon-cyan));
  border-radius: 0 4px 4px 0;
  font-size: 12px;
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  font-family: var(--font-mono);
}

/* F-3.12 联想提问：横向 chip 布局，超出横向滚动，不换行
   位置已迁移到 refs 上方，紧贴答案末尾 */
.msg-followups {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px dashed var(--purple-readable);
  display: flex;
  align-items: center;
  gap: 8px;
  /* 横向滚动：track 负责滚动区，label 固定不滚 */
  flex-wrap: nowrap;
  overflow: hidden;
}

.followups-label {
  font-size: 10px;
  color: var(--text-dim);
  font-family: var(--font-mono);
  letter-spacing: 1px;
  flex-shrink: 0;
}

/* F-3.12 track：横向 chip 容器，超出可横向滚动 */
.followups-track {
  display: flex;
  gap: 6px;
  overflow-x: auto;
  scrollbar-width: thin;
  scrollbar-color: var(--accent-cyan-a30, rgba(0, 245, 255, 0.3)) transparent;
  /* 隐藏横向滚动条视觉，保持纯净 */
  -ms-overflow-style: none;
}
.followups-track::-webkit-scrollbar {
  height: 4px;
}
.followups-track::-webkit-scrollbar-thumb {
  background: var(--accent-cyan-a30, rgba(0, 245, 255, 0.3));
  border-radius: 2px;
}

/* F-3.12 chip：nowrap 保证 chip 内文字不换行，track 才能横向滚动 */
.followup-chip {
  appearance: none;
  position: relative;
  flex-shrink: 0;
  white-space: nowrap;
  padding: 4px 12px;
  background: var(--accent-cyan-a08, rgba(0, 245, 255, 0.08));
  border: 1px solid var(--accent-readable);
  border-radius: var(--radius-pill);
  font-size: 11px;
  line-height: 1.4;
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  font-family: var(--font-mono);
  cursor: pointer;
  transition: all 0.25s;
}

.followup-chip:hover,
.followup-chip:focus-visible {
  background: var(--accent-cyan-a18, rgba(0, 245, 255, 0.18));
  border-color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  transform: translateY(-1px);
}
.followup-chip:focus-visible {
  /* 与 suggestion-chip 同口径：焦点环用当前可读前景，防止新增审计描边消费点。 */
  outline: 2px solid currentColor;
  outline-offset: 2px;
}

/* F-3.12 CSS tooltip：hover 200ms 内淡入，无需 JS 库
   为什么用 CSS 而非 el-tooltip：轻量零依赖，transition-duration 精确控制 200ms */
.chip-tooltip {
  position: absolute;
  bottom: calc(100% + 6px);
  left: 50%;
  transform: translateX(-50%);
  padding: 3px 8px;
  /* T04472 #9：浮层原先坐 --bg-card-solid + #fff —— 浅底族该面就是白，实测 1.00~1.02:1
     （文字完全看不见）。改为不透明浮层专用面，前景与底成对取值（逐主题实算见
     test/contrast-sweep-hard-white.test.ts）；light-business.css 原来的选择器补丁同时下线。 */
  background: var(--on-tooltip-bg);
  color: var(--on-tooltip-fg);
  font-size: 10px;
  font-family: var(--font-body);
  border-radius: 4px;
  white-space: nowrap;
  pointer-events: none;
  opacity: 0;
  transition: opacity 200ms ease;
  z-index: 10;
}
.followup-chip:hover .chip-tooltip {
  opacity: 1;
}

/* 消息内联编辑态：user 气泡切换为可编辑 textarea + 确认/取消 */
.msg-edit {
  width: 100%;
}
.msg-edit :deep(.el-textarea__inner) {
  background: var(--bg-input, #fff);
  color: var(--text-bright, #f3e9ff);
  border-color: var(--border-glass, var(--accent-cyan-a30, rgba(0, 245, 255, 0.3)));
  border-radius: 8px;
  font-size: 14px;
  line-height: 1.6;
}
.msg-edit-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 8px;
  /* T04175 根因修复：操作条此前直接坐在 .msg-bubble.user 的 --grad-fire 渐变面上，
     而按钮取的是「页面底色」口径的 --text-soft + 淡青描边——两套口径叠在一起，
     实测「确认发送」（即重新发送入口）在商务浅白 1.01:1、其余主题 1.30–2.52:1，
     用户读作「按钮颜色与主题冲突，看不清」。
     同组件的编辑框早已自带 --bg-input 不透明面，只有按钮漏了这一层。
     补齐同口径的独立面后，主题文字/边框 token 回到它们被设计时的底色上。 */
  background: var(--bg-card-solid, var(--bg-input, #fff));
  border: 1px solid var(--border-color, rgba(128, 128, 128, 0.25));
  border-radius: 8px;
  padding: 6px 8px;
}
.edit-btn {
  padding: 5px 14px;
  border-radius: 8px;
  border: 1px solid transparent;
  font-size: 13px;
  cursor: pointer;
  transition: all 0.2s ease;
}
.edit-btn.confirm {
  /* T04175：主操作与次操作原本配色完全相同（同为 --text-soft 幽灵按钮），
     即便换了面也仍分不出主次。主操作改用「前景可读强调色」——描边+文字同色、字重加一档，
     色值由各主题的 --accent-readable 保证对所在面 ≥4.5:1（装饰性的淡底仍留给 hover）。 */
  background: transparent;
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  border-color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  font-weight: 600;
}
.edit-btn.confirm:hover {
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  background: var(--accent-cyan-a12, rgba(0, 245, 255, 0.12));
  border-color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}
.edit-btn.cancel {
  background: transparent;
  color: var(--text-base, #555);
  /* 描边就是按钮的可见轮廓：主题的淡边框色（light-business #e6e8ec）对白卡片只有 1.15:1，
     等于没有边界；按 WCAG 1.4.11 非文本控件 3:1 改用 --text-soft（各主题 ≥3.8:1）。 */
  border-color: var(--text-soft, #666);
}
.edit-btn.cancel:hover {
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  border-color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

/* T02463（Q9）：输入条上方常驻模型上下文——左对齐、轻量，与输入区同宽居中 */
.input-model-context {
  margin: 8px auto 0;
  max-width: 820px;
  width: 100%;
  display: flex;
  justify-content: flex-start;
}

/* 输入区：居中显示 + 主题适配浅色背景 + 毛玻璃
   为什么用 --bg-card 而非 --bg-glass：输入区需要更强的不透明度让文字清晰，--bg-card 已是主题感知变量 */
.input-area {
  margin: 6px auto 0;
  max-width: 820px;
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 4px;
  position: relative;
  z-index: 2;
  padding: 10px 14px;
  background: var(--bg-card);
  backdrop-filter: var(--blur);
  -webkit-backdrop-filter: var(--blur);
  border: 1px solid var(--border-glass, var(--accent-cyan-a20, rgba(0, 245, 255, 0.2)));
  border-radius: 14px;
  box-shadow: 0 4px 18px var(--accent-purple-a15, rgba(176, 38, 255, 0.15));
}

/* 让 textarea 内部行高与字号紧凑，避免文字下方出现空行
   el-textarea 默认 min-height: 33px 会撑出空行；强制 min-height: 0 让高度由 rows/autosize 决定 */
.input-area :deep(.el-textarea) {
  --el-textarea-min-height: 0;
}
.input-area :deep(.el-textarea__inner) {
  padding: 4px 8px;
  line-height: 1.5;
  min-height: 0 !important;
  box-shadow: none;
  /* 主题适配背景：el-textarea 默认白底，深色主题下会刺眼；用透明让父容器背景透出 */
  background: transparent;
  color: var(--text-base);
  border: none;
  /* 输入框字体大小（按用户隔离偏好）：由 --input-font-size 注入，缺省回退 14px */
  font-size: var(--input-font-size, 14px);
  transition: font-size 0.15s ease;
}
/* 输入框主题（按用户隔离偏好）：sepia 暖色 / midnight 暗色，仅在输入框范围内微调视觉，
   半透明背景适配全局明暗主题，不破坏整体一致性 */
.input-area.ib-theme-sepia :deep(.el-textarea__inner) {
  background: var(--ib-sepia-bg, rgba(255, 244, 224, 0.55));
  color: var(--ib-sepia-text, #5b4636);
  border: 1px solid var(--ib-sepia-border, rgba(180, 140, 80, 0.45));
  border-radius: 8px;
}
.input-area.ib-theme-midnight :deep(.el-textarea__inner) {
  background: var(--ib-midnight-bg, rgba(10, 14, 24, 0.72));
  color: var(--ib-midnight-text, #d6e2ff);
  border: 1px solid var(--ib-midnight-border, rgba(90, 130, 220, 0.5));
  border-radius: 8px;
}
/* 紧凑模式（按用户隔离偏好）：缩小 textarea 内边距与行高 */
.input-area.ib-compact :deep(.el-textarea__inner) {
  padding: 2px 6px;
  line-height: 1.35;
}
.input-area :deep(.el-textarea__inner)::placeholder {
  color: var(--text-dim);
}
/* textarea 选区高亮：el-textarea 内部 ::selection 不会被全局 ::selection 覆盖
   用主题变量让各主题自动适配，避免深色主题下高亮不明显 */
.input-area :deep(.el-textarea__inner)::selection {
  background: var(--accent-pink-a50, rgba(255, 0, 110, 0.5));
  color: var(--text-bright);
}

/* 快捷回复：用户个人预设 chips，点击填入输入框（按用户隔离） */
.quick-replies {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.quick-reply-chip {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 3px 10px;
  font-size: 12px;
  color: var(--text-base);
  background: var(--accent-cyan-a10, rgba(0, 245, 255, 0.1));
  border: 1px solid var(--accent-readable);
  border-radius: 999px;
  cursor: pointer;
  transition: all 0.15s ease;
}
.quick-reply-chip:hover {
  background: var(--accent-cyan-a20, rgba(0, 245, 255, 0.2));
}

/* 输入框偏好入口按钮：与高级设置齿轮同款风格 */
.ib-settings-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-dim);
  cursor: pointer;
  border-radius: 8px;
  transition: all 0.15s ease;
}
.ib-settings-toggle:hover {
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  background: var(--accent-cyan-a10, rgba(0, 245, 255, 0.1));
}

/* 输入框偏好设置对话框 */
.ib-settings-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.ib-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ib-field.ib-inline {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
}
.ib-label {
  font-size: 13px;
  color: var(--text-base);
}
.ib-slider-row {
  display: flex;
  align-items: center;
  gap: 10px;
}
.ib-slider-value {
  font-size: 13px;
  /* T04530：弹窗内数值标签按模态落点面重算不足 AA，--text-dim 改 --text-soft */
  color: var(--text-soft);
  min-width: 38px;
  text-align: right;
}
.ib-qr-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  min-height: 28px;
}
.ib-qr-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 220px;
  padding: 2px 4px 2px 10px;
  background: var(--accent-cyan-a10, rgba(0, 245, 255, 0.1));
  border: 1px solid var(--accent-readable);
  border-radius: 999px;
}
.ib-qr-text {
  max-width: 170px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--text-base);
}
.ib-qr-del {
  border: none;
  background: transparent;
  /* T04530：弹窗内删除控件按模态落点面重算不足 AA，--text-dim 改 --text-soft */
  color: var(--text-soft);
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
}
.ib-qr-del:hover {
  color: var(--pink-readable, var(--accent-pink, #ff006e));
}
.ib-qr-empty {
  font-size: 12px;
  /* T04530：弹窗内空态提示按模态落点面重算不足 AA，--text-dim 改 --text-soft */
  color: var(--text-soft);
}
.ib-qr-add {
  display: flex;
  gap: 8px;
  margin-top: 4px;
}

/* 按钮行：左侧工具组 + 右侧发送按钮，同一行两端对齐
   T04542 裁决 B：徽章点按目标 44×44 后本行最高控件是 44px；min-height 钉住行高，
   否则徽章 v-if（拿到 governor 统计才渲染）出现/消失会让输入区上下跳 12px。
   发送按钮保持 v3.1 的 30px（刻意不抢占视觉），由 align-items:center 居中。 */
.button-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 44px;
}

.left-buttons {
  display: flex;
  align-items: center;
  gap: 8px;
  /* 1024px 等窄桌面下左侧工具栏会多于可用宽度：让工具栏自己收缩并横向滚动，
     而不是把发送按钮顶出输入框/卡片。右侧 CTA 必须始终完整可见。 */
  flex: 1 1 auto;
  min-width: 0;
}

/* InputToolbar 根节点默认 min-width:auto，会以内容宽度拒绝收缩；显式归零后
   其内部 overflow-x:auto 才会生效。滚动条隐藏，避免在 44px 按钮行里多出一条横条。 */
.left-buttons :deep(.input-toolbar) {
  min-width: 0;
  flex-shrink: 1;
  scrollbar-width: none;
}
.left-buttons :deep(.input-toolbar::-webkit-scrollbar) {
  display: none;
}

/* 右侧按钮组：模型选择下拉条 + 发送按钮同行紧贴 */
.right-buttons {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

/* FR-09-2 多模态输出选择器：紧凑尺寸，与工具栏图标对齐 */
.output-mode-select {
  width: 110px;
  flex-shrink: 0;
}
.output-mode-select :deep(.el-input__wrapper) {
  border-radius: 16px;
  background: var(--accent-cyan-a05, rgba(0, 245, 255, 0.05));
  box-shadow: 0 0 0 1px var(--accent-cyan-a20, rgba(0, 245, 255, 0.2)) inset;
}
.output-mode-select :deep(.el-input__wrapper):hover {
  box-shadow: 0 0 0 1px var(--neon-cyan, #00f5ff) inset;
}

/* v2: 多输出模式多选 trigger：紧凑按钮，hover 高亮，显示当前开启数量
   为什么用按钮而非 dropdown 自带 trigger：el-dropdown 默认 trigger 是 a 标签无样式，
   用 el-button 包裹可复用主题适配样式 */
.output-modes-trigger {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 5px 10px;
  border-radius: 16px;
  background: var(--accent-purple-a05, rgba(176, 38, 255, 0.05));
  border: 1px solid var(--purple-readable);
  color: var(--text-soft, #888);
  font-size: 12px;
  cursor: pointer;
  transition: all 0.2s;
}
.output-modes-trigger:hover {
  border-color: var(--purple-readable, var(--neon-purple, #b226ff));
  color: var(--purple-readable, var(--neon-purple, #b226ff));
}
.output-modes-label {
  font-family: var(--font-mono);
  letter-spacing: 0.5px;
}
.output-modes-count {
  font-size: 11px;
  color: var(--text-dim, #aaa);
  font-family: var(--font-mono);
}
/* 中间件多选 trigger：与 output-modes-trigger 风格统一，用 magenta 色调区分语义
   为什么独立色系：中间件是功能开关（启用/禁用），输出模式是可见性开关（显示/隐藏），
   语义不同需视觉区分，避免用户混淆 */
.middlewares-trigger {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 5px 10px;
  border-radius: 16px;
  background: var(--accent-magenta-a05, rgba(255, 0, 255, 0.05));
  border: 1px solid var(--pink-readable);
  color: var(--text-soft, #888);
  font-size: 12px;
  cursor: pointer;
  transition: all 0.2s;
}
.middlewares-trigger:hover {
  border-color: var(--pink-readable, var(--neon-magenta, #ff00ff));
  color: var(--pink-readable, var(--neon-magenta, #ff00ff));
}
.middlewares-label {
  font-family: var(--font-mono);
  letter-spacing: 0.5px;
}
.middlewares-count {
  font-size: 11px;
  color: var(--text-dim, #aaa);
  font-family: var(--font-mono);
}
/* §真流式开关：与 output-modes-trigger 同行紧凑布局，胶囊样式 */
.stream-mode-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 16px;
  background: var(--accent-cyan-a05, rgba(0, 229, 255, 0.05));
  border: 1px solid var(--accent-readable);
  cursor: pointer;
  transition: all 0.2s;
}
.stream-mode-toggle:hover {
  border-color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}
.stream-mode-label {
  font-size: 12px;
  color: var(--text-soft, #888);
  font-family: var(--font-mono);
  letter-spacing: 0.5px;
}

/* 发送/停止按钮：v3.1 缩小尺寸（从原 large 38px 收到 30px 高），避免视觉抢占输入区
   为什么用 padding 而非 size 属性：仅需控制外边距 + 内边距
   为什么要 flex-shrink:0：在右栏 flex 容器中避免被压缩成 0 宽
   T02478（PRD X7 回归）：这对主 CTA 由纯图标改为「图标 + 文字」，
   停止沿用同一组尺寸，切换状态时按钮位置与高度不跳变 */
.send-btn,
.stop-btn {
  flex-shrink: 0;
  padding: 6px 12px;
  border-radius: 10px;
  min-height: 30px;
  height: 30px;
}
.send-btn :deep(.el-icon),
.stop-btn :deep(.el-icon) {
  font-size: 14px;
}
/* 图标 + 文字成对后，与 Element Plus 默认 6px 间隙对齐（el-button 内两个子元素自带 margin） */
.send-btn span,
.stop-btn span {
  font-size: 13px;
}
/* T02462（Q2）：流式期间可预输入并排队下一问的提示 */
.queue-hint {
  margin: 4px 2px 0;
  font-size: 12px;
  color: var(--text-soft, #888);
  line-height: 1.4;
}
/* T02462（Q2/R-C4-1）：排队提示中的「取消排队」轻量按钮 */
.queue-cancel {
  margin-left: 8px;
  padding: 0 8px;
  height: 20px;
  font-size: 12px;
  line-height: 18px;
  /* T04175 横向排查：排队取消是 12px 真文字，静息态原用 --text-soft——
     在 macaron 对白卡片只有 3.87:1（低于正文 4.5:1）。改用 --text-base（各主题对卡片面均达标）。 */
  color: var(--text-base, #555);
  background: transparent;
  border: 1px solid var(--border-color, rgba(128, 128, 128, 0.25));
  border-radius: 4px;
  cursor: pointer;
}
.queue-cancel:hover {
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  border-color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

/* 高级设置齿轮按钮：与工具栏按钮视觉对齐，点击时旋转 90° 反馈展开/收起状态
   为什么用胶囊背景：与 output-modes-trigger / stream-mode-toggle 风格统一
   T00263：去掉边框、透明背景，简洁图标样式 */
.advanced-toggle {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: 16px;
  border: none;
  background: transparent;
  color: var(--text-soft, #888);
  cursor: pointer;
  transition: all 0.25s ease;
  flex-shrink: 0;
  padding: 0;
}
.advanced-toggle:hover {
  color: var(--purple-readable, var(--neon-purple, #b226ff));
  background: var(--accent-purple-a12, rgba(176, 38, 255, 0.12));
}
.advanced-toggle.active {
  color: var(--purple-readable, var(--neon-purple, #b226ff));
  background: var(--accent-purple-a18, rgba(176, 38, 255, 0.18));
}
/* 齿轮图标旋转：active 状态旋转 90°，让用户感知面板已展开
   为什么用 transform 而非 background 图标切换：transform 走 GPU 加速且无重排 */
.advanced-icon {
  transition: transform 0.3s ease;
}
.advanced-toggle.active .advanced-icon {
  transform: rotate(90deg);
}

/* 高级设置面板：按钮栏下方的折叠容器，承载输出相关非高频设置
   布局：flex 横排，所有控件在同一行紧凑展示
   为什么用 transform/opacity 而非 height 做动画：v-if 切换时元素从无到有，
   height 无法从 0 过渡到 auto；用 opacity + scaleY 模拟折叠感更流畅 */
.advanced-panel {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 10px 4px 2px;
  border-top: 1px dashed var(--purple-readable);
  /* 起源动画基线：与 Transition 钩子配合 */
  transform-origin: top center;
}

/* v3.1 高级设置面板中 AI 伙伴选择器：与同 panel 内 output-mode-select 宽度策略一致
   为什么要单独命名 advanced-skill-select：原 .skill-selector 是右栏专用类，
   此处 panel 内需要更紧凑宽度，区分命名避免误改 */
.advanced-skill-select {
  width: 130px;
  flex-shrink: 0;
}
.advanced-skill-select :deep(.el-input__wrapper) {
  border-radius: 16px;
  background: var(--accent-cyan-a05, rgba(0, 245, 255, 0.05));
  box-shadow: 0 0 0 1px var(--accent-cyan-a20, rgba(0, 245, 255, 0.2)) inset;
}
.advanced-skill-select :deep(.el-input__wrapper):hover {
  box-shadow: 0 0 0 1px var(--neon-cyan, #00f5ff) inset;
}

/* Vue Transition：advanced-panel 命名钩子
   enter-from/leave-to 设为 opacity:0 + scaleY 收缩
   enter-active/leave-active 提供过渡曲线
   元素出现/消失时由内联 .advanced-panel 接收过渡态 */
.advanced-panel-enter-active,
.advanced-panel-leave-active {
  transition: opacity 0.25s ease, transform 0.25s ease;
  overflow: hidden;
}
.advanced-panel-enter-from,
.advanced-panel-leave-to {
  opacity: 0;
  transform: scaleY(0.6);
}
.advanced-panel-enter-to,
.advanced-panel-leave-from {
  opacity: 1;
  transform: scaleY(1);
}

/* F-3.1 流式输出态：气泡脉动光晕，首字节后激活，让用户感知"正在生成" */
@keyframes neon-pulse {
  0%, 100% {
    box-shadow: 0 0 0 0 transparent;
    border-color: var(--accent-readable);
  }
  50% {
    box-shadow: 0 0 20px 2px var(--accent-cyan-a35, rgba(0, 245, 255, 0.35));
    border-color: var(--accent-readable);
  }
}

/* F-3.1 加载态：首字节前显示 3 圆点脉动 + "正在思考…" 文案 */
.loading-dots {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 0;
}
.loading-dots .dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--neon-cyan, #00f5ff);
  /* 三个圆点依次延迟 0.2s 跳动，形成"波浪"脉动效果 */
  animation: loading-bounce 1.2s ease-in-out infinite;
}
.loading-dots .dot:nth-child(1) { animation-delay: 0s; }
.loading-dots .dot:nth-child(2) { animation-delay: 0.2s; }
.loading-dots .dot:nth-child(3) { animation-delay: 0.4s; }
.loading-dots .loading-text {
  margin-left: 8px;
  font-size: 13px;
  color: var(--text-soft, #888);
}
@keyframes loading-bounce {
  0%, 80%, 100% {
    transform: scale(0.6);
    opacity: 0.4;
  }
  40% {
    transform: scale(1);
    opacity: 1;
  }
}

/* F-3.2 代码块语言徽章：wrapper 提供定位上下文，徽章绝对定位在 pre 右上角
   为什么用 wrapper 而非直接给 pre 加伪元素：徽章是独立 DOM 节点，方便后续扩展复制按钮 */
.markdown-body :deep(.code-block-wrapper) {
  position: relative;
  margin: 0.75em 0;
}

.markdown-body :deep(.code-lang-badge) {
  position: absolute;
  top: 6px;
  right: 8px;
  padding: 2px 8px;
  font-size: 11px;
  font-family: var(--font-mono, monospace);
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  background: var(--accent-cyan-a12, rgba(0, 245, 255, 0.12));
  border: 1px solid var(--accent-readable);
  border-radius: 4px;
  pointer-events: none;
  user-select: none;
  z-index: 1;
  letter-spacing: 0.5px;
}

/* 让 wrapper 内的 pre 不再单独撑外边距，避免双重间距 */
.markdown-body :deep(.code-block-wrapper pre) {
  margin: 0;
}

/* F-3.2 图片悬停反馈：让用户感知图片可点击放大 */
.markdown-body :deep(img) {
  max-width: 100%;
  border-radius: 8px;
  cursor: zoom-in;
  transition: opacity 0.2s ease;
}

.markdown-body :deep(img:hover) {
  opacity: 0.9;
}

/* F-3.7 工具栏触发：hover 包装器（气泡+工具栏）时显现
   必须用 :deep()：.msg-toolbar 属于子组件 MessageToolbar.vue（独立 data-v 作用域），
   若不加 :deep，Vue 会把 Query.vue 的 data-v 强加在 .msg-toolbar 上，
   与真实元素（带 MessageToolbar 的 data-v）不匹配，导致 hover 永远不显现——
   表现为"复制/重新生成/编辑按钮看不见"。这是之前重建后功能消失的根因。 */
.msg-content-wrapper:hover :deep(.msg-toolbar) {
  opacity: 1 !important;
  pointer-events: auto !important;
}
/* 用户与 AI 气泡工具栏统一隐藏/悬停浮现：需求要求用户消息工具栏与 AI 一致，
   默认透明不可点，仅当鼠标悬停所在消息的 .msg-content-wrapper 时才显现。
   不再为 .user 单独加常显覆盖（此前强制 opacity:1 会与"悬停才浮现"需求冲突）。 */

/* F-3.7 代码块复制按钮：hover wrapper 时显现，避免常态视觉噪音 */
.markdown-body :deep(.code-copy-btn) {
  position: absolute;
  top: 6px;
  right: 8px;
  padding: 2px 8px;
  font-size: 11px;
  font-family: var(--font-mono, monospace);
  color: var(--text-soft, #888);
  background: var(--bg-scene, rgba(0, 0, 0, 0.35));
  border: 1px solid var(--accent-readable);
  border-radius: 4px;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.2s ease, color 0.2s ease;
  z-index: 2;
  /* 与语言徽章错位：徽章在右上方，复制按钮在徽章下方
     实际通过 right 偏移避免重叠 */
}

.markdown-body :deep(.code-block-wrapper:hover .code-copy-btn) {
  opacity: 1;
}

.markdown-body :deep(.code-copy-btn:hover) {
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  border-color: var(--accent-readable);
}

/* 有语言徽章时，复制按钮下移避免与徽章重叠 */
.markdown-body :deep(.code-lang-badge) ~ .code-copy-btn {
  top: 28px;
}

/* F-3.8 [N] 引用编号锚点：内联显示，点击不跳转 URL 而是滚动到 ref 卡片 */
.markdown-body :deep(.ref-anchor) {
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  text-decoration: none;
  cursor: pointer;
  font-family: var(--font-mono, monospace);
  font-size: 0.9em;
  padding: 0 2px;
  border-radius: 3px;
  transition: background 0.2s;
}
.markdown-body :deep(.ref-anchor:hover) {
  background: var(--accent-cyan-a18, rgba(0, 245, 255, 0.18));
  text-decoration: underline;
}

/* F-3.8 锚点跳转闪烁高亮：ref-flash 类添加 1.5s 渐变背景 */
:deep(.ref-item.ref-flash) {
  animation: ref-flash-anim 1.5s ease;
}
@keyframes ref-flash-anim {
  0% { background: var(--accent-cyan-a30, rgba(0, 245, 255, 0.3)); }
  60% { background: var(--accent-cyan-a15, rgba(0, 245, 255, 0.15)); }
  100% { background: transparent; }
}

/* 多媒体嵌入容器：video / audio / iframe 统一外边距 + 圆角 + 边框 */
.markdown-body :deep(.media-embed) {
  margin: 0.75em 0;
  border-radius: 10px;
  overflow: hidden;
  border: 1px solid var(--accent-readable);
  background: var(--bg-scene, rgba(0, 0, 0, 0.2));
}

/* 原生 video / audio：宽度自适应，避免超大尺寸撑破气泡 */
.markdown-body :deep(.media-embed video),
.markdown-body :deep(.media-embed audio) {
  width: 100%;
  max-width: 100%;
  display: block;
}

/* audio 无视觉内容，仅保留控件高度，避免大块黑色背景 */
.markdown-body :deep(.media-audio) {
  background: transparent;
  border-width: 1px;
  padding: 6px 8px;
}

/* iframe 嵌入：16:9 响应式比例，适配 B站/YouTube/抖音 */
.markdown-body :deep(.media-iframe) {
  position: relative;
  padding-bottom: 56.25%; /* 9/16，保持 16:9 宽高比 */
  height: 0;
}

.markdown-body :deep(.media-iframe iframe) {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  border: 0;
}

/* v3 视频生成对话框样式：使用 CSS 变量适配主题切换，避免硬编码颜色 */
.video-dialog-body {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-height: 200px;
}
.video-input-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.video-submit-btn {
  align-self: flex-start;
}
.video-error-tip {
  padding: 8px 12px;
  border-radius: 6px;
  background: var(--accent-pink-a10, rgba(255, 100, 150, 0.1));
  border: 1px solid var(--pink-readable);
  color: var(--pink-readable, var(--accent-pink, #ff6496));
  font-size: 13px;
}
.video-progress-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 24px 0;
  align-items: center;
}
.video-status-text {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
  color: var(--text-soft, #888);
}
.video-tip {
  font-size: 12px;
  color: var(--text-soft, #888);
  text-align: center;
}
.video-result-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.video-player {
  width: 100%;
  max-height: 360px;
  border-radius: 8px;
  background: var(--bg-scene, #000);
}
.video-actions {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}
.video-download-link {
  color: var(--purple-readable, var(--accent-purple, #8a5cf5));
  text-decoration: none;
  font-size: 13px;
}
.video-download-link:hover {
  text-decoration: underline;
}

/* 窄桌面（1024 仍保留左侧导航，实际聊天区比 900 更窄）：收紧卡片内边距，
   把空间让给聊天正文与输入行；输入行同时由 .left-buttons 收缩兜底。 */
@media (max-width: 1100px) {
  .query-card {
    padding: 16px 20px;
  }
  /* 1024 且侧栏展开时，6 个 32px 工具 + 间距总共 232px，超出工具栏约 16px；
     769 边界超出约 27px。把图标胶囊从 32px 收到 30px、间距 8→4，
     六枚工具即可完整显示，避免最后一枚「翻译」被裁成半颗。 */
  .left-buttons :deep(.input-toolbar) {
    gap: 4px;
  }
  .left-buttons :deep(.tool-chip.icon-only) {
    padding: 8px 7px;
  }
}
</style>


