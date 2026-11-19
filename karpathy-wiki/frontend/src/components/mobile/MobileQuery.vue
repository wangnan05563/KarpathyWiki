<script setup lang="ts">
// 移动端知识问答页（SRS FR-QRY，v2 多会话优化）：
// - 双模式：列表模式（历史会话，首屏有历史时进入）/ 聊天模式（首屏无历史直接进入，展示招呼语）
// - 历史会话：置顶排序、长按弹出操作菜单（置顶/取消置顶 · 重命名 · 删除）、右下 FAB 新建会话
// - 输入栏：语音输入（Web Speech API）+ 模型切换（useModelStore 预设）+ 发送/停止
// - 会话切换安全：仅"浏览列表"不打断后台生成；主动打开并发送另一会话时优雅中止上一会话流，避免串台
// 视觉：浅白极简商务风（任务列表 + 深蓝高亮），见 styles/mobile-light.css。
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount } from 'vue';
import { ElMessageBox, ElMessage } from 'element-plus';
import {
  Mic,
  Plus,
  MoreFilled,
  Top,
  Edit,
  Delete,
  ChatLineRound,
  Loading,
  Search,
  Close,
} from '@element-plus/icons-vue';
import { API_BASE, apiFetch } from '../../utils/apiBase';
import { renderMarkdown } from '../../utils/markdown';
import { consumeQuerySSEResumable } from '../../utils/sse';
import { useQueryStore, DEFAULT_ACTIVE } from '../../stores/query';
import { useConversationsStore, getLastActiveConversationId, setLastActiveConversationId } from '../../stores/conversations';
import { useAuthStore } from '../../stores/auth';
import { useModelStore } from '../../stores/model';
import {
  loadAiUserConfigForPreset,
  loadSearchUserConfig,
} from '../../services/userConfig';
import type { AiUserConfig, SearchUserConfig } from '../../services/userConfig';
import { AUTO_MODEL, resolveAutoPresetForUser } from '../../utils/autoModel';
import { useChatAutoScroll } from '../../composables/useChatAutoScroll';
import { useSpeechRecognition } from '../../composables/useSpeechRecognition';
import ThinkingBlock from '../ThinkingBlock.vue';
// FR-23 思考过程折叠：模型 <think> 内容面板（与桌面端同组件，样式自适应）
import ThinkFoldPanel from '../ThinkFoldPanel.vue';
import RefsList from '../RefsList.vue';
// FR-21 引用溯源（T01754/56）：移动端正文角标解析 + 底部抽屉浮层
import CitationText from '../CitationText.vue';
import CitationModal from '../CitationModal.vue';
// T02824：FR-QRY-06 移动端消息级朗读——与桌面共用 ttsStore，TtsController 自带
// 固定定位浮现逻辑（仅 state !== 'idle' 时显示），这里只需挂载一次
import TtsController from '../TtsController.vue';
// T02942：移动端消息级朗读入口（朗读/停止 + 加入聆听）
import MobileMessageActions from './MobileMessageActions.vue';
import StateBlock from '../StateBlock.vue';
import FollowupsChips from '../FollowupsChips.vue';
import SessionStatusIcon from '../SessionStatusIcon.vue';
// 意图澄清卡片：问题有歧义时后端中断提问，列出解读选项供用户确认后继续（复用桌面组件）
import ClarifyCard from '../ClarifyCard.vue';
// T05745 P3：移动端流式 assistant 复用统一气泡组件（历史消息仍走旧渲染）
import MessageBubble from '../message/MessageBubble.vue';
import { readBubbleMode, type BubbleMode } from '../../utils/bubbleMode';
import { useBubbleActivity } from '../../composables/useBubbleActivity';
// T04453：上下文占用徽章（含「压缩上下文」入口）——复用桌面同一组件，
// 其浮层已改为 click 触发，触屏点按可用；移动端此前完全没有占用与压缩入口
import ContextUsageBadge from '../ContextUsageBadge.vue';
import type { ChatMessage, Reference, ConversationRecord } from '../../types';

const emit = defineEmits<{ (e: 'open-me'): void }>();

const store = useQueryStore();
const conversationsStore = useConversationsStore();
const authStore = useAuthStore();
const modelStore = useModelStore();

// BYOK 配置（与桌面 Query.vue 一致）：读取用户 per-user AI/搜索配置，
// 问答请求时下发 llmConfig / searchConfig 给后端覆盖服务端共享配置。
const byokConfig = ref<AiUserConfig | null>(null);
const byokSearch = ref<SearchUserConfig | null>(null);
const byokReady = computed(() => !!byokConfig.value && !!byokConfig.value.apiKey);
// 模型显示：优先展示用户已配置的 BYOK 模型，否则回退预制模型（与后端实际生效逻辑一致）
// auto 模式下展示「自动」，提示系统将自动择优（与 ModelSelector 收起态口径一致）
const displayModel = computed(() => {
  if (modelStore.selectedPresetKey === AUTO_MODEL) return '自动';
  if (byokReady.value) return byokConfig.value!.model || '我的模型 (BYOK)';
  return modelStore.currentModel || '模型';
});
const inputQuestion = ref('');
const chatBodyRef = ref<HTMLDivElement | null>(null);
// 当前"激活"会话（其消息驻留 store 扁平缓冲，SSE 写入目标）；切到别的会话会优雅中止其后台流
const activeId = ref<string | null>(null);

// 模式：list=历史会话列表（有历史首屏进入）；chat=问答聊天
const mode = ref<'list' | 'chat'>('chat');
const hasHistory = computed(() => conversationsStore.conversations.length > 0);

// T05745 P3：气泡开关与可见性。移动端只在 chat 模式渲染当前 active 会话的 currentTurn，
// 后台并行会话不挂载气泡；列表模式/切后台/滚出视口时 active=false 暂停流光。
const bubbleMode = ref<BubbleMode>(readBubbleMode());
const { active: bubbleActive } = useBubbleActivity(
  chatBodyRef,
  computed(() => mode.value === 'chat'),
);
// done 后 currentTurn 保留 700ms；同一 id 的已落库消息先隐藏，避免双份气泡。
function isFadingMessage(msg: ChatMessage): boolean {
  return bubbleMode.value === 'v2' && !!store.currentTurn && msg.id === store.currentTurn.id;
}

