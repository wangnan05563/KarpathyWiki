<script setup lang="ts">
// 体检中心（T02466 / PRD M6 6.1 R-F1 + R-F2）
// ------------------------------------------------------------------
// 本轮改造解决两件事：
//   R-F1 列表治理：597 项逐行渲染、无搜索、无折叠、无多选，且把「不能自动修复」的
//     过期页与可修复项混在同一个报警数里。现改为统一行模型（utils/healthList）+
//     每类 Top-N 折叠/分页 + 关键字搜索 + 按目录聚合 + 跨类多选汇总。
//   R-F2 批量修复作业化：原先 POST 一条 SSE 跑完整批，刷新即失联、无法暂停取消、
//     确认框只有「可能耗时较长」。现改为后端 jobId 作业 + 快照恢复 + 事件订阅 +
//     暂停/继续/取消 + 启动前量化估算（问题数 / LLM 调用次数 / 预计耗时，标注估算依据）。
// 列表建模与选择计算全部走纯函数，行渲染收敛到 HealthIssueList，本文件只做编排。
import { API_BASE, apiFetch } from '../utils/apiBase';
import { gotoView } from '../utils/nav';
import { ref, reactive, computed, onMounted } from 'vue';
import { storeToRefs } from 'pinia';
import { ElMessage } from 'element-plus';
import {
  Warning,
  CircleCheck,
  Search,
  MagicStick,
  RefreshRight,
  Lightning,
  Check,
  VideoPause,
  VideoPlay,
  CircleClose,
} from '@element-plus/icons-vue';
import IconActionButton from '../components/IconActionButton.vue';
import AppModal from '../components/AppModal.vue';
import HealthIssueList from '../components/HealthIssueList.vue';
import type {
  HealthReport,
  FixRequest,
  FixProgressEvent,
  BatchFixJobSnapshot,
  BatchFixEstimate,
  BatchFixProgressEvent,
  BatchDoneEvent,
} from '../types';
import { apiErrorMessage } from '../utils/apiError';
import { useHealthStore } from '../stores/health';
import {
  buildIssueRows,
  filterRows,
  rowsOfKind,
  groupRowsByDir,
  takeVisible,
  splitByActionable,
  fixableKeys,
  sectionSelection,
  buildFixPayloadFromSelection,
  selectionBreakdown,
  formatDuration,
  formatElapsed,
  formatTokens,
  estimateBasisText as buildEstimateBasisText,
  estimateRangeText as buildEstimateRangeText,
  splitRetryableFailures,
  failureCategoryLabel,
} from '../utils/healthList';
import type { IssueKind, IssueRow } from '../utils/healthList';
// T02941：四类问题实名/图标/空态文案的单一来源（帮助文档 health 章同挂接）
import { ISSUE_SECTIONS } from '../utils/healthSections';
import type { IssueSectionMeta } from '../utils/healthSections';

// 默认折叠条数与「加载更多」步长：首屏每类只渲染 20 条，展开后每次再补 200 条，
// 避免 597 行一次性进 DOM（原实现卡顿的根因）。
const TOP_N = 20;
const PAGE_STEP = 200;
const SHOW_ALL = Number.MAX_SAFE_INTEGER;
// 订阅时跳过历史回放：恢复口径是快照（GET /fix/batch/:jobId），事件流只做增量刷新。
// 回放已计入快照的事件会让 doneCount 重复累加。
const REPLAY_NONE = Number.MAX_SAFE_INTEGER;

// 订阅句柄放在模块级：切换菜单会卸载本组件，但作业仍在后台跑。
// 重进页面若再订阅一次，同一批事件会被计数两遍，故用模块级句柄去重。
let jobSubscription: { jobId: string; controller: AbortController } | null = null;

const healthStore = useHealthStore();
const {
  fixingKey,
  fixLogs,
  job,
  batchDoneKeys,
  batchFailed,
  batchIneffective,
  batchFixing,
  batchTotal,
  batchCurrent,
  batchSuccessCount,
  batchFailCount,
  batchIneffectiveCount,
  batchElapsedMs,
  batchEtaMs,
  batchRemaining,
  batchProgress,
  anyFixing,
} = storeToRefs(healthStore);

// report 与列表交互态为组件本地状态：体检报告每次进入页面需刷新
const report = ref<HealthReport | null>(null);
const loading = ref(false);
const keyword = ref('');
const groupByDir = ref(false);
const selected = ref<Set<string>>(new Set());
// 每类问题各自的可见上限（折叠 / 加载更多 / 全部）
const limits = reactive<Record<IssueKind, number>>({
  orphan: TOP_N,
  broken: TOP_N,
  stale: TOP_N,
  knowledge_stale: TOP_N,
});

// ===== 列表建模 =====

const allRows = computed<IssueRow[]>(() => (report.value ? buildIssueRows(report.value) : []));
const searchRows = computed(() => filterRows(allRows.value, keyword.value));
const isFiltering = computed(() => keyword.value.trim().length > 0);
const split = computed(() => splitByActionable(allRows.value));
const filteredSplit = computed(() => splitByActionable(searchRows.value));
const totalIssues = computed(() => split.value.total);
const fixableTotal = computed(() => split.value.autoFixable);
const filteredFixableKeys = computed(() => fixableKeys(searchRows.value));
const filteredFixableCount = computed(() => filteredFixableKeys.value.length);
const healthStatus = computed<'healthy' | 'warning'>(() =>
  totalIssues.value === 0 ? 'healthy' : 'warning',
);
// 搜索无命中时不能沿用「需处理」警报，也不该误报「系统良好」——单独给中性空态。
const summaryStatus = computed<'healthy' | 'warning' | 'empty'>(() => {
  if (isFiltering.value) return filteredSplit.value.total === 0 ? 'empty' : 'warning';
  return healthStatus.value;
});
const summarySplit = computed(() => (isFiltering.value ? filteredSplit.value : split.value));
const selectAllLabel = computed(() =>
  isFiltering.value ? `全选筛选结果（${filteredFixableCount.value}）` : `全选可修复（${filteredFixableCount.value}）`,
);

// T04554：坏 frontmatter 页的可见计数与清单。这类页不参与孤立/断链/过期判定
// （元信息已退化为空），因此单列一条，不混进「N 个问题」。
const frontmatterErrors = computed(() => report.value?.frontmatterErrors ?? []);
const showFrontmatterErrors = ref(false);

// 复用 Graph/RefsList 的一次性跳转通道：Browse.onMounted 消费 jumpPath 并自动打开详情。
function openFrontmatterError(path: string): void {
  try {
    sessionStorage.setItem('karpathy:jumpPath', path);
  } catch {
    // 隐私模式写入失败：仍尝试切视图，至少不静默无响应
  }
  gotoView('browse');
}

// 行在批量作业里的状态：失败/未消解覆盖成功（同一 key 重试后以最新结局为准）
const jobStates = computed<Record<string, 'done' | 'failed' | 'ineffective'>>(() => {
  const out: Record<string, 'done' | 'failed' | 'ineffective'> = {};
  for (const key of batchDoneKeys.value) out[key] = 'done';
  for (const f of batchIneffective.value) out[f.issueKey] = 'ineffective';
  for (const f of batchFailed.value) out[f.issueKey] = 'failed';
  return out;
});

