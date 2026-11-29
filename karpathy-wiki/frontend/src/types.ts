// SSE 事件相关类型定义
// 后端按 step 推送进度，这里保持与后端字段对齐

// 后端 TOOL_STEP_MAP 与工作流阶段实际推送的 step 全集（原先缺 update_index/update_log/generate_tags，
// 时间线里这些步只能按字面量比较，改一处就漏一处）。
export type CompileStep =
  | 'archive'
  | 'read_schema'
  | 'extract'
  | 'generate_page'
  | 'update_index'
  | 'update_log'
  | 'generate_tags'
  | 'finalize';

// interrupted：刷新/恢复时仍停在 running 的行降级而来。不能留 running（转圈永不收口），
// 也不能报 error（连接断了不代表编译失败，任务可能仍在服务端跑完）。
export type StepStatus = 'running' | 'done' | 'error' | 'interrupted';

export interface ProgressData {
  step: CompileStep;
  status: StepStatus;
  message: string;
  // generate_page 步骤会附带生成的页面信息；done 事件可能带 cached 标识
  // 批量编译场景下扩展 fileIndex/fileCount/fileName，单文件编译时为 undefined
  // path/title 保持可选：与后端 ProgressEvent.data 对齐（BR-026）
  // archive 步骤仅含 path，done 步骤含 path+cached，page 事件才同时含 path+title
  data?: {
    path?: string;
    title?: string;
    cached?: boolean;
    fileIndex?: number;
    fileCount?: number;
    fileName?: string;
    rejected?: Array<{ name: string; reason: string }>;
    // T03591：失败事件回带的 raw/ 存档路径，用于「免上传重试」
    rawPath?: string;
    retryable?: boolean;
  };
  // T03591：失败是否值得重试（限流/超时/服务不可用 = true）
  retryable?: boolean;
}

export interface DoneData {
  pages: string[];
  indexUpdated: boolean;
  // §11.2 增量编译：命中缓存时后端会带 cached=true
  cached?: boolean;
}

// §12.3-7 热加载响应（POST /api/config/reload）
export interface ReloadResult {
  ok: boolean;
  applied: {
    model: string;
    maxSteps: number;
    tokenBudget: number;
    staleDays: number;
  };
  requireRestart: string[];
  /**
   * T02467：与 requireRestart 同序的可读条目（中文名 + 为什么要重启），来自服务端
   * config-effects 登记表。老后端可能不返回，消费方需回落到 requireRestart + 本地登记表查名。
   */
  restartHints?: Array<{ key: string; label: string; reason: string }>;
}

// §11.2 断点续传：历史编译任务摘要（GET /api/compile/runs）
export interface RunSummary {
  runId: string;
  status: 'done' | 'failed' | 'running';
  step: number;
  tokenUsed: number;
  startedAt: string;
}

// §12.3-8 日志条目（GET /api/compile/runs/:runId/log）
export interface RunLogEntry {
  ts: string;
  runId: string;
  step: number;
  event: 'step' | 'done' | 'error';
  tool?: string;
  tokenUsed?: number;
  message: string;
  error?: string;
}

// 时间线中展示的单条记录
export interface TimelineItem {
  step: CompileStep;
  status: StepStatus;
  message: string;
  page?: { path: string; title: string };
  timestamp: number;
}

// 投递载荷：文件用 FormData，URL/文本走 JSON
// T05721：URL 爬取结果的逐页编译载荷。每项对应一个解析出的源页面，是独立编译单元；
// name 由前端生成且全局唯一（序号前缀），markdown 与 combinedMarkdown 中该页片段同源。
export interface UrlPageCompileItem {
  name: string;
  markdown: string;
}
export interface UrlPageCompilePayload {
  pages: UrlPageCompileItem[];
}

export type IngestPayload = FormData | { type: 'url' | 'text'; content: string } | UrlPageCompilePayload;

// 批量编译相关类型

// 批量编译开始事件 (batch_start) 数据
export interface BatchStartData {
  fileCount: number;
  rejected: Array<{ name: string; reason: string }>;
}

// 单个文件的批量编译分组：包含该文件的所有时间线项与状态
export interface BatchFileGroup {
  fileIndex: number;
  fileName: string;
  status: 'pending' | 'running' | 'done' | 'error' | 'cancelled';
  timeline: TimelineItem[];
  pages: Array<{ path: string; title: string }>;
  errorMessage?: string;
  // T03591 重试：失败事件回带的存档路径与可重试语义；attempts 记录重试次数（保留可追溯性）
  rawPath?: string;
  retryable?: boolean;
  attempts?: number;
}

// Element Plus UploadFile 兼容类型（避免直接引入复杂类型）
export interface UploadFileLike {
  raw: File | null;
  name: string;
}

// ===== query 问答相关类型 =====