// 列表预览直接截取消息原文，会把 Markdown 标记（##、**、反引号）原样顶到列表里。
// 这里只做展示层清洗，保留正文语义，不改持久化数据。
function formatPreview(text?: string): string {
  return (text || '')
    .replace(/```[\s\S]*?```/g, '[代码]')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '[图片]')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/[#>*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// 列表筛选：【全部任务】下拉
type FilterKey = 'all' | 'pinned' | 'streaming';
const filter = ref<FilterKey>('all');
const filterLabel = computed(() => {
  if (filter.value === 'pinned') return '置顶任务';
  if (filter.value === 'streaming') return '进行中';
  return '全部任务';
});
const filterOpen = ref(false);
const filterOptions: { key: FilterKey; label: string }[] = [
  { key: 'all', label: '全部任务' },
  { key: 'pinned', label: '置顶任务' },
  { key: 'streaming', label: '进行中' },
];

// 列表内搜索（按标题）
const searchOpen = ref(false);
const searchText = ref('');
function toggleSearch() {
  searchOpen.value = !searchOpen.value;
  if (!searchOpen.value) searchText.value = '';
}

// 长按操作菜单（置顶/取消置顶 · 重命名 · 删除）
const actionSheet = reactive<{ open: boolean; id: string | null; pinned: boolean }>({
  open: false,
  id: null,
  pinned: false,
});
// 模型切换底部面板
const modelSheet = ref(false);

// 任务详情 / 根因弹窗
const detailOpen = ref(false);
const detailConv = ref<ConversationRecord | null>(null);
const detailAsk = ref('');

// ===== 计算属性 =====
const hasMessages = computed(() => store.messages.length > 0);
const canSend = computed(() => !!inputQuestion.value.trim() && !store.isLoading);
// 是否有任意会话正在生成（驱动头部历史图标动画）
const isStreaming = computed(() => store.anySessionStreaming);

// 头像首字母（取当前登录用户名首字符）
const avatarInitial = computed(() => {
  const name = authStore.user?.username || '';
  return name ? name.trim().charAt(0).toUpperCase() : 'U';
});

// 历史会话：置顶优先，其次按更新时间倒序
const sortedConversations = computed(() =>
  [...conversationsStore.conversations].sort((a, b) => {
    if (!!a.isPinned !== !!b.isPinned) return a.isPinned ? -1 : 1;
    return (b.updatedAt || '').localeCompare(a.updatedAt || '');
  }),
);

// 列表筛选 + 搜索后的可见会话
const visibleConversations = computed(() => {
  const q = searchText.value.trim().toLowerCase();
  return sortedConversations.value.filter((c) => {
    if (filter.value === 'pinned' && !c.isPinned) return false;
    if (filter.value === 'streaming' && !store.isSessionStreaming(c.id)) return false;
    if (q && !(c.title || '').toLowerCase().includes(q)) return false;
    return true;
  });
});

// 列表空态（T02720）：区分「被筛选/搜索筛空」与「真的还没有会话」，
// 两种情况给不同的一句话原因 + 不同主按钮，不再是一句「点击右下角按钮」的指路文案。
const hasConversationFilter = computed(() => !!searchText.value.trim() || filter.value !== 'all');
const conversationsEmptyTitle = computed(() =>
  hasConversationFilter.value ? '没有匹配的会话' : '还没有会话',
);
const conversationsEmptyDesc = computed(() =>
  hasConversationFilter.value
    ? '换个关键词，或者把筛选条件切回「全部任务」再看看'
    : '提出第一个问题后，这里会积累你的历史会话',
);
function resetConversationFilter() {
  searchText.value = '';
  filter.value = 'all';
}

// 当前会话标题（用于聊天头部）
const currentTitle = computed(() => {
  const id = activeId.value;
  const rec = id ? conversationsStore.conversations.find((c) => c.id === id) : undefined;
  return rec?.title || '新知识问答';
});

// 招呼语（空态展示）
const greeting = '你好，我是知识库助手。向知识库提问，随时获取流式回答与引用来源。';
const suggestions = [
  'Karpathy 怎么看 LLM 训练？',
  '什么是 Software 2.0？',
  '如何入门深度学习？',
];

// 统一 msg.refs 为 Reference[]，兼容 v1 string[] 与 v2 Reference[]
function normalizeRefs(refs: ChatMessage['refs']): Reference[] {
  if (!refs || refs.length === 0) return [];
  if (typeof refs[0] === 'string') {
    return (refs as string[]).map((path, i) => ({
      path,
      title: (path.split('/').pop() || path).replace(/\.md$/, ''),
      snippet: '',
      source: 'vault' as const,
      citeIndex: i + 1,
    }));
  }
  return refs as Reference[];
}

// FR-21 引用溯源（T01756）：浮层状态与打开逻辑，与桌面 Query.vue 同构
// 移动端用 drawer 形态（底部抽屉语义由 AppModal variant=drawer 承载）
const citeOpen = ref(false);
const citeSlot = ref(0);
const citePagePath = ref('');
const citeQuery = ref('');

function openCitation(n: number, msgIdx: number) {
  const msg = store.messages[msgIdx];
  if (!msg) return;
  const paths = normalizeRefs(msg.refs).map((r) => r.path);
  if (n < 1 || n > paths.length) return;
  citeSlot.value = n;
  citePagePath.value = paths[n - 1] ?? '';
  // 高亮词取触发本次回答的 user 消息（该回答前最近一条）
  citeQuery.value = '';
  for (let i = msgIdx - 1; i >= 0; i--) {
    if (store.messages[i].role === 'user') {
      citeQuery.value = store.messages[i].content;
      break;
    }
  }
  citeOpen.value = true;
}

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

// 「打开页面」跳转：MobileShell 监听 karpathy:jump-vault 切到浏览页并注入 jumpPath
function handleCitationOpenPage(path: string) {
  sessionStorage.setItem('karpathy:jumpPath', path);
  window.dispatchEvent(new CustomEvent('karpathy:jump-vault', { detail: { path } }));
}

function formatTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

// 列表项日期：今天显示时间，否则 MM-DD HH:mm
function formatDateTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (sameDay) return `${hh}:${mm}`;
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${mo}-${da} ${hh}:${mm}`;
}

// 自动贴底滚动（流式输出场景）
const { scrollToBottom } = useChatAutoScroll(chatBodyRef, () => store.isLoading);
watch(() => store.messages.length, () => scrollToBottom(true));
watch(
  () => [store.streamingAnswer, store.currentThinking.length, store.currentTurn?.updatedAt ?? 0] as const,
  () => scrollToBottom(),
);

// ===== 语音输入 =====
const speech = useSpeechRecognition({
  onFinal: (text) => {
    const t = text.trim();
    if (t) inputQuestion.value = (inputQuestion.value ? inputQuestion.value + ' ' : '') + t;
  },
  onError: (msg) => {
    store.setErrorMessage(`语音输入失败：${msg}`);
  },
});
function toggleVoice() {
  if (speech.listening.value) speech.stop();
  else speech.start();
}

// ===== 会话切换（并行流式）=====
let activeAbort: AbortController | null = null;

// 确保当前有真实会话 id（新建首问前若尚未落到某会话，则开一个）
function ensureSessionId(): string {
  if (store.activeId && store.activeId !== DEFAULT_ACTIVE) {
    activeId.value = store.activeId;
    return store.activeId;
  }
  const newId = crypto.randomUUID();
  conversationsStore.currentConversationId = newId;
  store.swapSession(newId);
  activeId.value = newId;
  return newId;
}

// 离开当前会话前：把该会话缓冲（含流式中间态）落盘，避免后台进度丢失
function persistActiveIfAny() {
  const id = store.activeId;
  if (!id || id === DEFAULT_ACTIVE) return;
  const buf = store.getSessionBuffer(id);
  if (buf && buf.messages.length > 0) {
    conversationsStore.currentConversationId = id;
    conversationsStore.persistConversation(
      store.messagesWithStreamingFor(id),
      buf.currentThreadId ?? undefined,
    );
  }
}

function openConversation(id: string) {
  if (id === store.activeId) {
    mode.value = 'chat';
    return;
  }
  persistActiveIfAny();
  const rec = conversationsStore.conversations.find((c) => c.id === id) ?? null;
  const buf = store.getSessionBuffer(id);
  if (buf && buf.isLoading) {
    store.swapSession(id);
  } else {
    store.swapSession(id, { messages: rec ? rec.messages : [], threadId: rec?.threadId ?? null });
  }
  conversationsStore.currentConversationId = id;
  conversationsStore.markRead(id);
  conversationsStore.setViewing(id);
  activeId.value = id;
  mode.value = 'chat';
  requestAnimationFrame(() => scrollToBottom(true));
}

function newSession() {
  persistActiveIfAny();
  if (activeAbort && store.isLoading) {
    activeAbort.abort();
    activeAbort = null;
  }
  const newId = crypto.randomUUID();
  conversationsStore.currentConversationId = newId;
  conversationsStore.setViewing(newId);
  store.swapSession(newId);
  activeId.value = newId;
  mode.value = 'chat';
  inputQuestion.value = '';
}

function goList() {
  // 回到历史列表：清空「正在查看」会话，使后台完成的会话可被标记为未读
  conversationsStore.setViewing(null);
  mode.value = 'list';
}

// ===== 任务详情 / 根因弹窗 =====
function openDetail(c: ConversationRecord) {
  detailConv.value = c;
  detailAsk.value = '';
  detailOpen.value = true;
}
function closeDetail() {
  detailOpen.value = false;
  detailConv.value = null;
}
// 从最后一条助手消息中提取首个代码块（用于根因技术文本展示）
const detailCode = computed(() => {
  const c = detailConv.value;
  if (!c) return '';
  const last = [...(c.messages ?? [])].reverse().find((m) => m.role === 'assistant');
  if (!last) return '';
  const m = last.content.match(/```[^\n]*\n([\s\S]*?)```/);
  if (!m) return '';
  return m[1].trim().slice(0, 600);
});
const detailBullets = computed(() => {
  const c = detailConv.value;
  if (!c) return [];
  const count = c.messages?.length ?? 0;
  const list = [
    `会话 ID：${c.id}`,
    `消息：${count} 条`,
    `最近更新：${formatDateTime(c.updatedAt)}`,
    `状态：${c.isPinned ? '已置顶' : '普通'}`,
  ];
  return list;
});
function sendDetailAsk() {
  const q = detailAsk.value.trim();
  if (!q) return;
  closeDetail();
  inputQuestion.value = q;
  handleSubmit();
}

// ===== 长按菜单 =====
let pressTimer: ReturnType<typeof setTimeout> | null = null;
let longPressed = false;
function pressStart(id: string, pinned: boolean) {
  longPressed = false;
  if (pressTimer) clearTimeout(pressTimer);
  pressTimer = setTimeout(() => {
    longPressed = true;
    actionSheet.id = id;
    actionSheet.pinned = pinned;
    actionSheet.open = true;
  }, 500);
}
function pressEnd() {
  if (pressTimer) {
    clearTimeout(pressTimer);
    pressTimer = null;
  }
}
function onConvClick(id: string) {
  if (longPressed) {
    longPressed = false;
    return;
  }
  openConversation(id);
}
function closeActionSheet() {
  actionSheet.open = false;
  actionSheet.id = null;
}
async function doPin() {
  const id = actionSheet.id;
  if (id) await conversationsStore.togglePin(id);
  closeActionSheet();
}
async function doRename() {
  const id = actionSheet.id;
  closeActionSheet();
  if (!id) return;
  const rec = conversationsStore.conversations.find((c) => c.id === id);
  try {
    const { value } = await ElMessageBox.prompt('请输入新的会话名称', '重命名会话', {
      inputValue: rec?.title ?? '',
      inputPlaceholder: '会话名称',
      confirmButtonText: '保存',
      cancelButtonText: '取消',
    });
    const name = (value || '').trim();
    if (name) await conversationsStore.renameConversation(id, name);
  } catch {
    /* 用户取消 */
  }
}
async function doDelete() {
  const id = actionSheet.id;
  closeActionSheet();
  if (!id) return;
  try {
    await ElMessageBox.confirm('删除后不可恢复，确定删除该会话？', '删除会话', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    });
    await conversationsStore.deleteConversation(id);
    store.removeSession(id);
    if (activeId.value === id) {
      activeId.value = null;
    }
  } catch {
    /* 用户取消 */
  }
}

// ===== 模型切换 =====
function pickModel(key: string) {
  modelStore.switchModel(key);
  modelSheet.value = false;
}

// ===== 上下文占用（T04453）=====
// 与桌面同源：SSE done 事件把 governor 统计写进「按会话」缓冲（bufSetContextUsage）。
// 这里按当前会话 id 取缓冲，而不是读 store 的扁平 computed——移动端支持多会话并行流式，
// 后台会话的 done 只写它自己的缓冲；按 convId 取才能保证「切会话时占用指示跟着变」。
const contextUsage = computed(() => {
  const buf = store.getSessionBuffer(store.activeId);
  return {
    threadId: buf?.currentThreadId ?? null,
    inputTokens: buf?.contextInputTokens ?? 0,
    maxTokens: buf?.contextMaxTokens ?? 0,
  };
});

// ===== 发送 / 流式 =====
function handleSubmit() {
  const q = inputQuestion.value.trim();
  if (!q || store.isLoading) return;
  const convId = ensureSessionId();
  store.submitQuestion(q);
  conversationsStore.currentConversationId = convId;
  conversationsStore.persistConversation(
    store.messagesWithStreamingFor(convId),
    store.getSessionBuffer(convId)?.currentThreadId ?? undefined,
  );
  inputQuestion.value = '';
  sendQuestion(q, convId);
}

function onFollowup(question: string) {
  if (store.isLoading) return;
  inputQuestion.value = question;
  handleSubmit();
}

// 意图澄清：用户选择解读后正在重发确认后的问答（ClarifyCard 显示加载态，禁重复点击）
const clarifyResending = ref(false);
function handleClarifySelect(choiceIndex: number) {
  const clarification = store.currentClarification;
  if (!clarification || clarifyResending.value) return;
  clarifyResending.value = true;
  const convId = store.activeId;
  // 重发同一问题（用户消息已 push 过，不重复）；携带 clarifyId + 归属线程
  sendQuestion(clarification.question, convId === DEFAULT_ACTIVE ? ensureSessionId() : convId, {
    clarifyId: clarification.id,
    choiceIndex,
    threadId: clarification.threadId ?? null,
  });
}
function handleClarifyDismiss() {
  clarifyResending.value = false;
  store.clearClarification();
}

/** 组装 /query 请求体：历史、澄清归属与 BYOK 覆盖项（对齐桌面 Query.vue） */
async function buildQueryBody(
  question: string,
  convId: string,
  clarify?: { clarifyId: string; choiceIndex: number; threadId?: string | null } | null,
): Promise<Record<string, unknown>> {
  const buf = store.getSessionBuffer(convId);
  const activeThreadId = buf?.currentThreadId ?? null;
  // persist=false（默认部署）下服务端不维护线程记忆，必须由前端每轮透传完整 history
  // 才能保证多轮上下文连贯；故只要有历史消息即发送（不再因 activeThreadId 抑制）。
  const history = (buf?.messages ?? []).map((m) => ({ role: m.role, content: m.content }));

  const body: Record<string, unknown> = { question, stream: store.streamMode };
  if (history.length > 0) {
    body.history = history;
  }
  // 澄清续答优先使用 clarify 附带的 threadId（后端 clarifyId 归属校验依赖同一线程）
  const threadIdForBody = clarify?.threadId ?? activeThreadId;
  if (threadIdForBody) {
    body.threadId = threadIdForBody;
  }
  // 意图澄清续答透传：后端据此解析用户确认的意图并注入 prompt（非法/过期时按新提问处理）
  if (clarify) {
    body.clarifyId = clarify.clarifyId;
    body.choiceIndex = clarify.choiceIndex;
  }

  // ── BYOK per-user 配置注入（对齐桌面 Query.vue）──
  // 每个用户携带自己配置的 AI 服务 / 搜索配置（含 API Key），后端以这些覆盖项替换
  // 服务端共享配置，实现「各用户独立额度、互不抢占限流」。密钥仅经请求体一次性下发，
  // 后端不持久化（参见 services/userConfig.ts）。仅当用户已填 API Key 才下发，
  // 空密钥视为未配置，交由后端 400 拦截。
  const uid = authStore.user?.id || 'guest';
  // auto（自动）模式：从「用户已配置 apiKey」的预设中按能力优先级择优（见 autoModel.resolveAutoPresetForUser），
  // 保证 auto 选中的模型必然已配置，避免解析到未配置预设导致不发 llmConfig、后端 400（请求参数有误）。
  // 选中具体预设时沿用其 key，走既有 BYOK 加载逻辑。
  let aiCfg: AiUserConfig | null = null;
  if (modelStore.selectedPresetKey === AUTO_MODEL) {
    const resolved = await resolveAutoPresetForUser(uid, modelStore.presets);
    aiCfg = resolved.config;
  } else {
    const activePreset = modelStore.presets.find((p) => p.key === modelStore.selectedPresetKey);
    aiCfg = await loadAiUserConfigForPreset(uid, modelStore.selectedPresetKey, activePreset);
  }
  const searchCfg = await loadSearchUserConfig(uid);
  if (aiCfg?.apiKey) {
    body.llmConfig = aiCfg;
  }
  if (searchCfg?.apiKey) {
    body.searchConfig = searchCfg;
  }
  return body;
}

/** 发送失败分流：用户中断落「已中断」终态，BYOK 缺配置改指移动端真实入口 */
function handleSendError(err: unknown, convId: string): void {
  if ((err as Error).name === 'AbortError') {
    // FR-22 用户停止：与桌面端 handleQueryFinally 对齐——落「已中断」终态
    // （writer.stopLoading 追加 [已停止] 后缀 + interrupted 状态）并落盘，
    // 保证停止后的部分答案在刷新/重进后完整可回看且不自动续答
    const w = store.getSessionWriter(convId);
    w.stopLoading('user');
    conversationsStore.currentConversationId = convId;
    conversationsStore.persistConversation(
      store.messagesWithStreamingFor(convId),
      store.getSessionBuffer(convId)?.currentThreadId ?? undefined,
    );
    return;
  }
  const errMsg = (err as Error).message;
  store.getSessionWriter(convId).handleError(errMsg);
  // FR-22 BYOK 400：缺配置是确定性错误，以 error 级呈现配置引导（不回落、重试无意义）
  if (!errMsg.includes('配置中心 → AI 服务')) {
    ElMessage.warning(errMsg);
    return;
  }
  // 后端 BYOK 400 文案（query.ts）是桌面口径；移动端没有配置中心页，展示时替换为
  // 真实入口「我的 → AI 服务」。检测仍按后端原文匹配：后端文案若变，此处退化为普通
  // warning 展示原文，不会把移动端没有的入口重新指给用户（T02914）。
  ElMessage.error(errMsg.replaceAll('配置中心 → AI 服务', '我的 → AI 服务'));
}

async function sendQuestion(question: string, convId: string, clarify?: { clarifyId: string; choiceIndex: number; threadId?: string | null } | null) {
  activeAbort = new AbortController();
  // 会话已失效（auth/me 返回 401 触发自动登出）时，直接提示重新登录/配置，
  // 避免继续打 /api/query 拿到 401/404 等晦涩错误（移动端「会话失效 → 点击发送」的典型崩溃路径）。
  if (!authStore.isLoggedIn) {
    // T02914：移动端没有「配置中心」页，旧文案指向一个不存在的入口（错指引）。
    // 移动端实际可做的动作 = 「我的 → AI 服务」BYOK 卡内填写。
    ElMessage.warning('会话已失效，请重新登录；如需提问，请在「我的 → AI 服务」填写你自己的 API Key 后再试');
    activeAbort = null;
    return;
  }
  const body = await buildQueryBody(question, convId, clarify);

  try {
    // X-2 可恢复流式：用带重连的 SSE 消费包装。
    // 首连请求工厂 initialFetch 发送完整 body；若流异常断开且后端已下发 managerRunId，
    // 包装层自动以 resumeFetch 凭 runId 重连回放完整响应（resetForResume 避免重复追加）。
    const writer = store.getSessionWriter(convId);
    const initialFetch = () =>
      apiFetch(`${API_BASE}/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: activeAbort!.signal,
      });
    const resumeFetch = (runId: string, threadId: string | null) =>
      apiFetch(`${API_BASE}/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // 重连仅需 runId（订阅进行中的 run）；threadId 一并带上是为兼容后端未来做归属校验
        body: JSON.stringify({ resume: runId, threadId: threadId ?? undefined }),
        signal: activeAbort!.signal,
      });
    await consumeQuerySSEResumable(initialFetch, resumeFetch, writer, activeAbort.signal);
  } catch (err: unknown) {
    handleSendError(err, convId);
  } finally {
    // 澄清重发流程结束（成功产出答案 / 再次中断 / 失败），复位重发加载态
    clarifyResending.value = false;
    if (!activeAbort?.signal.aborted) {
      conversationsStore.currentConversationId = convId;
      conversationsStore.persistConversation(
        store.messagesWithStreamingFor(convId),
        store.getSessionBuffer(convId)?.currentThreadId ?? undefined,
      );
    }
    activeAbort = null;
  }
}

function handleStop() {
  if (activeAbort) {
    const convId = store.activeId;
    const managerRunId = convId ? store.getSessionWriter(convId).managerRunId : null;
    activeAbort.abort();
    activeAbort = null;
    // FR-22 可恢复流式模式：后端 run 与请求解耦，须显式通知取消（与桌面端 handleStop 一致）
    if (managerRunId) {
      apiFetch(`${API_BASE}/query/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: managerRunId }),
      }).catch(() => { /* 停止通知失败不阻断前端停止；后端 60s LLM 超时兜底 */ });
    }
  }
}