interface DirGroup {
  dir: string;
  visible: IssueRow[];
  hiddenCount: number;
}

interface SectionView {
  meta: IssueSectionMeta;
  count: number;
  fixableCount: number;
  selectedFixable: number;
  groups: DirGroup[] | null;
  visible: IssueRow[];
  hiddenCount: number;
  allSelected: boolean;
  partialSelected: boolean;
}

// 目录聚合下按「每个目录 Top-N」折叠：597 项聚成目录视图后渲染量仍可控
function buildGroups(rows: IssueRow[], limit: number): { groups: DirGroup[]; visible: IssueRow[]; hidden: number } {
  const groups = groupRowsByDir(rows).map((g) => {
    const slice = takeVisible(g.rows, limit, false);
    return { dir: g.dir, visible: slice.visible, hiddenCount: slice.hiddenCount };
  });
  const visible = groups.reduce<IssueRow[]>((acc, g) => acc.concat(g.visible), []);
  const hidden = groups.reduce((acc, g) => acc + g.hiddenCount, 0);
  return { groups, visible, hidden };
}

const sectionViews = computed<SectionView[]>(() =>
  ISSUE_SECTIONS.map((meta) => {
    const rows = rowsOfKind(searchRows.value, meta.kind);
    const limit = limits[meta.kind];
    const selection = sectionSelection(rows, selected.value);
    const fixableCount = selection.fixableCount;
    let visible: IssueRow[] = [];
    let hiddenCount = 0;
    let groups: DirGroup[] | null = null;
    if (groupByDir.value) {
      const built = buildGroups(rows, limit);
      groups = built.groups;
      visible = built.visible;
      hiddenCount = built.hidden;
    } else {
      const slice = takeVisible(rows, limit, false);
      visible = slice.visible;
      hiddenCount = slice.hiddenCount;
    }
    return {
      meta,
      count: rows.length,
      fixableCount,
      selectedFixable: selection.selectedFixable,
      groups,
      visible,
      hiddenCount,
      allSelected: selection.allSelected,
      partialSelected: selection.partialSelected,
    };
  }),
);

// ===== 选择与折叠 =====

