<script setup lang="ts">
import { API_BASE, apiFetch } from '../utils/apiBase';
import { topNGraphData } from '../utils/graphTopN';
import { ref, onMounted, onBeforeUnmount, watch, computed, nextTick } from 'vue';
import { ElMessage } from 'element-plus';
import { Lightning, Iphone, Link, Close, StarFilled, Document, Warning, Aim, MagicStick, Refresh, List, Share, Connection, FullScreen, ScaleToOriginal } from '@element-plus/icons-vue';
import { Network, type Options } from 'vis-network';
import { DataSet } from 'vis-data';
import type { GraphData, RecommendedPage } from '../types';
import { computeRadialLayout, computeStretch } from '../composables/graphLayout';
// T02476（PRD X2/X8）：三态与空态统一走 StateBlock，空态主按钮经 gotoView 直达投递页
import StateBlock from '../components/StateBlock.vue';
import { gotoView } from '../utils/nav';

const containerRef = ref<HTMLDivElement | null>(null);
const loading = ref(false);
// 加载失败时保留页面级错误态，避免接口异常被空态「还没有图谱数据」误读
const loadError = ref('');
const nodeCount = ref(0);
const edgeCount = ref(0);
let network: Network | null = null;

// FR-16-1 Discover Sources 状态
// 右键菜单：contextMenu.visible 控制显示，contextMenu.x/y 是相对画布坐标
// 为什么用画布坐标：菜单是 graph-card 子元素，position absolute 相对父容器定位
const contextMenu = ref<{ visible: boolean; x: number; y: number; pagePath: string }>({
  visible: false,
  x: 0,
  y: 0,
  pagePath: '',
});
// 菜单键盘化：打开后焦点进入首项；Esc 关闭并回到触发点（画布）。
const contextMenuRef = ref<HTMLDivElement | null>(null);
const lastMenuTrigger = ref<HTMLElement | null>(null);
// 推荐侧边栏：selectedPage 为空时侧边栏隐藏
const selectedPage = ref<string>('');
const recommendations = ref<RecommendedPage[]>([]);
const recommendLoading = ref(false);
// 推荐接口失败时在面板内显示可重试错误，而不是落回「没有找到相关页面」空态
const recommendError = ref('');
// 链接建立中的目标 path，用于按钮 loading 状态
const linkingPath = ref<string>('');

// FR-17 缺口洞察：三种结构缺口（孤立节点/低密度社区/同标签缺双链）。
// gapOpen 默认 false（折叠），展开时才拉取拓扑缺口；LLM 建议按需流式请求。
const gapOpen = ref(false);
const gapLoading = ref(false);
const gapAnalyzing = ref(false);
const gapSuggestion = ref('');
const gapFallback = ref(false);
const gapInsufficient = ref<{ status: 'insufficient-data'; pageCount: number } | null>(null);
const gapData = ref<GapData | null>(null);
// 缺口接口失败时在面板内给出错误与重试入口，避免只剩一个空面板
const gapError = ref('');

// GET /api/graph/gaps 的「ok」分支形状，与后端 GapResult 对齐
interface GapCommunity { paths: string[]; edgeCount: number }
interface GapPair { a: string; b: string; pathA: string; pathB: string; sharedTags: string[] }
interface GapData {
  status: 'ok';
  pageCount: number;
  isolated: string[];
  lowDensity: GapCommunity[];
  unlinkedPairs: GapPair[];
  // 后端按 maxPairs 截断时给出截断前总数，用于标注「展示前 N 条 / 共 M 条」
  truncated?: { unlinkedPairs: number };
}

// §12.3-2 大节点降级：节点数超过阈值时切换为高性能模式
// 200 节点以下：完整渲染（平滑曲线 + 阴影 + 悬停）
// 200-500 节点：关闭平滑曲线与阴影，保留物理引擎
// 500+ 节点：关闭物理引擎稳定（直接布局），简化节点样式
const LARGE_THRESHOLD = 200;
const HUGE_THRESHOLD = 500;
const isLarge = computed(() => nodeCount.value >= LARGE_THRESHOLD && nodeCount.value < HUGE_THRESHOLD);
const isHuge = computed(() => nodeCount.value >= HUGE_THRESHOLD);
const degraded = computed(() => isLarge.value || isHuge.value);

// T00276：实体子图按钮的悬浮提示——大图（≥200 节点）时把原固定提示条内容并入，
//   仅在节点数超过阈值时展示性能优化说明，未超阈值仅展示功能说明
const entityTip = computed(() => {
  const base = entityOnly.value ? '退出实体子图：恢复显示全部节点' : '实体子图：只显示实体及其关联节点';
  if (!entityOnly.value && degraded.value) {
    const perf = isHuge.value
      ? '节点数超过 500，已启用超大图模式（简化样式 + 快速布局）'
      : '节点数超过 200，已启用性能优化模式';
    return `${base}。${perf}`;
  }
  return base;
});

// §12.3-3 响应式小屏降级：窄屏切换为列表视图
const isNarrowScreen = ref(false);
const listView = ref(false);

// FR-15-5：类型过滤 + 实体子图视图模式
// typeFilter: 空字符串=全部，否则按目录首段过滤（与 SCHEMA.md type 枚举对齐）
// entityOnly: 实体子图模式，只显示 entities/ 节点及其一阶邻居（入链+出链）
const typeFilter = ref('');
const entityOnly = ref(false);

// T02464（G1/R-C5）：默认只渲染连接度最高的 Top-N 节点，避免 245 节点挤成无标签毛球；
// 提供「查看全图」开关在 Top-N 与全量之间切换。fullCount 记录过滤后的全量节点数（Top-N 之前），
// 用于在精简态提示「已显示 X / 共 Y」。
const DEFAULT_TOP_N = 70;
// 慢请求兜底：图谱/推荐/缺口都走 apiFetch，超过时限需要一个可解释的错误，而不是无限 loading。
const GRAPH_REQUEST_TIMEOUT_MS = 15_000;
const PANEL_REQUEST_TIMEOUT_MS = 10_000;

/** 浏览器支持 AbortSignal.timeout 时返回自动取消信号；旧环境降级为无超时。 */
function requestTimeoutSignal(ms: number): AbortSignal | undefined {
  if (typeof AbortSignal === 'undefined') return undefined;
  const withTimeout = (AbortSignal as typeof AbortSignal & { timeout?: (ms: number) => AbortSignal }).timeout;
  return typeof withTimeout === 'function' ? withTimeout(ms) : undefined;
}

/** 把 AbortError/TimeoutError 转成用户能理解的话，避免把 "signal is aborted" 直接展示。 */
function describeRequestError(err: unknown, timeoutMs: number): string {
  const name = (err as Error | undefined)?.name;
  if (name === 'TimeoutError' || name === 'AbortError') {
    return `请求超时（${Math.round(timeoutMs / 1000)} 秒），请检查网络后重试`;
  }
  return (err as Error | undefined)?.message || '未知错误';
}

const showAllGraph = ref(false);
const fullCount = ref(0);

// T02464（G2/R-C5）：图谱操作显性化所需状态
// selectedNode：当前选中节点（点选后驱动顶部「打开页面/找相关页面」按钮可用）
// displayNodes：当前图谱渲染的节点（id+label），供顶部搜索定位下拉过滤
// nodeSearchText：搜索框当前值
// showGraphTour：首次进入的一次性操作提示（localStorage 去重）
const selectedNode = ref<string | null>(null);
const displayNodes = ref<Array<{ id: string; label: string }>>([]);
const nodeSearchText = ref('');
const showGraphTour = ref(false);
let lastRaw: GraphData | null = null;

// 6 目录与中文标签映射（复用图例标签，避免重复维护）
const DIR_OPTIONS = [
  { label: '全部类型', value: '' },
  { label: '实体', value: 'entities' },
  { label: '概念', value: 'concepts' },
  { label: '对比', value: 'comparisons' },
  { label: '问答', value: 'queries' },
  { label: '业务问答', value: 'qa' },
  { label: '方案沉淀', value: 'solutions' },
];

// Read theme color from CSS variable (theme-aware)
// T04469：画布配色不走 CSS 声明（JS 读变量后交给 vis-network），所以静态对比度守护扫不到它。
// 原实现在变量取空时统一静默回落 '#b026ff'（= --graph-comparisons 的 :root 值）：变量名漂移、
// 新增目录类型漏声明、主题删行这三类错误都会让节点**串成同一个紫**，且不留任何线索。
// 现在两条改动：① 每个变量用**它自己在 :root 的声明值**兜底（串色不可能发生，最多回到母色板）；
// ② 缺声明即 console.warn，让「画布颜色不对」在现场可被定位。
// 兜底表与 style.css 的 :root 逐条比对由 test/contrast-graph-canvas.test.ts 钉住：改名/漏配/值漂移即红。
// T04513：消费的已是 -readable 配对档（对画布面/卡片面实算 ≥3.0），原始 --graph-* 仍是色相来源。
const GRAPH_VAR_FALLBACKS: Record<string, string> = {
  '--graph-entities-readable': '#ff006e',
  '--graph-concepts-readable': '#00f5ff',
  '--graph-comparisons-readable': '#b026ff',
  '--graph-queries-readable': '#ff3ec9',
  '--graph-qa-readable': '#ff9500',
  '--graph-solutions-readable': '#00ff88',
  '--graph-entities-border-readable': '#ff4d94',
  '--graph-concepts-border-readable': '#7afaff',
  '--graph-comparisons-border-readable': '#d366ff',
  '--graph-queries-border-readable': '#ff7ad9',
  '--graph-qa-border-readable': '#ffb84d',
  '--graph-solutions-border-readable': '#5fffaa',
  '--graph-edge-readable': '#b026ff',
  '--graph-edge-highlight-readable': '#00f5ff',
  '--graph-label': '#f3e9ff',
};

/** 缺声明的变量只提示一次：getThemeVar 在 buildNodes 里是**逐节点**调用的 */
const warnedMissingVars = new Set<string>();

