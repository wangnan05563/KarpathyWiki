<script setup lang="ts">
import { API_BASE, apiFetch } from '../utils/apiBase';
import { onMounted, onBeforeUnmount, computed, ref } from 'vue';
import { ElMessage } from 'element-plus';
import {
  Loading,
  Check,
  Close,
  Minus,
  Lightning,
  Refresh,
  RefreshRight,
  Document,
  Plus,
  Upload,
  List,
  Top,
} from '@element-plus/icons-vue';
// T01628：图标化操作按钮（仅图标 + 悬浮提示「名称 - 说明」，点击事件逻辑不变）
import IconActionButton from '../components/IconActionButton.vue';
// T01629：统一弹窗（居中对话框 / 遮罩 / 动效规格全站一致）
import AppModal from '../components/AppModal.vue';
import { useCompileStore } from '../stores/compile';
import { stepStatusLabel } from '../utils/status';
import { clearBatchSnapshot } from '../utils/compile-batch-snapshot';
import BatchProgressBar from '../components/BatchProgressBar.vue';
import SingleFileProgressBar from '../components/SingleFileProgressBar.vue';
// T02476（PRD X2/X8）：三态统一走 StateBlock，空态主按钮经 gotoView 直达投递页
import StateBlock from '../components/StateBlock.vue';
import { gotoView } from '../utils/nav';
import type { IngestPayload, TimelineItem, RunSummary, LlmPreset } from '../types';

// LLM Provider 快捷切换：编译失败时无需跳转 Config 页面即可切换
// 为什么在 Progress.vue 提供：LLM 服务故障时用户最常做的操作就是切换 provider 重试，
// 跳转 Config 页面切换后再返回 Progress 流程割裂，快捷切换提升体验
const llmPresets = ref<LlmPreset[]>([]);
const switchingProvider = ref(false);
// T00329：编译失败时展示"当前模型"（compile 走服务端共享 AI，即 GET /api/ai/config 返回的 model）
const currentModel = ref('');
// 快捷切换下拉条的当前选中预设 key
const switchPresetKey = ref('');

async function loadCurrentModel() {
  try {
    const res = await apiFetch(`${API_BASE}/ai/config`);
    if (!res.ok) return;
    const cfg = await res.json() as { model?: string };
    currentModel.value = cfg.model ?? '';
  } catch {
    // 拉取失败保持"未知"，不阻断编译流程
    ElMessage.warning('当前模型加载失败，请到配置中心确认模型设置');
  }
}

async function loadLlmPresets() {
  try {
    const res = await apiFetch(`${API_BASE}/ai/presets`);
    if (!res.ok) return;
    const data = await res.json() as { presets?: LlmPreset[] } | LlmPreset[];
    llmPresets.value = Array.isArray(data) ? data : (data.presets ?? []);
  } catch {
    // 预设加载失败不阻断编译流程
    ElMessage.warning('预设列表加载失败，可到配置中心手动切换模型');
  }
}

// T00329：下拉条选中预设后触发既有 provider 切换逻辑（PUT /api/ai/config）
async function onQuickSwitch(value: string) {
  const preset = llmPresets.value.find(p => p.key === value);
  if (!preset) return;
  await quickSwitchProvider(preset);
}