function toggleRow(key: string): void {
  const next = new Set(selected.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  selected.value = next;
}

function toggleKind(kind: IssueKind, checked: boolean): void {
  const next = new Set(selected.value);
  for (const row of rowsOfKind(searchRows.value, kind)) {
    if (!row.fixable) continue;
    if (checked) next.add(row.key);
    else next.delete(row.key);
  }
  selected.value = next;
}

function selectAllFixable(): void {
  selected.value = new Set(filteredFixableKeys.value);
}

function clearSelection(): void {
  selected.value = new Set();
}

// 分类快捷导航：4 类问题在 1440×900 下首屏只露出第一类，报告可长达 4000px；
// 顶部计数条点击后直达对应 section，避免用户靠滚动寻找。
function scrollToKind(kind: IssueKind): void {
  const el = document.querySelector<HTMLElement>(`[data-section-kind="${kind}"]`);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

const selectionSummary = computed(() => selectionBreakdown(allRows.value, selected.value));

function expandKind(kind: IssueKind): void {
  limits[kind] = SHOW_ALL;
}

function loadMore(kind: IssueKind): void {
  limits[kind] += PAGE_STEP;
}

function collapseKind(kind: IssueKind): void {
  limits[kind] = TOP_N;
}

function isExpanded(kind: IssueKind): boolean {
  return limits[kind] === SHOW_ALL;
}

// ===== 启动前量化估算 + 确认 =====

const estimateVisible = ref(false);
const estimateLoading = ref(false);
const estimate = ref<BatchFixEstimate | null>(null);
const pendingPayload = ref<{ items: FixRequest[]; issueKeys: string[] } | null>(null);
const starting = ref(false);

// T02924：三态口径——default 无样本（实测标定兜底）/ measured-low 1~4 样本（仅供参考）/ measured ≥5。
// 文案与区间计算放在 utils/healthList，便于单测直接锁「样本不足」不被渲染成确定值。
const estimateBasisText = computed(() => (estimate.value ? buildEstimateBasisText(estimate.value) : ''));

const estimateLowConfidence = computed(() => {
  const e = estimate.value;
  return !!e && e.basis !== 'measured';
});

const estimateRangeText = computed(() =>
  estimate.value ? buildEstimateRangeText(estimate.value.estimatedMinMs, estimate.value.estimatedMaxMs) : '',
);

async function openEstimate(sel: Set<string>): Promise<void> {
  if (anyFixing.value) return;
  const payload = buildFixPayloadFromSelection(allRows.value, sel);
  if (payload.items.length === 0) {
    ElMessage.info('当前范围没有可自动修复的问题');
    return;
  }
  pendingPayload.value = payload;
  estimate.value = null;
  estimateVisible.value = true;
  estimateLoading.value = true;
  try {
    const res = await apiFetch(`${API_BASE}/health-check/fix/batch/estimate?count=${payload.items.length}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    estimate.value = (await res.json()) as BatchFixEstimate;
  } catch (err) {
    ElMessage.error(apiErrorMessage('估算失败', err));
    estimateVisible.value = false;
  } finally {
    estimateLoading.value = false;
  }
}

function batchAll(): void {
  selectAllFixable();
  void openEstimate(selected.value);
}

async function confirmStartBatch(): Promise<void> {
  const payload = pendingPayload.value;
  if (!payload || starting.value) return;
  starting.value = true;
  try {
    const res = await apiFetch(`${API_BASE}/health-check/fix/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const accepted = (await res.json()) as { jobId: string; total: number };
    estimateVisible.value = false;
    clearSelection();
    ElMessage.success(`批量修复作业已启动（共 ${accepted.total} 项），可以离开本页`);
    await refreshSnapshot(accepted.jobId);
    void subscribeJob(accepted.jobId);
  } catch (err) {
    ElMessage.error(apiErrorMessage('批量修复启动失败', err));
  } finally {
    starting.value = false;
    pendingPayload.value = null;
  }
}

// ===== 作业快照 + 事件订阅 =====

async function readSnapshot(url: string): Promise<BatchFixJobSnapshot | null> {
  const res = await apiFetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as BatchFixJobSnapshot | null;
}

async function refreshSnapshot(jobId: string): Promise<void> {
  try {
    healthStore.applySnapshot(await readSnapshot(`${API_BASE}/health-check/fix/batch/${jobId}`));
  } catch (err) {
    ElMessage.error(apiErrorMessage('作业状态读取失败', err));
  }
}

// 页面刷新/重进后恢复进度：快照是唯一恢复口径，事件流只做增量刷新
async function restoreJob(): Promise<void> {
  try {
    const snapshot = await readSnapshot(`${API_BASE}/health-check/fix/batch/current`);
    if (!snapshot) return;
    healthStore.applySnapshot(snapshot);
    if (snapshot.status === 'running') void subscribeJob(snapshot.jobId);
  } catch {
    // 恢复失败不影响体检本身
  }
}

async function subscribeJob(jobId: string): Promise<void> {
  if (jobSubscription?.jobId === jobId) return;
  jobSubscription?.controller.abort();
  const controller = new AbortController();
  jobSubscription = { jobId, controller };
  try {
    const res = await apiFetch(
      `${API_BASE}/health-check/fix/batch/${jobId}/events?fromSeq=${REPLAY_NONE}`,
      { signal: controller.signal },
    );
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    await streamJobEvents(res.body);
  } catch (err) {
    if (!controller.signal.aborted) ElMessage.error(apiErrorMessage('作业事件订阅失败', err));
  } finally {
    const replaced = jobSubscription?.jobId !== jobId;
    if (!replaced && !controller.signal.aborted) {
      jobSubscription = null;
      // 流结束（作业终态或服务端关闭）→ 用快照校准，消除事件窗口的计数漂移
      await refreshSnapshot(jobId);
    }
  }
}

// 从 SSE 事件块解析 event/data 字段，返回 null 表示无效事件
function parseSSEEvent(evt: string): { eventType: string; data: string } | null {
  let eventType = '';
  let data = '';
  for (const line of evt.split('\n')) {
    if (line.startsWith('event: ')) eventType = line.slice(7);
    if (line.startsWith('data: ')) data = line.slice(6);
  }
  if (!eventType || !data) return null;
  return { eventType, data };
}

async function streamJobEvents(body: ReadableStream<Uint8Array>): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split('\n\n');
    buffer = events.pop() || '';
    for (const evt of events) {
      const parsed = parseSSEEvent(evt);
      if (!parsed) continue;
      let data: unknown = null;
      try {
        data = JSON.parse(parsed.data);
      } catch {
        continue;
      }
      healthStore.handleBatchEvent(
        parsed.eventType,
        data as BatchFixProgressEvent | BatchDoneEvent | Record<string, unknown>,
      );
      if (parsed.eventType === 'batch_done' || parsed.eventType === 'batch_stopped') {
        ElMessage.success((data as { message?: string })?.message || '批量修复已停止');
        // T04563：批量结束后刷新体检报告，否则 retryFailed 会按陈旧的 allRows 裁剪
        // payload，可能提交空集或错集（已修掉/已变化的项）。不 await：不阻塞事件流收尾。
        void runCheck();
      }
    }
  }
}

async function controlJob(action: 'pause' | 'resume' | 'cancel'): Promise<void> {
  const current = job.value;
  if (!current) return;
  const jobId = current.jobId;
  try {
    const res = await apiFetch(`${API_BASE}/health-check/fix/batch/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    healthStore.applySnapshot((await res.json()) as BatchFixJobSnapshot);
    if (action === 'pause') ElMessage.info('已请求暂停：当前问题完成后停下');
    if (action === 'cancel') ElMessage.warning('已请求取消：当前问题完成后停止，已完成项保留');
    if (action === 'resume') void subscribeJob(jobId);
  } catch (err) {
    ElMessage.error(apiErrorMessage('作业控制失败', err));
  }
}

function dismissJob(): void {
  healthStore.clearJob();
  healthStore.clearLogs();
}

function retryFailed(): void {
  // T04563：只重提可恢复项；retryable===false 的项（认证/413/预算）重跑只会再次失败
  void openEstimate(retrySplit.value.retryableKeys);
}

// 失败分流：可重试（未消解 + 瞬时错误）与需人工处理（永久失败）分开展示/重提
const retrySplit = computed(() => splitRetryableFailures(batchFailed.value, batchIneffective.value));

const jobStatusText = computed(() => {
  const current = job.value;
  if (!current) return '';
  if (current.status === 'running') return current.pauseRequested ? '停止请求已受理' : '修复中';
  if (current.status === 'paused') return '已暂停';
  if (current.status === 'canceled') return '已取消';
  return '已完成';
});

// ===== 体检与单个修复 =====

// 执行体检。选择集按最新报告裁剪：上一轮已修掉的问题不再出现在本次报告里，
// 若不清理，「批量修复选中」会把已不存在的问题再次提交给 LLM。
async function runCheck(): Promise<void> {
  loading.value = true;
  report.value = null;
  try {
    const res = await apiFetch(`${API_BASE}/health-check`, { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    report.value = (await res.json()) as HealthReport;
    const liveKeys = new Set(allRows.value.map((r) => r.key));
    selected.value = new Set([...selected.value].filter((k) => liveKeys.has(k)));
  } catch (err) {
    ElMessage.error(apiErrorMessage('体检失败', err));
  } finally {
    loading.value = false;
  }
}

// FR-18 AC-18-4：一键复核全部知识时效过期页面（确定性 frontmatter 写，不走 LLM/SSE）
const reviewing = ref(false);
async function reviewKnowledgeStale(): Promise<void> {
  const items = report.value?.knowledgeStale ?? [];
  if (items.length === 0 || reviewing.value) return;
  reviewing.value = true;
  try {
    const res = await apiFetch(`${API_BASE}/health-check/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: items }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const result = await res.json();
    ElMessage.success((result as { message?: string })?.message || `已复核 ${items.length} 个页面`);
    await runCheck();
  } catch (err) {
    ElMessage.error(apiErrorMessage('复核失败', err));
  } finally {
    reviewing.value = false;
  }
}

// 单个修复：仍走 SSE（一次 LLM 调用，无需后台作业）
async function fixIssue(row: IssueRow): Promise<void> {
  if (row.fixTarget === undefined) return;
  healthStore.startSingleFix(row.key);
  const payload: FixRequest = {
    issueType: row.kind === 'orphan' ? 'orphan' : 'broken_link',
    target: row.fixTarget,
  };
  try {
    const res = await apiFetch(`${API_BASE}/health-check/fix`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    await streamSingleFix(res.body);
  } catch (err) {
    ElMessage.error(apiErrorMessage('修复请求失败', err));
  } finally {
    healthStore.endSingleFix();
  }
}

async function streamSingleFix(body: ReadableStream<Uint8Array>): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split('\n\n');
    buffer = events.pop() || '';
    for (const evt of events) {
      const parsed = parseSSEEvent(evt);
      if (!parsed) continue;
      await handleFixEvent(parsed.eventType, parsed.data);
    }
  }
}

async function handleFixEvent(eventType: string, data: string): Promise<void> {
  let parsed: FixProgressEvent;
  try {
    parsed = JSON.parse(data) as FixProgressEvent;
  } catch {
    return;
  }
  if (eventType === 'progress' || eventType === 'fixed') {
    healthStore.pushFixLog(parsed);
    return;
  }
  if (eventType === 'done') {
    healthStore.pushFixLog(parsed);
    if (parsed.status === 'done') {
      ElMessage.success('修复完成');
      await runCheck();
    } else {
      ElMessage.error(parsed.message || '修复失败');
    }
    return;
  }
  // T02954：流程跑完但定点复检判定未消解——不再复用「修复完成」文案
  if (eventType === 'ineffective') {
    healthStore.pushFixLog(parsed);
    ElMessage.warning(parsed.message || '流程完成但问题未消解（已处理，需复核）');
    await runCheck();
    return;
  }
  if (eventType === 'error') {
    ElMessage.error(parsed.message || '修复出错');
  }
}

onMounted(() => {
  void runCheck();
  void restoreJob();
});
</script>