function getThemeVar(name: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (value) return value;
  const fallback = GRAPH_VAR_FALLBACKS[name];
  // 不去重的话，一个上千节点的图会在控制台刷出上万条同款警告，线索被淹掉
  if (!warnedMissingVars.has(name)) {
    warnedMissingVars.add(name);
    console.warn(`[graph] 主题变量 ${name} 未声明，回落 :root 兜底值 ${fallback ?? '(无)'}——请在当前主题补声明`);
  }
  return fallback ?? '';
}
// Directory color mapping: read from CSS vars so nodes follow the active theme
// FR-15-5：补全 6 目录颜色，与 SCHEMA.md type 枚举对齐
function getDirColors(): Record<string, string> {
  return {
    entities: getThemeVar('--graph-entities-readable'),
    concepts: getThemeVar('--graph-concepts-readable'),
    comparisons: getThemeVar('--graph-comparisons-readable'),
    queries: getThemeVar('--graph-queries-readable'),
    qa: getThemeVar('--graph-qa-readable'),
    solutions: getThemeVar('--graph-solutions-readable'),
  };
}
function getDirBorders(): Record<string, string> {
  return {
    entities: getThemeVar('--graph-entities-border-readable'),
    concepts: getThemeVar('--graph-concepts-border-readable'),
    comparisons: getThemeVar('--graph-comparisons-border-readable'),
    queries: getThemeVar('--graph-queries-border-readable'),
    qa: getThemeVar('--graph-qa-border-readable'),
    solutions: getThemeVar('--graph-solutions-border-readable'),
  };
}

// 检测屏幕宽度，窄屏（<768px）自动切换列表视图
function checkScreenSize() {
  isNarrowScreen.value = window.innerWidth < 768;
}

// FR-15-5：过滤图谱数据
// - typeFilter: 按目录首段过滤节点（仅保留该目录的节点 + 相连的边）
// - entityOnly: 实体子图模式，只显示 entities/ 节点及其一阶邻居（入链+出链）
// 为什么 entityOnly 优先于 typeFilter：实体子图是更严格的过滤模式，两者同时开启时以实体子图为准
function filterGraphData(data: GraphData): GraphData {
  if (!typeFilter.value && !entityOnly.value) return data;

  let keptNodes: Set<string>;

  if (entityOnly.value) {
    // 实体子图：entities 节点 + 一阶邻居（入链+出链目标）
    // 为什么包含一阶邻居：实体图谱需展示实体与其他页面的关联关系
    const entityNodes = new Set(data.nodes.filter((n) => n.startsWith('entities/')));
    keptNodes = new Set(entityNodes);
    for (const edge of data.edges) {
      if (entityNodes.has(edge.from)) keptNodes.add(edge.to);
      if (entityNodes.has(edge.to)) keptNodes.add(edge.from);
    }
  } else {
    // 类型过滤：只保留该目录的节点
    keptNodes = new Set(
      data.nodes.filter((n) => {
        const dir = n.split('/')[0] ?? '';
        return dir === typeFilter.value;
      }),
    );
  }

  const nodes = data.nodes.filter((n) => keptNodes.has(n));
  const edges = data.edges.filter((e) => keptNodes.has(e.from) && keptNodes.has(e.to));
  return { nodes, edges };
}

// FR-15-5：切换实体子图模式
// 为什么切换时清空 typeFilter：避免两个过滤模式冲突
function toggleEntityOnly() {
  entityOnly.value = !entityOnly.value;
  if (entityOnly.value) typeFilter.value = '';
  rerenderFromCache();
}

// T02464（G1/R-C5）：从已缓存的原始数据重新应用「类型过滤 + 实体子图 + Top-N/全图」并渲染，
// 避免每次切换都重新拉取 /graph。首次加载或缓存缺失时回退 loadGraph()。
function rerenderFromCache() {
  if (!lastRaw) {
    void loadGraph();
    return;
  }
  const filtered = filterGraphData(lastRaw);
  fullCount.value = filtered.nodes.length;
  const data = showAllGraph.value ? filtered : topNGraphData(filtered, DEFAULT_TOP_N);
  nodeCount.value = data.nodes.length;
  edgeCount.value = data.edges.length;
  // 过滤后原选中节点可能已不在子图中，避免顶部操作仍指向不可见节点
  if (selectedNode.value && !data.nodes.includes(selectedNode.value)) {
    selectedNode.value = null;
    nodeSearchText.value = '';
  }
  if (isNarrowScreen.value || listView.value) {
    renderList(data);
  } else {
    renderGraph(data);
  }
}

// T02464（G1/R-C5）：在 Top-N 精简视图与全量视图之间切换
function toggleShowAllGraph() {
  showAllGraph.value = !showAllGraph.value;
  rerenderFromCache();
}

// 加载图谱数据并渲染
async function loadGraph() {
  loading.value = true;
  loadError.value = '';
  try {
    const signal = requestTimeoutSignal(GRAPH_REQUEST_TIMEOUT_MS);
    const res = await apiFetch(`${API_BASE}/graph`, signal ? { signal } : undefined);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const raw: GraphData = await res.json();
    lastRaw = raw;
    // FR-15-5：按类型过滤 + 实体子图模式
    const filtered = filterGraphData(raw);
    fullCount.value = filtered.nodes.length;
    // T02464（G1/R-C5）：默认 Top-N 高连接度，除非用户显式「查看全图」
    const data = showAllGraph.value ? filtered : topNGraphData(filtered, DEFAULT_TOP_N);
    nodeCount.value = data.nodes.length;
    edgeCount.value = data.edges.length;
    // 过滤后原选中节点可能已不在子图中，避免顶部操作仍指向不可见节点
    if (selectedNode.value && !data.nodes.includes(selectedNode.value)) {
      selectedNode.value = null;
      nodeSearchText.value = '';
    }
    // 窄屏或用户手动切换时用列表视图，否则用图谱
    if (isNarrowScreen.value || listView.value) {
      renderList(data);
    } else {
      renderGraph(data);
    }
  } catch (err) {
    const message = describeRequestError(err, GRAPH_REQUEST_TIMEOUT_MS);
    // 首屏失败没有旧图可看，必须落到错误态；刷新失败则保留旧图，只给轻提示
    if (nodeCount.value === 0) loadError.value = `加载图谱失败：${message}`;
    ElMessage.error('加载图谱失败：' + message);
  } finally {
    loading.value = false;
  }
}

// §12.3-3 小屏降级：列表视图，按目录分组展示页面与链接
// 保留原始数据，避免 vis-network 在小屏的渲染开销
function renderList(data: GraphData) {
  if (network) {
    network.destroy();
    network = null;
  }
  // 列表数据存到 listData，template 中渲染
  listData.value = buildListData(data);
}

// 列表视图数据：按目录分组
interface ListGroup {
  dir: string;
  color: string;
  pages: Array<{ path: string; name: string; links: number }>;
}
const listData = ref<ListGroup[]>([]);

function buildListData(data: GraphData): ListGroup[] {
  // 统计每个页面的出链数
  const linkCounts = new Map<string, number>();
  for (const e of data.edges) {
    linkCounts.set(e.from, (linkCounts.get(e.from) ?? 0) + 1);
  }
  // 按目录分组
  const groups = new Map<string, Array<{ path: string; name: string; links: number }>>();
  for (const path of data.nodes) {
    const parts = path.split('/');
    const dir = parts[0] ?? 'default';
    const name = parts[parts.length - 1]?.replace('.md', '') ?? path;
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir)!.push({ path, name, links: linkCounts.get(path) ?? 0 });
  }
  // 转为数组
  return Array.from(groups.entries()).map(([dir, pages]) => ({
    dir,
    color: getDirColors()[dir] ?? getThemeVar('--graph-comparisons-readable'),
    pages: pages.sort((a, b) => b.links - a.links),
  }));
}

// 目录的第二重编码：除颜色外再用描边虚实/粗细区分，避免 6px 节点只靠色相。
// entities 实线、concepts 加粗实线、comparisons 长虚线、queries 点线、qa 短虚线、solutions 实线。
const DIR_STROKE: Record<string, { width: number; dashes?: number[] }> = {
  entities: { width: 2 },
  concepts: { width: 3 },
  comparisons: { width: 2, dashes: [6, 3] },
  queries: { width: 2, dashes: [1, 2] },
  qa: { width: 2, dashes: [3, 2] },
  solutions: { width: 3 },
};

// 构建节点：根据降级级别调整样式，霓虹色 + 发光阴影；大图模式简化样式降低 GPU 开销
function buildNodes(data: GraphData, huge: boolean, large: boolean) {
  // 提前计算节点尺寸，避免嵌套三元运算符
  let nodeSize = 16;
  if (large) nodeSize = 12;
  if (huge) nodeSize = 8;

  return data.nodes.map((path) => {
    const parts = path.split('/');
    const dir = parts[0] ?? 'default';
    const label = parts[parts.length - 1]?.replace('.md', '') ?? path;
    const bg = getDirColors()[dir] ?? getThemeVar('--graph-comparisons-readable');
    const border = getDirBorders()[dir] ?? getThemeVar('--graph-comparisons-border-readable');
    const stroke = DIR_STROKE[dir] ?? DIR_STROKE.entities;
    return {
      id: path,
      // 超大图隐藏标签，仅悬停显示，减少 DOM 开销
      label: huge ? '' : label,
      title: label,
      color: { background: bg, border: border, highlight: { background: border, border: bg } },
      shape: 'dot',
      size: nodeSize,
      // 形状/描边编码：颜色之外再给一条不依赖色觉的区分线索。
      // vis-network 会直接读 shapeProperties.borderDashes，不能整个省略（undefined 会在内部报错）。
      borderWidth: huge ? 1 : stroke.width,
      shapeProperties: { borderDashes: !huge && stroke.dashes ? stroke.dashes : false },
      font: { size: huge ? 10 : 12, color: getThemeVar('--graph-label'), face: 'Rajdhani' },
      // 发光阴影：用节点同色系，营造霓虹辉光
      shadow: huge ? false : { enabled: true, size: 18, color: bg + 'aa' },
    };
  });
}