// 单条问答记录（对话历史中的一轮）
export interface ChatMessage {
  id?: string;
  role: 'user' | 'assistant';
  content: string;
  // assistant 消息可能附带引用页面
  refs?: string[] | Reference[];
  followups?: string[];
  thinking?: ThinkingStep[];
  feedback?: 'up' | 'down';
  createdAt?: string;
  // §5.1 L-7 归档所需：done 事件附带的会话 ID 与消息索引
  sessionId?: string;
  messageIndex?: number;
  // 线程隔离键：本条消息所属问答线程（与 sessionId 同源，1 线程 1 会话）。
  // 用于后续问答续接本地记忆，以及归档时定位线程会话。
  threadId?: string;
  // 是否已归档
  archived?: boolean;
  // 问答生成状态（FR-RM-09 问答状态持久化/断点续答）：
  // - 'complete'：正常完成（done 事件最终落盘）；缺省亦视为 complete
  // - 'streaming'：生成中（切页/刷新时被持久化的中间态），刷新重载后触发自动续答
  // - 'interrupted'：用户主动停止/超时停止，重载后不自动续答（保留 [已停止]/[已超时] 部分答案）
  // - 'error'：生成出错，重载后不自动续答（保留 [出错] 部分答案）
  // 仅用于本地 IndexedDB 暂存与续答判定，不回传后端。
  status?: 'complete' | 'streaming' | 'interrupted' | 'error';
  // 超时中断标记：reason==='timeout' 时由 bufStopLoading 置位，用于前端在超时 assistant
  // 消息下方常驻渲染"确认重发"按钮（区别于 hover 工具栏的"重新生成"）。
  // 随 IndexedDB 持久化，刷新重载后该标记仍保留，超时消息可持续提供重发入口。
  timedOut?: boolean;
  // FR-09-2 多模态输出（mindmap/faq/timeline），作为独立卡片渲染在主答案之后
  multimodal?: MultimodalOutput;
  // v3 图像生成结果：独立于 multimodal，通过 SSE image 事件推送
  image?: { url: string; alt: string; archivePath?: string };
  // v3 PPT 生成结果：Marp Markdown 源码，通过 SSE ppt 事件推送
  // pptxUrl: 原生 .pptx 下载地址（可选，生成失败时为 undefined，前端据此隐藏下载按钮）
  ppt?: { markdown: string; title: string; archivePath: string; pptxUrl?: string };
  // §X-1 步骤级追踪：本条 assistant 消息对应的 harness runId。前端凭此调
  //   GET /api/query/runs/:runId 拉取每步耗时分解（llmMs/toolMs/tokens/toolNames），
  //   定位 143s/282s 级长耗时瓶颈。降级链兜底路径（search fallback）无此字段。
  runId?: string;
  // X-2 可恢复流式：本条 assistant 消息对应的 manager runId（后端 StreamRunManager 分配）。
  // 首连 open 事件携带，前端在 SSE 异常断开（刷新/断网）时凭此调 POST /api/query?resume=<id>
  // 重连继续接收同一响应。仅当后端 enableResumableStream=true 时服务端下发，否则不存在。
  managerRunId?: string;
  // FR-23 思考过程折叠：模型正文 <think>…</think> 的内容（流式解析器分流产出）。
  // 非空时消息顶部渲染折叠面板（纯文本+换行）；无思考输出时缺省 → 面板零渲染。
  modelThinking?: string;
}

// ===== FR-19 引用信号（与后端 types.ts RefSignal 对齐，type-sync-rule）=====
// 后端 query 降级链把 string[] refs 升级为携带三信号（权威/完整/复核）+ 时效的对象，
// 前端经 bufSetRefs 组装进 Reference.signals，RefsList 据此渲染图标与 stale 标记。
export type RefAuthority = 'high' | 'medium' | 'low' | 'unknown';
export type KnowledgeStatus = 'ok' | 'stale' | 'unknown';
export interface RefSignals {
  // source 类别经 config.json refs.authorityMap 映射的权威度
  authority: RefAuthority;
  // 页面完整度（正文非空）
  confidence: boolean;
  // 是否已人工复核（存在 reviewed_at）
  review: boolean;
  // 时效状态（FR-18）
  knowledgeStatus: KnowledgeStatus;
}

export interface Reference {
  path?: string;
  url?: string;
  title: string;
  snippet: string;
  source: 'vault' | 'web';
  citeIndex: number;
  // FR-19 引用信号（仅 vault 引用带；web 引用无信号）
  signals?: RefSignals;
}

// ===== 意图澄清类型（与后端 ClarificationPayload 对齐，type-sync-rule）=====
// 后端检测到用户问题存在歧义时，通过 SSE clarify 事件下发本结构；
// 前端据此渲染澄清卡片，用户选择某个解读（或按推荐直接回答）后携带
// clarifyId + choiceIndex 重发同一问题，后端再基于确认的意图继续检索回答。
export interface ClarificationOption {
  index: number;
  label: string;
  description: string;
}

export interface Clarification {
  id: string;
  round: number;
  maxRounds: number;
  question: string;
  prompt: string;
  interpretations: ClarificationOption[];
  recommendedIndex: number;
  // 归属线程 id：选择解读后重发时必须携带同一 threadId（后端做 clarifyId 线程归属校验，
  // 否则视为新提问重新检测、轮次计数失效）。clarify 事件由后端附带。
  threadId?: string;
}

export interface ThinkingStep {
  // 字面量联合类型，后端 SSE thinking 事件的 phase 取值
  // NOSONAR: S6571 误报，无 string 类型覆盖字面量
  phase: 'thinking' | 'tool_call' | 'composing';
  message: string;
  tool?: string;
  args?: Record<string, unknown>;
  ts: string;
}

export interface Attachment {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  blob: Blob;
  thumbnail: Blob;
}

export interface ConversationRecord {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  isPinned: boolean;
  preview: string;
  messages: ChatMessage[];
  // 线程隔离键：该会话关联的问答线程（本地记忆/会话上下文的归属）。可选，老数据/旧版无此字段。
  threadId?: string;
  // 本地多账户隔离键（FR-RM-06）：会话归属的用户 id（= authStore.user.id）。
  // 老数据/升级前无此字段，读取时按「ownerId 缺失即归属当前用户」兼容，避免历史会话丢失。
  ownerId?: string;
  // 未读标记（会话状态图标用）：会话在用户「未正在查看」时完成更新（如后台生成结束），
  // 标记为未读，直到用户打开该会话（markRead 复位）。用于历史列表「已完成未读」状态动画。
  unread?: boolean;
}

// SSE answer 事件数据
export interface AnswerChunkData {
  text: string;
}

// SSE refs 事件数据
// §5.2 扩展 webRefs：与本地 refs 并行返回，渲染为外部链接
export interface RefsData {
  refs: string[];
  webRefs?: Array<{ title: string; url: string; snippet: string }>;
}

// ===== §X-1 步骤级追踪类型 =====
// 与后端 GET /api/query/runs/:runId 响应对齐（api/src/routes/runs.ts）。

// 单步耗时分解：定位长耗时瓶颈（LLM 调用 ms vs 工具执行 ms vs token 消耗 vs 调用工具名）
export interface QueryRunTiming {
  step: number;
  llmMs: number;
  toolMs: number;
  tokens: number;
  toolNames: string[];
}

// 单次问答运行的完整 trace：每步分解 + 聚合总耗时 + 事件溯源序列
export interface QueryRunTrace {
  runId: string;
  task: string;
  status: string;
  step: number;
  tokenUsed: number;
  startedAt: string;
  timings: QueryRunTiming[];
  totalLlmMs: number;
  totalToolMs: number;
  totalMs: number;
  events: unknown[];
}

// ===== 知识浏览相关类型 =====

// Vault 目录树节点（与后端 TreeNode 对齐）
export interface TreeNode {
  name: string;
  path: string;
  type: 'file' | 'dir';
  children?: TreeNode[];
}