<template>
  <div class="health-page">
    <div class="glass-card health-card is-viewport-blur">
      <!-- T02929：视口级模糊层。整卡可高达数万像素，backdrop-filter 的采样面积随内容膨胀，
           滚动每帧都要重算数千万像素；改为卡片内 sticky 的 100vh 层，模糊面积固定为一屏。 -->
      <div class="health-blur-layer" aria-hidden="true"></div>
      <!-- 不对称装饰块：旋转品红渐变 -->
      <div class="card-deco"></div>

      <div class="health-head">
        <div class="head-text">
          <h2 class="head-title grad-text">体检中心</h2>
          <p class="head-tip">检测孤立页面、断链、过期内容与知识时效</p>
        </div>
        <div class="head-actions">
          <el-button
            v-if="report && fixableTotal > 0 && !batchFixing"
            size="small"
            class="neon-btn batch-btn"
            :icon="MagicStick"
            data-tip="批量修复全部 - 对报告中所有可自动修复的问题启动后台作业（先显示量化估算）"
            :disabled="anyFixing"
            @click="batchAll"
          >
            批量修复全部（{{ fixableTotal }}）
          </el-button>
          <IconActionButton
            name="重新体检"
            desc="重新扫描孤立页面、断链与过期内容"
            :icon="RefreshRight"
            size="small"
            class="neon-btn"
            :loading="loading"
            :disabled="anyFixing"
            @click="runCheck"
          />
        </div>
      </div>

      <!-- 体检结果摘要：状态徽章 + 总数拆分「可自动修复 / 需人工判断」（H5） -->
      <div v-if="report" class="summary-bar">
        <div class="summary-item" :class="summaryStatus">
          <el-icon v-if="summaryStatus === 'healthy'"><CircleCheck /></el-icon>
          <el-icon v-else-if="summaryStatus === 'empty'"><Search /></el-icon>
          <el-icon v-else><Warning /></el-icon>
          <span class="summary-text">
            <template v-if="summaryStatus === 'empty'">没有匹配当前搜索的问题</template>
            <template v-else-if="isFiltering">筛选出 {{ filteredSplit.total }} 个问题</template>
            <template v-else-if="healthStatus === 'healthy'">系统状态良好</template>
            <template v-else>发现 {{ totalIssues }} 个问题 · 需要处理</template>
          </span>
        </div>
        <span v-if="totalIssues > 0 && summaryStatus !== 'empty'" class="summary-split">
          可自动修复 {{ summarySplit.autoFixable }} · 需人工判断 {{ summarySplit.manualReview }}
          <template v-if="isFiltering"> · 全库 {{ totalIssues }} 项</template>
        </span>
      </div>

      <!-- 分类快捷导航：点击直达对应问题区；搜索时计数同步收窄，0 项不可点 -->
      <div v-if="report && totalIssues > 0" class="category-nav" data-testid="health-category-nav">
        <button
          v-for="sec in sectionViews"
          :key="`nav-${sec.meta.kind}`"
          type="button"
          class="category-chip"
          :class="[sec.meta.iconClass, { empty: sec.count === 0 }]"
          :disabled="sec.count === 0"
          :data-tip="`跳转到${sec.meta.title}（${sec.count}）`"
          :data-testid="`health-category-${sec.meta.kind}`"
          @click="scrollToKind(sec.meta.kind)"
        >
          <span class="category-chip-icon">{{ sec.meta.icon }}</span>
          <span class="category-chip-label">{{ sec.meta.title }}</span>
          <span class="category-chip-count">{{ sec.count }}</span>
        </button>
      </div>

      <!-- T04554：坏 frontmatter 的可见计数（含 0），清单可点开直达详情页修正坏头。
           不并入上面的「问题」总数：这些页的元信息已退化，孤立/断链/过期判定对它们不成立。 -->
      <div
        v-if="report"
        class="fm-error-bar"
        :class="{ 'has-error': frontmatterErrors.length > 0 }"
        data-testid="frontmatter-error-bar"
      >
        <span class="fm-error-count">本库 {{ frontmatterErrors.length }} 页元信息解析失败</span>
        <span v-if="frontmatterErrors.length > 0" class="fm-error-tip">
          列表元信息为空、待审核标签队列会跳过这些页；正文仍可读，点路径可打开并手工修正
        </span>
        <el-button
          v-if="frontmatterErrors.length > 0"
          size="small"
          text
          class="tool-btn"
          data-testid="frontmatter-error-toggle"
          @click="showFrontmatterErrors = !showFrontmatterErrors"
        >
          {{ showFrontmatterErrors ? '收起清单' : '查看清单' }}
        </el-button>
      </div>
      <ul
        v-if="showFrontmatterErrors && frontmatterErrors.length > 0"
        class="fm-error-list"
        data-testid="frontmatter-error-list"
      >
        <li v-for="item in frontmatterErrors" :key="item.path" class="fm-error-item">
          <button type="button" class="fm-error-path" @click="openFrontmatterError(item.path)">
            {{ item.path }}
          </button>
          <span class="fm-error-reason" :data-tip="item.reason">{{ item.reason }}</span>
        </li>
      </ul>

      <!-- 批量修复作业面板：由后端作业快照驱动，刷新/切页后仍可恢复 -->
      <div v-if="job" class="job-panel" :class="`is-${job.status}`">
        <div class="job-head">
          <span class="job-title">// 批量修复作业</span>
          <span class="job-status" :class="`st-${job.status}`">{{ jobStatusText }}</span>
          <span v-if="job.currentIssueKey" class="job-current">正在处理 {{ job.currentIssueKey }}</span>
          <span v-else class="job-current"></span>
          <el-button
            v-if="job.status !== 'running'"
            size="small"
            text
            class="job-close-btn"
            data-tip="关闭面板 - 仅从界面移除，作业记录仍保留在服务端"
            @click="dismissJob"
          >
            关闭
          </el-button>
        </div>

        <el-progress
          :percentage="batchProgress"
          :stroke-width="10"
          :status="
            job.status === 'completed' ? 'success' : job.status === 'canceled' ? 'exception' : undefined
          "
          :striped="job.status === 'running'"
          :striped-flow="job.status === 'running'"
        />

        <div class="job-stats">
          <span class="job-stat">第 {{ batchCurrent }} / {{ batchTotal }} 个</span>
          <span class="job-stat ok" data-tip="流程成功且定点复检确认问题已消失">已消解 {{ batchSuccessCount }}</span>
          <span v-if="batchIneffectiveCount > 0" class="job-stat warn" data-tip="LLM 流程已跑完，但复检发现问题仍在（未消解，建议重跑或人工处理）">
            未消解 {{ batchIneffectiveCount }}
          </span>
          <span class="job-stat fail">失败 {{ batchFailCount }}</span>
          <span class="job-stat">已用时 {{ formatElapsed(batchElapsedMs) }}</span>
          <span
            v-if="job.avgStepsPerIssue > 0"
            class="job-stat"
            data-tip="每个问题的平均模型往返次数（实测均值；样本不足时为标定默认值）"
          >
            平均 {{ job.avgStepsPerIssue }} 次往返/项
          </span>
          <span v-if="job.status === 'running' && batchEtaMs > 0" class="job-stat">
            预计剩余 {{ formatDuration(batchEtaMs) }}
          </span>
          <span v-if="job.status === 'paused' || job.status === 'canceled'" class="job-stat">
            剩余 {{ batchRemaining }} 项未处理
          </span>
        </div>

        <div class="job-actions">
          <el-button
            v-if="job.status === 'running' && !job.pauseRequested"
            size="small"
            class="neon-btn"
            :icon="VideoPause"
            data-tip="暂停 - 当前问题完成后停下，已完成项保留"
            @click="controlJob('pause')"
          >
            暂停
          </el-button>
          <el-button
            v-if="job.status === 'paused' || job.status === 'canceled'"
            size="small"
            class="neon-btn"
            :icon="VideoPlay"
            data-tip="继续 - 从下一个未处理问题继续，不重跑已完成项"
            :disabled="anyFixing"
            @click="controlJob('resume')"
          >
            继续（剩余 {{ batchRemaining }}）
          </el-button>
          <el-button
            v-if="job.status === 'running'"
            size="small"
            class="neon-btn batch-btn"
            :icon="CircleClose"
            data-tip="取消 - 当前问题完成后终止，已完成项不回滚"
            @click="controlJob('cancel')"
          >
            取消
          </el-button>
          <el-button
            v-if="retrySplit.retryable.length > 0 && job.status !== 'running'"
            size="small"
            class="neon-btn"
            :icon="RefreshRight"
            data-tip="重试可恢复项 - 只把上次未达成且可重试的问题重新提交为新作业"
            :disabled="anyFixing"
            @click="retryFailed"
          >
            重试可恢复项（{{ retrySplit.retryable.length }}）
          </el-button>
          <span
            v-if="retrySplit.manual.length > 0 && job.status !== 'running'"
            class="manual-tag"
            data-tip="认证失败 / 内容过大 / 预算耗尽等永久失败，需先修正配置或内容再单独处理"
          >
            需人工处理（{{ retrySplit.manual.length }}）
          </span>
        </div>

        <div v-if="retrySplit.retryable.length > 0" class="job-failed">
          <div class="failed-title">可重试项（{{ retrySplit.retryable.length }}）</div>
          <div v-for="f in retrySplit.retryable" :key="f.issueKey" class="failed-item">
            <code>{{ f.issueKey }}</code>
            <span class="failed-msg" :data-tip="f.message">{{ f.message }}</span>
            <span v-if="f.category" class="failure-category">{{ failureCategoryLabel(f.category) }}</span>
          </div>
        </div>

        <div v-if="retrySplit.manual.length > 0" class="job-failed">
          <div class="failed-title">需人工处理（{{ retrySplit.manual.length }}）</div>
          <div v-for="f in retrySplit.manual" :key="f.issueKey" class="failed-item">
            <code>{{ f.issueKey }}</code>
            <span class="failed-msg" :data-tip="f.message">{{ f.message }}</span>
            <span class="failure-manual">
              {{ failureCategoryLabel(f.category) || '不可自动重试' }} · 需人工处理
            </span>
          </div>
        </div>
      </div>

      <!-- 加载中：骨架屏模拟体检报告的布局结构 -->
      <div v-if="loading" class="health-loading">
        <p class="loading-text">正在体检…</p>
        <el-skeleton :rows="1" animated class="health-skeleton-summary" />
        <div class="health-skeleton-body">
          <el-skeleton :rows="2" animated class="health-skeleton-section" />
          <el-skeleton :rows="2" animated class="health-skeleton-section" />
          <el-skeleton :rows="2" animated class="health-skeleton-section" />
        </div>
      </div>

      <template v-else-if="report">
        <!-- 列表工具条：搜索 + 目录聚合 + 全选/清空 -->
        <div class="list-toolbar">
          <el-input
            v-model="keyword"
            size="small"
            class="search-input"
            placeholder="搜索路径或断链目标"
            clearable
            aria-label="搜索体检问题"
            data-tip="搜索 - 按路径或断链目标筛选问题列表"
          />
          <el-checkbox v-model="groupByDir" size="small" data-tip="按目录聚合 - 把同一目录的问题归组显示">
            按目录聚合
          </el-checkbox>
          <span v-if="keyword" class="search-hint">
            筛选后 {{ searchRows.length }} / {{ allRows.length }}
          </span>
          <div class="toolbar-spacer"></div>
          <el-button
            v-if="filteredFixableCount > 0"
            size="small"
            text
            class="tool-btn"
            :data-tip="
              isFiltering
                ? `全选筛选结果 - 只选中当前搜索命中的 ${filteredFixableCount} 个可自动修复项`
                : `全选可修复 - 选中当前所有 ${filteredFixableCount} 个可自动修复的问题`
            "
            @click="selectAllFixable"
          >
            {{ selectAllLabel }}
          </el-button>
          <el-button
            v-if="selectionSummary.total > 0"
            size="small"
            text
            class="tool-btn"
            data-tip="清空选择"
            @click="clearSelection"
          >
            清空
          </el-button>
        </div>

        <!-- 跨 section 选中汇总条（H1）：修复前先看得到选中数与类型构成 -->
        <div v-if="selectionSummary.total > 0" class="selection-bar">
          <span class="selection-text">
            已选 {{ selectionSummary.total }} 项（孤立 {{ selectionSummary.orphan }} · 断链
            {{ selectionSummary.broken }}）
          </span>
          <el-button
            size="small"
            class="neon-btn batch-btn"
            :icon="MagicStick"
            data-tip="批量修复选中 - 显示量化估算后确认，作业在后台执行"
            :disabled="anyFixing"
            @click="openEstimate(selected)"
          >
            批量修复选中
          </el-button>
        </div>

        <!-- 体检详情：4 类问题共用同一套 sectionView 渲染 -->
        <div class="health-body">
          <div
            v-for="sec in sectionViews"
            :key="sec.meta.kind"
            class="issue-section hover-glow"
            :data-section-kind="sec.meta.kind"
          >
            <div class="section-head">
              <span class="section-icon" :class="sec.meta.iconClass">{{ sec.meta.icon }}</span>
              <span class="section-title">{{ sec.meta.title }}</span>
              <span class="section-count" :class="{ 'has-issue': sec.count > 0 }">{{ sec.count }}</span>
              <el-checkbox
                v-if="sec.fixableCount > 0"
                class="section-select-all"
                :model-value="sec.allSelected"
                :indeterminate="sec.partialSelected"
                size="small"
                :disabled="anyFixing"
                :data-tip="`全选本类 - 选中当前筛选结果中 ${sec.fixableCount} 个可自动修复项`"
                @change="(v: boolean) => toggleKind(sec.meta.kind, v)"
              >
                全选本类
              </el-checkbox>
              <el-button
                v-if="sec.meta.reviewAction && sec.count > 0"
                size="small"
                class="neon-btn batch-section-btn"
                :icon="Check"
                data-tip="一键复核 - 为 dated 页面追加 reviewed_at，确定性写入，不走 LLM"
                :loading="reviewing"
                :disabled="anyFixing || reviewing"
                @click="reviewKnowledgeStale"
              >
                一键复核
              </el-button>
            </div>
            <div class="section-desc">{{ sec.meta.desc }}</div>

            <div v-if="sec.count > 0" class="section-list">
              <template v-if="sec.groups">
                <div v-for="g in sec.groups" :key="g.dir" class="dir-group">
                  <div class="dir-head">
                    <code>{{ g.dir }}</code>
                    <span class="dir-count">
                      {{ g.visible.length }}
                      <template v-if="g.hiddenCount > 0"> · 还有 {{ g.hiddenCount }}</template>
                    </span>
                  </div>
                  <HealthIssueList
                    :rows="g.visible"
                    :selected="selected"
                    :fixing-key="fixingKey"
                    :any-fixing="anyFixing"
                    :job-states="jobStates"
                    @toggle="toggleRow"
                    @fix="fixIssue"
                  />
                </div>
              </template>
              <HealthIssueList
                v-else
                :rows="sec.visible"
                :selected="selected"
                :fixing-key="fixingKey"
                :any-fixing="anyFixing"
                :job-states="jobStates"
                @toggle="toggleRow"
                @fix="fixIssue"
              />

              <div v-if="sec.hiddenCount > 0" class="list-more">
                <el-button size="small" text class="tool-btn" @click="loadMore(sec.meta.kind)">
                  还有 {{ sec.hiddenCount }} 条未显示，加载更多
                </el-button>
                <el-button size="small" text class="tool-btn" @click="expandKind(sec.meta.kind)">
                  展开全部
                </el-button>
              </div>
              <div v-else-if="isExpanded(sec.meta.kind) && sec.count > TOP_N" class="list-more">
                <el-button size="small" text class="tool-btn" @click="collapseKind(sec.meta.kind)">
                  收起
                </el-button>
              </div>
            </div>
            <div v-else class="no-issue">{{ sec.meta.emptyText }}</div>
          </div>

          <!-- 修复进度日志（单个修复 + 批量作业共用时间线） -->
          <div v-if="fixLogs.length > 0" class="fix-log-section">
            <div class="section-head">
              <el-icon class="section-icon icon-fix"><Lightning /></el-icon>
              <span class="section-title">修复进度</span>
              <el-button
                size="small"
                text
                class="clear-logs-btn"
                data-tip="清空修复进度日志"
                @click="healthStore.clearLogs()"
              >
                清除日志
              </el-button>
            </div>
            <div class="fix-log-list">
              <div v-for="(log, idx) in fixLogs" :key="idx" class="fix-log-item" :class="log.status">
                <span class="log-step">{{ log.step }}</span>
                <span class="log-message">{{ log.message }}</span>
                <span v-if="log.tool" class="log-tool">{{ log.tool }}</span>
              </div>
            </div>
          </div>
        </div>
      </template>
    </div>

    <!-- 启动前量化确认（H2）：问题数 / LLM 调用次数 / 预计耗时，并标明估算依据 -->
    <AppModal v-model="estimateVisible" title="批量修复确认" width="520px">
      <div v-loading="estimateLoading" class="estimate-body">
        <p class="estimate-tip">以下数值为估算（非承诺）。作业在后台串行执行，可随时暂停或取消。</p>
        <div class="estimate-grid">
          <div class="estimate-item">
            <span class="estimate-num">{{ pendingPayload?.items.length ?? '—' }}</span>
            <span class="estimate-label">待修复问题</span>
          </div>
          <div class="estimate-item">
            <span class="estimate-num">{{ estimate?.llmCalls ?? '—' }}</span>
            <span class="estimate-label">模型往返次数</span>
            <span v-if="estimate" class="estimate-sub">≈ {{ estimate.avgStepsPerIssue }} 次/项</span>
          </div>
          <div class="estimate-item">
            <span class="estimate-num">{{ estimate ? `约 ${formatTokens(estimate.tokens)}` : '—' }}</span>
            <span class="estimate-label">预计 tokens</span>
            <span v-if="estimate" class="estimate-sub">≈ {{ formatTokens(estimate.avgTokensPerIssue) }}/项</span>
          </div>
          <div class="estimate-item">
            <span class="estimate-num">{{ estimate ? formatDuration(estimate.estimatedMs) : '—' }}</span>
            <span class="estimate-label">预计耗时</span>
            <span v-if="estimateRangeText" class="estimate-sub">{{ estimateRangeText }}</span>
          </div>
        </div>
        <p v-if="estimate" class="estimate-basis" :class="{ 'is-low-confidence': estimateLowConfidence }">
          {{ estimateBasisText }}。每个问题需读写 vault，作业全程持有编译锁，期间编译任务会排队；暂停与取消在「当前问题完成后」生效。
        </p>
        <p v-if="job && job.status === 'paused'" class="estimate-basis">
          注意：另有已暂停作业剩余 {{ batchRemaining }} 项，启动新作业不会自动续跑它。
        </p>
      </div>
      <template #footer>
        <el-button size="small" @click="estimateVisible = false">取消</el-button>
        <el-button
          size="small"
          type="primary"
          :loading="starting"
          :disabled="!estimate || anyFixing"
          @click="confirmStartBatch"
        >
          开始修复
        </el-button>
      </template>
    </AppModal>
  </div>