// 构建边：可读档实色，大图模式关闭平滑曲线减少 Canvas 绘制
// T04513：不再设 color.opacity。vis 的 opacity 会叠加在 token 的 alpha 上二次合成 ——
// 原 rgba(...,.45) × opacity .5 让可达对比度被 alpha 封顶（压到纯黑也不够 3.0）；
// 现在 token 已是不透明可读档，任何 <1 的 opacity 都会把实算口径再次架空。
function buildEdges(data: GraphData, huge: boolean, large: boolean) {
  return data.edges.map((e, idx) => ({
    id: idx,
    from: e.from,
    to: e.to,
    arrows: 'to' as const,
    color: { color: getThemeVar('--graph-edge-readable'), highlight: getThemeVar('--graph-edge-highlight-readable') },
    width: huge ? 1 : 1.5,
    smooth: !large && !huge,
  }));
}

// vis-network 配置：物理引擎常开，提供持续流动的"活"布局动画。
// 以 computeRadialLayout 预置坐标为起始 + stabilization.enabled:false，物理从径向骨架
// 起步而非从中心重排（规避 llm-wiki#13 的中心成团问题）。
// 参数权衡：较大的 springLength 与适度的 centralGravity 让节点围绕骨架持续流动而不塌缩成团；
// 拖拽由 vis 原生 dragNodes 处理（被拖节点临时脱离力模拟、零抖动跟随），松手即回弹并持续流动。
function buildGraphOptions(huge: boolean, large: boolean): Options {
  return {
    nodes: {
      borderWidth: huge ? 1 : 2,
      // 选中节点必须有可见反馈：默认 borderWidthSelected=2 与普通节点同宽，蓝底上几乎看不出
      borderWidthSelected: huge ? 2 : 4,
      chosen: { node: true, label: true },
    },
    edges: {
      // §12.3-2 大图降级：关闭 smooth 减少 GPU 开销
      smooth: large || huge ? false : { enabled: true, type: 'continuous', roundness: 0.5 },
    },
    physics: {
      enabled: true,
      solver: 'forceAtlas2Based',
      forceAtlas2Based: {
        gravitationalConstant: -80,
        centralGravity: 0.01,
        springConstant: 0.08,
        springLength: 220,
        damping: 0.45,
        avoidOverlap: 0,
      },
      stabilization: { enabled: false },
      maxVelocity: 60,
      minVelocity: 0.1,
    },
    interaction: {
      hover: !huge,
      tooltipDelay: 200,
      zoomView: true,
      dragNodes: true,
    },
  };
}

// 将后端 nodes/edges 转为 vis-network 格式
function renderGraph(data: GraphData) {
  if (!containerRef.value) return;

  const huge = isHuge.value;
  const large = isLarge.value;

  // 按容器宽高比椭圆化后计算预置坐标（物理关闭，此坐标即最终布局）。
  // 扁画布下圆形布局 fit 后 scale 被高度压小、节点挤成小圆盘；椭圆化使包围盒贴合画布。
  // 边界防御：容器未布局时尺寸为 0，computeStretch 内部回退到默认并夹取区间。
  const cw = containerRef.value.clientWidth;
  const ch = containerRef.value.clientHeight;
  const { fx, fy } = computeStretch(cw, ch);
  const positions = computeRadialLayout(data, fx, fy);

  const nodes = buildNodes(data, huge, large).map((n) => {
    const p = positions.get(n.id as string);
    // physics:false 时 vis 使用预置 x/y；必须所有节点都有坐标，否则画整图空白
    return p ? { ...n, x: p.x, y: p.y } : n;
  });
  const edges = buildEdges(data, huge, large);
  // T02464（G2/R-C5-2）：记录当前渲染节点的 id+label，供顶部搜索定位下拉过滤
  displayNodes.value = data.nodes.map((p) => ({ id: p, label: shortName(p) }));
  const nodesDS = new DataSet(nodes);
  const edgesDS = new DataSet(edges);
  const options = buildGraphOptions(huge, large);

  if (network) {
    network.destroy();
  }
  network = new Network(containerRef.value, { nodes: nodesDS, edges: edgesDS }, options);

  // 物理关闭时不会自动 fit 到内容（vis 仅在物理/稳定流程里 fit）。
  // 挂载后把视口适配到布局包围盒，让预置径向图完整入画。
  network.once('afterDrawing', () => {
    network?.fit({ animation: false });
  });

  // ---- 常开物理下的原生拖拽交互 ----
  // 物理常开提供持续流动；拖拽由 vis 原生处理：被拖节点临时脱离力模拟、纯粹跟随指针（零抖动），
  // 其余节点仍在力场中动态响应。故这里不手动开关物理，只记录被拖节点并在松手时续跑物理。
  let draggedNodeId: string | undefined;

  network.on('dragStart', (params: any) => {
    draggedNodeId = (params?.nodes?.[0] as string) ?? undefined;
  });

  network.on('dragEnd', (params: any) => {
    draggedNodeId = (params?.nodes?.[0] as string) ?? draggedNodeId;
    if (!draggedNodeId) return;
    // 松手瞬间把节点交还力模拟：其与邻居的边弹簧使其从放手位置回弹；
    // 物理为常开，回弹自然衰减后网格仍持续流动，不再冻结静止。
    network?.startSimulation();
  });

  // FR-16-1 右键节点弹出上下文菜单
  // 为什么用 oncontext 而非 oncontext({node})：vis-network 的 oncontext 回调签名无 node 参数，
  // 需用 getNodeAt(pointer.DOM) 显式查询，否则拿到 undefined
  network.on('oncontext', (params) => {
    // 阻止默认浏览器右键菜单
    if (params.event) {
      params.event.preventDefault();
    }
    if (!network) return;
    // pointer.DOM 是相对画布的坐标，用于菜单定位
    const nodeId = network.getNodeAt(params.pointer.DOM);
    if (typeof nodeId === 'string' && nodeId) {
      // 菜单是 .graph-stage 的子元素；把画布坐标换算到舞台坐标后交给 showContextMenu 夹取。
      // 避免在画布右/下边缘右键时菜单被卡片 overflow:hidden 裁掉。
      const canvasRect = containerRef.value?.getBoundingClientRect();
      const stageRect = containerRef.value?.parentElement?.getBoundingClientRect();
      if (canvasRect && stageRect) {
        showContextMenu(
          nodeId,
          canvasRect.left - stageRect.left + params.pointer.DOM.x,
          canvasRect.top - stageRect.top + params.pointer.DOM.y,
          containerRef.value,
        );
      }
    } else {
      // 点空白处隐藏菜单
      contextMenu.value.visible = false;
    }
  });

  // 左键点击节点也加载推荐（提升发现性，右键作为高级入口）
  network.on('click', (params) => {
    if (params.nodes.length > 0) {
      const nodeId = params.nodes[0] as string;
      // T02464（G2/R-C5-3）：记录选中节点，驱动顶部「打开页面/找相关页面」按钮可用
      selectedNode.value = nodeId;
      // 不弹菜单，直接打开侧边栏加载推荐
      openRecommendations(nodeId);
    } else {
      // 点空白处取消选中
      selectedNode.value = null;
    }
  });

  // T02464（G2/R-C5-3）：选中/取消选中节点时同步 selectedNode，使顶部显式按钮正确启用/禁用
  network.on('selectNode', (params: any) => {
    const id = params?.nodes?.[0];
    if (typeof id === 'string') selectedNode.value = id;
  });
  network.on('deselectNode', () => {
    if (network && network.getSelectedNodes().length === 0) selectedNode.value = null;
  });
}

// FR-16-1 加载推荐页面列表
async function openRecommendations(pagePath: string) {
  selectedPage.value = pagePath;
  contextMenu.value.visible = false;
  recommendLoading.value = true;
  recommendError.value = '';
  recommendations.value = [];
  try {
    const url = `${API_BASE}/discover/recommend?pagePath=${encodeURIComponent(pagePath)}`;
    // T02464（G6/R-C5-5）：统一走 apiFetch，会话过期时由鉴权层给出可见提示，而非裸 fetch 静默失败
    const signal = requestTimeoutSignal(PANEL_REQUEST_TIMEOUT_MS);
    const res = await apiFetch(url, signal ? { signal } : undefined);
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    const data = (await res.json()) as { recommendations: RecommendedPage[] };
    recommendations.value = data.recommendations;
    if (data.recommendations.length === 0) {
      ElMessage.info('未找到相关但未连接的页面');
    }
  } catch (err) {
    recommendError.value = `加载推荐失败：${describeRequestError(err, PANEL_REQUEST_TIMEOUT_MS)}`;
    ElMessage.error(recommendError.value);
  } finally {
    recommendLoading.value = false;
  }
}