// FR-22 失败重试：error/interrupted 消息的常驻「重试」按钮（与桌面端语义一致——
// 丢弃失败答案 + 原问题重发）。移动端消息渲染统一走 active buffer，直接用扁平 API。
function handleRetry(idx: number) {
  if (store.isLoading) return;
  const msgs = store.messages;
  let question: string | undefined;
  for (let i = idx - 1; i >= 0; i--) {
    if (msgs[i].role === 'user') {
      question = msgs[i].content;
      break;
    }
  }
  if (!question) return;
  const convId = ensureSessionId();
  store.removeMessagesFrom(idx);
  conversationsStore.currentConversationId = convId;
  conversationsStore.persistConversation(store.messagesWithStreamingFor(convId));
  sendQuestion(question, convId);
}

function handleNewSession() {
  newSession();
}

// FR-RM-09 断点续答：针对指定会话缓冲续答
function resumeLastAnswer(convId: string) {
  const buf = store.getSessionBuffer(convId);
  if (!buf) return;
  const msgs = buf.messages;
  if (!msgs.length) return;
  const last = msgs[msgs.length - 1];
  if (last.role === 'assistant' && last.status === 'streaming') {
    store.removeMessage(msgs.length - 1);
  }
  let question: string | undefined;
  for (let i = buf.messages.length - 1; i >= 0; i--) {
    if (buf.messages[i].role === 'user') {
      question = buf.messages[i].content;
      break;
    }
  }
  if (!question) return;
  sendQuestion(question, convId);
}