</template>

<style scoped>
.health-page {
  display: flex;
  flex-direction: column;
}

.health-card {
  position: relative;
  padding: 24px 28px;
  overflow: hidden;
}

/* T02929：模糊层默认不参与布局；只有卡片打上 is-viewport-blur 时才启用。
   卡片自身去掉背景与 backdrop-filter（改由模糊层承担），并用 overflow: clip 取代 hidden：
   clip 只裁剪不产生滚动容器，sticky 层才能继续以页面 .content 为滚动参照贴住视口顶部。 */
.health-blur-layer {
  display: none;
}

.health-card.is-viewport-blur {
  background: transparent;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
  overflow: clip;
}

.health-card.is-viewport-blur .health-blur-layer {
  display: block;
  position: sticky;
  top: 0;
  height: 100vh;
  /* 负外边距把层拉到卡片 border-box 边缘（抵消 24/28px 内边距），
     再用 -100vh 的底部负边距让层不占布局高度。 */
  margin: -24px -28px calc(24px - 100vh);
  z-index: 0;
  pointer-events: none;
  background: var(--bg-card);
  backdrop-filter: var(--blur);
  -webkit-backdrop-filter: var(--blur);
}

/* 模糊层是卡内定位元素，会按绘制顺序盖住 .glass-card::before 的顶部霓虹线 */
.health-card.is-viewport-blur::before {
  z-index: 2;
}