// FR-16-1 一键建立双链
async function createLink(targetPath: string) {
  if (!selectedPage.value) return;
  linkingPath.value = targetPath;
  try {
    const res = await apiFetch(`${API_BASE}/discover/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePath: selectedPage.value, targetPath }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    ElMessage.success('已建立双链：' + targetPath);
    // 从推荐列表移除已链接的项
    recommendations.value = recommendations.value.filter((r) => r.path !== targetPath);
    // 刷新图谱以显示新边
    await loadGraph();
  } catch (err) {
    ElMessage.error('建立双链失败：' + (err as Error).message);
  } finally {
    linkingPath.value = '';
  }
}

// 关闭推荐侧边栏
function closeRecommendations() {
  selectedPage.value = '';
  recommendations.value = [];
  recommendError.value = '';
}

// 关闭右键菜单；restoreFocus=true 时把焦点还给画布，键盘用户不丢位置
function closeContextMenu(restoreFocus = false) {
  contextMenu.value.visible = false;
  if (restoreFocus) lastMenuTrigger.value?.focus();
}

/** 打开菜单并夹取到 stage 内，再异步把焦点送入首项（鼠标/键盘共用）。 */
function showContextMenu(pagePath: string, rawX: number, rawY: number, trigger: HTMLElement | null) {
  const stageRect = containerRef.value?.parentElement?.getBoundingClientRect();
  const menuWidth = 180;
  const menuHeight = 124;
  const edge = 8;
  let x = rawX;
  let y = rawY;
  if (stageRect) {
    x = Math.max(edge, Math.min(rawX, stageRect.width - menuWidth - edge));
    y = Math.max(edge, Math.min(rawY, stageRect.height - menuHeight - edge));
  }
  contextMenu.value = { visible: true, x, y, pagePath };
  lastMenuTrigger.value = trigger;
  void nextTick(() => {
    contextMenuRef.value?.querySelector<HTMLElement>('.ctx-item')?.focus();
  });
}

/** 键盘入口：选中节点后 Shift+F10 / ContextMenu 键打开操作菜单。 */
function openSelectedNodeMenu() {
  if (!network || !selectedNode.value || listView.value) return;
  const pos = network.getPosition(selectedNode.value);
  const canvasRect = containerRef.value?.getBoundingClientRect();
  const stageRect = containerRef.value?.parentElement?.getBoundingClientRect();
  if (!canvasRect || !stageRect) return;
  showContextMenu(
    selectedNode.value,
    canvasRect.left - stageRect.left + pos.x,
    canvasRect.top - stageRect.top + pos.y,
    containerRef.value,
  );
}

/** 菜单内方向键循环、Home/End 跳转、Esc 关闭；Tab 关闭后交还焦点给页面。 */
function handleContextMenuKeydown(event: KeyboardEvent) {
  const items = [...(contextMenuRef.value?.querySelectorAll<HTMLElement>('.ctx-item') ?? [])];
  if (items.length === 0) return;
  const current = document.activeElement as HTMLElement | null;
  const index = current ? items.indexOf(current) : -1;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeContextMenu(true);
    return;
  }
  if (event.key === 'Tab') {
    closeContextMenu(false);
    return;
  }
  let next: number;
  if (event.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % items.length;
  else if (event.key === 'ArrowUp') next = index <= 0 ? items.length - 1 : index - 1;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = items.length - 1;
  else return;
  event.preventDefault();
  items[next]?.focus();
}

/** 菜单外点击时关闭，避免菜单在页面上“粘住”。 */
function handleCardClick(event: MouseEvent) {
  if (!contextMenu.value.visible) return;
  const target = event.target as HTMLElement | null;
  if (!target?.closest('.ctx-menu')) contextMenu.value.visible = false;
}

/** 图谱区键盘事件：只在有选中节点时接管 Shift+F10 / 菜单键，避免干扰输入框。 */
function handleGraphKeydown(event: KeyboardEvent) {
  const isMenuKey = (event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu';
  if (!isMenuKey || !selectedNode.value || contextMenu.value.visible) return;
  event.preventDefault();
  openSelectedNodeMenu();
}

// ── FR-17 缺口洞察：面板开关 / 拓扑拉取 / LLM 建议 / 节点定位 ──

// 面板展开时懒加载缺口；已加载过则直接复用，避免每次展开都请求
function toggleGapPanel() {
  gapOpen.value = !gapOpen.value;
  if (gapOpen.value && !gapData.value && !gapInsufficient.value) {
    loadGaps();
  }
}

// GET 拓扑缺口：样本过少时后端返回 insufficient-data，前端单独提示
async function loadGaps() {
  gapLoading.value = true;
  gapError.value = '';
  gapInsufficient.value = null;
  try {
    const signal = requestTimeoutSignal(PANEL_REQUEST_TIMEOUT_MS);
    // maxPairs：大库同标签未双链对可达数百条（响应 100KB+），面板一次渲染不完，
    // 只取前 200 条并以 truncated 标注总数，显著降低该接口的序列化与传输成本。
    const res = await apiFetch(`${API_BASE}/graph/gaps?maxPairs=200`, signal ? { signal } : undefined);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.status === 'insufficient-data') {
      gapData.value = null;
      gapInsufficient.value = data;
    } else {
      gapData.value = data;
      gapSuggestion.value = '';
      gapFallback.value = false;
    }
  } catch (err) {
    gapError.value = `加载缺口失败：${describeRequestError(err, PANEL_REQUEST_TIMEOUT_MS)}`;
    ElMessage.error(gapError.value);
  } finally {
    gapLoading.value = false;
  }
}

// 解析单个 SSE 事件块：按行取出 event 名与 data JSON 串（其余行忽略）
function parseGapSseBlock(chunk: string): { event: string; dataStr: string } {
  let event = '';
  let dataStr = '';
  for (const line of chunk.split('\n')) {
    if (line.startsWith('event: ')) event = line.slice(7);
    else if (line.startsWith('data: ')) dataStr = line.slice(6);
  }
  return { event, dataStr };
}

// 处理一条已解析的 SSE 事件：text 累加建议文本，done 标记降级来源
function applyGapSseEvent(event: string, dataStr: string) {
  if (!dataStr) return;
  if (event !== 'text' && event !== 'done') return;
  try {
    const parsed = JSON.parse(dataStr);
    if (event === 'text' && parsed.text) gapSuggestion.value += parsed.text;
    else if (event === 'done' && parsed.fallback) gapFallback.value = true;
  } catch {
    // 忽略单条畸形块，继续后续事件
  }
}

// 逐块读取 SSE 流：按 \n\n 分隔事件，累加 text 文本，识别 done.fallback
async function readGapSuggestionStream(res: Response) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const chunk = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const { event, dataStr } = parseGapSseBlock(chunk);
      applyGapSseEvent(event, dataStr);
    }
  }
}

// POST LLM 建议：SSE 流式累积文本。
// 后端在 LLM 失败时已降级推送拓扑摘要 + done.fallback，前端据此标记来源；
// 仅当连接层直接报错（网络中断）时走本地兜底文案，因为拓扑列表本身已展示三类缺口。
async function analyzeGaps() {
  if (!gapData.value) return;
  gapAnalyzing.value = true;
  gapSuggestion.value = '';
  gapFallback.value = false;
  try {
    // T04537：analyze 消耗服务端共享 Key，后端已挂 requireAuth；必须走 apiFetch 注入 Bearer，
    //   裸 fetch 会让已登录用户被当成游客 401（同 T03611 / T04531 的缺陷类）。
    const res = await apiFetch(`${API_BASE}/graph/gaps/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const ctype = res.headers.get('Content-Type') || '';
    // 样本不足时后端直接返回 JSON（非 SSE），提示即可，不进入流式解析
    if (!ctype.includes('text/event-stream')) {
      const data = await res.json();
      if (data.status === 'insufficient-data') {
        ElMessage.info('页面样本不足，暂无法提供补全建议');
        return;
      }
      throw new Error('unexpected response');
    }
    await readGapSuggestionStream(res);
  } catch (err) {
    // 连接层失败：无任何流式输出，本地兜底为拓扑摘要
    ElMessage.error('缺口分析失败：' + (err as Error).message);
    gapFallback.value = true;
  } finally {
    gapAnalyzing.value = false;
  }
}

// 取路径末段作展示名（剔除 .md），与图谱节点 label 规则一致
function shortName(path: string): string {
  const parts = path.split('/');
  return (parts[parts.length - 1] ?? path).replace(/\.md$/, '');
}

// 高亮并定位到指定 nodeId 集合：selectNodes 发光圈选 + fit 缩放到这组节点，
// 满足「点击缺口 → 在图中定位高亮」需求。
function focusGap(paths: string[]) {
  if (!network || paths.length === 0) return;
  const ids = paths.map((p) => String(p));
  network.selectNodes(ids);
  try {
    network.fit({ nodes: ids });
  } catch {
    // 过滤/子图模式下个别 id 可能不在当前图中，忽略布局异常
  }
}

// FR-15-5（AC-15-7）：打开页面到 Browse 视图
// 复用 RefsList.vue 的 karpathy:jump-vault 事件机制，App.vue 监听后切换到 browse 视图，
// Browse.vue onMounted 读取 sessionStorage.karpathy:jumpPath 自动定位到对应文件
function openPageInBrowse(pagePath: string) {
  sessionStorage.setItem('karpathy:jumpPath', pagePath);
  globalThis.dispatchEvent(new CustomEvent('karpathy:jump-vault', { detail: { path: pagePath } }));
  contextMenu.value.visible = false;
}

// T02464（G2/R-C5-3）：选中节点后顶部「打开页面」按钮
function openSelectedPage() {
  if (selectedNode.value) openPageInBrowse(selectedNode.value);
}

// T02464（G2/R-C5-3）：选中节点后顶部「找相关页面」按钮（= 打开相关推荐侧栏）
function findRelatedForSelected() {
  if (selectedNode.value) openRecommendations(selectedNode.value);
}

// T02464（G2/R-C5-2）：适应画布——将视口缩放/平移至完整内容
function fitToCanvas() {
  network?.fit({ animation: true });
}

// T02464（G2/R-C5-2）：搜索并定位节点——选中并聚焦到指定节点
function locateNode(id: string) {
  if (!network || !id) return;
  selectedNode.value = id;
  network.selectNodes([id]);
  try {
    network.focus(id, { scale: 1.2, animation: true });
  } catch {
    // 节点可能不在当前子图，忽略定位异常
  }
}

// T02464（G2/R-C5-3）：关闭首次进入的一次性操作提示（localStorage 去重）
function dismissTour() {
  showGraphTour.value = false;
  try {
    localStorage.setItem('karpathy:graph-tour-dismissed', '1');
  } catch {
    /* localStorage 不可用时忽略 */
  }
}

onMounted(() => {
  checkScreenSize();
  window.addEventListener('resize', handleResize);
  // T02464（G2/R-C5-3）：首次进入图谱页给一次性操作提示（localStorage 去重）
  try {
    if (!localStorage.getItem('karpathy:graph-tour-dismissed')) showGraphTour.value = true;
  } catch {
    /* localStorage 不可用时忽略 */
  }
  loadGraph();
});

onBeforeUnmount(() => {
  // 清理 vis-network 实例与事件监听，避免内存泄漏
  if (network) {
    network.destroy();
    network = null;
  }
  window.removeEventListener('resize', handleResize);
});

// 窗口大小变化时：窄屏切换列表，宽屏重绘图谱
function handleResize() {
  checkScreenSize();
  if (network && !isNarrowScreen.value && !listView.value) {
    network.redraw();
  }
}

// 切换视图模式
// 列表视图用 v-if 移除了画布 DOM；切回图谱时必须等 Vue 挂载 canvas 后再 renderGraph，
// 否则 rerenderFromCache 会命中 containerRef.value === null，出现「有统计、无节点」的空白画布。
async function toggleView() {
  listView.value = !listView.value;
  await nextTick();
  rerenderFromCache();
}

// T02464（G4/R-C5-4）：视图分段控件——显式切到图谱/列表，已是目标态则不动
function setView(toList: boolean) {
  if (listView.value !== toList) void toggleView();
}

// 窗口大小变化时重新绘制
watch(loading, () => {
  if (network && !loading.value) {
    network.redraw();
  }
});
</script>

<template>
  <div class="graph-page">
    <div class="glass-card graph-card" @keydown="handleGraphKeydown" @click="handleCardClick">
      <!-- 不对称装饰块：旋转的极光渐变 -->
      <div class="card-deco"></div>

      <div class="graph-head">
        <div class="head-text">
          <h2 class="head-title grad-text">知识图谱</h2>
          <p class="head-tip">页面间的双向链接关系可视化</p>
        </div>
      <div class="graph-stats">
          <span class="stat-chip grad-cool-text">
            <span class="chip-num">{{ nodeCount }}</span>
            <span class="chip-label">节点</span>
          </span>
          <span class="stat-chip grad-fire-text">
            <span class="chip-num">{{ edgeCount }}</span>
            <span class="chip-label">链接</span>
          </span>
        </div>
        <!-- T02464（G4/R-C5-4）：视图切换用带文字的分段控件（图谱/列表） -->
        <div class="seg-control" role="group" aria-label="视图切换">
          <button type="button" :class="{ active: !listView }" @click="setView(false)">图谱</button>
          <button type="button" :class="{ active: listView }" @click="setView(true)">列表</button>
        </div>
        <!-- 类型筛选（仅图谱视图） -->
        <el-select
          v-if="!listView"
          v-model="typeFilter"
          placeholder="类型筛选"
          size="small"
          clearable
          class="graph-type-select"
          @change="rerenderFromCache"
        >
          <el-option
            v-for="opt in DIR_OPTIONS"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
        <!-- T02464（G2/R-C5-2）：搜索并定位节点（仅图谱视图） -->
        <el-select
          v-if="!listView"
          v-model="nodeSearchText"
          filterable
          clearable
          size="small"
          placeholder="搜索节点并定位"
          class="graph-search-select"
          @change="locateNode"
        >
          <el-option v-for="n in displayNodes" :key="n.id" :label="n.label" :value="n.id" />
        </el-select>
        <!-- T02464（G2/R-C5-3）：选中节点后可用——打开页面 / 找相关页面（仅图谱视图） -->
        <el-button
          v-if="!listView"
          size="small"
          class="neon-btn"
          :disabled="!selectedNode"
          :data-tip="selectedNode ? '在新标签打开该页面' : '请先在图中选中一个节点'"
          @click="openSelectedPage"
        >
          <el-icon><Document /></el-icon><span class="btn-text">打开页面</span>
        </el-button>
        <el-button
          v-if="!listView"
          size="small"
          class="neon-btn"
          :disabled="!selectedNode"
          :data-tip="selectedNode ? '查看与该页面相关但未连接的页面' : '请先在图中选中一个节点'"
          @click="findRelatedForSelected"
        >
          <el-icon><Link /></el-icon><span class="btn-text">找相关页面</span>
        </el-button>
        <!-- T02464（G2/R-C5-2）：适应画布（仅图谱视图） -->
        <el-button
          v-if="!listView"
          size="small"
          class="neon-btn icon-btn"
          data-tip="适应画布：缩放至完整图谱"
          aria-label="适应画布"
          @click="fitToCanvas"
        >
          <el-icon><FullScreen /></el-icon>
        </el-button>
        <!-- 刷新（图标 + tooltip） -->
        <el-button
          size="small"
          class="neon-btn icon-btn"
          data-tip="刷新图谱数据"
          aria-label="刷新图谱数据"
          :loading="loading"
          @click="loadGraph"
        >
          <el-icon><Refresh /></el-icon>
        </el-button>
        <!-- FR-17 缺口洞察：默认折叠，点击展开右侧面板 -->
        <el-button
          size="small"
          class="neon-btn icon-btn"
          :class="{ 'gap-active': gapOpen }"
          data-tip="缺口洞察：检测断链、孤立节点与低密度社区"
          aria-label="缺口洞察"
          @click="toggleGapPanel"
        >
          <el-icon><Warning /></el-icon>
        </el-button>
        <!-- 实体子图：G4 带文字（仅图谱视图） -->
        <el-button
          v-if="!listView"
          size="small"
          class="neon-btn"
          :class="{ 'entity-active': entityOnly }"
          :data-tip="entityTip"
          @click="toggleEntityOnly"
        >
          <el-icon><Connection /></el-icon><span class="btn-text">实体子图</span>
        </el-button>
        <!-- T02464（G1/R-C5）：Top-N 精简视图 ↔ 全量视图切换；默认精简避免 245 节点毛球 -->
        <el-button
          v-if="!listView"
          size="small"
          class="neon-btn icon-btn"
          :class="{ 'all-active': showAllGraph }"
          :data-tip="showAllGraph ? '精简视图：仅显示连接度最高的前 ' + DEFAULT_TOP_N + ' 个节点' : '查看全图：显示全部 ' + fullCount + ' 个节点'"
          :aria-label="showAllGraph ? '精简视图' : '查看全图'"
          @click="toggleShowAllGraph"
        >
          <el-icon><ScaleToOriginal /></el-icon>
        </el-button>
      </div>

      <!-- T02464（G1/R-C5）：精简态提示，告知用户当前为 Top-N 而非全量 -->
      <div v-if="!listView && !showAllGraph && fullCount > DEFAULT_TOP_N" class="graph-hint">
        已显示连接度最高的 <b>{{ nodeCount }}</b> 个节点（共 {{ fullCount }} 个）。点击工具栏「查看全图」图标查看全部。
      </div>

      <!-- T02464（G2/R-C5-3）：首次进入的一次性操作提示（localStorage 去重） -->
      <div v-if="showGraphTour && !listView" class="graph-tour">
        <el-icon class="tour-icon"><Aim /></el-icon>
        <span class="tour-text">
          <b>图谱操作指引：</b>点击节点可选中并查看相关页面；选中后用工具栏「打开页面 / 找相关页面」操作；
          用「搜索节点并定位」快速跳转，「适应画布」一键归位。
        </span>
        <button type="button" class="tour-close" @click="dismissTour" aria-label="知道了">知道了</button>
      </div>

      <!-- 小屏提示 -->
      <div v-if="isNarrowScreen && !listView" class="degrade-bar">
        <el-icon class="degrade-icon"><Iphone /></el-icon>
        <span class="degrade-text">小屏设备，建议切换列表视图以获得更好体验</span>
      </div>

      <!-- 图例：霓虹色点带发光 -->
      <!-- FR-15-5：补全 6 目录图例，与 SCHEMA.md type 枚举对齐 -->
      <div v-if="!listView" class="legend-bar">
        <span class="legend-item">
          <span class="legend-dot" style="background: var(--graph-entities-readable); box-shadow: 0 0 10px var(--graph-entities-readable)"></span>实体
        </span>
        <span class="legend-item">
          <span class="legend-dot" style="background: var(--graph-concepts-readable); box-shadow: 0 0 10px var(--graph-concepts-readable)"></span>概念
        </span>
        <span class="legend-item">
          <span class="legend-dot" style="background: var(--graph-comparisons-readable); box-shadow: 0 0 10px var(--graph-comparisons-readable)"></span>对比
        </span>
        <span class="legend-item">
          <span class="legend-dot" style="background: var(--graph-queries-readable); box-shadow: 0 0 10px var(--graph-queries-readable)"></span>问答
        </span>
        <span class="legend-item">
          <span class="legend-dot" style="background: var(--graph-qa-readable); box-shadow: 0 0 10px var(--graph-qa-readable)"></span>业务问答
        </span>
        <span class="legend-item">
          <span class="legend-dot" style="background: var(--graph-solutions-readable); box-shadow: 0 0 10px var(--graph-solutions-readable)"></span>方案沉淀
        </span>
      </div>

      <!-- 视图舞台：画布/列表与浮层共用坐标，浮层只覆盖内容区，不遮挡头部工具栏和图例 -->
      <div class="graph-stage">
      <!-- 图谱画布 -->
      <div v-if="!listView" class="graph-canvas-wrapper">
        <StateBlock v-if="loading" state="loading" loading-text="正在构建图谱…" />
        <StateBlock
          v-else-if="loadError"
          state="error"
          :error-text="loadError"
          retry-label="重新加载"
          @retry="loadGraph"
        />
        <StateBlock
          v-else-if="nodeCount === 0"
          state="empty"
          empty-title="还没有图谱数据"
          empty-desc="图谱由页面之间的双向链接生成；知识库还没有页面时，这里自然是空的。"
        >
          <template #action>
            <el-button class="neon-btn" size="small" @click="gotoView('ingest')">去投递资料</el-button>
          </template>
        </StateBlock>
      <div
        ref="containerRef"
        class="graph-canvas"
        v-show="!loading && nodeCount > 0"
        role="region"
        tabindex="0"
        aria-label="知识图谱画布：点击节点查看推荐；选中节点后按 Shift+F10 打开节点操作菜单"
      ></div>
      </div>

      <!-- §12.3-3 列表视图（小屏降级 / 手动切换） -->
      <div v-else class="list-view-wrapper">
        <StateBlock v-if="loading" state="loading" loading-text="正在加载页面列表…" />
        <StateBlock
          v-else-if="loadError"
          state="error"
          :error-text="loadError"
          retry-label="重新加载"
          @retry="loadGraph"
        />
        <StateBlock
          v-else-if="listData.length === 0"
          state="empty"
          empty-title="还没有页面"
          empty-desc="列表视图展示知识库里的页面；库为空时这里没有内容。"
        >
          <template #action>
            <el-button class="neon-btn" size="small" @click="gotoView('ingest')">去投递资料</el-button>
          </template>
        </StateBlock>
      <div v-else class="list-groups">
          <div v-for="group in listData" :key="group.dir" class="list-group hover-glow">
            <div class="group-head">
              <span class="group-dot" :style="{ background: group.color, boxShadow: `0 0 12px ${group.color}` }"></span>
              <span class="group-name">{{ group.dir }}</span>
              <span class="group-count">{{ group.pages.length }} 页</span>
            </div>
      <div class="group-pages">
              <div
                v-for="page in group.pages"
                :key="page.path"
                class="page-item"
                role="button"
                tabindex="0"
                :aria-label="`查看 ${page.name} 的推荐页面`"
                @click="openRecommendations(page.path)"
                @keydown.enter.prevent="openRecommendations(page.path)"
                @keydown.space.prevent="openRecommendations(page.path)"
              >
                <span class="page-name">▸ {{ page.name }}</span>
                <span class="page-links">⟶ {{ page.links }}</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- FR-16-1 右键上下文菜单：仅图谱视图 + 节点上右键时显示 -->
      <div
        v-if="contextMenu.visible && !listView"
        ref="contextMenuRef"
        class="ctx-menu"
        role="menu"
        aria-label="节点操作菜单"
        :style="{ left: contextMenu.x + 'px', top: contextMenu.y + 'px' }"
        @click.stop
        @keydown="handleContextMenuKeydown"
      >
        <div class="ctx-item" role="menuitem" tabindex="-1" @click="openPageInBrowse(contextMenu.pagePath)">
          <el-icon class="ctx-icon"><Document /></el-icon>
          <span>打开页面</span>
        </div>
        <div class="ctx-item" role="menuitem" tabindex="-1" @click="openRecommendations(contextMenu.pagePath)">
          <el-icon class="ctx-icon"><Link /></el-icon>
          <span>查看推荐页面</span>
        </div>
        <div class="ctx-item ctx-close" role="menuitem" tabindex="-1" @click="closeContextMenu(true)">
          <el-icon class="ctx-icon"><Close /></el-icon>
          <span>关闭</span>
        </div>
      </div>

      <!-- FR-16-1 推荐侧边栏：右侧浮层，覆盖图谱右半部分 -->
      <div v-if="selectedPage" class="recommend-panel">
        <div class="recommend-head">
          <div class="recommend-title">
            <el-icon class="recommend-icon"><Lightning /></el-icon>
            <span>推荐页面</span>
          </div>
          <button class="recommend-close" @click="closeRecommendations" aria-label="关闭">
            <el-icon><Close /></el-icon>
          </button>
        </div>
        <div class="recommend-source">
          <span class="source-label">源页面：</span>
          <code class="source-path">{{ selectedPage }}</code>
        </div>
        <StateBlock v-if="recommendLoading" state="loading" compact loading-text="正在寻找相关页面…" />
        <StateBlock
          v-else-if="recommendError"
          state="error"
          compact
          :error-text="recommendError"
          retry-label="重试"
          @retry="openRecommendations(selectedPage)"
        />
        <StateBlock
          v-else-if="recommendations.length === 0"
          state="empty"
          compact
          empty-title="没有找到相关页面"
          empty-desc="推荐依据双链拓扑找「邻近但还没连接」的页面；这个页面暂时没有可推荐的候选。"
        />
        <div v-else class="recommend-list">
          <div
            v-for="rec in recommendations"
            :key="rec.path"
            class="recommend-card"
          >
            <div class="rec-head">
              <span class="rec-title">{{ rec.title }}</span>
              <span class="rec-score" :title="`匹配 ${rec.score} 个维度`">
                <el-icon><StarFilled /></el-icon>{{ rec.score }}
              </span>
            </div>
            <div class="rec-path"><code>{{ rec.path }}</code></div>
            <div class="rec-reasons">
              <span v-for="(reason, idx) in rec.reasons" :key="idx" class="rec-reason">{{ reason }}</span>
            </div>
            <button
              class="neon-btn rec-link-btn"
              :disabled="linkingPath === rec.path"
              @click="createLink(rec.path)"
            >
              {{ linkingPath === rec.path ? '建立中…' : '建立双链' }}
            </button>
          </div>
        </div>
      </div>

      <!-- FR-17 缺口洞察面板：右侧浮层，默认折叠，仅图谱视图显示 -->
      <div v-if="gapOpen && !listView" class="gap-panel">
        <div class="gap-head">
          <div class="gap-title">
            <el-icon class="gap-title-icon"><Warning /></el-icon>
            <span>缺口洞察</span>
          </div>
          <button class="gap-close" @click="gapOpen = false" aria-label="关闭">
            <el-icon><Close /></el-icon>
          </button>
        </div>

        <StateBlock v-if="gapLoading" state="loading" compact loading-text="正在分析页面拓扑…" />
        <StateBlock
          v-else-if="gapError"
          state="error"
          compact
          :error-text="gapError"
          retry-label="重试"
          @retry="loadGaps"
        />
        <div v-else-if="gapInsufficient" class="gap-status">
          <p>页面样本不足（{{ gapInsufficient.pageCount }} 页），暂不足以挖掘结构缺口。</p>
        </div>
        <div v-else-if="gapData" class="gap-body">
          <!-- AI 补全建议：SSE 流式，失败由后端降级为拓扑摘要 -->
          <button
            class="neon-btn gap-ai-btn"
            :disabled="gapAnalyzing"
            @click="analyzeGaps"
          >
            <el-icon class="gap-btn-icon"><MagicStick /></el-icon>
            {{ gapAnalyzing ? 'AI 分析中…' : 'AI 补全建议' }}
          </button>
          <div v-if="gapFallback" class="gap-fallback-tip">LLM 暂不可用，以下为基于拓扑规律的摘要</div>
          <pre v-if="gapSuggestion" class="gap-suggestion">{{ gapSuggestion }}</pre>

          <!-- 孤立节点：点击任意一条定位高亮该节点 -->
          <div v-if="gapData.isolated.length" class="gap-section">
            <div class="gap-section-title">
              孤立节点
              <span class="gap-count">{{ gapData.isolated.length }}</span>
            </div>
            <div class="gap-chips">
              <button
                v-for="p in gapData.isolated"
                :key="p"
                class="gap-chip"
                title="点击定位"
                @click="focusGap([p])"
              >
                <el-icon class="gap-chip-icon"><Aim /></el-icon>{{ shortName(p) }}
              </button>
            </div>
          </div>

          <!-- 低密度社区：点击「定位社区」圈选整个分量 -->
          <div v-if="gapData.lowDensity.length" class="gap-section">
            <div class="gap-section-title">
              低密度社区
              <span class="gap-count">{{ gapData.lowDensity.length }}</span>
            </div>
            <div v-for="(c, i) in gapData.lowDensity" :key="i" class="gap-card">
              <div class="gap-card-meta">{{ c.paths.length }} 页 / {{ c.edgeCount }} 边</div>
              <div class="gap-chips">
                <span
                  v-for="p in c.paths"
                  :key="p"
                  class="gap-tag"
                  role="button"
                  tabindex="0"
                  :aria-label="`定位 ${shortName(p)}`"
                  @click="focusGap([p])"
                  @keydown.enter.prevent="focusGap([p])"
                  @keydown.space.prevent="focusGap([p])"
                >{{ shortName(p) }}</span>
              </div>
              <button class="neon-btn gap-locate" @click="focusGap(c.paths)">定位社区</button>
            </div>
          </div>

          <!-- 同标签缺双链对：点击「定位」同时高亮两端 -->
          <div v-if="gapData.unlinkedPairs.length" class="gap-section">
            <div class="gap-section-title">
              同标签缺双链
              <span
                class="gap-count"
                :title="gapData.truncated ? `共 ${gapData.truncated.unlinkedPairs} 条，仅展示前 ${gapData.unlinkedPairs.length} 条` : undefined"
              >{{ gapData.unlinkedPairs.length }}<template v-if="gapData.truncated">/{{ gapData.truncated.unlinkedPairs }}</template></span>
            </div>
            <div v-for="(pair, i) in gapData.unlinkedPairs" :key="i" class="gap-pair">
              <div class="gap-pair-names">{{ shortName(pair.pathA) }} ↔ {{ shortName(pair.pathB) }}</div>
              <div class="gap-pair-tags">{{ pair.sharedTags.join('、') }}</div>
              <button class="neon-btn gap-locate" @click="focusGap([pair.pathA, pair.pathB])">定位</button>
            </div>
          </div>
        </div>
      </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.graph-page {
  display: flex;
  flex-direction: column;
  /* 高度填满 .content：侧栏布局后顶部导航与页脚已删除，
     让图谱画布视野延展到页面底部 */
  height: 100%;
}

.graph-card {
  position: relative;
  padding: 24px 28px;
  /* flex: 1 让卡片填满 .graph-page 剩余高度，
     替代原 calc(100vh - 220px) 顶部布局下为导航+页脚预留的固定减去值 */
  flex: 1;
  min-height: 480px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* 画布/列表与侧栏共用的内容舞台。
   面板的 absolute 坐标以舞台为基准，避免 340px 浮层压住头部统计、工具栏和图例。 */
.graph-stage {
  position: relative;
  z-index: 1;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

/* 不对称装饰块：旋转极光渐变，营造艺术感 */
.card-deco {
  position: absolute;
  bottom: -60px;
  left: -40px;
  width: 220px;
  height: 220px;
  background: var(--grad-aurora);
  filter: blur(60px);
  opacity: 0.35;
  transform: rotate(-15deg);
  border-radius: 50%;
  pointer-events: none;
  z-index: 0;
}

.graph-head {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 16px;
  margin-bottom: 14px;
  /* 纵向 flex 卡片内的固定区块禁止压缩：空间不足时由画布区（flex:1）消化 */
  flex-shrink: 0;
}

/* 其余横条（提示/引导/小屏降级/图例）同样禁止被 flex 压缩裁剪 */
.graph-hint,
.graph-tour,
.degrade-bar,
.legend-bar {
  flex-shrink: 0;
}

.head-text {
  flex: 1 1 auto;
  /* 防止 flex 收缩把标题压成一字一行（中文 min-content 即单字宽），导致头部竖排撑高、画布无空间 */
  min-width: max-content;
}

.head-tag {
  display: inline-block;
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.18em;
  color: var(--accent-readable, var(--neon-cyan));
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

.graph-stats {
  display: flex;
  gap: 8px;
}

.stat-chip {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  padding: 6px 14px;
  background: var(--bg-glass);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-pill);
  font-family: var(--font-mono);
  font-size: 12px;
}

.chip-num {
  font-size: 15px;
  font-weight: 700;
}

.chip-label {
  font-size: 11px;
  color: var(--text-soft);
}

.grad-cool-text {
  background: var(--grad-cool);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  color: transparent;
}

.grad-fire-text {
  background: var(--grad-fire);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  color: transparent;
}

/* 霓虹按钮：透明底 + 紫色边框 + 悬停发光 */
.neon-btn {
  background: var(--bg-glass) !important;
  border: 1px solid var(--purple-readable) !important;
  color: var(--text-bright) !important;
  font-family: var(--font-mono) !important;
  letter-spacing: 0.05em;
  transition: all 0.3s ease !important;
}

.neon-btn:hover {
  border-color: var(--accent-readable, var(--neon-cyan)) !important;
  box-shadow: var(--glow-cyan) !important;
  color: var(--accent-readable, var(--neon-cyan)) !important;
}

.legend-bar {
  position: relative;
  z-index: 1;
  display: flex;
  gap: 18px;
  padding: 10px 16px;
  margin-bottom: 12px;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-input);
  flex-wrap: wrap;
}

.legend-item {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-family: var(--font-mono);
  color: var(--text-base);
  letter-spacing: 0.04em;
}

.legend-dot {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  display: inline-block;
}

.graph-canvas-wrapper {
  position: relative;
  z-index: 1;
  flex: 1;
  min-height: 0;
  background: var(--bg-scene);
  border: 1px solid var(--accent-readable);
  border-radius: var(--radius-card);
  overflow: hidden;
}

.graph-canvas-wrapper > .state-block {
  height: 100%;
  justify-content: center;
}

/* 画布背景叠加网格，增强赛博空间感 */
.graph-canvas-wrapper::before {
  content: '';
  position: absolute;
  inset: 0;
  background-image:
    linear-gradient(var(--accent-purple-a04) 1px, transparent 1px),
    linear-gradient(90deg, var(--accent-cyan-a03) 1px, transparent 1px);
  background-size: 40px 40px;
  pointer-events: none;
  z-index: 0;
}

.graph-canvas {
  position: relative;
  z-index: 1;
  width: 100%;
  height: 100%;
}

.graph-canvas:focus-visible {
  outline: 2px solid var(--accent-readable, var(--neon-cyan));
  outline-offset: 2px;
}

.graph-loading,
.graph-empty {
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 16px;
  color: var(--text-soft);
}

.loading-text {
  margin: 0;
  font-family: var(--font-mono);
  font-size: 13px;
  color: var(--accent-readable, var(--neon-cyan));
  letter-spacing: 0.1em;
}

.empty-tip {
  margin: 0;
  font-size: 14px;
  color: var(--text-soft);
}

/* §12.3-2 降级提示条：霓虹警示渐变 */
.degrade-bar {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 16px;
  margin-bottom: 12px;
  background: linear-gradient(90deg, var(--accent-pink-a18), var(--accent-purple-a12));
  border: 1px solid var(--pink-readable);
  border-radius: var(--radius-input);
  font-size: 12px;
  font-family: var(--font-mono);
  color: var(--text-bright);
  letter-spacing: 0.03em;
}

.degrade-icon {
  font-size: 15px;
  flex-shrink: 0;
}

.degrade-text {
  flex: 1;
  line-height: 1.5;
}

/* §12.3-3 列表视图：小屏降级 / 手动切换 */
.list-view-wrapper {
  position: relative;
  z-index: 1;
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 4px;
}

.list-groups {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.list-group {
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-card);
  padding: 14px 18px;
  transition: all 0.3s ease;
}

.group-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-bottom: 10px;
  margin-bottom: 10px;
  border-bottom: 1px dashed var(--accent-readable);
}

.group-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  flex-shrink: 0;
}