async function maybeResumeOnLoad() {
  if (store.anySessionStreaming) return;
  const lastId = getLastActiveConversationId();
  if (!lastId) return;
  const rec = conversationsStore.conversations.find((c) => c.id === lastId);
  if (!rec) return;
  // 所有权校验：仅恢复归属当前用户的会话，防止上一用户残留 ID 导致跨账户加载
  if (rec.ownerId !== undefined && rec.ownerId !== authStore.user?.id) {
    setLastActiveConversationId(null);
    return;
  }
  store.swapSession(lastId, { messages: rec.messages, threadId: rec.threadId });
  conversationsStore.currentConversationId = lastId;
  activeId.value = lastId;
  const buf = store.getSessionBuffer(lastId);
  const msgs = buf?.messages ?? [];
  const last = msgs[msgs.length - 1];
  if (last && last.role === 'assistant' && last.status === 'streaming') {
    resumeLastAnswer(lastId);
  }
}

onMounted(async () => {
  try {
    await conversationsStore.loadConversations();
  } catch {
    /* IndexedDB 不可用时静默降级 */
  }
  try {
    await modelStore.loadPresets();
  } catch {
    /* 模型列表不可用时静默降级 */
  }
  // 加载 BYOK 配置（用于模型显示 + 问答下发 llmConfig）
  try {
    const uid = authStore.user?.id || 'guest';
    const activePreset = modelStore.presets.find(p => p.key === modelStore.selectedPresetKey);
    byokConfig.value = await loadAiUserConfigForPreset(uid, modelStore.selectedPresetKey, activePreset);
    byokSearch.value = await loadSearchUserConfig(uid);
  } catch {
    /* BYOK 不可用时静默降级 */
  }
  mode.value = hasHistory.value ? 'list' : 'chat';
  try {
    await maybeResumeOnLoad();
  } catch {
    /* 续答失败不阻断首屏 */
  }
});

onBeforeUnmount(() => {
  if (pressTimer) clearTimeout(pressTimer);
  speech.stop();
  activeAbort = null;
});
</script>