/* 不对称装饰块：旋转品红渐变 */
.card-deco {
  position: absolute;
  top: -50px;
  right: -30px;
  width: 200px;
  height: 200px;
  background: var(--grad-fire);
  filter: blur(55px);
  opacity: 0.3;
  transform: rotate(20deg);
  border-radius: 50%;
  pointer-events: none;
  z-index: 0;
}

.health-head {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 16px;
  margin-bottom: 20px;
}

.head-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

/* 批量修复按钮：品红渐变突出，区别于普通青蓝 neon-btn */
.batch-btn {
  border-color: var(--pink-readable) !important;
  color: var(--pink-readable, var(--accent-pink, #ff006e)) !important;
}

.batch-btn:hover:not(.is-disabled) {
  border-color: var(--pink-readable, var(--accent-pink, #ff006e)) !important;
  box-shadow: 0 0 16px var(--accent-pink-a40) !important;
}

/* section 内的"一键复核"按钮：靠右，避免与 section-count 拥挤 */
.batch-section-btn {
  margin-left: auto;
}

.head-text {
  flex: 1 1 auto;
  /* 防止 flex 收缩把标题压成一字一行（中文 min-content 即单字宽）导致竖排 */
  min-width: max-content;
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

/* 摘要徽章：健康=青蓝渐变，警告=品红渐变 */
.summary-bar {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 14px;
  margin-bottom: 24px;
}

.summary-item {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 10px 22px;
  border-radius: var(--radius-pill);
  font-family: var(--font-mono);
  font-size: 14px;
  font-weight: 700;
  letter-spacing: 0.05em;
  border: 1px solid;
}

.summary-item.healthy {
  background: linear-gradient(135deg, var(--accent-cyan-a20), var(--accent-cyan-a05));
  border-color: var(--accent-readable);
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  box-shadow: 0 0 20px var(--accent-cyan-a30);
}

.summary-item.warning {
  background: linear-gradient(135deg, var(--accent-pink-a20), var(--accent-pink-a05));
  border-color: var(--pink-readable);
  color: var(--pink-readable, var(--accent-pink, #ff006e));
  box-shadow: 0 0 20px var(--accent-pink-a30);
}

/* 搜索无命中：中性紫，不伪装成「系统良好」，也不沿用红色告警 */
.summary-item.empty {
  background: linear-gradient(135deg, var(--accent-purple-a12), var(--accent-purple-a05));
  border-color: var(--purple-readable);
  color: var(--text-base);
  box-shadow: none;
}

/* H5：可自动修复 / 需人工判断拆分，混合计数不再误导 */
.summary-split {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-soft);
}

/* 分类快捷导航：把 4 类问题的计数前置成可点击入口，长报告不必靠滚动寻找 */
.category-nav {
  position: relative;
  z-index: 1;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin: -8px 0 18px;
}

.category-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-pill);
  background: var(--accent-purple-a08);
  color: var(--text-base);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  transition: border-color 0.2s ease, background-color 0.2s ease, color 0.2s ease;
}

.category-chip:hover:not(:disabled),
.category-chip:focus-visible {
  border-color: var(--accent-readable);
  background: var(--accent-cyan-a10);
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  outline: none;
}

.category-chip:focus-visible {
  box-shadow: var(--glow-cyan);
}

.category-chip.empty {
  opacity: 0.45;
  cursor: not-allowed;
}

.category-chip-icon {
  font-size: 13px;
  line-height: 1;
}

.category-chip-count {
  min-width: 18px;
  padding: 2px 6px;
  border-radius: var(--radius-pill);
  background: var(--accent-pink-a10);
  color: var(--text-bright);
  font-weight: 700;
  text-align: center;
}

/* T04554：坏 frontmatter 可见计数。0 时低调（确认无坏页），>0 时才用告警色。 */
.fm-error-bar {
  position: relative;
  z-index: 1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin: -8px 0 18px;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-soft);
}

.fm-error-bar.has-error {
  padding: 8px 12px;
  border: 1px solid var(--pink-readable, var(--neon-pink));
  border-radius: 10px;
  background: var(--accent-magenta-a08);
  color: var(--text-base);
}

.fm-error-bar.has-error .fm-error-count {
  color: var(--pink-readable, var(--neon-pink));
  font-weight: 700;
}

.fm-error-tip {
  color: var(--text-soft);
}

.fm-error-list {
  position: relative;
  z-index: 1;
  margin: -8px 0 20px;
  padding: 8px 12px;
  list-style: none;
  border: 1px solid var(--border-color);
  border-radius: 10px;
  background: var(--bg-deep);
}

.fm-error-item {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: baseline;
  padding: 4px 0;
  border-bottom: 1px solid var(--border-color);
}

.fm-error-item:last-child {
  border-bottom: none;
}

.fm-error-path {
  padding: 0;
  border: none;
  background: none;
  color: var(--accent-readable, var(--neon-cyan));
  font-family: var(--font-mono);
  font-size: 12px;
  cursor: pointer;
  text-align: left;
  word-break: break-all;
}

.fm-error-path:hover,
.fm-error-path:focus-visible {
  text-decoration: underline;
}

/* T05731：错误信息强制单行 + 省略号，悬浮经 data-tip 看全量；避免长 reason 撑成多行破坏布局 */
.fm-error-reason {
  flex: 1 1 100%;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-soft);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* ===== 列表工具条 / 选中汇总条 ===== */
.list-toolbar {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 14px;
}

.search-input {
  width: 260px;
}

.search-hint {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

.toolbar-spacer {
  flex: 1;
}

.tool-btn {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-soft) !important;
}

.tool-btn:hover {
  color: var(--accent-readable, var(--neon-cyan, #00f5ff)) !important;
}

.selection-bar {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
  padding: 10px 16px;
  background: var(--accent-cyan-a10);
  border: 1px solid var(--accent-readable);
  border-radius: var(--radius-input);
}

.selection-text {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

/* ===== 作业面板 ===== */
.job-panel {
  position: relative;
  z-index: 1;
  margin-bottom: 20px;
  padding: 14px 18px;
  background: var(--bg-scene);
  border: 1px solid var(--pink-readable);
  border-radius: var(--radius-card);
}

.job-panel.is-paused,
.job-panel.is-canceled {
  border-color: var(--purple-readable);
}

.job-panel.is-completed {
  border-color: var(--accent-readable);
}

.job-head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
  font-family: var(--font-mono);
  font-size: 12px;
}

.job-title {
  color: var(--pink-readable, var(--accent-pink, #ff006e));
  letter-spacing: 0.08em;
  flex-shrink: 0;
}

.job-status {
  padding: 2px 10px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--purple-readable);
  color: var(--text-bright);
  flex-shrink: 0;
}

.job-status.st-running {
  border-color: var(--pink-readable);
  color: var(--pink-readable, var(--accent-pink, #ff006e));
}

.job-status.st-completed {
  border-color: var(--accent-readable);
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

.job-current {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-dim);
}

.job-close-btn {
  font-size: 11px;
  color: var(--text-dim) !important;
}

.job-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  margin: 10px 0;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-base);
}

.job-stat.ok {
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

/* 未消解：流程没报错但问题还在，用琥珀色与「失败」区分开 */
.job-stat.warn {
  color: var(--warning-readable);
}

.job-stat.fail {
  color: var(--pink-readable, var(--accent-pink, #ff006e));
}

.job-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.job-failed {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px dashed var(--pink-readable);
}

.failed-item {
  display: flex;
  align-items: baseline;
  gap: 10px;
  font-family: var(--font-mono);
  font-size: 11px;
}

.failed-item code {
  color: var(--pink-readable, var(--accent-pink, #ff006e));
  flex-shrink: 0;
}

/* T05731：失败消息强制单行 + 省略号，悬浮经 data-tip 看全量；min-width:0 让 flex 子项可收缩截断 */
.failed-msg {
  color: var(--text-soft);
  flex: 0 1 auto;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.failed-title {
  font-size: 11px;
  color: var(--text-soft);
  opacity: 0.85;
}

.failure-category {
  flex-shrink: 0;
  padding: 0 6px;
  border-radius: 8px;
  background: var(--accent-pink-a12, rgba(255, 0, 110, 0.12));
  color: var(--text-soft);
  font-size: 10px;
}

.failure-manual {
  flex-shrink: 0;
  color: var(--pink-readable, var(--accent-pink, #ff006e));
  font-size: 10px;
}

.manual-tag {
  align-self: center;
  padding: 2px 8px;
  border: 1px dashed var(--pink-readable);
  border-radius: 10px;
  color: var(--text-soft);
  font-size: 11px;
  cursor: help;
}

/* ===== 加载 / 骨架 ===== */
.health-loading {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  padding: 60px 0;
  color: var(--text-soft);
}

.loading-text {
  margin: 0;
  font-family: var(--font-mono);
  font-size: 13px;
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  letter-spacing: 0.1em;
}

.health-skeleton-summary {
  width: 60%;
  margin: 0 auto 20px;
}

.health-skeleton-body {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.health-skeleton-section {
  padding: 14px 18px;
  border-radius: var(--radius-card);
}

/* ===== 问题区 ===== */
.health-body {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.issue-section {
  padding: 18px 22px;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-card);
  transition: all 0.3s ease;
  /* 分类快捷导航 scrollIntoView 时给标题留出呼吸空间 */
  scroll-margin-top: 18px;
}

.section-head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 6px;
}

.section-icon {
  font-size: 18px;
  flex-shrink: 0;
  font-family: var(--font-mono);
}

.icon-orphan { color: var(--pink-readable, var(--accent-pink, #ff006e)); text-shadow: 0 0 8px var(--neon-magenta); }
.icon-broken { color: var(--purple-readable, var(--accent-purple, #8a5cf5)); text-shadow: 0 0 8px var(--neon-purple); }
.icon-stale { color: var(--accent-readable, var(--neon-cyan, #00f5ff)); text-shadow: 0 0 8px var(--neon-cyan); }
.icon-fix { color: var(--lime-readable, var(--neon-lime, #c1ff3e)); text-shadow: 0 0 8px var(--neon-lime); }
.icon-review { color: var(--pink-readable, var(--accent-pink, #ff006e)); text-shadow: 0 0 8px var(--neon-magenta); }

.section-title {
  font-family: var(--font-display);
  font-size: 15px;
  font-weight: 700;
  color: var(--text-bright);
  letter-spacing: 0.03em;
  flex: 1;
}

.section-select-all {
  height: auto;
  margin-left: auto;
}

.section-count {
  padding: 2px 14px;
  border-radius: var(--radius-pill);
  font-family: var(--font-mono);
  font-size: 13px;
  font-weight: 700;
  background: var(--accent-cyan-a15);
  border: 1px solid var(--accent-readable);
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

.section-count.has-issue {
  background: var(--accent-pink-a15);
  border-color: var(--pink-readable);
  color: var(--pink-readable, var(--accent-pink, #ff006e));
  box-shadow: 0 0 12px var(--accent-pink-a40);
}

.section-desc {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-dim);
  margin-bottom: 12px;
  letter-spacing: 0.02em;
}

.section-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dir-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dir-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-dim);
}

.dir-head code {
  color: var(--purple-readable, var(--accent-purple, #8a5cf5));
}

.list-more {
  display: flex;
  gap: 6px;
  padding-left: 4px;
}

.no-issue {
  font-family: var(--font-mono);
  font-size: 13px;
  color: var(--lime-readable, var(--neon-lime, #c1ff3e));
  padding: 8px 0;
  letter-spacing: 0.03em;
}

/* ===== 估算弹窗 ===== */
.estimate-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.estimate-tip,
.estimate-basis {
  margin: 0;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-soft);
  line-height: 1.6;
}

.estimate-grid {
  display: flex;
  gap: 16px;
}

.estimate-item {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 12px 8px;
  background: var(--accent-purple-a08);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-input);
}

.estimate-num {
  font-family: var(--font-display);
  font-size: 20px;
  font-weight: 900;
  color: var(--text-bright);
}

.estimate-label {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-soft);
}

.estimate-sub {
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--text-soft);
}

/* 样本不足（default / measured-low）：把「估算非承诺」显性化，避免被当成实测值 */
.estimate-basis.is-low-confidence {
  color: var(--warning-readable);
}

/* ===== 修复日志 ===== */
.fix-log-section {
  padding: 18px 22px;
  background: var(--bg-scene);
  border: 1px solid var(--lime-readable);
  border-radius: var(--radius-card);
}

.fix-log-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.fix-log-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 14px;
  background: var(--accent-lime-a10);
  border: 1px solid var(--lime-readable);
  border-radius: 8px;
  font-family: var(--font-mono);
  font-size: 12px;
}

.fix-log-item.error {
  background: var(--accent-pink-a12);
  border-color: var(--pink-readable);
}

.fix-log-item.done {
  background: var(--accent-cyan-a10);
  border-color: var(--accent-readable);
}

.log-step {
  padding: 2px 10px;
  background: rgba(255, 255, 255, 0.08);
  border-radius: 6px;
  font-weight: 700;
  font-size: 11px;
  flex-shrink: 0;
  color: var(--text-bright);
}

.log-message {
  flex: 1;
  color: var(--text-base);
}

.log-tool {
  padding: 2px 8px;
  background: var(--accent-cyan-a10);
  border: 1px solid var(--accent-readable);
  border-radius: 6px;
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
  font-size: 11px;
  flex-shrink: 0;
}

.clear-logs-btn {
  margin-left: auto;
  font-size: 11px;
  color: var(--text-dim) !important;
}

.clear-logs-btn:hover {
  color: var(--pink-readable, var(--accent-pink, #ff006e)) !important;
}

/* ===== 窄屏 / 移动端承载 =====
   体检中心从「我的 → 功能入口」挂载桌面视图（MobileShell T02914 同款机制），
   这里把桌面双栏/固定宽度布局压成单列，避免 390px 下横向溢出。 */
@media (max-width: 900px) {
  .health-card {
    padding: 18px 16px;
  }

  .health-card.is-viewport-blur .health-blur-layer {
    margin: -18px -16px calc(18px - 100vh);
  }

  .health-head {
    flex-wrap: wrap;
    align-items: flex-start;
    gap: 10px;
  }

  .head-text {
    flex: 1 1 100%;
    min-width: 0;
  }

  .head-actions {
    width: 100%;
    justify-content: flex-end;
  }

  .summary-bar {
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 16px;
  }

  .summary-item {
    padding: 8px 14px;
    font-size: 13px;
  }

  .summary-split {
    flex-basis: 100%;
  }

  .category-nav {
    margin: -2px 0 14px;
  }

  .list-toolbar {
    flex-wrap: wrap;
    gap: 8px;
  }

  .search-input {
    width: 100%;
  }

  .toolbar-spacer {
    display: none;
  }

  .selection-bar {
    flex-wrap: wrap;
  }

  .issue-section {
    padding: 14px;
  }

  .section-head {
    flex-wrap: wrap;
    gap: 8px;
  }

  .section-title {
    flex: 1 1 calc(100% - 40px);
    min-width: 0;
  }

  .section-select-all {
    min-height: 28px;
  }

  .issue-item {
    gap: 6px;
    padding: 8px 10px;
  }

  .list-more {
    flex-wrap: wrap;
  }

  .estimate-grid {
    flex-wrap: wrap;
  }

  .estimate-item {
    flex: 1 1 calc(50% - 8px);
  }

  .fix-log-section {
    padding: 14px;
  }
}

@media (max-width: 480px) {
  .summary-item {
    width: 100%;
    justify-content: center;
  }

  .category-chip {
    flex: 1 1 calc(50% - 8px);
    justify-content: center;
  }

  .category-chip-label {
    flex: 1;
    text-align: left;
  }

  .estimate-item {
    flex-basis: 100%;
  }
}
</style>