async function quickSwitchProvider(preset: LlmPreset) {
  if (switchingProvider.value) return;
  switchingProvider.value = true;
  try {
    const res = await apiFetch(`${API_BASE}/ai/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: preset.provider,
        baseUrl: preset.baseUrl,
        model: preset.model,
        apiKeyRef: preset.apiKeyRef,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    ElMessage.success(`已切换到 ${preset.label}，可重新编译`);
    // 切换后清除错误状态，让用户能重新点击"重新投递"
    store.errorMessage = '';
  } catch (err) {
    ElMessage.error('切换 provider 失败：' + (err as Error).message);
  } finally {
    switchingProvider.value = false;
  }
}

// 使用函数类型写法替代类型字面量（S6598）
const emit = defineEmits<(e: 'restart') => void>();

const store = useCompileStore();

const logDialogVisible = ref(false);
const viewingRunId = ref<string>('');

onBeforeUnmount(() => {
  unbindScrollHost();
});

// T04508：批量快照的「已中断」标识改由 store 持有（切页卸载组件不再丢），
// 这里只留一个只读别名给模板与既有绑定用。
// 语义：切页/刷新导致批量流断开后，快照仍可读但要如实标成「已中断」，
//   不能落回历史列表，也不能把残留的 running 分组继续显示成转圈。
const batchInterrupted = computed(() => store.batchInterrupted);

const showRunsList = computed(() => !store.isCompiling && !store.isDone && !store.errorMessage && !store.isCancelled && !batchInterrupted.value);

const robotMood = computed<string>(() => {
  if (store.dedupeMessage) return 'deduped';
  if (store.errorMessage) return 'sad';
  if (store.isCancelled) return 'cancelled';
  if (store.isDone) return 'happy';
  if (showRunsList.value && store.runs.length > 0) return 'history';
  return 'thinking';
});

// T02475（PRD X1/N5）：菜单名 = 页标题。原来 h2 整个是运行态四态文案（「准备就绪」/「编译完成」…），
// 用户在页头读不到自己所在的功能名；状态降为标题右侧徽标，四态信息量不减。
const headStatus = computed<{ text: string; tone: string }>(() => {
  if (store.isCompiling) return { text: '机器人正在编译…', tone: 'running' };
  if (store.dedupeMessage) return { text: '已复用进行中的编译', tone: 'idle' };
  if (store.isDone) return { text: '编译完成', tone: 'success' };
  if (store.errorMessage) return { text: '编译失败', tone: 'danger' };
  if (store.isCancelled) return { text: '编译已取消', tone: 'warning' };
  return { text: '准备就绪', tone: 'idle' };
});

// T04508：投递/续传由 store 发起（流归 store 持有），本页只负责请求级失败的 toast。
// 为什么不 await：编译进行中的 UI 由 store 的状态驱动，等待会阻塞 onMounted 的后续分支
function startCompileFlow(payload: IngestPayload) {
  void store.runCompileStream(payload).then((fatal) => {
    if (fatal) ElMessage.error('编译请求失败：' + fatal);
  });
}

function startResumeFlow(runId: string) {
  void store.runResumeStream(runId).then((fatal) => {
    if (fatal) ElMessage.error('恢复失败：' + fatal);
  });
}

// T03591 单文件重试：复用上次投递内容重新编译，时间线保留上一轮记录便于追溯
async function retrySingle() {
  const payload = store.pendingPayload;
  if (!payload || !store.beginRetrySingle()) return;
  const fatal = await store.runCompileStream(payload);
  if (fatal) ElMessage.error('编译请求失败：' + fatal);
}

// T03591 批量分组重试：从 raw/ 存档重新编译，无需重新上传
// T04508：重试流的逐事件落盘也在 store 里做，这里不再补快照
async function retryGroup(fileIndex: number) {
  await store.retryFileGroup(fileIndex);
  if (store.dedupeMessage) ElMessage.info(store.dedupeMessage);
}

// T04094：恢复成功的终态与历史列表共用同一页面，没有回列表的入口时用户只能「再投一篇」。
// reset 会同时清掉持久化快照，避免下次进入把已看完的成功态又恢复出来。
async function backToRuns() {
  store.reset();
  clearBatchSnapshot();
  await store.loadRuns();
}

// T05726：批量恢复——收集历史列表中所有 failed 记录，逐个用既有 resume 通道重新触发。
// 顺序执行（await）避免多条 resume 流同时抢占编译锁、状态互相覆盖；单条失败不阻断其余，
// 最后按成功/失败条数汇总反馈并刷新列表。无失败记录时按钮禁用，不发起请求。
const batchResuming = ref(false);
const hasFailedRuns = computed(() => store.runs.some((r) => r.status === 'failed'));
async function batchResumeFailed() {
  const failedRuns = store.runs.filter((r) => r.status === 'failed');
  if (failedRuns.length === 0 || batchResuming.value) return;
  batchResuming.value = true;
  let okCount = 0;
  let failCount = 0;
  try {
    for (const run of failedRuns) {
      const fatal = await store.runResumeStream(run.runId);
      if (fatal) failCount++;
      else okCount++;
    }
    if (failCount === 0) ElMessage.success(`已提交 ${okCount} 条失败任务重试`);
    else ElMessage.warning(`${okCount} 条已提交，${failCount} 条重试失败`);
    await store.loadRuns();
  } catch (err) {
    ElMessage.error('批量恢复失败：' + (err as Error).message);
  } finally {
    batchResuming.value = false;
  }
}

// T05723：返回顶部悬浮按钮——滚动超过阈值后出现，点击平滑回顶（长列表/复杂内容场景）
const showBackToTop = ref(false);
// 页面真正滚动的是壳层 main.content，不是 window；只监听 window 会让返回顶部按钮永不出现
let scrollHost: HTMLElement | null = null;
function onPageScroll(): void {
  const y = scrollHost?.scrollTop ?? (window.scrollY || document.documentElement.scrollTop || 0);
  showBackToTop.value = y > 240;
}
function bindScrollHost(): void {
  scrollHost = document.querySelector<HTMLElement>('main.content');
  scrollHost?.addEventListener('scroll', onPageScroll, { passive: true });
  window.addEventListener('scroll', onPageScroll, { passive: true });
  onPageScroll();
}
function unbindScrollHost(): void {
  scrollHost?.removeEventListener('scroll', onPageScroll);
  window.removeEventListener('scroll', onPageScroll);
  scrollHost = null;
}
function scrollToTop(): void {
  if (scrollHost) {
    scrollHost.scrollTo({ top: 0, behavior: 'smooth' });
  } else {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

// 用户主动取消编译（批量模式）：store.cancelCompile 负责中止在途流并落取消态
// 为什么不再由本页持有 AbortController：T04508 后流归 store，组件卸载都不中止，
//   取消是用户显式动作，句柄只有 store 拿得到
function handleBatchCancel() {
  store.cancelCompile();
  ElMessage.info('已取消批量编译');
}

// §优化方案1：用户主动取消编译（单文件模式）
// 与 handleBatchCancel 分离：文案与日志语义不同，避免误导用户
function handleSingleCancel() {
  store.cancelCompile();
  // 单文件取消后清除持久化状态，避免切回时误恢复
  store.clearPersistedState();
  clearBatchSnapshot();
  ElMessage.info('已取消编译');
}

onMounted(() => {
  bindScrollHost();
  // 加载 LLM 预设列表：编译失败时供用户快捷切换 provider
  loadLlmPresets();
  // T00329：加载当前生效模型名用于编译失败提示
  loadCurrentModel();
  // T04508：切页返回时流还在 store 里跑（组件卸载不再中止请求），
  // 事件已经写满 timeline/batchGroups——原地续显即可，既不重发请求也不落快照恢复。
  if (store.streamActive) {
    store.batchInterrupted = false;
    return;
  }
  // §优化方案3：先尝试从 localStorage 恢复上次的编译状态
  // 为什么在 onMounted 最前面：恢复的 pendingPayload/isDone 等会影响后续投递判断，
  //   必须在判断之前完成恢复
  const needResume = store.loadPersistedState();
  // T04095：批量进度没有 resume 接口，靠快照恢复；单文件有待续传时优先走单文件
  if (!needResume) store.batchInterrupted = store.restoreBatchSnapshot();
  // §done 态恢复后清除 localStorage：用户已看到结果，下次刷新不需要再恢复
  // 为什么不清除 running 态：running 态需要 resume 接续，localStorage 是 resume 的数据源
  // 为什么不清除 error/cancelled 态：保留让用户切走再切回仍能看到失败原因，避免"消失了"的困惑
  if (store.isDone && !needResume) {
    store.clearPersistedState();
  }
  // 批量模式优先检测 pendingBatchPayload，否则检测单文件 pendingPayload
  // 守卫逻辑（注意是 isCompiling 而非 !isCompiling）：
  //   - 首次从 Ingest 切入：prepareBatchCompile/prepareCompile 已设置 isCompiling=true 表示"应该开始编译"，
  //     此时 isCompiling=true → 发起 SSE 请求
  //   - 编译进行中切走再切回：T04508 后这条路径由上面的 streamActive 早退拦掉，
  //     不再走到这里（保留 !isCompiling 守卫是给「流已结束但没收到终止事件」的历史场景兜底）
  //   - 编译完成/出错/取消后切回：isDone/errorMessage/isCancelled 任一为真 → 跳过
  // 之前用 !isCompiling 是逻辑反向 bug：首次进入时 isCompiling=true 导致 !isCompiling=false，
  //   startCompile 永远不会被调用，页面卡在"正在编译… 0/0 0%"
  if (store.isBatchMode && store.pendingBatchPayload && !store.isDone && store.isCompiling && !store.isCancelled) {
    // 新一轮批量编译会覆盖旧快照，先清掉避免下次刷新又恢复上一批
    clearBatchSnapshot();
    store.batchInterrupted = false;
    startCompileFlow(store.pendingBatchPayload);
  } else if (store.pendingPayload && !store.isDone && store.isCompiling && !store.isCancelled) {
    clearBatchSnapshot();
    startCompileFlow(store.pendingPayload);
  } else if (needResume && store.currentJobId) {
    // T04550：刷新后按 jobId 重连，服务端从 lastSeq+1 回放断连窗口的事件
    clearBatchSnapshot();
    store.reconnectCompileJob();
  } else if (store.batchInterrupted && store.currentJobId) {
    // T04550：批量作业没有 runId resume 通道，刷新后同样按 jobId 续订
    store.reconnectCompileJob();
  } else if (needResume && store.currentRunId) {
    // §优化方案3：切走时正在编译且记录了 runId → 调用 resume 接口恢复未完成的编译
    // 为什么独立分支：runCompileStream 会重置状态从头开始，与 resume 语义冲突
    clearBatchSnapshot();
    startResumeFlow(store.currentRunId);
  } else if (store.isBatchMode) {
    // T04095：内存（同会话切页）或快照（刷新重开）里已有批量进度，
    // 原地展示既有分组与统计，不再拉历史列表覆盖当前视图。
  } else {
    store.loadRuns();
  }
});

async function openLogDialog(run: RunSummary) {
  viewingRunId.value = run.runId;
  logDialogVisible.value = true;
  await store.loadLog(run.runId);
}

// P8（PRD）：编译出错时从失败标题下方「查看日志」直达当前 runId 的日志
function viewErrorLog() {
  if (!store.currentRunId) return;
  viewingRunId.value = store.currentRunId;
  logDialogVisible.value = true;
  store.loadLog(store.currentRunId);
}

function formatTime(iso: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function runStatusType(status: string): 'success' | 'danger' | 'warning' {
  if (status === 'done') return 'success';
  if (status === 'failed') return 'danger';
  return 'warning';
}

function runStatusLabel(status: string): string {
  if (status === 'done') return '完成';
  if (status === 'failed') return '失败';
  return '运行中';
}

// T04508：本页没有 onBeforeUnmount 收尾。
// 旧实现在卸载时中止编译流并让 store 复位编译态，等于把「切页」当成「取消」：
// 句柄在组件里，卸载即打断请求，后端 isAborted() 直接中断任务，切回来只剩「已中断」快照。
// 流归 store 持有后，卸载组件与在途请求无关——编译继续跑，状态与快照由 store 逐事件落盘。

function handleRestart() {
  store.reset();
  clearBatchSnapshot();
  emit('restart');
}

function stepLabelOf(item: TimelineItem): string {
  // P4：统一走 store.stepLabel（单一来源）
  return store.stepLabel(item.step) || item.step;
}

function dotTypeOf(item: TimelineItem): 'primary' | 'success' | 'danger' | 'info' {
  if (item.status === 'done') return 'success';
  if (item.status === 'error') return 'danger';
  // T03613：已中断用灰色，既不冒充成功也不冒充失败
  if (item.status === 'interrupted') return 'info';
  return 'primary';
}
</script>

<template>
  <div class="progress-page">
    <div class="glass-card progress-card fade-up">
      <div class="card-deco"></div>
      <!-- 不对称头部：机器人 + 状态文字 -->
      <div class="progress-head">
<div class="head-text">
          <h2 class="head-title">
            <span class="grad-text">编译进度</span>
            <span class="head-status" :class="`is-${headStatus.tone}`">{{ headStatus.text }}</span>
          </h2>
          <p class="head-tip">
            <template v-if="robotMood === 'deduped'">{{ store.dedupeMessage }}</template>
            <template v-else-if="robotMood === 'thinking'">小提示：编译过程是流式的，可实时查看每一步</template>
            <template v-else-if="robotMood === 'happy'">
              共生成 {{ store.generatedPages.length }} 个页面
            </template>
            <template v-else-if="robotMood === 'history'">
              共 {{ store.runs.length }} 条历史任务，点击任务可查看运行日志
            </template>
            <template v-else-if="robotMood === 'cancelled'">已取消编译，已完成阶段的成果会保留</template>
            <template v-else>{{ store.errorMessage }}</template>
          </p>
          <div v-if="store.errorMessage || store.lastErrorRetryable" class="head-error-actions">
            <IconActionButton
              v-if="store.currentRunId"
              name="查看日志"
              desc="查看本次编译的运行日志"
              :icon="Document"
              size="small"
              @click="viewErrorLog"
            />
            <!-- T03591：可重试的失败（限流/超时/服务不可用）提供一键重试，无需回投递页重传 -->
            <IconActionButton
              v-if="!store.isBatchMode && store.lastErrorRetryable && store.pendingPayload"
              name="重试"
              desc="使用上次投递的内容重新编译（无需重新上传）"
              :icon="RefreshRight"
              size="small"
              :loading="store.isCompiling"
              :disabled="store.isCompiling"
              @click="retrySingle"
            />
          </div>
        </div>
        <!-- T00356：页面右上角常驻显示当前使用模型（编译走服务端共享 AI，即 GET /api/ai/config 返回的 model）。
             与失败态的 current-model-bar 不同，这里无论编译成败都展示，便于用户随时核对当前生效模型 -->
        <div class="head-model" data-tip="编译当前使用的模型">
          <span class="head-model-label">当前模型：</span>
          <code :title="currentModel || '未加载'">{{ currentModel || '未加载' }}</code>
        </div>
        <!-- T05723：顶部「返回历史编译任务」入口（编译进行中禁用，避免误重置在途任务）。
             历史列表本身就在当前页展示时不再显示，避免出现「已经在这里，还要返回这里」的冗余入口。 -->
        <div v-if="!showRunsList" class="head-actions">
          <IconActionButton
            name="返回历史编译任务"
            desc="回到历史编译任务列表"
            :icon="List"
            size="small"
            :disabled="store.isCompiling"
            data-testid="back-to-runs"
            @click="backToRuns"
          />
        </div>
      </div>

      <!-- 批量编译模式：按文件分组渲染 -->
      <div v-if="store.isBatchMode" class="batch-view">
        <!-- 实时进度条组件：显示已完成/总数/百分比，支持取消与状态持久化 -->
        <BatchProgressBar :interrupted="batchInterrupted" @cancel="handleBatchCancel" />

        <!-- 拒绝列表：扫描文件夹时不符白名单的文件 -->
        <div v-if="store.batchRejected.length > 0" class="batch-rejected">
          <div class="rejected-title">已跳过 {{ store.batchRejected.length }} 个不符白名单的文件：</div>
          <ul class="rejected-list">
            <li v-for="(r, idx) in store.batchRejected" :key="idx" class="rejected-item">
              <code>{{ r.name }}</code>
              <span class="rejected-reason">{{ r.reason }}</span>
            </li>
          </ul>
        </div>

        <!-- 分组卡片列表 -->
        <div v-if="store.batchGroups.length > 0" class="batch-groups">
          <div
            v-for="group in store.batchGroups"
            :key="group.fileIndex"
            class="batch-group"
            :class="group.status"
          >
            <div class="batch-group-head">
              <span class="batch-group-idx">#{{ group.fileIndex + 1 }}</span>
              <span class="batch-group-name">{{ group.fileName || '待处理' }}</span>
              <!-- T04095：中断后仍为 running 的分组不能继续转圈，如实标「已中断」 -->
              <span class="batch-group-status" :class="batchInterrupted && group.status === 'running' ? 'interrupted' : group.status">
                <el-icon v-if="group.status === 'running' && !batchInterrupted" class="spin-icon"><Loading /></el-icon>
                <el-icon v-else-if="group.status === 'running'"><Minus /></el-icon>
                <el-icon v-else-if="group.status === 'done'"><Check /></el-icon>
                <el-icon v-else-if="group.status === 'error'"><Close /></el-icon>
                <span>{{ batchInterrupted && group.status === 'running' ? '已中断' : stepStatusLabel(group.status) }}</span>
              </span>
              <!-- T03591：失败可重试时从 raw/ 存档重编，无需重新上传；重试期间禁用所有分组按钮 -->
              <IconActionButton
                v-if="group.status === 'error' && group.retryable && group.rawPath"
                name="重试"
                desc="从已存档的原始资料重新编译（无需重新上传）"
                :icon="RefreshRight"
                size="small"
                :loading="store.retryingIndexes.includes(group.fileIndex)"
                :disabled="store.retryingIndexes.length > 0"
                @click="retryGroup(group.fileIndex)"
              />
              <span v-if="group.attempts" class="batch-group-attempts" data-tip="该文件已重试的次数">已重试 {{ group.attempts }} 次</span>
            </div>
            <!-- 分组内时间线（折叠态：仅显示最近一条；展开态：完整列表） -->
            <div v-if="group.timeline.length > 0" class="batch-group-timeline">
              <div
                v-for="(item, idx) in group.timeline"
                :key="idx"
                class="batch-tl-item"
              >
                <span class="batch-tl-step">{{ stepLabelOf(item) }}</span>
                <span class="batch-tl-msg">{{ item.message }}</span>
                <code v-if="item.page" class="batch-tl-page">{{ item.page.title }}</code>
              </div>
            </div>
            <!-- 错误信息 -->
            <div v-if="group.errorMessage" class="batch-group-error">
              {{ group.errorMessage }}
            </div>
            <!-- 生成页面列表 -->
            <div v-if="group.pages.length > 0" class="batch-group-pages">
              <span class="pages-label">生成页面：</span>
              <code v-for="p in group.pages" :key="p.path" class="batch-page-code">{{ p.title }}</code>
            </div>
          </div>
        </div>
      </div>

      <!-- 单文件模式：可视化进度条 + 详细时间线。
           仅在有实际编译态时渲染：历史列表态下 SingleFileProgressBar 的 idle 空态
           （「等待编译开始 / 去投递资料」）会和下方历史任务重复，也误导用户以为没在编译。 -->
      <div v-else-if="!store.isBatchMode && !showRunsList" class="single-view">
        <!-- §优化方案1：可视化进度条组件，展示百分比/总耗时/各阶段耗时明细 -->
        <SingleFileProgressBar @cancel="handleSingleCancel" />

        <!-- 详细时间线：保留原 timeline 作为步骤历史，与进度条互补 -->
        <el-timeline v-if="store.timeline.length > 0" class="timeline">
        <el-timeline-item
          v-for="(item, idx) in store.timeline"
          :key="idx"
          :type="dotTypeOf(item)"
          :hollow="item.status === 'running'"
          size="large"
        >
          <div class="tl-row">
            <div class="tl-head">
              <span class="tl-step">{{ stepLabelOf(item) }}</span>
              <span class="tl-status" :class="item.status">
                <el-icon v-if="item.status === 'running'" class="spin-icon"><Loading /></el-icon>
                <el-icon v-else-if="item.status === 'done'"><Check /></el-icon>
                <el-icon v-else-if="item.status === 'interrupted'"><Minus /></el-icon>
                <el-icon v-else><Close /></el-icon>
                <span>{{ stepStatusLabel(item.status) }}</span>
              </span>
            </div>
      <div class="tl-message">{{ item.message }}</div>
      <div v-if="item.page" class="tl-page">
              <span class="page-icon">◈</span> {{ item.page.title }}
              <code>{{ item.page.path }}</code>
            </div>
          </div>
        </el-timeline-item>
      </el-timeline>
      </div>

      <!-- 缓存命中提示 -->
      <div v-if="store.isDone && store.result?.cached" class="cache-hit-banner">
        <el-icon class="cache-icon"><Lightning /></el-icon>
        <span class="cache-text">内容已编译过（缓存命中），已跳过本次编译</span>
      </div>
      <div v-if="store.isDone && store.result" class="done-section">
        <div class="result-card">
          <div class="result-title">本次编译结果</div>
      <div v-if="store.doneMessage" class="done-message">{{ store.doneMessage }}</div>
          <ul v-if="store.result.pages.length > 0" class="result-list">
            <li v-for="p in store.result.pages" :key="p">
              <code>{{ p }}</code>
            </li>
          </ul>
          <div class="result-meta">
            索引更新：<strong>{{ store.result.indexUpdated ? '是' : '否' }}</strong>
          </div>
        </div>
      <div class="restart-bar">
          <IconActionButton
            name="再投一篇"
            desc="返回投递页，开始编译下一篇文章"
            :icon="Plus"
            variant="primary"
            size="large"
            @click="handleRestart"
          />
        </div>
      </div>
      <!-- 批量编译完成区块：进度条组件已显示统计，这里仅保留操作按钮 -->
      <div v-else-if="store.isBatchMode && store.isDone" class="done-section">
        <div v-if="store.doneMessage" class="done-message">{{ store.doneMessage }}</div>
        <div class="restart-bar">
          <IconActionButton
            name="再投一批"
            desc="返回投递页，开始编译下一批内容"
            :icon="Plus"
            variant="primary"
            size="large"
            @click="handleRestart"
          />
        </div>
      </div>
      <!-- 批量编译取消态：提供"再投一批"按钮让用户重新开始 -->
      <div v-else-if="store.isBatchMode && store.isCancelled" class="done-section">
        <div class="restart-bar">
          <IconActionButton
            name="再投一批"
            desc="重新开始批量编译任务"
            :icon="Plus"
            variant="primary"
            size="large"
            @click="handleRestart"
          />
        </div>
      </div>
      <div v-else-if="store.errorMessage" class="restart-bar">
        <!-- T00329：编译失败时展示当前调用模型，便于判断是否因模型/账户配置导致 -->
        <div class="current-model-bar">
          <span>当前模型：</span>
          <code>{{ currentModel || '未知' }}</code>
        </div>
          <IconActionButton
            name="重新投递"
            desc="重新开始投递失败的内容"
            :icon="Plus"
            variant="primary"
            size="large"
            @click="handleRestart"
          />
        <!-- T00329：快捷切换模型改为统一下拉条选择，切换后触发既有 provider 切换逻辑 -->
        <div v-if="llmPresets.length > 0" class="quick-switch-provider">
          <span class="quick-switch-label">切换模型：</span>
          <el-select
            v-model="switchPresetKey"
            class="quick-switch-select"
            placeholder="选择模型后重试"
            :loading="switchingProvider"
            @change="onQuickSwitch"
          >
            <el-option
              v-for="preset in llmPresets"
              :key="preset.key"
              :label="preset.label"
              :value="preset.key"
              :data-tip="`${preset.label} - 切换到 ${preset.model} 后重新编译`"
            />
          </el-select>
        </div>
      </div>

      <!-- 历史编译任务列表 -->
      <div v-if="showRunsList" class="runs-section">
        <div class="runs-head">
          <h3 class="runs-title">
            <span class="title-bracket">[</span> 历史编译任务 <span class="title-bracket">]</span>
          </h3>
          <!-- T05726：批量恢复——在刷新前，重新触发所有失败状态的编译任务 -->
          <IconActionButton
            name="批量恢复"
            desc="重新触发所有失败状态的编译任务"
            :icon="RefreshRight"
            size="small"
            :loading="batchResuming"
            :disabled="!hasFailedRuns || batchResuming"
            @click="batchResumeFailed"
          />
          <IconActionButton
            name="刷新"
            desc="刷新历史编译任务列表"
            :icon="Refresh"
            size="small"
            :loading="store.loadingRuns"
            @click="store.loadRuns()"
          />
        </div>
      <StateBlock
        v-if="store.loadingRuns"
        state="loading"
        :skeleton-rows="3"
        loading-text="正在加载历史任务…"
      />
      <StateBlock
        v-else-if="store.runsError"
        state="error"
        :error-text="`历史任务加载失败：${store.runsError}`"
        @retry="store.loadRuns()"
      />
      <StateBlock
        v-else-if="store.runs.length === 0"
        state="empty"
        empty-title="暂无历史任务"
        empty-desc="投递资料并触发编译后，这里会列出每一次运行"
      >
        <template #action>
          <IconActionButton
            name="去投递资料"
            desc="返回投递页，开始编译新内容"
            :icon="Upload"
            size="small"
            @click="gotoView('ingest')"
          />
        </template>
      </StateBlock>
      <div v-else class="runs-list">
          <div v-for="run in store.runs" :key="run.runId" class="run-item hover-glow">
            <div
              class="run-info"
              role="button"
              tabindex="0"
              :aria-label="`查看运行 ${run.runId.slice(0, 8)} 的日志`"
              @click="openLogDialog(run)"
              @keydown.enter.prevent="openLogDialog(run)"
              @keydown.space.prevent="openLogDialog(run)"
            >
              <span class="run-id">{{ run.runId.slice(0, 8) }}</span>
              <el-tag :type="runStatusType(run.status)" size="small">{{ runStatusLabel(run.status) }}</el-tag>
              <span class="run-meta">步骤 {{ run.step }} · {{ run.tokenUsed }} tokens</span>
            </div>
      <div class="run-actions">
              <span class="run-time">{{ formatTime(run.startedAt) }}</span>
              <IconActionButton
                v-if="run.status === 'failed'"
                name="恢复"
                desc="从失败步骤继续执行该编译任务"
                :icon="RefreshRight"
                size="small"
                @click.stop="startResumeFlow(run.runId)"
              />
            </div>
          </div>
        <p v-if="store.runsUpdatedAt" class="runs-foot">数据截至 {{ formatTime(store.runsUpdatedAt) }}</p>
        </div>
      </div>
    </div>

    <!-- 日志查看 Dialog -->
    <AppModal v-model="logDialogVisible" title="编译运行日志" width="700px" class="log-dialog">
      <StateBlock v-if="store.loadingLog" state="loading" compact loading-text="正在加载日志…" />
      <StateBlock
        v-else-if="store.logEntries.length === 0"
        state="empty"
        compact
        empty-title="这次运行没有日志"
        empty-desc="任务开始执行后才会写入日志"
      />
      <div v-else class="log-list">
        <div v-for="(entry, idx) in store.logEntries" :key="idx" class="log-line" :class="entry.event">
          <span class="log-ts">{{ formatTime(entry.ts) }}</span>
          <span class="log-step">step {{ entry.step }}</span>
          <span v-if="entry.tool" class="log-tool">{{ entry.tool }}</span>
          <span v-if="entry.tokenUsed != null" class="log-token">{{ entry.tokenUsed }}t</span>
          <span class="log-msg">{{ entry.message }}</span>
          <span v-if="entry.error" class="log-err">{{ entry.error }}</span>
        </div>
      </div>
    </AppModal>

    <!-- T05723：返回顶部悬浮按钮，滚动超过阈值后出现，点击平滑回顶 -->
    <Teleport to="body">
      <transition name="fade-up">
        <button
          v-if="showBackToTop"
          type="button"
          class="back-to-top"
          aria-label="返回顶部"
          data-tip="返回顶部"
          @click="scrollToTop"
        >
          <el-icon :size="20"><Top /></el-icon>
        </button>
      </transition>
    </Teleport>
  </div>
</template>

<style scoped>
.progress-page {
  display: flex;
  flex-direction: column;
}

.progress-card {
  padding: 32px 36px;
  position: relative;
  overflow: hidden;
}

.card-deco {
  position: absolute;
  top: -50px;
  left: -50px;
  width: 240px;
  height: 240px;
  background: var(--grad-cool);
  opacity: 0.08;
  transform: rotate(-15deg);
  border-radius: 40px;
  pointer-events: none;
}

/* 不对称头部 */
.progress-head {
  display: flex;
  align-items: center;
  gap: 24px;
  margin-bottom: 24px;
  position: relative;
  z-index: 1;
}

.head-text {
  flex: 1;
}

.head-tag {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--accent-readable, var(--neon-cyan));
  letter-spacing: 2px;
  display: block;
  margin-bottom: 6px;
}

.head-title {
  margin: 0 0 2px;
  font-family: var(--font-display);
  font-size: 18px;
  font-weight: 900;
  color: var(--text-bright);
  letter-spacing: 1px;
}

/* 运行态徽标：从标题正文降级为附属状态，避免页头只剩状态词 */
.head-status {
  margin-left: 10px;
  padding: 2px 9px;
  border-radius: 999px;
  font-family: var(--font-body);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0;
  vertical-align: 2px;
  border: var(--border-glass);
}
/* T04509：状态徽章的字面色前景压在语义 tint 面上，tint 合成亮度随主题翻向 →
   改走面配对 token（一个面一对），取值逐主题实算达标。 */
.head-status.is-running {
  color: var(--on-badge-cyan-fg);
  background: var(--on-badge-cyan-bg);
}
.head-status.is-success {
  color: var(--on-badge-green-fg);
  background: var(--on-badge-green-bg);
}
.head-status.is-danger {
  color: var(--on-badge-red-fg);
  background: var(--on-badge-red-bg);
}
.head-status.is-warning {
  color: var(--on-badge-amber-fg);
  background: var(--on-badge-amber-bg);
}
.head-status.is-idle {
  color: var(--text-muted, #9aa4b2);
  background: rgba(255, 255, 255, 0.05);
}

.head-tip {
  margin: 0;
  color: var(--text-soft);
  font-size: 12px;
}

.head-error-actions {
  margin-top: 6px;
}

/* T00356：页面右上角常驻展示当前使用模型（读写服务端共享 AI 配置期间不可用，失败显示“未知”）。 */
.head-model {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  align-self: flex-start;
  background: var(--accent-cyan-a08, rgba(0, 245, 255, 0.08));
  border: 1px solid var(--accent-readable);
  border-radius: var(--radius-pill);
  padding: 4px 14px;
  white-space: nowrap;
  max-width: min(280px, 28vw);
  min-width: 0;
}

.head-model-label {
  font-size: 12px;
  color: var(--text-soft);
  font-family: var(--font-mono);
}

.head-model code {
  font-size: 12px;
  font-family: var(--font-mono);
  color: var(--accent-readable, var(--neon-cyan));
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.run-info:focus-visible {
  outline: 2px solid var(--accent-readable, var(--neon-cyan));
  outline-offset: 2px;
  border-radius: 6px;
}

/* T05723：顶部操作区（常驻「返回历史编译任务」入口），与模型徽章对齐 */
.head-actions {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  flex-shrink: 0;
}

.timeline {
  padding-left: 4px;
  margin-top: 12px;
  position: relative;
  z-index: 1;
}

.tl-row {
  padding-bottom: 6px;
}

.tl-head {
  display: flex;
  align-items: center;
  gap: 14px;
}

.tl-step {
  font-weight: 700;
  color: var(--text-bright);
  font-family: var(--font-body);
  font-size: 14px;
}

.tl-status {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  padding: 3px 12px;
  border-radius: var(--radius-pill);
  font-family: var(--font-mono);
  letter-spacing: 1px;
  text-transform: uppercase;
}

.tl-status.done {
  background: var(--accent-cyan-a15, rgba(0, 245, 255, 0.15));
  color: var(--accent-readable, var(--neon-cyan));
  border: 1px solid var(--accent-readable);
}

.tl-status.error {
  background: var(--accent-pink-a15, rgba(255, 0, 110, 0.15));
  color: var(--pink-readable, var(--neon-magenta));
  border: 1px solid var(--pink-readable);
}

.tl-status.running {
  background: var(--accent-pink-a15, rgba(255, 62, 201, 0.15));
  color: var(--pink-readable, var(--neon-pink));
  border: 1px solid var(--pink-readable);
}

/* T03613：已中断——灰色中性，避免与「运行中」的转圈或「失败」的红混淆 */
.tl-status.interrupted {
  background: rgba(148, 163, 184, 0.15);
  color: var(--text-muted, #94a3b8);
  border: 1px solid rgba(148, 163, 184, 0.4);
}

.tl-message {
  margin-top: 6px;
  color: var(--text-soft);
  font-size: 13px;
}

.tl-page {
  margin-top: 8px;
  font-size: 13px;
  color: var(--text-base);
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.page-icon {
  color: var(--accent-readable, var(--neon-cyan));
}

.tl-page code {
  padding: 3px 10px;
  background: var(--accent-purple-a15, rgba(176, 38, 255, 0.15));
  border: 1px solid var(--purple-readable);
  border-radius: 6px;
  font-size: 12px;
  font-family: var(--font-mono);
  color: var(--purple-readable, var(--neon-purple));
}

/* §优化方案1：单文件模式容器，包裹进度条 + 时间线 */
.single-view {
  margin-top: 12px;
  position: relative;
  z-index: 1;
}

.done-section {
  margin-top: 28px;
}

.result-card {
  padding: 20px 24px;
  background: var(--accent-cyan-a05, rgba(0, 245, 255, 0.05));
  border: 1px solid var(--accent-readable);
  border-radius: var(--radius-card);
  position: relative;
  overflow: hidden;
}

.result-card::before {
  content: '';
  position: absolute;
  top: 0; left: 0; right: 0;
  height: 2px;
  background: var(--grad-cool);
}

.result-title {
  font-family: var(--font-display);
  font-weight: 700;
  margin-bottom: 12px;
  color: var(--accent-readable, var(--neon-cyan));
  letter-spacing: 1px;
  font-size: 14px;
}

.result-list {
  list-style: none;
  padding: 0;
  margin: 0 0 12px;
}

.result-list li {
  padding: 6px 0;
  font-size: 13px;
}

.result-list code {
  padding: 4px 12px;
  background: var(--accent-purple-a15, rgba(176, 38, 255, 0.15));
  border: 1px solid var(--purple-readable);
  border-radius: 6px;
  font-size: 12px;
  font-family: var(--font-mono);
  color: var(--purple-readable, var(--neon-purple));
}

.result-meta {
  font-size: 13px;
  color: var(--text-soft);
}

.result-meta strong {
  color: var(--pink-readable, var(--neon-magenta));
}

.restart-bar {
  margin-top: 24px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
}

/* 编译失败时展示当前模型 */
.current-model-bar {
  font-size: 13px;
  color: var(--text-soft);
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.current-model-bar code {
  font-family: var(--font-mono);
  color: var(--accent-readable, var(--neon-cyan));
  background: var(--accent-cyan-a08, rgba(0, 245, 255, 0.08));
  padding: 2px 8px;
  border-radius: 4px;
}

/* LLM Provider 快捷切换：编译失败时无需跳转 Config 页面 */
.quick-switch-provider {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
}

/* T00329：下拉条宽度与页面对齐 */
.quick-switch-select {
  width: 220px;
}

.quick-switch-label {
  font-size: 13px;
  color: var(--text-soft);
}

/* 缓存命中提示 */
.cache-hit-banner {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 20px;
  padding: 14px 22px;
  background: var(--accent-cyan-a08, rgba(0, 245, 255, 0.08));
  border: 1px solid var(--accent-readable);
  border-radius: var(--radius-card);
  font-size: 14px;
  color: var(--accent-readable, var(--neon-cyan));
}

.cache-icon {
  font-size: 22px;
  text-shadow: var(--glow-cyan);
}

/* 历史任务列表 */
.runs-section {
  margin-top: 32px;
  padding-top: 24px;
  border-top: 1px solid var(--purple-readable);
  position: relative;
  z-index: 1;
}

.runs-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 16px;
}

.runs-title {
  margin: 0;
  font-family: var(--font-display);
  font-size: 14px;
  font-weight: 700;
  color: var(--text-bright);
  letter-spacing: 1px;
}

.title-bracket {
  color: var(--pink-readable, var(--neon-magenta));
  font-weight: 400;
}

.runs-foot {
  margin: 12px 4px 0;
  text-align: right;
  color: var(--text-dim);
  font-size: 11px;
  font-family: var(--font-mono);
}

.runs-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.run-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px 18px;
  background: var(--accent-purple-a05, rgba(176, 38, 255, 0.05));
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-card);
  cursor: default;
  transition: all 0.3s ease;
}

.run-item:hover {
  background: var(--accent-purple-a12, rgba(176, 38, 255, 0.12));
  border-color: var(--purple-readable, var(--neon-purple));
}

.run-info {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 13px;
  cursor: pointer;
  flex: 1;
}

.run-id {
  font-family: var(--font-mono);
  font-weight: 700;
  color: var(--accent-readable, var(--neon-cyan));
}

.run-meta {
  color: var(--text-soft);
  font-size: 12px;
  font-family: var(--font-mono);
}

.run-actions {
  display: flex;
  align-items: center;
  gap: 12px;
}

.run-time {
  font-size: 11px;
  color: var(--text-dim);
  font-family: var(--font-mono);
}

/* 日志 */
.log-list {
  max-height: 500px;
  overflow-y: auto;
  font-family: var(--font-mono);
  font-size: 12px;
}

.log-line {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 6px 0;
  border-bottom: 1px solid var(--purple-readable);
}

.log-line.error {
  color: var(--pink-readable, var(--neon-magenta));
}

.log-line.done {
  color: var(--accent-readable, var(--neon-cyan));
}

.log-ts {
  /* T04530：弹窗内日志时间戳落在「遮罩压卡片」两张落点上，--text-dim 不足 AA，改 soft */
  color: var(--text-soft);
  flex-shrink: 0;
}

.log-step {
  color: var(--purple-readable, var(--neon-purple));
  flex-shrink: 0;
  font-weight: 600;
}

.log-tool {
  padding: 1px 8px;
  background: var(--accent-purple-a15, rgba(176, 38, 255, 0.15));
  border-radius: 4px;
  flex-shrink: 0;
  color: var(--purple-readable, var(--neon-purple));
}

.log-token {
  color: var(--text-soft);
  flex-shrink: 0;
}

.log-msg {
  flex: 1;
  color: var(--text-base);
}

.log-err {
  color: var(--pink-readable, var(--neon-magenta));
  flex-shrink: 0;
}

.done-message {
  font-size: 13px;
  color: var(--text-base);
  margin-bottom: 10px;
  padding: 10px 14px;
  background: rgba(255, 255, 255, 0.04);
  border-radius: 8px;
}

/* ===== 批量编译模式样式 ===== */
.batch-view {
  margin-top: 16px;
  position: relative;
  z-index: 1;
}

.batch-rejected {
  margin-bottom: 16px;
  padding: 12px 16px;
  background: var(--accent-pink-a06, rgba(255, 0, 110, 0.06));
  border: 1px solid var(--pink-readable);
  border-radius: var(--radius-card);
}

.rejected-title {
  font-size: 13px;
  color: var(--pink-readable, var(--neon-magenta));
  margin-bottom: 8px;
  font-weight: 600;
}

.rejected-list {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.rejected-item {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
}

.rejected-item code {
  padding: 2px 8px;
  background: var(--accent-purple-a12, rgba(176, 38, 255, 0.12));
  border-radius: 4px;
  font-size: 11px;
  font-family: var(--font-mono);
  color: var(--purple-readable, var(--neon-purple));
}

.rejected-reason {
  color: var(--text-dim);
  font-size: 11px;
}

.batch-groups {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.batch-group {
  padding: 14px 18px;
  background: var(--accent-purple-a04, rgba(176, 38, 255, 0.04));
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-card);
  transition: border-color 0.3s ease;
}

.batch-group.running {
  border-color: var(--pink-readable, var(--neon-pink));
}

.batch-group.done {
  border-color: var(--accent-readable);
}

.batch-group.error {
  border-color: var(--pink-readable);
  background: var(--accent-pink-a05, rgba(255, 0, 110, 0.05));
}

.batch-group-head {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 8px;
}

.batch-group-idx {
  font-family: var(--font-mono);
  font-weight: 700;
  color: var(--accent-readable, var(--neon-cyan));
  font-size: 12px;
}

.batch-group-name {
  flex: 1;
  font-size: 13px;
  color: var(--text-bright);
  font-family: var(--font-mono);
  word-break: break-all;
}

.batch-group-status {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  padding: 2px 10px;
  border-radius: var(--radius-pill);
  font-family: var(--font-mono);
  text-transform: uppercase;
}

.batch-group-status.running {
  background: var(--accent-pink-a15, rgba(255, 62, 201, 0.15));
  color: var(--pink-readable, var(--neon-pink));
}

.batch-group-status.done {
  background: var(--accent-cyan-a15, rgba(0, 245, 255, 0.15));
  color: var(--accent-readable, var(--neon-cyan));
}

.batch-group-status.error {
  background: var(--accent-pink-a15, rgba(255, 0, 110, 0.15));
  color: var(--pink-readable, var(--neon-magenta));
}

/* T03591：分组重试入口与尝试次数标记 */
.batch-group-retry {
  padding: 0 4px;
  font-size: 12px;
}

.batch-group-attempts {
  font-size: 11px;
  color: var(--text-dim, rgba(255, 255, 255, 0.55));
  font-family: var(--font-mono);
  white-space: nowrap;
}

.batch-group-timeline {
  margin-top: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  border-left: 2px solid var(--purple-readable);
  padding-left: 10px;
}

.batch-tl-item {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 12px;
  color: var(--text-soft);
}

.batch-tl-step {
  flex-shrink: 0;
  font-family: var(--font-mono);
  color: var(--purple-readable, var(--neon-purple));
  font-weight: 600;
}

.batch-tl-msg {
  flex: 1;
}

.batch-tl-page {
  padding: 1px 6px;
  background: var(--accent-cyan-a10, rgba(0, 245, 255, 0.1));
  border-radius: 3px;
  font-size: 11px;
  font-family: var(--font-mono);
  color: var(--accent-readable, var(--neon-cyan));
}

.batch-group-error {
  margin-top: 8px;
  padding: 8px 12px;
  background: var(--accent-pink-a08, rgba(255, 0, 110, 0.08));
  border-radius: 6px;
  color: var(--pink-readable, var(--neon-magenta));
  font-size: 12px;
}

.batch-group-pages {
  margin-top: 8px;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.pages-label {
  font-size: 12px;
  color: var(--text-dim);
  font-family: var(--font-mono);
}

.batch-page-code {
  padding: 2px 8px;
  background: var(--accent-cyan-a08, rgba(0, 245, 255, 0.08));
  border: 1px solid var(--accent-readable);
  border-radius: 4px;
  font-size: 11px;
  font-family: var(--font-mono);
  color: var(--accent-readable, var(--neon-cyan));
}

/* ===== T05723：返回顶部悬浮按钮（FAB） ===== */
/* 固定右下角，长列表/复杂内容场景一键回顶；主题圆角/边框/光晕与图标按钮一致 */
.back-to-top {
  position: fixed;
  right: 24px;
  bottom: 24px;
  z-index: 1000;
  width: 44px;
  height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border-radius: 50%;
  border: 1px solid var(--accent-readable, var(--neon-cyan, #00f5ff));
  background: var(--bg-glass, rgba(20, 22, 40, 0.72));
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  cursor: pointer;
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  box-shadow: var(--glow-cyan, 0 0 16px rgba(0, 245, 255, 0.4));
  transition: transform 0.2s ease, box-shadow 0.2s ease, border-color 0.2s ease;
}

.back-to-top:hover {
  transform: translateY(-2px) scale(1.04);
  box-shadow: 0 0 22px var(--accent-cyan-a40, rgba(0, 245, 255, 0.5));
  border-color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

.back-to-top:active {
  transform: translateY(0) scale(0.94);
}

/* T05723：返回顶部按钮的淡入/淡出 + 上滑过渡（<transition name="fade-up"> 作用于该按钮本身） */
.fade-up-enter-active,
.fade-up-leave-active {
  transition: opacity 0.25s ease, transform 0.25s ease;
}
.fade-up-enter-from,
.fade-up-leave-to {
  opacity: 0;
  transform: translateY(8px);
}
</style>