// 文件内容响应（GET /api/files）
export interface FileContent {
  content: string;
  frontmatter: Record<string, unknown>;
  body: string;
  // T04554：坏 frontmatter 页返回 200 + 单行原因，正文仍可读；详情页据此显示警示。
  frontmatter_error?: string;
}

// FR-11 扁平化页面项（GET /api/files/pages）：用于看板视图按 type 分列、日历视图按 created 分组
export interface PageItem {
  path: string;
  name: string;
  dir: string;
  frontmatter: Record<string, unknown>;
  // FR-18 知识时效派生状态（'ok' | 'stale' | 'unknown'）：后端 /files/pages 注入，Browse 角标据此渲染
  knowledge_status?: string;
}

// FR-10-1 待审核 AI 标签页面（GET /api/tags/pending）
export interface PendingTagPage {
  path: string;
  title: string;
  aiTags: string[];
  existingTags: string[];
}

// FR-14-2 Prompt 文件元信息（GET /api/prompts）
export interface PromptFile {
  name: string;
  label: string;
  description: string;
}

// FR-14-2 试运行进度事件（POST /api/prompts/test-run，SSE）
// 与后端 ProgressEvent 对齐：progress/page/done/error 四类事件复用同一接口
export interface PromptTestRunEvent {
  step: string;
  status: 'running' | 'done' | 'error';
  message: string;
  data?: {
    path?: string;
    title?: string;
    cached?: boolean;
  };
}

// 图谱数据（GET /api/graph）
export interface GraphData {
  nodes: string[];
  edges: Array<{ from: string; to: string }>;
}

// 体检报告（POST /api/health-check）
export interface HealthReport {
  orphans: string[];
  brokenLinks: Array<{ from: string; to: string }>;
  stale: string[];
  // FR-18：知识时效过期页面（knowledge_status=stale 的 dated 页面，区别于 stale 的 lastModified 语义）
  knowledgeStale: string[];
  // T04554：坏 frontmatter 页的可见清单（与后端 HealthReport 镜像）
  frontmatterErrors: Array<{ path: string; reason: string }>;
}

// 仪表盘统计（GET /api/stats）
export interface StatsData {
  totalPages: number;
  totalLinks: number;
  dirCounts: Record<string, number>;
  recentLog: string;
  // O4：后端运行态内存快照（可选——老版本后端不返回该字段）
  process?: {
    pid: number;
    nodeVersion: string;
    uptimeSec: number;
    memoryMb: {
      rss: number;
      heapUsed: number;
      heapTotal: number;
      external: number;
      arrayBuffers: number;
      heapLimit: number;
    };
    heapUsedRatio: number;
    resources: Record<string, number>;
    sampledAt: string;
  };
  // O7：派生缓存命中率与重算耗时（可选——老版本后端不返回）
  caches?: Record<string, {
    hits: number;
    misses: number;
    lastComputeMs: number;
    lastSignature: string;
    lastComputedAt: number;
    ttlMs: number;
  }>;
  // O7：FTS5 索引最近一次增量同步结果（未同步过时为 null）
  searchIndex?: {
    indexedPages: number;
    updatedPages: number;
    removedPages: number;
    durationMs: number;
    syncedAt: string;
  } | null;
}

// ===== SCHEMA 与配置相关类型 =====

// SCHEMA 内容响应（GET /api/schema）
export interface SchemaContent {
  content: string;
}

// 定根后失效的绝对路径（T04558 后端只探测不改写，经 GET /api/config 透出）
export interface ConfigPathWarning {
  field: string;
  path: string;
  reason: string;
}

// 配置响应（GET /api/config，API Key 脱敏）
// batch/logging 字段与后端 AppConfig.batch/logging 对齐（type-sync-rule BR-026）
export interface ConfigData {
  vaultPath: string;
  adapter: string;
  llm: {
    provider: string;
    baseUrl: string;
    model: string;
    apiKeyRef: string;
    apiKeySet: boolean;
    // §真流式默认值（与后端 AppConfig.llm.stream 对齐）
    stream: boolean;
  };
  budget: { maxSteps: number; tokenBudget: number };
  server: { host: string; port: number };
  localOnly: boolean;
  healthCheck: { staleDays: number };
  batch: {
    allowedExtensions: string[];
    maxBatchSize: number;
    maxFileSizeMb: number;
  };
  logging: {
    level: string;
    enableRequestLog: boolean;
  };
  // 子智能体（多步 Agent）开关：与后端 AppConfig.enableSubAgents 对齐，默认关闭。
  enableSubAgents?: boolean;
  // T04579：路径失效告警（服务端只告警不改写），配置页顶部据此渲染警示条
  pathWarnings?: ConfigPathWarning[];
}

// ===== 工具配置类型（与后端 types.ts 对齐，type-sync-rule）=====

export interface McpServerEntry {
  name: string;
  transport: 'stdio' | 'sse' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  // RPC 超时（ms），per-server 覆盖 tools.mcpTimeoutMs
  timeoutMs?: number;
  enabled: boolean;
  // 懒加载触发关键词（小写匹配，任一命中即启用）——后端 scene-router 用，
  // 前端必须一起镜像：配置保存是整份回传，镜像里没有的键在 JSON 模式重建后会丢
  triggerKeywords?: string[];
  // 懒加载占位工具（后端 registry 据此注册占位工具，避免预先握手）
  placeholderTools?: Array<{
    name: string;
    description: string;
    parameters?: object;
  }>;
}

export interface CliToolEntry {
  name: string;
  command: string;
  argsTemplate?: string;
  description: string;
  timeoutMs?: number;
  enabled: boolean;
}

export interface SceneRule {
  name: string;
  keywords: string[];
  tools: string[];
  enabled: boolean;
}

export interface ToolsConfig {
  mcpServers: McpServerEntry[];
  cliTools: CliToolEntry[];
  scenes: SceneRule[];
  routerMode: 'keyword' | 'auto';
  // MCP JSON-RPC 请求全局默认超时（ms），per-server 可用 McpServerEntry.timeoutMs 覆盖
  mcpTimeoutMs?: number;
}

// ===== 体检修复相关类型 =====

// §4.6 一键修复请求体
export interface FixRequest {
  issueType: 'broken_link' | 'orphan';
  target: { from: string; to: string } | string;
}