<template>
  <div class="mq-root">
    <!-- ============ 列表模式：任务列表 ============ -->
    <div v-if="mode === 'list'" class="mq-listview">
      <!-- 顶栏：左侧【全部任务】下拉 + 右侧搜索 / 头像 -->
      <header class="mq-topbar m-safe-top">
        <button class="mq-filter" :class="{ open: filterOpen }" @click="filterOpen = !filterOpen">
          <span class="mq-filter-label">{{ filterLabel }}</span>
          <svg class="mq-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
        </button>
        <div class="mq-top-actions">
          <button class="mq-icon-btn" title="搜索" @click="toggleSearch">
            <el-icon><Search /></el-icon>
          </button>
          <button class="mq-avatar" title="我的" @click="emit('open-me')">{{ avatarInitial }}</button>
        </div>

        <!-- 筛选下拉菜单 -->
        <transition name="mq-pop">
          <div v-if="filterOpen" class="mq-filter-menu" @click.self="filterOpen = false">
            <button
              v-for="opt in filterOptions"
              :key="opt.key"
              class="mq-filter-item"
              :class="{ active: filter === opt.key }"
              @click="filter = opt.key; filterOpen = false"
            >{{ opt.label }}</button>
          </div>
        </transition>
      </header>

      <!-- 搜索条 -->
      <div v-if="searchOpen" class="mq-searchbar">
        <svg class="mq-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7" /><path d="M21 21l-4.3-4.3" /></svg>
        <input v-model="searchText" class="mq-search-input" type="search" enterkeyhint="search" placeholder="搜索会话…" />
        <button class="mq-search-clear" @click="searchText = ''"><el-icon><Close /></el-icon></button>
      </div>

      <!-- 任务列表空态：T02720 并入 StateBlock（mobile 皮肤）。
           窄屏没有侧边导航，所以「下一步」必须是本页可自足的动作：
           筛选/搜索导致的空 → 清除筛选；真的没有历史 → 直接开一个新会话（与右下 FAB 同一条路径）。 -->
      <StateBlock v-if="!visibleConversations.length" variant="mobile" state="empty" :empty-title="conversationsEmptyTitle" :empty-desc="conversationsEmptyDesc">
        <template #action>
          <button v-if="hasConversationFilter" class="mq-empty-cta" @click="resetConversationFilter">清除筛选条件</button>
          <button v-else class="mq-empty-cta" @click="newSession">开始新会话</button>
        </template>
      </StateBlock>

      <ul v-else class="mq-tasks">
        <li
          v-for="c in visibleConversations"
          :key="c.id"
          class="mq-task"
          :class="{ pinned: c.isPinned }"
          @click="onConvClick(c.id)"
          @pointerdown="pressStart(c.id, !!c.isPinned)"
          @pointerup="pressEnd"
          @pointerleave="pressEnd"
          @pointercancel="pressEnd"
        >
          <!-- 左侧圆形浅灰图标容器 -->
          <div class="mq-task-icon">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 11.5a8.38 8.38 0 0 1-8.5 8.5 9 9 0 0 1-4-1L3 20l1.5-5.5a8.38 8.38 0 0 1-1-4A8.5 8.5 0 1 1 21 11.5z" />
            </svg>
          </div>
          <!-- 中间：标题 + 灰色标签 -->
          <div class="mq-task-main">
            <div class="mq-task-title">
              <span v-if="c.isPinned" class="mq-task-pin">置顶</span>
              <span class="mq-task-name">{{ c.title || '未命名会话' }}</span>
              <SessionStatusIcon :conv="c" />
            </div>
            <div class="mq-task-tag">
              <span class="mq-tag-dot" aria-hidden="true"></span>
              <span class="mq-task-tag-text">对话 · {{ formatPreview(c.preview) || '暂无内容' }}</span>
            </div>
          </div>
          <!-- 右侧：日期 + 根因详情入口 -->
          <div class="mq-task-right">
            <span class="mq-task-time">{{ formatDateTime(c.updatedAt) }}</span>
            <button
              class="mq-task-more"
              title="根因 / 详情"
              @click.stop="openDetail(c)"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6" /></svg>
            </button>
          </div>
        </li>
      </ul>

      <!-- 右下 FAB 新建会话（蓝色圆形加号） -->
      <button class="mq-fab" title="新建会话" @click="newSession">
        <el-icon><Plus /></el-icon>
      </button>
    </div>

    <!-- ============ 聊天模式 ============ -->
    <div v-else class="mq-chat">
      <!-- 顶栏：返回列表 + 标题 + 新建 -->
      <header class="mq-chatbar m-safe-top">
        <button
          v-if="hasHistory"
          class="mq-icon-btn"
          :class="{ spinning: isStreaming }"
          title="历史会话"
          @click="goList"
        >
          <el-icon v-if="isStreaming"><Loading /></el-icon>
          <el-icon v-else><ChatLineRound /></el-icon>
        </button>
        <span class="mq-chat-title">{{ currentTitle }}</span>
        <button class="mq-icon-btn" title="新会话" @click="handleNewSession">
          <el-icon><Plus /></el-icon>
        </button>
      </header>

      <div ref="chatBodyRef" class="mq-messages">
        <!-- 空态：招呼语 + 建议问题 -->
        <div v-if="!hasMessages" class="mq-empty">
          <div class="mq-empty-badge">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-8.5 8.5 9 9 0 0 1-4-1L3 20l1.5-5.5a8.38 8.38 0 0 1-1-4A8.5 8.5 0 1 1 21 11.5z" /></svg>
          </div>
          <p class="mq-empty-greeting">{{ greeting }}</p>
          <div class="mq-suggestions">
            <button v-for="s in suggestions" :key="s" class="mq-suggestion" @click="onFollowup(s)">
              {{ s }}
            </button>
          </div>
        </div>

        <div v-else class="mq-list">
          <template v-for="(msg, idx) in store.messages" :key="msg.id || idx">
          <div
            v-if="!isFadingMessage(msg)"
            class="mq-row"
            :class="msg.role"
          >
            <div class="mq-bubble" :class="[msg.role, msg.status === 'interrupted' ? 'status-interrupted' : '', msg.status === 'error' ? 'status-error' : '']">
              <ThinkingBlock v-if="msg.thinking && msg.thinking.length > 0" :steps="msg.thinking" />
              <!-- FR-23 折叠面板（历史消息）：无思考时零渲染 -->
              <ThinkFoldPanel v-if="msg.modelThinking" :thinking="msg.modelThinking" :panel-key="msg.id" />
              <!-- FR-21 引用溯源：正文经 CitationText 解析 [n] 角标，点击开底部抽屉 -->
              <CitationText
                :html="renderMarkdown(msg.content)"
                :refs="normalizeRefs(msg.refs).map((r) => r.path ?? '')"
                content-class="mq-md"
                @cite="(n: number) => openCitation(n, idx)"
              />
              <FollowupsChips
                v-if="msg.followups && msg.followups.length > 0"
                :followups="msg.followups"
                @click="onFollowup"
              />
              <RefsList v-if="normalizeRefs(msg.refs).length > 0" :refs="normalizeRefs(msg.refs)" />
              <!-- T02942（FR-QRY-06）：移动端助手消息的朗读与入列入口；窄屏常驻气泡内，不照搬桌面 hover 工具条 -->
              <MobileMessageActions
                v-if="msg.role === 'assistant' && msg.content"
                :message="{ id: msg.id || `msg-${idx}`, content: msg.content }"
              />
              <!-- FR-22 失败重试入口（移动端）：失败/中断消息常驻重试按钮，与桌面端语义一致 -->
              <button
                v-if="msg.role === 'assistant' && (msg.status === 'error' || msg.status === 'interrupted')"
                class="mq-retry-btn"
                data-testid="error-retry"
                title="丢弃本次结果并重新提问"
                @click="handleRetry(idx)"
              >重试</button>
              <div v-if="msg.createdAt" class="mq-time">{{ formatTime(msg.createdAt) }}</div>
            </div>
          </div>
          </template>

          <!-- 流式输出中的 assistant 消息（T05745 P3：v2 复用 MessageBubble，legacy 保留旧渲染） -->
          <div
            v-if="bubbleMode === 'v2' && store.currentTurn && !store.currentClarification"
            class="mq-row assistant mq-row--bubble"
          >
            <MessageBubble
              :turn="store.currentTurn"
              :active="bubbleActive"
              :show-avatar="false"
            />
          </div>
          <div v-else-if="store.isLoading || store.streamingAnswer || store.currentClarification" class="mq-row assistant">
            <div class="mq-bubble assistant" :class="{ streaming: !!store.streamingAnswer }">
              <!-- 意图澄清：问题存在歧义时后端中断回答，渲染解读选项卡片等待用户确认（替代加载态） -->
              <ClarifyCard
                v-if="store.currentClarification"
                :clarification="store.currentClarification"
                :loading="clarifyResending"
                @select="handleClarifySelect"
                @dismiss="handleClarifyDismiss"
              />
              <template v-else>
                <ThinkingBlock
                  v-if="store.currentThinking.length > 0"
                  :steps="store.currentThinking"
                  :live="store.isLoading"
                />
                <!-- FR-23 流式折叠面板（移动端）：模型 <think> 内容实时跟随 -->
                <ThinkFoldPanel v-if="store.modelThinking" :thinking="store.modelThinking" live />
                <div v-if="store.isLoading && !store.streamingAnswer && store.currentThinking.length === 0" class="mq-dots">
                  <span class="dot"></span><span class="dot"></span><span class="dot"></span>
                  <span class="mq-dots-text">正在思考…</span>
                </div>
                <!-- FR-21 流式阶段同样经 CitationText 解析 [n]（refs 取 currentRefs 实时槽位） -->
                <CitationText
                  v-else
                  :html="renderMarkdown(store.streamingAnswer || '')"
                  :refs="store.currentRefs.map((r) => r.path ?? '')"
                  content-class="mq-md streaming-content"
                  @cite="openLiveCitation"
                />
                </template>
            </div>
          </div>
        </div>
      </div>

      <!-- 错误条 -->
      <div v-if="store.errorMessage" class="mq-error">{{ store.errorMessage }}</div>

      <!-- 输入栏 -->
      <div class="mq-inputbar">
        <button
          class="mq-mic"
          :class="{ listening: speech.listening.value }"
          title="语音输入"
          :disabled="!speech.supported.value"
          @click="toggleVoice"
        >
          <el-icon><Mic /></el-icon>
        </button>
        <textarea
          v-model="inputQuestion"
          class="mq-input"
          rows="1"
          :placeholder="speech.listening.value ? '正在聆听…' : '输入你的问题…'"
          :disabled="store.isLoading"
          @keydown.enter.exact.prevent="handleSubmit"
        ></textarea>
        <button class="mq-model" title="切换模型" @click="modelSheet = true">
          <span class="mq-model-label">{{ displayModel }}</span>
        </button>
        <!-- T04453：上下文占用指示 + 压缩入口（复用桌面组件、同数据源）。
             徽章自带「没拿到 governor 统计就不渲染」，未提问过的会话不会出现空壳 -->
        <ContextUsageBadge
          :thread-id="contextUsage.threadId"
          :input-tokens="contextUsage.inputTokens"
          :max-tokens="contextUsage.maxTokens"
        />
        <button
          v-if="store.isLoading"
          class="mq-send mq-stop"
          @click="handleStop"
          title="停止生成"
        >停止</button>
        <button v-else class="mq-send" :disabled="!canSend" @click="handleSubmit" title="发送">发送</button>
      </div>
    </div>

    <!-- 长按操作菜单（白底底部面板） -->
    <transition name="mq-sheet">
      <div v-if="actionSheet.open" class="mq-sheet-mask" @click.self="closeActionSheet">
        <div class="mq-sheet">
          <button class="mq-sheet-item" @click="doPin">
            <el-icon><Top /></el-icon>{{ actionSheet.pinned ? '取消置顶' : '置顶' }}
          </button>
          <button class="mq-sheet-item" @click="doRename">
            <el-icon><Edit /></el-icon>重命名
          </button>
          <button class="mq-sheet-item danger" @click="doDelete">
            <el-icon><Delete /></el-icon>删除
          </button>
          <button class="mq-sheet-item cancel" @click="closeActionSheet">取消</button>
        </div>
      </div>
    </transition>

    <!-- 模型切换面板（白底） -->
    <transition name="mq-sheet">
      <div v-if="modelSheet" class="mq-sheet-mask" @click.self="modelSheet = false">
        <div class="mq-sheet">
          <div class="mq-sheet-title">切换模型</div>
          <button
            v-if="byokReady"
            class="mq-sheet-item byok"
            :class="{ active: true }"
            disabled
          >
            {{ byokConfig?.model }}
            <span class="mq-sheet-sub">{{ byokConfig?.provider }} · BYOK 已生效</span>
          </button>
          <button
            v-for="p in modelStore.presets"
            :key="p.key"
            class="mq-sheet-item"
            :class="{ active: !byokReady && p.key === modelStore.selectedPresetKey }"
            @click="pickModel(p.key)"
          >
            {{ p.label || p.model }}
            <span class="mq-sheet-sub">{{ p.model }}</span>
          </button>
          <button class="mq-sheet-item cancel" @click="modelSheet = false">取消</button>
        </div>
      </div>
    </transition>

    <!-- 任务详情 / 根因弹窗（白底圆角浮窗） -->
    <transition name="mq-sheet">
      <div v-if="detailOpen" class="mq-sheet-mask" @click.self="closeDetail">
        <div class="mq-detail-sheet">
          <div class="mq-detail-head">
            <span class="mq-detail-title">{{ detailConv?.title || '未命名会话' }}</span>
            <button class="mq-icon-btn" @click="closeDetail"><el-icon><Close /></el-icon></button>
          </div>
          <div class="mq-detail-meta">
            <span class="mq-detail-tag"><span class="mq-tag-dot" aria-hidden="true"></span>对话</span>
            <span class="mq-detail-date">{{ formatDateTime(detailConv?.updatedAt) }}</span>
          </div>

          <div class="mq-detail-body">
            <div class="mq-rc-title">根因</div>
            <ul class="mq-rc-list">
              <li v-for="(b, i) in detailBullets" :key="i">{{ b }}</li>
            </ul>
            <pre v-if="detailCode" class="mq-rc-code">{{ detailCode }}</pre>
            <p v-else class="mq-rc-note">该会话暂无代码片段。</p>
          </div>

          <!-- 底部输入 + 功能图标栏（简约聊天文档预览） -->
          <div class="mq-detail-foot">
            <input
              v-model="detailAsk"
              class="mq-detail-input"
              type="text"
              placeholder="向该任务追问…"
              enterkeyhint="send"
              @keyup.enter="sendDetailAsk"
            />
            <div class="mq-detail-icons">
              <button class="mq-foot-ic" title="引用"><el-icon><ChatLineRound /></el-icon></button>
              <button class="mq-foot-ic" title="复制"><el-icon><MoreFilled /></el-icon></button>
              <button class="mq-foot-send" title="发送" @click="sendDetailAsk">发送</button>
            </div>
          </div>
        </div>
      </div>
    </transition>

    <!-- FR-21 引用溯源抽屉（T01756）：移动端 drawer 形态，点击正文 [n] 角标打开 -->
    <CitationModal
      v-model:open="citeOpen"
      :page-path="citePagePath"
      :slot-num="citeSlot"
      :query="citeQuery"
      drawer
      @open-page="handleCitationOpenPage"
    />
    <TtsController />
  </div>