.group-name {
  flex: 1;
  font-family: var(--font-mono);
  font-size: 14px;
  font-weight: 700;
  color: var(--text-bright);
  letter-spacing: 0.05em;
  text-transform: uppercase;
}

.group-count {
  font-size: 11px;
  font-family: var(--font-mono);
  color: var(--accent-readable, var(--neon-cyan));
  background: var(--accent-cyan-a10);
  border: 1px solid var(--accent-readable);
  padding: 2px 10px;
  border-radius: var(--radius-pill);
}

.group-pages {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.page-item {
  display: flex;
  align-items: center;
  padding: 7px 12px;
  border-radius: 8px;
  cursor: pointer;
  transition: all 0.25s ease;
}

.page-item:hover {
  background: var(--accent-purple-a12);
  transform: translateX(4px);
}

.page-item:focus-visible {
  outline: 2px solid var(--accent-readable, var(--neon-cyan));
  outline-offset: 1px;
  background: var(--accent-purple-a12);
}

.page-name {
  flex: 1;
  font-size: 13px;
  font-family: var(--font-mono);
  color: var(--text-base);
}

.page-links {
  font-size: 11px;
  font-family: var(--font-mono);
  color: var(--accent-readable, var(--neon-cyan));
}

/* FR-16-1 右键上下文菜单：浮层 + 毛玻璃 */
.ctx-menu {
  position: absolute;
  z-index: 20;
  min-width: 180px;
  background: var(--bg-glass);
  backdrop-filter: blur(12px);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-card);
  box-shadow: var(--glow-cyan);
  padding: 6px 0;
  font-family: var(--font-mono);
}