// 修复进度事件（SSE progress/fixed/done/ineffective 通用结构）
export interface FixProgressEvent {
  step: string;
  status: 'running' | 'done' | 'error';
  message: string;
  tool?: string;
  data?: { path?: string; harnessSteps?: number; tokens?: number; category?: string; retryable?: boolean };
  // T02954：单修复定点复检裁定；ineffective 事件为 false
  resolved?: boolean;
  // T04563：批量失败项的失败类别与可重试性（认证失败/413/预算耗尽为 false）
  retryable?: boolean;
  category?: string;
}

// 批量修复请求体：items 为单个修复任务的有序列表，后端串行执行。
// issueKeys 可选，与 items 一一对应，用于日志与按钮状态联动。
export interface BatchFixRequest {
  items: FixRequest[];
  issueKeys?: string[];
}

// 批量修复 SSE 事件：在 FixProgressEvent 基础上附带定位信息。
// - issueIndex/totalIssues：当前问题在批次中的位置，前端显示 "3/10"
// - issueKey：稳定 key（如 "orphan:foo.md"），与列表项 key 对应
// - issueDone：当前问题是否已结束（done/error），前端据此更新单项状态
export interface BatchFixProgressEvent extends FixProgressEvent {
  issueIndex: number;
  totalIssues: number;
  issueKey: string;
  issueDone: boolean;
}

// 批量修复 batch_done 事件载荷：附统计信息
// T02922：「已处理」与「已消解」分开——successCount 是复检确认消解的数，
// ineffectiveCount 是流程跑完但复检未确认消解的项
export interface BatchDoneEvent extends FixProgressEvent {
  totalIssues: number;
  successCount: number;
  failCount: number;
  ineffectiveCount?: number;
}

// ===== T02466（PRD R-F2）批量修复后台作业 =====
// 与 api/src/workflows/batch-fix-job.ts 的快照对应（响应里已裁掉 items 大数组）

export type BatchFixJobStatus = 'running' | 'paused' | 'canceled' | 'completed';

export interface BatchFixFailedItem {
  issueKey: string;
  message: string;
  // T04563：缺省（旧快照）按可重试降级；false 表示认证/413/预算等需人工处理
  retryable?: boolean;
  category?: string;
}

export interface BatchFixJobSnapshot {
  jobId: string;
  status: BatchFixJobStatus;
  total: number;
  doneCount: number;
  // 已消解：流程成功且定点复检确认问题消失（与 doneKeys 一一对应）
  successCount: number;
  failCount: number;
  // T02922：流程跑完但复检未确认消解（LLM 没报错，问题仍在）
  ineffectiveCount: number;
  ineffective: BatchFixFailedItem[];
  currentIssueKey: string;
  pauseRequested: boolean;
  startedAt: number;
  updatedAt: number;
  elapsedMs: number;
  avgMsPerIssue: number;
  // T02924：每项平均模型往返次数（样本不足时为标定默认值）
  avgStepsPerIssue: number;
  doneKeys: string[];
  failed: BatchFixFailedItem[];
  nextIndex: number;
}

// 启动前量化估算（T02924 口径）：
//   llmCalls = 项数 × 每项平均 step 数（模型往返次数，不是「1 项 1 次」）；
//   basis: default 无样本（用实测标定兜底）/ measured-low 样本 1~4（仅供参考）/ measured ≥5。
export interface BatchFixEstimate {
  count: number;
  llmCalls: number;
  avgStepsPerIssue: number;
  avgMsPerIssue: number;
  avgTokensPerIssue: number;
  tokens: number;
  samples: number;
  estimatedMs: number;
  estimatedMinMs: number;
  estimatedMaxMs: number;
  estimatedMinutes: number;
  basis: 'default' | 'measured-low' | 'measured';
}

// ===== 全文检索相关类型 =====

// §5.1 搜索命中结果
export interface SearchHit {
  path: string;
  title: string;
  snippet: string;
  hits: number;
  // T04560：加权相关性分（后端排序主键）。前端不参与排序，故可选——
  // 移动端已不再展示命中数，此处只为契约透明，避免「后端多给一个字段」被当成漂移。
  score?: number;
}

// 搜索响应（GET /api/search）
export interface SearchResponse {
  hits: SearchHit[];
  total: number;
}

// ===== SCHEMA 版本历史相关类型 =====

// Git 提交记录（GET /api/schema/history）
export interface SchemaCommit {
  hash: string;
  date: string;
  message: string;
  author: string;
}

// Diff 行（GET /api/schema/diff）
export interface DiffLine {
  type: 'add' | 'del' | 'context';
  content: string;
  oldLine?: number;
  newLine?: number;
}

// 版本历史响应
export interface SchemaHistoryResponse {
  commits: SchemaCommit[];
  gitEnabled: boolean;
}

// 版本对比响应
export interface SchemaDiffResponse {
  lines: DiffLine[];
  hasChanges: boolean;
}

// ===== 问答归档相关类型 =====

// 上下文记忆治理统计（与后端 api/src/engine/context-governor.ts 的 GovernorStats 对齐）；
// done 事件回传，便于前端/运维观测压缩/清理/淘汰效果。
export interface GovernorStats {
  inputTokens: number;
  outputTokens: number;
  inputMessages: number;
  outputMessages: number;
  removedDuplicates: number;
  removedLowValue: number;
  compressedTurns: number;
  evictedMessages: number;
  reordered: boolean;
  triggered: boolean;
  summaryChars: number;
}

// done 事件附带的会话信息（供归档用）
// 字段与后端 send('done', { threadId, sessionId, messageIndex, governor }) 对齐；
// threadId/governor 为向后兼容的加法字段，旧前端忽略不影响归档。
export interface QaSessionInfo {
  sessionId: string;
  messageIndex: number;
  threadId?: string;
  governor?: GovernorStats | null;
}

// 归档响应
export interface ArchiveResult {
  ok: boolean;
  path: string;
}

// ===== 内网穿透相关类型 =====

// 隧道启动失败记录（T02469 / PRD §11 T1）
// 后端把 boot（开机自启）与 manual（用户点启动）两路的失败都留在内存里，
// 由 status 透出 —— 否则刷新一次页面失败原因就没了，等于没有提示。
export interface TunnelStartError {
  message: string;
  /** 失败时间戳（ms）：告警条要说「几点失败的」，旧失败不能冒充刚发生的 */
  at: number;
  provider: string;
  source: 'boot' | 'manual';
}

// 隧道运行状态（GET /api/tunnel/status）
export interface TunnelStatus {
  status: 'running' | 'stopped';
  publicUrl: string | null;
  provider: string;
  /** 最近一次启动失败；null 表示没有待处理的失败 */
  lastStartError?: TunnelStartError | null;
}