</template>

<style scoped>
.mq-root {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--m-bg, #ffffff);
}

/* ===== 顶栏（列表） ===== */
.mq-topbar {
  position: sticky;
  top: 0;
  z-index: 6;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  height: 52px;
  padding: 0 14px;
  background: var(--m-surface, #ffffff);
  border-bottom: 1px solid var(--m-border, #ededed);
}
.mq-filter {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: none;
  background: transparent;
  padding: 6px 4px;
  cursor: pointer;
  color: var(--m-text, #111111);
  font-family: var(--m-font);
}
.mq-filter-label {
  font-size: 16px;
  font-weight: 700;
}
.mq-caret {
  width: 16px;
  height: 16px;
  color: var(--m-text-2, #777777);
  transition: transform 0.18s ease;
}
.mq-filter.open .mq-caret { transform: rotate(180deg); }
.mq-top-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.mq-icon-btn {
  width: 36px;
  height: 36px;
  border: none;
  background: transparent;
  color: var(--m-text-2, #777777);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 10px;
  font-size: 20px;
}
.mq-icon-btn:active { background: var(--m-fill, #f4f5f7); }
.mq-icon-btn.spinning :deep(svg) {
  animation: mq-spin 1s linear infinite;
  color: var(--m-primary, #1554d1);
}
@keyframes mq-spin { to { transform: rotate(360deg); } }
.mq-avatar {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  border: 1px solid var(--m-border-2, #e2e4e8);
  background: var(--m-fill, #f4f5f7);
  color: var(--m-text, #111111);
  font-size: 13px;
  font-weight: 700;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  font-family: var(--m-font);
}
.mq-avatar:active { background: var(--m-fill-2, #eceef1); }

/* 筛选下拉菜单 */
.mq-filter-menu {
  position: absolute;
  top: 52px;
  left: 14px;
  z-index: 7;
  min-width: 140px;
  background: var(--m-surface, #ffffff);
  border: 1px solid var(--m-border, #ededed);
  border-radius: 12px;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  box-shadow: 0 6px 20px rgba(17, 17, 17, 0.1);
}
.mq-filter-item {
  border: none;
  background: transparent;
  text-align: left;
  padding: 10px 12px;
  border-radius: 8px;
  font-size: 14px;
  color: var(--m-text, #111111);
  cursor: pointer;
  font-family: var(--m-font);
}
.mq-filter-item:active { background: var(--m-fill, #f4f5f7); }
.mq-filter-item.active { color: var(--m-primary, #1554d1); font-weight: 600; }

/* 搜索条 */
.mq-searchbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  background: var(--m-surface, #ffffff);
  border-bottom: 1px solid var(--m-border, #ededed);
}
.mq-search-icon { width: 18px; height: 18px; color: var(--m-text-3, #9aa0a6); flex-shrink: 0; }
.mq-search-input {
  flex: 1;
  min-width: 0;
  height: 38px;
  padding: 0 12px;
  border-radius: 10px;
  border: 1px solid var(--m-border-2, #e2e4e8);
  background: var(--m-bg-soft, #f7f8fa);
  color: var(--m-text, #111111);
  font-size: 14px;
  font-family: var(--m-font);
  outline: none;
}
.mq-search-input:focus { border-color: var(--m-primary, #1554d1); }
.mq-search-clear {
  flex-shrink: 0;
  border: none;
  background: transparent;
  color: var(--m-text-3, #9aa0a6);
  cursor: pointer;
  display: flex;
  font-size: 18px;
}

/* ===== 任务列表（分割条目） ===== */
.mq-listview {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  padding-bottom: 80px;
}
/* T02720：`.mq-empty-list` 方言退役，历史会话空态改走 StateBlock（mobile 皮肤）。
   注意 `.mq-empty`（首屏招呼态）不在退役范围——它是带建议问题按钮的功能性起始界面，不是数据空态。 */
.mq-empty-cta {
  border: 1px solid var(--m-primary, #1554d1);
  border-radius: 999px;
  background: var(--m-primary-soft, rgba(21, 84, 209, 0.08));
  color: var(--m-primary, #1554d1);
  font-size: 13px;
  font-weight: 600;
  padding: 8px 20px;
  cursor: pointer;
}
.mq-empty-cta:active {
  background: var(--m-fill, #f4f5f7);
}

.mq-tasks { list-style: none; margin: 0; padding: 0; }
.mq-task {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--m-border, #ededed);
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.mq-task:active { background: var(--m-bg-soft, #f7f8fa); }

/* 左侧圆形浅灰图标容器 */
.mq-task-icon {
  flex-shrink: 0;
  width: 40px;
  height: 40px;
  border-radius: 50%;
  background: var(--m-fill, #f4f5f7);
  color: var(--m-text-2, #777777);
  display: flex;
  align-items: center;
  justify-content: center;
}
.mq-task-icon svg { width: 20px; height: 20px; }

.mq-task-main { flex: 1; min-width: 0; }
.mq-task-title {
  display: flex;
  align-items: center;
  gap: 6px;
}
.mq-task-pin {
  flex-shrink: 0;
  font-size: 10px;
  font-weight: 700;
  color: var(--m-primary, #1554d1);
  background: var(--m-primary-soft, rgba(21, 84, 209, 0.08));
  border-radius: 5px;
  padding: 1px 5px;
}
.mq-task-name {
  flex: 1;
  min-width: 0;
  font-size: 15px;
  font-weight: 700;
  color: var(--m-text, #111111);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mq-task-tag {
  margin-top: 4px;
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  font-size: 12px;
  color: var(--m-text-2, #777777);
  overflow: hidden;
}
.mq-task-tag-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 替换原先的「□」文字占位：真正的小圆点标记，避免字体缺字显示成方框。 */
.mq-tag-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--m-primary, #1554d1);
  opacity: 0.6;
}

.mq-task-right {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
}
.mq-task-time {
  font-size: 11px;
  color: var(--m-text-2, #777777);
}
.mq-task-more {
  width: 26px;
  height: 26px;
  border: none;
  background: transparent;
  color: var(--m-text-3, #9aa0a6);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  border-radius: 8px;
}
.mq-task-more:active { background: var(--m-fill, #f4f5f7); }
.mq-task-more svg { width: 18px; height: 18px; }

/* FAB 新建会话（蓝色圆形加号） */
.mq-fab {
  position: absolute;
  right: 18px;
  bottom: 22px;
  width: 52px;
  height: 52px;
  border-radius: 50%;
  border: none;
  background: var(--m-primary, #1554d1);
  color: var(--m-on-primary, #ffffff);
  font-size: 26px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  box-shadow: 0 2px 10px rgba(21, 84, 209, 0.28);
  z-index: 8;
  transition: background 0.15s ease, transform 0.12s ease;
}
.mq-fab:active { background: var(--m-primary-press, #0f3f9e); transform: scale(0.92); }
.mq-fab :deep(svg) { width: 26px; height: 26px; }

/* ===== 聊天模式 ===== */
.mq-chat {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.mq-chatbar {
  flex-shrink: 0;
  height: 52px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 12px;
  background: var(--m-surface, #ffffff);
  border-bottom: 1px solid var(--m-border, #ededed);
}
.mq-chat-title {
  flex: 1;
  font-size: 16px;
  font-weight: 700;
  color: var(--m-text, #111111);
  text-align: center;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mq-messages {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  padding: 12px 12px 8px;
}
.mq-empty {
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 24px;
  text-align: center;
}
.mq-empty-badge {
  width: 56px;
  height: 56px;
  border-radius: 50%;
  background: var(--m-fill, #f4f5f7);
  color: var(--m-primary, #1554d1);
  display: flex;
  align-items: center;
  justify-content: center;
}
.mq-empty-badge svg { width: 28px; height: 28px; }
.mq-empty-greeting {
  color: var(--m-text-2, #777777);
  font-size: 14px;
  margin: 0;
  line-height: 1.6;
}
.mq-suggestions {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  max-width: 320px;
  margin-top: 4px;
}
.mq-suggestion {
  border: 1px solid var(--m-border, #ededed);
  background: var(--m-surface, #ffffff);
  color: var(--m-text, #111111);
  border-radius: 12px;
  padding: 10px 14px;
  font-size: 13.5px;
  text-align: left;
  cursor: pointer;
  font-family: var(--m-font);
  transition: border-color 0.18s ease;
}
.mq-suggestion:active { border-color: var(--m-primary, #1554d1); }

.mq-list { display: flex; flex-direction: column; gap: 14px; }
.mq-row { display: flex; justify-content: flex-start; }
.mq-row.user { justify-content: flex-end; }
/* T05745 P3：MessageBubble 自带 .kw-row 的 margin/flex；外层 .mq-row 只负责整行对齐，
   气泡子项撑满宽度并消掉双层间距，避免 375px 下横向溢出。 */
.mq-row--bubble { width: 100%; }
.mq-row--bubble :deep(.kw-msg) { width: 100%; }
.mq-row--bubble :deep(.kw-row) { margin: 0; }
.mq-bubble {
  max-width: 86%;
  padding: 10px 13px;
  border-radius: 16px;
  font-size: 15px;
  line-height: 1.6;
  word-break: break-word;
}
.mq-bubble.assistant {
  background: var(--m-surface, #ffffff);
  border: 1px solid var(--m-border-2, #e2e4e8);
  border-bottom-left-radius: 5px;
}
.mq-bubble.user {
  background: var(--m-primary-soft, rgba(21, 84, 209, 0.08));
  border: 1px solid rgba(21, 84, 209, 0.18);
  border-bottom-right-radius: 5px;
}

/* FR-22 终态视觉区分（T01737/T01738）：与桌面端一致的中断/失败边条，
   颜色消费移动端语义变量（--m-warning-fg / --m-danger），三套皮肤统一且暗色自动适配 */
.mq-bubble.assistant.status-interrupted {
  border-left: 3px solid var(--m-warning-fg, #8a5200);
}
.mq-bubble.assistant.status-error {
  border-left: 3px solid var(--m-danger, #c62828);
}

/* FR-22 失败重试按钮（移动端）：小尺寸幽灵按钮，常驻失败/中断气泡内 */
.mq-retry-btn {
  margin-top: 8px;
  padding: 5px 14px;
  font-size: 13px;
  border-radius: 12px;
  border: 1px solid var(--m-border-2, #e2e4e8);
  background: transparent;
  color: var(--m-primary, #1554d1);
  cursor: pointer;
}
.mq-retry-btn:active {
  opacity: 0.7;
}
.mq-md { font-size: 15px; }
.mq-time {
  margin-top: 6px;
  font-size: 11px;
  color: var(--m-text-3, #9aa0a6);
  text-align: right;
}

.mq-dots {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 2px;
}
.mq-dots .dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--m-text-3, #9aa0a6);
  animation: mq-blink 1.2s infinite ease-in-out;
}
.mq-dots .dot:nth-child(2) { animation-delay: 0.2s; }
.mq-dots .dot:nth-child(3) { animation-delay: 0.4s; }
.mq-dots-text { font-size: 13px; color: var(--m-text-2, #777777); margin-left: 4px; }
@keyframes mq-blink {
  0%, 80%, 100% { opacity: 0.3; }
  40% { opacity: 1; }
}

.mq-error {
  flex-shrink: 0;
  margin: 0 12px;
  padding: 8px 12px;
  background: var(--m-danger-soft, rgba(217, 54, 54, 0.08));
  border: 1px solid var(--m-danger-border, rgba(217, 54, 54, 0.3));
  border-radius: 10px;
  color: var(--m-danger, #d93636);
  font-size: 13px;
}

/* 输入栏 */
.mq-inputbar {
  flex-shrink: 0;
  display: flex;
  align-items: flex-end;
  gap: 8px;
  padding: 8px 12px calc(8px + env(safe-area-inset-bottom, 0));
  background: var(--m-surface, #ffffff);
  border-top: 1px solid var(--m-border, #ededed);
}
.mq-mic,
.mq-model {
  flex-shrink: 0;
  height: 44px;
  border-radius: 10px;
  border: 1px solid var(--m-border-2, #e2e4e8);
  background: var(--m-surface, #ffffff);
  color: var(--m-text-2, #777777);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 18px;
}
.mq-mic { width: 44px; }
.mq-mic.listening {
  border-color: var(--m-primary, #1554d1);
  color: var(--m-primary, #1554d1);
}
.mq-mic:disabled { opacity: 0.4; cursor: not-allowed; }
.mq-model { padding: 0 10px; font-size: 12.5px; max-width: 92px; overflow: hidden; }
.mq-model-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* T04453：textarea 的 flex min-width:auto 会按「不换行文本固有宽度」顶住，375px 屏上
   多一颗控件就整行溢出，故显式允许收缩。
   T04542 裁决 B：徽章点按目标抬到 44×44（WCAG 2.5.5），本行控件同步 44px 同高；
   容器高度与徽章一致，徽章 v-if 出现/消失时发送行不再跳高。 */
.mq-inputbar :deep(.context-usage-badge) { height: 44px; align-self: flex-end; }
.mq-input {
  flex: 1;
  min-width: 0;
  min-height: 44px;
  max-height: 110px;
  resize: none;
  border-radius: 12px;
  border: 1px solid var(--m-border-2, #e2e4e8);
  background: var(--m-bg-soft, #f7f8fa);
  color: var(--m-text, #111111);
  padding: 9px 12px;
  font-size: 15px;
  font-family: var(--m-font);
  line-height: 1.45;
  outline: none;
}
.mq-input:focus { border-color: var(--m-primary, #1554d1); }
.mq-input::placeholder { color: var(--m-text-3, #9aa0a6); }

.mq-send {
  flex-shrink: 0;
  height: 44px;
  padding: 0 16px;
  border-radius: 12px;
  border: none;
  background: var(--m-primary, #1554d1);
  color: var(--m-on-primary, #ffffff);
  font-weight: 600;
  font-size: 14px;
  cursor: pointer;
  font-family: var(--m-font);
  transition: background 0.15s ease;
}
.mq-send:active { background: var(--m-primary-press, #0f3f9e); }
.mq-send:disabled { opacity: 0.45; cursor: not-allowed; }
.mq-stop { background: var(--m-danger, #c62828); color: var(--m-on-danger, #ffffff); }

/* ===== 底部弹窗（白底） ===== */
.mq-sheet-mask {
  position: fixed;
  inset: 0;
  background: var(--m-mask, rgba(17, 17, 17, 0.4));
  display: flex;
  align-items: flex-end;
  z-index: 50;
}
.mq-sheet {
  width: 100%;
  background: var(--m-surface, #ffffff);
  border-top-left-radius: 18px;
  border-top-right-radius: 18px;
  padding: 8px 14px calc(14px + env(safe-area-inset-bottom, 0));
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.mq-sheet-title {
  text-align: center;
  font-size: 13px;
  color: var(--m-text-2, #777777);
  padding: 6px 0 4px;
}
.mq-sheet-item {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 50px;
  border: none;
  border-radius: 12px;
  background: var(--m-fill, #f4f5f7);
  color: var(--m-text, #111111);
  font-size: 15px;
  cursor: pointer;
  font-family: var(--m-font);
}
.mq-sheet-item:active { background: var(--m-fill-2, #eceef1); }
.mq-sheet-item.active { background: var(--m-primary-soft, rgba(21, 84, 209, 0.08)); color: var(--m-primary, #1554d1); font-weight: 600; }
.mq-sheet-item.danger { color: var(--m-danger, #d93636); }
.mq-sheet-item.cancel { color: var(--m-text-2, #777777); background: transparent; }
.mq-sheet-item.byok { color: var(--m-primary, #1554d1); }
.mq-sheet-item:disabled { opacity: 1; cursor: default; }
.mq-sheet-sub { font-size: 11px; color: var(--m-text-3, #9aa0a6); }

.mq-sheet-enter-active,
.mq-sheet-leave-active { transition: opacity 0.2s ease; }
.mq-sheet-enter-from,
.mq-sheet-leave-to { opacity: 0; }
.mq-sheet-enter-active .mq-sheet,
.mq-sheet-leave-active .mq-sheet { transition: transform 0.25s ease; }
.mq-sheet-enter-from .mq-sheet,
.mq-sheet-leave-to .mq-sheet { transform: translateY(100%); }

/* 筛选菜单淡入 */
.mq-pop-enter-active,
.mq-pop-leave-active { transition: opacity 0.15s ease, transform 0.15s ease; }
.mq-pop-enter-from,
.mq-pop-leave-to { opacity: 0; transform: translateY(-6px); }

/* ===== 任务详情 / 根因弹窗 ===== */
.mq-detail-sheet {
  width: 100%;
  max-height: 82vh;
  overflow-y: auto;
  background: var(--m-surface, #ffffff);
  border-top-left-radius: 18px;
  border-top-right-radius: 18px;
  padding: 16px 16px calc(16px + env(safe-area-inset-bottom, 0));
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.mq-detail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.mq-detail-title {
  flex: 1;
  min-width: 0;
  font-size: 17px;
  font-weight: 700;
  color: var(--m-text, #111111);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mq-detail-meta {
  display: flex;
  align-items: center;
  gap: 10px;
}
.mq-detail-tag {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--m-text-2, #777777);
}
.mq-detail-date {
  font-size: 12px;
  color: var(--m-text-3, #9aa0a6);
}
.mq-detail-body {
  border-top: 1px solid var(--m-border, #ededed);
  padding-top: 12px;
}
.mq-rc-title {
  font-size: 15px;
  font-weight: 700;
  color: var(--m-text, #111111);
  margin-bottom: 8px;
}
.mq-rc-list {
  margin: 0 0 10px;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.mq-rc-list li {
  font-size: 13px;
  line-height: 1.5;
  color: var(--m-text-2, #777777);
}
.mq-rc-code {
  margin: 0;
  padding: 12px;
  background: var(--m-fill, #f4f5f7);
  border: 1px solid var(--m-border, #ededed);
  border-radius: 10px;
  font-family: var(--m-font-mono, monospace);
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--m-text, #111111);
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
}
.mq-rc-note {
  font-size: 13px;
  color: var(--m-text-3, #9aa0a6);
  margin: 0;
}
.mq-detail-foot {
  border-top: 1px solid var(--m-border, #ededed);
  padding-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.mq-detail-input {
  width: 100%;
  box-sizing: border-box;
  height: 42px;
  padding: 0 14px;
  border-radius: 10px;
  border: 1px solid var(--m-border-2, #e2e4e8);
  background: var(--m-bg-soft, #f7f8fa);
  color: var(--m-text, #111111);
  font-size: 14px;
  font-family: var(--m-font);
  outline: none;
}
.mq-detail-input:focus { border-color: var(--m-primary, #1554d1); }
.mq-detail-input::placeholder { color: var(--m-text-3, #9aa0a6); }
.mq-detail-icons {
  display: flex;
  align-items: center;
  gap: 8px;
}
.mq-foot-ic {
  width: 38px;
  height: 38px;
  border-radius: 10px;
  border: 1px solid var(--m-border-2, #e2e4e8);
  background: var(--m-surface, #ffffff);
  color: var(--m-text-2, #777777);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  font-size: 18px;
}
.mq-foot-ic:active { background: var(--m-fill, #f4f5f7); }
.mq-foot-send {
  margin-left: auto;
  height: 38px;
  padding: 0 20px;
  border-radius: 10px;
  border: none;
  background: var(--m-primary, #1554d1);
  color: var(--m-on-primary, #ffffff);
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  font-family: var(--m-font);
}
.mq-foot-send:active { background: var(--m-primary-press, #0f3f9e); }
</style>