.ctx-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 16px;
  font-size: 13px;
  color: var(--text-base);
  cursor: pointer;
  transition: all 0.2s ease;
}

.ctx-item:hover {
  background: var(--accent-purple-a15);
  color: var(--accent-readable, var(--neon-cyan));
}

.ctx-item:focus-visible {
  outline: 2px solid var(--accent-readable, var(--neon-cyan));
  outline-offset: -2px;
  background: var(--accent-purple-a15);
  color: var(--accent-readable, var(--neon-cyan));
}

.ctx-item.ctx-close:hover {
  color: var(--pink-readable, var(--neon-pink, var(--accent-pink-a70)));
}

.ctx-icon {
  font-size: 14px;
  flex-shrink: 0;
}

/* FR-16-1 推荐侧边栏：右侧浮层，固定宽度，毛玻璃背景 */
.recommend-panel {
  position: absolute;
  top: 16px;
  right: 16px;
  bottom: 16px;
  width: 340px;
  max-width: calc(100% - 32px);
  z-index: 15;
  display: flex;
  flex-direction: column;
  background: var(--bg-glass);
  backdrop-filter: blur(16px);
  border: 1px solid var(--accent-readable);
  border-radius: var(--radius-card);
  box-shadow: var(--glow-cyan);
  overflow: hidden;
}