// 前置条件自检单项（GET /api/tunnel/prerequisites，T02469 / PRD §11 T4）
export type TunnelPrereqState = 'ok' | 'fail' | 'unknown';
export type TunnelPrereqFocus =
  | 'binary'
  | 'login'
  | 'magicDns'
  | 'funnelAuth'
  | 'wizard'
  | 'authtoken'
  | 'port';

export interface TunnelPrereqItem {
  id: string;
  label: string;
  state: TunnelPrereqState;
  /** 实测到的事实（成功时也写，让用户知道「凭什么说满足」） */
  detail: string;
  /** 未满足/待确认时的处理指引 */
  fix: string;
  focus: TunnelPrereqFocus;
  fixUrl?: string;
}

export interface TunnelPrereqResult {
  provider: string;
  checkedAt: number;
  items: TunnelPrereqItem[];
  allSatisfied: boolean;
}

// 隧道 provider 联合类型（与后端 TunnelConfig.provider 对齐）
export type TunnelProvider = 'cloudflare' | 'cpolar' | 'tailscale';

// 隧道配置响应（GET /api/tunnel/config，authtoken/certFile 脱敏）
// certFile 含敏感凭证仅返回是否已配置，路径不回显
export interface TunnelConfigData {
  provider: TunnelProvider;
  localPort: number;
  // T02912：「自动」复选框用它显示实际继承的服务端口（localPort=0 仍表示自动，哨兵语义在存储侧）
  serverPort?: number;
  cpolarAuthtokenMasked: string;
  cpolarAuthtokenConfigured: boolean;
  binaryPath: string;
  autoStart: boolean;
  // Cloudflare Named Tunnel 字段
  tunnelMode: 'quick' | 'named';
  tunnelName: string;
  tunnelId: string;
  credentialsFile: string;
  hostname: string;
  certFileConfigured: boolean;
}

// 隧道配置保存请求体（POST /api/tunnel/config）
// cpolarAuthtoken 空串表示"不修改已有 token"
// Named Tunnel 字段可选：切换模式时传新值，留空保留已有值
export interface TunnelConfigBody {
  provider: TunnelProvider;
  localPort: number;
  cpolarAuthtoken: string;
  binaryPath: string;
  autoStart: boolean;
  tunnelMode?: 'quick' | 'named';
  tunnelName?: string;
  tunnelId?: string;
  credentialsFile?: string;
  hostname?: string;
}

// 二进制下载失败错误（POST /api/tunnel/start 返回 500 时）
export interface TunnelDownloadError {
  detail: string;
  errorType: 'binary_download_failed';
  manualPath: string;
  downloadUrls: string[];
}

// Tailscale Funnel 首次授权错误（POST /api/tunnel/start 返回 500 时）
// 携带授权链接供前端渲染授权向导
export interface TunnelAuthError {
  detail: string;
  errorType: 'tailscale_funnel_auth';
  authUrl: string;
}

// ===== Cloudflare Named Tunnel 向导类型 =====

// POST /api/tunnel/cloudflare/login 返回（启动 login 子进程）
export interface CloudflareLoginStartResult {
  status: 'waiting' | 'failed';
  authUrl: string | null;
  message: string;
  output?: string;
}

// GET /api/tunnel/cloudflare/login/status 返回（轮询 login 状态）
export interface CloudflareLoginStatusResult {
  status: 'waiting' | 'success' | 'failed' | 'idle';
  authUrl: string | null;
  certFile?: string;
  message: string;
  output?: string;
  checkedPaths?: string[];
}

// POST /api/tunnel/cloudflare/create 返回（创建命名隧道）
export interface CloudflareCreateResult {
  ok: boolean;
  tunnelId: string;
  credentialsFile: string;
  tunnelName: string;
  message: string;
}

// POST /api/tunnel/cloudflare/route-dns 返回（配置 DNS CNAME）
export interface CloudflareRouteDnsResult {
  ok: boolean;
  publicUrl: string;
  message: string;
}

// ===== AI 服务相关类型 =====

// AI 配置响应（GET /api/ai/config，API Key 脱敏）
export interface AiConfig {
  provider: string;
  baseUrl: string;
  model: string;
  apiKeyRef: string;
  apiKeyMasked: string;
  apiKeySet: boolean;
  providerKeyStatus?: Record<string, boolean>;
}

// LLM 预设项（GET /api/ai/presets）
// vision 字段（F-3.5）：标识模型是否支持图片输入，前端据此决定图片按钮是否灰显
export interface LlmPreset {
  key: string;
  label: string;
  /** 一句话说明适用场景；旧预设可缺省，前端仅在悬浮提示中展示 */
  description?: string;
  provider: string;
  baseUrl: string;
  model: string;
  apiKeyRef: string;
  apiKeyUrl: string;
  vision?: boolean;
}

// 测试连接响应（POST /api/ai/test-connection）
export interface AiTestResult {
  ok: boolean;
  model?: string;
  detail: string;
}

// 保存配置响应（PUT /api/ai/config）
export interface AiSaveResult {
  ok: boolean;
  config: AiConfig;
}

// ===== 技能导入相关类型 =====

// 技能元数据（GET /api/skills 列表项）
// 与后端 SkillMeta 对齐（type-sync-rule CODING-015）
export interface SkillMeta {
  id: string;
  name: string;
  description: string;
  format: 'zip' | 'md';
  importedAt: string;
  size: number;
  entryFile: string;
  // T02917 启用状态（与后端 SkillMeta 镜像）：缺失视为启用
  enabled: boolean;
  // T04554：SKILL.md frontmatter 解析失败时的单行原因（description 已回落正文首段）
  metadataError?: string;
}

// 技能详情（GET /api/skills/:id 返回）
export interface SkillDetail extends SkillMeta {
  content: string;
  files: string[];
}

// 技能导入结果（POST /api/skills/import 返回）
export interface SkillImportResult {
  ok: boolean;
  skill: SkillMeta;
  warnings: string[];
}

// 技能列表响应（GET /api/skills 返回）
export interface SkillListResponse {
  skills: SkillMeta[];
}

// ===== 系统清理相关类型 =====

// 清理目标（4 类对象 + all）
export type CleanupTarget = 'compile_cache' | 'run_state' | 'run_logs' | 'raw_archive' | 'all';

// 清理请求体
export interface CleanupBody {
  target: CleanupTarget;
  // 仅 run_logs/raw_archive 使用（按天数清理）
  days?: number;
  // 默认 true（预览模式），强制用户主动关闭
  dry_run: boolean;
}

// 清理结果
export interface CleanupResult {
  target: string;
  days: number;
  dry_run: boolean;
  cleaned: string[];
  errors: string[];
  count: number;
  total_freed_mb?: number;
}

// 活跃任务快照（T02655，与 api/src/types.ts 的 CleanupActiveState 对齐）
// 拦截口径由后端算：前端只按 blockedTargets/blockedReasons 逐卡置灰，不再自己数任务，
// 否则「置灰规则」和「后端 409 规则」会各自演化。
export interface CleanupActiveState {
  compile: number;
  query: number;
  blockedTargets: CleanupTarget[];
  blockedReasons: { target: CleanupTarget; reason: string }[];
}

// 真实删除被拦截时的 409 响应体（T02655 / T02774 / T02817，与后端 CleanupBlockedResponse 对齐）。
// code 三值语义（前端按 code 补差异化操作指引，error/reasons 仍由后端生成）：
//  - cleanup_blocked_by_active_task：有编译/问答在跑，blocked[] 列出被拦目标；
//  - cleanup_blocked_by_concurrent_cleanup：本进程上一次真实清理还在删，blocked[] 恒为空；
//  - cleanup_blocked_by_other_process：另一个服务实例正在真删，blocked[] 恒为空。
export interface CleanupBlockedResponse {
  error: string;
  code:
    | 'cleanup_blocked_by_active_task'
    | 'cleanup_blocked_by_concurrent_cleanup'
    | 'cleanup_blocked_by_other_process';
  target: string;
  blocked: string[];
  reasons: string[];
  active: CleanupActiveState;
}

// 运行状态目录（T02808，与后端 CleanupRunStateDir 对齐；T02887 推广到四类清理目标）
// path 是后端真实扫描的目录/根的绝对路径原文；页面直接展示它，
// 于是「页面显示的清单」与「后端真正扫的清单」不可能各写一份。
export type CleanupRunStateRole = 'canonical' | 'legacy';

export interface CleanupRunStateDir {
  path: string;
  // 口径随目标而变：run-state/run-logs/raw 是文件数，compile-cache 是缓存条目数，
  // 与各自卡面计数同口径（卡面计数 = 各目录计数之和）
  fileCount: number;
  sizeMb: number;
  role: CleanupRunStateRole;
  // compile-cache 指缓存文件、其余指目录；false 时 fileCount 必为 0
  exists: boolean;
}

// 存储状态（GET /api/cleanup/status）
export interface CleanupStorageStatus {
  // T02655：活跃任务快照，必填（与后端同步发布，不设可选以免掩盖漏返回）
  active: CleanupActiveState;
  compileCache: {
    exists: boolean;
    sizeMb: number;
    entryCount: number;
    // T02887：entryCount = dirs 各项之和
    dirs: CleanupRunStateDir[];
  };
  runState: {
    fileCount: number;
    sizeMb: number;
    oldest: string | null;
    // 必填同上：缺它就没有「卡计数 = 各目录计数之和」的对照，前端只能猜
    dirs: CleanupRunStateDir[];
  };
  runLogs: {
    fileCount: number;
    sizeMb: number;
    oldest: string | null;
    // T02887：fileCount = dirs 各项之和
    dirs: CleanupRunStateDir[];
  };
  rawArchive: {
    fileCount: number;
    sizeMb: number;
    oldest: string | null;
    // T02887：raw 目录单一写入口径，清单恒为单项 canonical
    dirs: CleanupRunStateDir[];
  };
}

// ===== RBAC 权限管理相关类型（与后端 auth/types.ts 对齐，type-sync-rule）=====

// 系统角色：管理员 / 普通用户 / 游客
export type AuthRole = 'admin' | 'user' | 'guest';

// 权限点：与 App.vue 的 ViewName 对齐，'users' 为独立权限点不对应菜单
export type AuthPermission =
  | 'dashboard'
  | 'ingest'
  | 'progress'
  | 'browse'
  | 'query'
  | 'graph'
  | 'health'
  | 'config'
  | 'tunnel'
  | 'cleanup'
  | 'help'
  | 'about'
  | 'users'
  | 'skill'
  // 发布工作台（四期 Publishing）
  | 'publish';

// 登录请求体
export interface LoginRequest {
  username: string;
  password: string;
}

// 自助注册请求体（公开接口，默认角色 user）
export interface RegisterRequest {
  username: string;
  password: string;
  confirmPassword?: string;
}

// 登录响应
export interface LoginResponse {
  ok: boolean;
  token?: string;
  user?: UserInfo;
  message?: string;
  // T02453（PRD A1）：生产环境首登强制改密标记（localOnly 调试模式恒 false）
  mustChangePassword?: boolean;
  // 是否本地调试部署（控制登录页默认账户提示的显隐）
  localOnly?: boolean;
}

// 用户信息（脱敏后，不含 passwordHash/salt）
export interface UserInfo {
  id: string;
  username: string;
  role: AuthRole;
  enabled: boolean;
  // T02453（PRD A1）：首登强制改密标记（login/me 同口径返回，localOnly 恒 false）
  mustChangePassword?: boolean;
  createdAt: string;
  updatedAt: string;
  lastLoginAt?: string;
  // 当前用户权限列表（GET /api/auth/me 直接附带）
  permissions: AuthPermission[];
}

// 创建/更新用户请求体（管理员操作）
export interface CreateUserRequest {
  username: string;
  password: string;
  role: AuthRole;
}

export interface UpdateUserRequest {
  username?: string;
  password?: string;
  role?: AuthRole;
  enabled?: boolean;
}

// 审计日志条目
export interface AuditLogEntry {
  ts: string;
  userId: string | null;
  username: string | null;
  action: string;
  resource: string;
  ip: string;
  result: 'success' | 'fail';
  message?: string;
}

// 用户列表响应
export interface UserListResponse {
  users: UserInfo[];
}

// 审计日志响应
export interface AuditLogResponse {
  entries: AuditLogEntry[];
  count: number;
}

// ===== QQ 草稿审核相关类型（与后端 qq-ingest 路由对齐）=====

// 草稿列表项（GET /api/qq-ingest/drafts 返回）
export interface DraftItem {
  path: string;
  name: string;
}