.recommend-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid var(--purple-readable);
  flex-shrink: 0;
}

.recommend-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-family: var(--font-mono);
  font-size: 14px;
  font-weight: 700;
  color: var(--text-bright);
  letter-spacing: 0.05em;
}

.recommend-icon {
  font-size: 15px;
  color: var(--accent-readable, var(--neon-cyan));
}

.recommend-close {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 1px solid var(--purple-readable);
  background: transparent;
  color: var(--text-soft);
  font-size: 14px;
  cursor: pointer;
  transition: all 0.2s ease;
  display: flex;
  align-items: center;
  justify-content: center;
}

.recommend-close:hover {
  border-color: var(--pink-readable, var(--neon-pink, var(--accent-pink-a70)));
  color: var(--pink-readable, var(--neon-pink, var(--accent-pink-a70)));
  transform: rotate(90deg);
}

.recommend-source {
  padding: 10px 16px;
  font-size: 12px;
  color: var(--text-soft);
  border-bottom: 1px dashed var(--accent-readable);
  flex-shrink: 0;
  word-break: break-all;
}

.source-label {
  font-family: var(--font-mono);
  margin-right: 4px;
}

.source-path {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--accent-readable, var(--neon-cyan));
  background: var(--accent-cyan-a10);
  padding: 2px 6px;
  border-radius: 4px;
}

.recommend-loading,
.recommend-empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  font-family: var(--font-mono);
  font-size: 13px;
  color: var(--text-soft);
  text-align: center;
}

.recommend-list {
  flex: 1;
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.recommend-card {
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-input);
  padding: 12px 14px;
  transition: all 0.25s ease;
}

.recommend-card:hover {
  border-color: var(--accent-readable, var(--neon-cyan));
  box-shadow: var(--glow-cyan);
}

.rec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.rec-title {
  flex: 1;
  font-family: var(--font-mono);
  font-size: 13px;
  font-weight: 700;
  color: var(--text-bright);
  word-break: break-all;
}

.rec-score {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--accent-readable, var(--neon-cyan));
  background: var(--accent-cyan-a10);
  border: 1px solid var(--accent-readable);
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  flex-shrink: 0;
}

.rec-path {
  margin-bottom: 8px;
}

.rec-path code {
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--text-soft);
  word-break: break-all;
}

.rec-reasons {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 10px;
}

.rec-reason {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-base);
  background: var(--accent-purple-a12);
  border: 1px solid var(--purple-readable);
  padding: 2px 8px;
  border-radius: var(--radius-pill);
}

.rec-link-btn {
  width: 100%;
  padding: 6px 12px !important;
  font-size: 12px !important;
}

.rec-link-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

/* ── FR-17 缺口洞察面板 ── */

/* 顶部按钮激活态：蓝色描边，提示面板已打开 */
.gap-active {
  border-color: var(--accent-readable, var(--neon-cyan)) !important;
  color: var(--accent-readable, var(--neon-cyan)) !important;
  box-shadow: var(--glow-cyan) !important;
}

.gap-btn-icon {
  margin-right: 4px;
}

/* T00276：操作按钮图标化——固定方形、去文字内边距，图标居中，交互反馈统一 */
.graph-head .icon-btn {
  width: 30px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.graph-head .icon-btn .el-icon {
  font-size: 15px;
}

/* 持续态徽标：.neon-btn 的 !important 背景/边框会压住普通激活态配色，
   因此再用一个不受按钮配色影响的角标表达「实体子图 / 全图 / 缺口面板仍开启」。 */
.graph-head .neon-btn {
  position: relative;
}

.graph-head .entity-active::after,
.graph-head .all-active::after,
.graph-head .gap-active::after {
  content: '';
  position: absolute;
  top: -2px;
  right: -2px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  pointer-events: none;
}

.graph-head .entity-active::after {
  background: var(--pink-readable, var(--neon-magenta));
  box-shadow: 0 0 6px var(--pink-readable, var(--neon-magenta));
}

.graph-head .all-active::after,
.graph-head .gap-active::after {
  background: var(--accent-readable, var(--neon-cyan));
  box-shadow: 0 0 6px var(--accent-readable, var(--neon-cyan));
}

/* 实体子图 / 全图 / 缺口面板是持续态，必须有可见的开启状态，
   不能只靠 tooltip 文案或面板本身暗示；否则用户无法判断当前是否仍在过滤/全图模式。
   .neon-btn 本身用 !important 锁定了透明底/边框，激活态必须同权重覆盖。 */
.graph-head .neon-btn.entity-active {
  color: var(--pink-readable, var(--neon-magenta)) !important;
  border-color: var(--pink-readable, var(--neon-magenta)) !important;
  background: var(--bg-card-solid, #ffffff) !important;
  box-shadow: var(--glow-magenta) !important;
}

.graph-head .icon-btn.all-active,
.graph-head .icon-btn.gap-active {
  color: var(--accent-readable, var(--neon-cyan)) !important;
  border-color: var(--accent-readable, var(--neon-cyan)) !important;
  /* 激活态描边按控件图形口径 ≥3:1；透到同色 tint 上会被扫描器判成 1.00，
     故用卡片实底承托描边，tint 感由外发光保留。 */
  background: var(--bg-card-solid, #ffffff) !important;
  box-shadow: var(--glow-cyan) !important;
}

/* T00276：类型筛选条收窄——固定窄宽减少冗余空间，选项仍完整可点 */
.graph-head .graph-type-select {
  width: 118px;
  flex-shrink: 0;
}

/* T00276：实体子图激活态——与缺口洞察 gap-active 同风格，主题高亮反馈 */
.entity-active {
  border-color: var(--pink-readable, var(--neon-magenta)) !important;
  color: var(--pink-readable, var(--neon-magenta)) !important;
  box-shadow: var(--glow-magenta, 0 0 12px rgba(255, 64, 129, 0.35)) !important;
}

/* T02464（G1）：查看全图激活态——青色高亮，与实体子图呼应 */
.all-active {
  border-color: var(--accent-readable, var(--neon-cyan, #00f5ff)) !important;
  color: var(--accent-readable, var(--neon-cyan, #00f5ff)) !important;
  box-shadow: var(--glow-cyan, 0 0 12px rgba(0, 245, 255, 0.35)) !important;
}

/* T02464（G1）：精简态提示条 */
.graph-hint {
  margin: 8px 2px 0;
  font-size: 12px;
  color: var(--text-soft, #888);
  line-height: 1.4;
}
.graph-hint b {
  color: var(--accent-readable, var(--neon-cyan, #00f5ff));
}

/* 面板：右侧浮层，与推荐面板同风格的毛玻璃卡片 */
.gap-panel {
  position: absolute;
  top: 16px;
  right: 16px;
  bottom: 16px;
  width: 340px;
  max-width: calc(100% - 32px);
  z-index: 15;
  display: flex;
  flex-direction: column;
  background: var(--bg-glass);
  backdrop-filter: blur(16px);
  border: 1px solid var(--pink-readable);
  border-radius: var(--radius-card);
  box-shadow: var(--glow-cyan);
  overflow: hidden;
}

.gap-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid var(--purple-readable);
  flex-shrink: 0;
}

.gap-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-family: var(--font-mono);
  font-size: 14px;
  font-weight: 700;
  color: var(--text-bright);
  letter-spacing: 0.05em;
}

.gap-title-icon {
  font-size: 15px;
  color: var(--pink-readable, var(--neon-magenta, var(--accent-magenta-a70)));
}

.gap-close {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 1px solid var(--purple-readable);
  background: transparent;
  color: var(--text-soft);
  font-size: 14px;
  cursor: pointer;
  transition: all 0.2s ease;
  display: flex;
  align-items: center;
  justify-content: center;
}

.gap-close:hover {
  border-color: var(--pink-readable, var(--neon-pink, var(--accent-pink-a70)));
  color: var(--pink-readable, var(--neon-pink, var(--accent-pink-a70)));
  transform: rotate(90deg);
}

/* 加载 / 数据不足占位 */
.gap-status {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  font-family: var(--font-mono);
  font-size: 13px;
  color: var(--text-soft);
  text-align: center;
}

.gap-status p {
  margin: 0;
  line-height: 1.7;
}

/* 主体滚动区 */
.gap-body {
  flex: 1;
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

/* AI 建议按钮 */
.gap-ai-btn {
  width: 100%;
  padding: 8px 12px !important;
  font-size: 12px !important;
}

.gap-ai-btn:disabled {
  opacity: 0.6;
  cursor: progress;
}

.gap-fallback-tip {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--accent-magenta-a70);
  padding: 6px 10px;
  background: var(--accent-magenta-a12);
  border: 1px dashed var(--pink-readable);
  border-radius: var(--radius-input);
}

/* 建议文本：等宽、可换行、保留换行 */
.gap-suggestion {
  margin: 0;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.8;
  color: var(--text-base);
  white-space: pre-wrap;
  word-break: break-word;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-input);
  padding: 10px 12px;
}

/* 缺口分区 */
.gap-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.gap-section-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 700;
  color: var(--text-bright);
  letter-spacing: 0.04em;
}

.gap-count {
  font-size: 11px;
  color: var(--accent-readable, var(--neon-cyan));
  background: var(--accent-cyan-a10);
  border: 1px solid var(--accent-readable);
  padding: 2px 8px;
  border-radius: var(--radius-pill);
}

.gap-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

/* 孤立节点 chip：可点击定位 */
.gap-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-base);
  background: var(--accent-pink-a12);
  border: 1px solid var(--pink-readable);
  border-radius: var(--radius-pill);
  padding: 3px 10px;
  cursor: pointer;
  transition: all 0.2s ease;
}

.gap-chip:hover {
  border-color: var(--pink-readable, var(--neon-pink, var(--accent-pink-a70)));
  color: var(--pink-readable, var(--neon-pink, var(--accent-pink-a70)));
  box-shadow: 0 0 12px var(--accent-pink-a40);
}

.gap-chip-icon {
  font-size: 11px;
}

/* 低密度社区卡片 */
.gap-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-input);
  padding: 10px 12px;
}

.gap-card-meta {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--accent-readable, var(--neon-cyan));
}

.gap-tag {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-soft);
  background: var(--accent-purple-a10);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-pill);
  padding: 2px 8px;
  cursor: pointer;
  transition: all 0.2s ease;
}

.gap-tag:hover {
  color: var(--accent-readable, var(--neon-cyan));
  border-color: var(--accent-readable, var(--neon-cyan));
}

.gap-tag:focus-visible {
  outline: 2px solid var(--accent-readable, var(--neon-cyan));
  outline-offset: 1px;
  color: var(--accent-readable, var(--neon-cyan));
}

/* 定位按钮 */
.gap-locate {
  align-self: flex-start;
  padding: 3px 10px !important;
  font-size: 11px !important;
}

/* 同标签缺双链对 */
.gap-pair {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-input);
  padding: 8px 12px;
}

.gap-pair-names {
  flex: 1;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-bright);
  word-break: break-all;
}

.gap-pair-tags {
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--accent-readable, var(--neon-cyan));
  background: var(--accent-cyan-a10);
  border: 1px solid var(--accent-readable);
  padding: 2px 8px;
  border-radius: var(--radius-pill);
}

/* T02464（G4/R-C5-4）：视图分段控件——显式切图谱/列表 */
.seg-control {
  display: inline-flex;
  flex-shrink: 0;
  padding: 3px;
  background: var(--bg-scene);
  border: 1px solid var(--purple-readable);
  border-radius: var(--radius-pill);
  font-family: var(--font-mono);
  font-size: 12px;
  transition: all 0.25s ease;
}

.seg-control button {
  border: none;
  background: transparent;
  color: var(--text-soft);
  padding: 4px 14px;
  border-radius: var(--radius-pill);
  cursor: pointer;
  transition: all 0.25s ease;
  letter-spacing: 0.05em;
}

.seg-control button:hover:not(.active) {
  color: var(--accent-readable, var(--neon-cyan));
}

.seg-control button.active {
  /* T04472 #6：青面亮端压白字实测 1.34~2.70，8/8 主题全线不达 AA → 用面级配对 token */
  background: var(--on-cool-bg);
  color: var(--on-cool-fg);
  box-shadow: var(--glow-cyan);
}

/* T02464（G2/R-C5-3）：按钮内图标与文字的间距（仅带文字的按钮生效） */
.graph-head .neon-btn .btn-text {
  margin-left: 4px;
  font-size: 12px;
}

/* T02464（G2/R-C5-2）：搜索并定位节点下拉——留出足够宽度便于过滤长路径名 */
.graph-head .graph-search-select {
  width: 220px;
  flex-shrink: 0;
}

/* T02464（G2/R-C5-3）：首次进入的一次性操作提示横幅 */
.graph-tour {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 8px 2px 0;
  padding: 10px 16px;
  background: linear-gradient(90deg, var(--accent-cyan-a12), var(--accent-purple-a10));
  border: 1px solid var(--accent-readable);
  border-radius: var(--radius-input);
  font-size: 12px;
  color: var(--text-base);
  line-height: 1.5;
}

.tour-icon {
  font-size: 16px;
  color: var(--accent-readable, var(--neon-cyan));
  flex-shrink: 0;
}

.tour-text {
  flex: 1;
}

.tour-text b {
  color: var(--accent-readable, var(--neon-cyan));
}

.tour-close {
  flex-shrink: 0;
  border: 1px solid var(--purple-readable);
  background: transparent;
  color: var(--text-bright);
  font-family: var(--font-mono);
  font-size: 12px;
  padding: 4px 12px;
  border-radius: var(--radius-pill);
  cursor: pointer;
  transition: all 0.2s ease;
}

.tour-close:hover {
  border-color: var(--accent-readable, var(--neon-cyan));
  color: var(--accent-readable, var(--neon-cyan));
  box-shadow: var(--glow-cyan);
}

/* 窄屏适配：面板占满宽度 */
@media (max-width: 768px) {
  .recommend-panel,
  .gap-panel {
    left: 8px;
    right: 8px;
    top: 8px;
    bottom: 8px;
    width: auto;
    max-width: none;
  }
}
</style>