// 草稿列表响应
export interface DraftListResponse {
  drafts: DraftItem[];
}

// 草稿编译 SSE 事件类型联合
// 与后端 send('progress'|'page'|'done'|'error') 对齐
export type DraftCompileEventType = 'progress' | 'page' | 'done' | 'error';

// 草稿编译 SSE 事件数据（与后端 ProgressEvent 对齐，扩展批量定位字段）
export interface DraftCompileEvent {
  step: string;
  status: 'running' | 'done' | 'error';
  message: string;
  data?: {
    path?: string;
    title?: string;
    cached?: boolean;
    fileIndex?: number;
    fileCount?: number;
    fileName?: string;
  };
}

// 批量编译单个 draft 的执行状态
export type DraftBatchStatus = 'pending' | 'running' | 'done' | 'error' | 'cancelled';

// 批量编译中单个 draft 的执行记录
export interface DraftBatchItem {
  path: string;
  name: string;
  status: DraftBatchStatus;
  message?: string;
  // 编译生成的正式页面路径列表
  pages: Array<{ path: string; title: string }>;
}

// ===== QQ 导入子系统配置类型（与后端 QqConfig 对齐，type-sync-rule）=====

// QQ 导入子系统配置（GET/PUT /api/qq-ingest/config）
// - noise_rules: 噪声过滤规则开关（NR-1~NR-6）
// - privacy_patterns: PII 脱敏正则（用户自定义，运行时编译）
// - max_batch_size: 批量上传上限
// - chunk_threshold: 长文本分块阈值（消息条数）
// - extract_model: 抽取阶段独立 LLM 模型
// - extract_base_url: 抽取阶段独立 baseUrl（空串回退至 llm.baseUrl）
// - extract_token_budget: 抽取阶段 token 预算（0 回退至 budget.tokenBudget）
export interface QqConfigData {
  noise_rules: Record<string, boolean>;
  privacy_patterns: Record<string, string>;
  max_batch_size: number;
  chunk_threshold: number;
  extract_model: string;
  extract_base_url: string;
  extract_token_budget: number;
}

// QQ 配置响应（GET /api/qq-ingest/config 返回）
export interface QqConfigResponse {
  qq: QqConfigData;
}

// QQ 上传 SSE 事件数据（与后端 send('progress'|'done'|'error') 对齐）
export interface QqUploadEvent {
  step: string;
  status: 'running' | 'done' | 'error';
  message: string;
  data?: {
    rawId?: string;
    meta?: {
      chatName: string;
      dateRange: string;
      originalCount: number;
      filteredCount: number;
      redactedCount: number;
    };
    rawPath?: string;
  };
}

// ===== URL 爬取相关类型（与后端 UrlCrawl* 对齐，type-sync-rule）=====

// 爬取到的附件元信息：仅记录元数据不实际下载二进制，避免大文件消耗内存
// - type: 附件分类（document/image/audio/video/other），用于前端图标差异化展示
// - extension: 文件扩展名（小写、不含点），从 URL pathname 提取
// - size: 附件字节数，未实际下载时为 undefined，前端显示"未获取"
export interface UrlCrawlAttachment {
  url: string;
  type: 'document' | 'image' | 'audio' | 'video' | 'other';
  extension: string;
  size?: number;
}

// SSE 事件统一结构：路由层通过 send(type, event) 推送给前端
// - type: 事件类型（progress/page_start/page_done/page_error/attachment/done/error）
// - step: 当前阶段标识（init/fetch/parse/limit/done 等），便于前端阶段感知
// - data: 类型化载荷，不同 type 携带不同字段
export interface UrlCrawlEvent {
  type: 'progress' | 'page_start' | 'page_done' | 'page_error' | 'page_skipped' | 'attachment' | 'done' | 'error';
  step: string;
  message: string;
  data?: UrlCrawlEventData;
}

// SSE 事件 data 字段联合类型：按事件类型携带不同字段
// 为什么用可选取交集而非判别联合：SSE 序列化为 JSON 后运行时无法区分判别联合，
// 可选取交集让前端按 type 判断字段存在性更直白
export interface UrlCrawlEventData {
  // init 阶段：入口 URL、路径前缀、最大跳数
  entryUrl?: string;
  prefix?: string;
  maxHops?: number;
  // page_start/page_done/page_error 阶段：当前页面定位信息
  url?: string;
  depth?: number;
  title?: string;
  contentLength?: number;
  attachmentCount?: number;
  error?: string;
  // page_error 事件：错误分类，前端按类型展示明确原因
  // 取值与后端 url-crawl.ts 一致：timeout/http/network/ssrf/auth/blocked/unknown
  errorType?: 'timeout' | 'http' | 'network' | 'ssrf' | 'auth' | 'blocked' | 'unknown';
  // attachment 事件：附件元信息
  attachment?: UrlCrawlAttachment;
  // done 阶段：汇总统计与合并 Markdown
  pagesCrawled?: number;
  totalAttachmentCount?: number;
  combinedMarkdown?: string;
  // 爬取耗时（ms），前端用于展示 "耗时 X.Xs"
  elapsedMs?: number;
  // 增量爬取跳过的页面数
  pagesSkipped?: number;
  // done 阶段：0 页面时的错误诊断（由后端聚合最可能是根因的提示）
  errorCount?: number;
  errors?: Array<{ url: string; errorType: string; message: string }>;
  diagnosis?: string;
  pages?: Array<{ url: string; title: string; depth: number; contentLength: number; attachmentCount: number; markdown?: string }>;
  attachments?: UrlCrawlAttachment[];
}

// URL 爬取页面摘要（done 事件 pages 数组项的精简结构，前端列表展示用）
// markdown: 该页面对应的 Markdown 正文，用于勾选后拼接提交
export interface UrlCrawlPageSummary {
  url: string;
  title: string;
  depth: number;
  contentLength: number;
  attachmentCount: number;
  markdown?: string;
}

// ===== 数据清洗子系统类型（与后端 PageQualityScore/DuplicatePair 等对齐）=====

// 页面质量评分：包含路径、标题、总分、各维度分项、元数据、问题与建议
export interface PageQualityScore {
  path: string;
  title: string;
  qualityScore: number;
  category: {
    length: number;
    links: number;
    frontmatter: number;
    citations: number;
    duplicate: number;
    freshness: number;
  };
  metadata: {
    wordCount: number;
    lineCount: number;
    internalLinks: number;
    inboundLinks: number;
    lastModified: string;
    hasFrontmatter: boolean;
    isDraft: boolean;
    fileSizeBytes: number;
    hasBom: boolean;
    encoding: 'utf-8' | 'gbk' | 'unknown';
    directory: string;
  };
  issues: Array<{
    code: string;
    severity: 'info' | 'warning' | 'error';
    detail: string;
    suggestion?: string;
  }>;
  suggestions: Array<{
    type: 'link_suggestion' | 'content_expand' | 'merge_duplicate' | 'summarize_large' | 'citation';
    detail: string;
    actionable: boolean;
  }>;
}

// 重复对：两个页面的对比信息，含相似度、匹配类型与原因
export interface DuplicatePair {
  pageA: PageQualityScore;
  pageB: PageQualityScore;
  similarity: number;
  matchType: 'exact' | 'near-duplicate' | 'semantic-similar';
  reason: string;
}

// 去重结果：匹配对列表、扫描统计与重复分组
export interface DeduplicateResult {
  matches: DuplicatePair[];
  scannedPages: number;
  uniquePages: number;
  duplicateGroups: Array<{
    pages: string[];
    representativePath: string;
    totalWordsInGroup: number;
  }>;
}

// Diff 结果（/api/data-clean/diff）：行级差异对比
// 注意：前端已存在 SchemaDiffResponse.DiffLine，此处 DiffResult 复用同结构
export interface DiffResult {
  pathA: string;
  pathB: string;
  lines: DiffLine[];
  summary: {
    added: number;
    removed: number;
    unchanged: number;
    // 相似度 = 2 * unchanged / (linesA + linesB)，与 Jaccard 一致
    similarity: number;
  };
}

// 合并结果：保留页、被合并页列表、应用更新数、链接替换数、归档结果与错误
export interface MergeResult {
  kept: string;
  mergedFrom: string[];
  updatesApplied: number;
  linkReplacements?: number;
  archiveResult?: { archived: string[]; errors: string[] };
  errors: string[];
  dryRun: boolean;
}

// T02797：子目录中的页面（写盘深度校验上线前的存量错位，flat 扫描看不见）。
// 与后端 api/src/types.ts 的 MisplacedPage 字段逐字相同，并在 docs/mirror-types.json 登记；
// 字段名漂移的后果是 T02773 那一类缺陷：接口返回正常、显示被静默吃掉。
export interface MisplacedPage {
  path: string;
  title: string;
  type: string;
  suggestedPath: string;
  conflict: string | null;
  // T04554：frontmatter 解析失败时的单行原因（title/type 已回落，建议落点因此不确定）
  metadataError?: string;
}

// 一键归位结果：promoted 在 dryRun 下是「将要执行」的预览，skipped 是规则上不该自动动的
export interface MisplacedPromoteResult {
  promoted: Array<{ from: string; to: string }>;
  skipped: Array<{ path: string; reason: string }>;
  errors: string[];
  dryRun: boolean;
}

// 预检警告的按类聚合：服务端出分类与数量，前端不做字符串前缀解析（T02907）
export interface PrecheckWarningCategory {
  key: 'bom' | 'unresolvedLink' | 'misplaced';
  label: string;
  count: number;
}

// 预检门禁结果：是否通过、扫描文件数、错误与警告列表、是否阻断
export interface PrecheckResult {
  passed: boolean;
  scannedFiles: number;
  errors: string[];
  warnings: string[];
  blocked: boolean;
  // 按类聚合的警告计数（T02907 起）：与 warnings 同一次扫描出数，不是二次解析
  warningCategories: PrecheckWarningCategory[];
}

// AI 智能清洗分析结果（/api/data-clean/ai-analyze 返回，与后端 AiCleanAnalysis* 对齐）
export interface AiAnalysisRedundantItem {
  path: string;
  title: string;
  reason: string;
  score?: number;
  wordCount?: number;
  fileSizeBytes?: number;
}

export interface AiAnalysisDuplicateGroup {
  representativePath: string;
  paths: string[];
  reason: string;
  totalWordsInGroup?: number;
  lowestSimilarity?: number;
  needsReview?: boolean;
}

export interface AiAnalysisRenameItem {
  path: string;
  title: string;
  currentName: string;
  suggestedName: string;
  suggestedPath: string;
  reason: string;
}

export interface AiCleanAnalysisResult {
  analyzedAt: string;
  summary: {
    totalPages: number;
    scannedCandidatePages: number;
    redundantCount: number;
    duplicateGroupsCount: number;
    renameCount: number;
  };
  redundant: AiAnalysisRedundantItem[];
  duplicates: AiAnalysisDuplicateGroup[];
  renames: AiAnalysisRenameItem[];
  rawLlm?: string;
}

// ===== 多模态输出类型（FR-09-2，与后端 MultimodalOutput 对齐）=====
// type: 'mindmap' Mermaid 思维导图 | 'faq' Q&A 问答对 | 'timeline' 按 created 排序的事件
//       'image' 图像生成 | 'ppt' Marp 幻灯片
// content: 对应格式的原始文本（mindmap=Mermaid 语法，faq/timeline=Markdown）
// imageUrl: image 模式下图片访问 URL（公开路由 /api/media/file/...，无需认证）
// pptMarkdown: ppt 模式下 Marp Markdown 源码（与 content 互补，content 为渲染预览文本）
export interface MultimodalOutput {
  type: 'mindmap' | 'faq' | 'timeline' | 'image' | 'ppt';
  content: string;
  imageUrl?: string;
  pptMarkdown?: string;
  // pptxUrl: 后端生成的 .pptx 下载地址（公开媒体路由 /api/media/file/...，可 a[download] 直接下载）
  pptxUrl?: string;
}

// ===== v3 视频生成异步任务结果（与后端 VideoTaskResult 对齐，type-sync-rule）=====
// 为什么独立于 SSE 流式类型：视频生成是异步任务，前端轮询 GET /api/media/video/:taskId
export interface VideoTaskResult {
  taskId: string;
  videoId: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  progress: number;
  url?: string;
  archivePath?: string;
  error?: string;
}

// ===== 推荐页面类型（FR-16-1，与后端 RecommendedPage 对齐）=====
// reason: 推荐理由（同目录/同标签: xxx/同作者: xxx），score: 匹配维度数量
export interface RecommendedPage {
  path: string;
  title: string;
  reasons: string[];
  score: number;
}

