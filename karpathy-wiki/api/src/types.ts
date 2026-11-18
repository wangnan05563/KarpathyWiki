// 业务层类型定义。
// EngineAdapter 是阶段切换抽象点（V1.3 仅 HarnessAdapter，但接口保留为后续替换预留）。

// 上下文记忆治理模块配置类型（语义压缩/清理/重组/容量淘汰）
// 具体接口定义在引擎内，这里统一 re-export 供 AppConfig 引用
import type { ContextGovernorConfig } from './engine/context-governor.js';
export type { ContextGovernorConfig } from './engine/context-governor.js';

// 意图澄清模块类型 re-export：AppConfig.clarify / QueryInput / AnswerChunk 引用。
// 具体实现位于 workflows/clarify/（自包含模块，先澄清后执行的可复用门禁）。
import type { ClarifyConfig, ClarificationPayload } from './workflows/clarify/clarify-types.js';
export type { ClarifyConfig, ClarificationPayload } from './workflows/clarify/clarify-types.js';

// RBAC 权限模块类型 re-export 便于外部统一从 types.ts 导入
// AuthConfig 本文件内 AppConfig 引用需 import type，其余类型仅 re-export 不在文件内使用
import type { AuthConfig } from './auth/types.js';
// UrlCrawlConfig 在文件内被 AppConfig.urlCrawl 字段引用，需 import type（re-export 不等于文件内可用）
import type { UrlCrawlConfig } from './utils/url-crawl.js';
// T04565-A：出站速率闸配置类型（harness 侧定义，业务层仅持字段）
import type { RateLimitConfig } from '@wiki/harness';

export type {
  AuthRole,
  AuthPermission,
  UserRecord,
  SessionRecord,
  AuditLogEntry,
  AuditAction,
  AuthConfig,
  LoginRequest,
  LoginResponse,
  UserInfo,
  CreateUserRequest,
  UpdateUserRequest,
} from './auth/types.js';

// URL 爬取子系统类型 re-export：config.ts 从 types.ts 统一导入，避免消费端直接引用 utils 子模块
export type { UrlCrawlConfig } from './utils/url-crawl.js';

export interface EngineAdapter {
  // appConfig 可选：传入后 compile 末尾可触发 FR-10-1 ai_tags 建议生成等需要 AppConfig 的扩展逻辑
  compile(input: CompileInput, appConfig?: AppConfig): AsyncIterable<ProgressEvent>;
  // §11.2 断点续传：从中断点恢复编译
  resumeCompile(runId: string): AsyncIterable<ProgressEvent>;
  // T03591 重试：用 raw/ 里已存档的正文重新编译，避免用户重新上传。
  // rawPath 必须是 vault 内的相对路径（路由层已校验 raw/ 前缀与无穿越）；
  // 可选实现：未实现时重试接口返回 501，前端隐藏重试入口。
  compileFromRaw?(rawPath: string): AsyncIterable<ProgressEvent>;
  query(input: QueryInput): AsyncIterable<AnswerChunk>;
  healthCheck(): Promise<HealthReport>;
  // §4.6 一键修复：走 LLM 引擎，SSE 流式返回修复进度
  healthCheckFix(input: FixInput): AsyncIterable<FixProgressEvent>;
  // T02922 定点复检（可选实现）：确定性判定单个问题是否已被消解，零 LLM 消耗。
  // 批量修复用它在「流程跑完」之后区分「已消解」与「未消解（ineffective）」；
  // 未实现时调用方按 resolved 降级（保持流程成功语义）。
  recheckIssueResolved?(input: FixInput): Promise<boolean>;
  // FR-18 AC-18-4 知识时效复核：为指定 dated 页面追加 reviewed_at（确定性操作，不走 LLM）
  markKnowledgeReviewed(paths: string[]): Promise<{ ok: boolean; paths: string[]; message: string }>;
  // §5.2 模型即时切换：前端 ModelSelector 切换时调用，无需重启
  // provider/baseUrl/apiKey 变更需同步 LLM 实例，支持预设切换时完整更新
  // §5.2 webSearchConfig 变更需同步内存实例，避免重启服务才生效
  // 需求 4 toolsConfig 变更需同步内存实例，支持 Config 页面保存后即时生效
  updateConfig(updates: { provider?: string; baseUrl?: string; model?: string; apiKey?: string; maxSteps?: number; tokenBudget?: number; staleDays?: number; webSearchConfig?: WebSearchConfig; toolsConfig?: ToolsConfig; activeSkill?: string; systemPrompt?: string; scope?: SkillPreset['scope']; outputFormat?: string }): void;
  // FR-09-3 Podcast 生成：调用 podcast-workflow 生成脚本（+ 可选 TTS 合成）
  // 为什么放在 adapter：与其他 workflow（compile/query）一致，route 通过 adapter 调用，
  // 避免 route 直接持有 harnessConfig 私有引用
  podcast(topic: string, appConfig: AppConfig | undefined, scopeFilter?: { tags?: string[]; folder?: string }): Promise<PodcastResult>;
  // v3 视频生成：创建 Agnes Video 异步任务，返回 taskId/videoId（不阻塞，前端轮询）
  // 为什么独立于 query SSE 流：视频生成需数分钟，超出 SSE 60 秒超时，走独立 JSON 端点
  // overrides：前端 BYOK 透传的用户视频配置（model/size/seconds/apiKey），优先级高于服务端 media.agnes
  generateVideo(prompt: string, appConfig?: AppConfig, overrides?: MediaVideoUserConfig): Promise<VideoTaskResult>;
  // v3 视频任务轮询：查询任务状态，完成时下载视频并归档到 vault
  // overrides 与 create 时关联的 task 配置一致（routes/media.ts 用 taskMap 回传），用于找用户 API key 下载
  pollVideoTask(taskId: string, appConfig?: AppConfig, overrides?: MediaVideoUserConfig): Promise<VideoTaskResult>;
}

export interface CompileInput {
  type: 'file' | 'url' | 'text';
  // file: 文件路径；url: URL；text: 纯文本
  content: string;
  // 存档到 raw/ 的相对路径（可选，未提供时由 vault 自动生成）
  rawPath?: string;
  // 用户上传时的原始文件名（可选）。file 类型由路由层传入，用于 raw/ 存档时
  // 保留原名（去掉内部 wiki-batch-/wiki-compile- 前缀），避免用户无法识别。
  // 缺省时回退到 content 的 basename。
  originalName?: string;
}

// 批量编译配置：所有参数从 config.json 读取，禁止硬编码
// allowedExtensions: 文件夹扫描时允许的扩展名白名单（小写、不含点）
// maxBatchSize: 单次批量编译的文件数上限，防滥用与内存峰值
// maxFileSizeMb: 单文件大小上限，与 multipart fileSize 联动
export interface BatchCompileConfig {
  allowedExtensions: string[];
  maxBatchSize: number;
  maxFileSizeMb: number;
}

export interface ProgressEvent {
  // read_schema / extract / generate_page / update_index / done 等
  step: string;
  status: 'running' | 'done' | 'error';
  message: string;
  // 批量编译场景下扩展 fileIndex/fileCount/fileName，单文件编译时保持 undefined
  // 为什么放 data：避免新增顶层字段破坏现有 SSE 消费端，前端按需读取
  // path/title 保持可选：archive 步骤仅含 path，done 步骤含 path+cached，
  // page 事件才同时含 path+title（后端用 if (ev.data?.path && ev.data?.title) 守卫区分）
  // rawPath（T03591）：失败事件回带 raw/ 存档路径，前端据此发起「免上传重试」
  data?: { path?: string; title?: string; cached?: boolean; fileIndex?: number; fileCount?: number; fileName?: string; rawPath?: string };
  // 失败事件是否值得重试（限流/超时/服务不可用 = true；鉴权失败/内容过大 = false）。
  // 为什么只给失败事件：成功事件无重试语义，未标记即视为不可重试。
  retryable?: boolean;
}

export interface QueryInput {
  question: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  // 线程隔离键：携带后由后端从本地记忆注入历史上下文，并在本地持久化该线程的会话与记忆。
  // 不携带时回退为前端透传 history（向后兼容），且后端自动创建新线程。
  // 与 §会话/线程隔离边界 对应：所有会话与记忆均按 threadId 命名空间隔离。
  threadId?: string;
  // §5.2 模式切换：'web' 联网搜索 / 'deep' 深度思考 / '' 默认
  mode?: string;
  // 是否启用联网搜索工具
  webSearch?: boolean;
  // 附件 base64 列表（data URL 格式：data:image/png;base64,xxx）
  // 为什么用 base64：IndexedDB blob 在前端，后端无法直接读取，内嵌到请求体最简单
  attachments?: Array<{ data: string; mimeType: string; filename: string }>;
  // 当前请求使用的模型（用于即时切换，覆盖 config.llm.model）
  model?: string;
  // T04066 问答接入混合检索：BYOK embedding 配置随请求携带（与 llmConfig 同模式，密钥不落服务端磁盘）。
  // 与 /api/search/hybrid 的 embedding 字段同构；未配置时问答检索保持现有关键词行为（FR-20 降级语义）。
  embedding?: { baseUrl: string; apiKey: string; model: string };
  // FR-09-2 多模态输出模式：'normal'(默认) | 'mindmap' | 'faq' | 'timeline'
  // 为什么可选：未设置时走普通问答，设置非 normal 时在 done 前追加 multimodal 输出
  outputMode?: string;
  // v2 多输出模式过滤：控制 thinking/tool_call/answer/multimodal 哪些类别推送到前端
  // 为什么用数组而非 Set：JSON 序列化兼容，前端 localStorage 持久化直接存储
  outputModes?: string[];
  // §真流式开关：true 走 LLM 逐 token 推送（chatStream），false/undefined 走按句切分假流式
  // 未传时由路由层用 appConfig.llm.stream 默认值补齐
  stream?: boolean;
  // 中间件开关：query workflow 中可启用/禁用的功能模块
  // 为什么用数组而非对象：JSON 序列化兼容，前端 localStorage 持久化直接存储
  // 与已有字段（webSearch/mode/stream）关系：middlewares 优先，已有字段作为兜底兼容
  // - 'web_search' 启用联网搜索（覆盖 webSearch=false）
  // - 'deep_thinking' 启用深度思考（覆盖 mode !== 'deep'）
  // - 'extended_tools' 启用 MCP/CLI 扩展工具
  // - 'followups' 启用追问建议生成（默认开启，middlewares 不含时关闭）
  // - 'stream' 启用真流式（覆盖 stream=false）
  middlewares?: string[];
  // FR-22 用户停止：请求级 AbortSignal，由路由层在客户端断开（SSE close）或调用停止端点时 abort，
  // 经 queryWorkflow → harness.runStream → tool-loop → LLMAdapter 逐级终止上游 LLM 连接。
  // 为什么不来自请求体：AbortSignal 是进程内对象，无法 JSON 序列化，只能由服务端自行创建注入。
  signal?: AbortSignal;
  // ── BYOK：按用户隔离的 per-request 配置覆盖项 ──
  // 设计动机（需求：AI 服务 / 搜索引擎 / 工具配置按用户隔离，各用户独立额度、互不抢占限流）：
  //   前端在「配置」页按当前登录用户保存各自的 API 信息（存浏览器 IndexedDB，密钥不落服务端磁盘），
  //   每次问答请求随 body 携带，后端以其覆盖服务端共享配置，再由 harness 用该用户自己的密钥调 LLM/搜索。
  //   密钥仅经此请求体一次性下发，后端不持久化；软件升级/重装不影响用户本地配置。
  // llmConfig：覆盖 harnessConfig.llm（provider/baseUrl/model/apiKey）。
  //   缺失或 apiKey 为空 → 后端拒绝（强制每用户各自配置，不允许服务端共享默认密钥兜底）。
  llmConfig?: { provider: string; baseUrl: string; model: string; apiKey: string };
  // searchConfig：覆盖 webSearchConfig（provider/apiKey/maxResults）；缺 apiKey 时回退服务端配置。
  searchConfig?: { provider: 'tavily' | 'bing'; apiKey: string; maxResults?: number };
  // toolsConfig：用户维度工具集（MCP/CLI/场景路由）。始终下发，整体替换服务端共享工具配置，
  //   避免某用户沿用服务端共享 MCP/CLI（即"各用户调用自己配置"的隔离要求）。
  toolsConfig?: ToolsConfig;
  // ── 生图 BYOK：随请求体透传的用户生图配置（outputMode='image' 时生效）──
  // 与 llmConfig 同层：用户存 IndexedDB 的生图 key/baseUrl/model/size 等，一次性下发，
  // 后端优先生效于服务端 media.agnes（generateImage 应用 applyImageOverride）。
  mediaImageConfig?: MediaImageUserConfig;
  // ── 意图澄清（Clarify）续答字段 ──
  // 首轮提问不携带；收到 clarify 中断事件后，前端带同一 clarifyId + choiceIndex 重发，
  // 后端据此解析用户确认的意图并注入 prompt，避免重复澄清。
  // choiceIndex：用户选择的解读选项下标；-1 或缺失表示「按推荐理解直接回答」。
  clarifyId?: string;
  choiceIndex?: number;
  // 内部传递字段（后端注入，前端不传）：用户已确认的意图文本（"标题：说明"），
  // 由澄清门禁解析后写入 buildQueryTask 的「已确认的意图」段落。
  confirmedIntent?: string;
}

// 思考步骤：与前端 ThinkingStep 类型对齐
export interface ThinkingChunk {
  phase: 'thinking' | 'tool_call' | 'composing';
  message: string;
  tool?: string;
  args?: Record<string, unknown>;
  // v2 单步耗时时间戳：前端据此计算每步思考耗时
  ts?: string;
}

// §5.2 联网搜索引用：与本地 [[页面名]] 引用并行返回。
// 区分本地与外部来源，前端 RefsList 可差异化渲染（本地走内链，外部走外链 + URL 图标）
export interface WebRef {
  title: string;
  url: string;
  snippet: string;
}

// ============================================================================
// V4.0 引用信号类型（FR-18/19）
// ============================================================================

// 知识时效分类（FR-18）：single page 的时效类别
// - timeless：长期有效的事实/原理
// - dated：有明确时效的信息（如版本、政策、时效性知识）
// - pointer：指向外部源的中转页，本身不存时效内容
// 为什么独立枚举：与 quality-scanner 的 freshness 数值评分维度区分，避免同名异义
export type KnowledgeClass = 'timeless' | 'dated' | 'pointer';

// 知识时效状态（FR-18）：由确定性规则从 knowledge_class + updated + reviewed_at 推导
// - ok：有效（timeless/pointer，或 dated 未过期，或 dated 已复核且复核未过期）
// - stale：过期待复核（dated 超阈值且未复核，或复核本身超期）
// - unknown：无 knowledge_class 字段（存量页面兜底，不阻断）
export type KnowledgeStatus = 'ok' | 'stale' | 'unknown';

// 引用权威度等级（FR-19）：从 source 类别经 authorityMap 映射
// 未覆盖类别归 unknown，宁保守不误判
export type RefAuthority = 'high' | 'medium' | 'low' | 'unknown';

// 引用信号对象（FR-19）：查询引用某页面时的可信度信号
// 为什么对象化：refs 从纯字符串升级为可携带权威度/完整度/复核/时效的多信号结构
export interface RefSignal {
  path: string;
  // source 类别经 authorityMap 映射的权威度
  authority: RefAuthority;
  // 页面完整度信号（frontmatter 字段完整度）
  confidence: boolean;
  // 是否已人工复核（存在 reviewed_at 字段）
  review: boolean;
  // 时效状态（继承 FR-18 的 knowledge_status）
  knowledgeStatus: KnowledgeStatus;
  // T04072 引用来源：直接检索命中（hit）还是沿 wikilink/反向链接拓来的一跳邻居（neighbor）。
  // 为什么可选：老调用方/测试构造的 RefSignal 无此字段，缺省视为命中，保持向后兼容。
  origin?: 'hit' | 'neighbor';
}

// 引用统一形态：兼容旧的纯字符串路径，与新的信号对象
// 为什么联合类型：存量前端/会话按 string 渲染，新前端按对象渲染，向后兼容
export type Ref = string | RefSignal;

// 将 refs 归一化为信号对象数组（旧 string → 全 unknown 信号）
// 为什么独立工具：query-workflow 与 conversations 读取共用，避免重复实现
export function normalizeRefs(refs: unknown[] | undefined): RefSignal[] {
  if (!Array.isArray(refs)) return [];
  return refs.map((r): RefSignal => {
    if (typeof r === 'string') {
      // 旧形态：无任何信号信息，全置 unknown/false
      return { path: r, authority: 'unknown', confidence: false, review: false, knowledgeStatus: 'unknown' };
    }
    // 已对象化：透传并补齐缺省字段
    const o = r as Partial<RefSignal>;
    return {
      path: o.path ?? '',
      authority: (o.authority as RefAuthority) ?? 'unknown',
      confidence: o.confidence ?? false,
      review: o.review ?? false,
      knowledgeStatus: (o.knowledgeStatus as KnowledgeStatus) ?? 'unknown',
    };
  });
}

export interface AnswerChunk {
  // 流式答案片段
  text?: string;
  // [[页面名]] 引用（本地 vault 页面）。V4.0 起为双形态：string（旧）| RefSignal（含权威/完整度/复核/时效）
  refs?: Ref[];
  // §5.2 联网搜索外部链接引用（与 refs 并行）
  webRefs?: WebRef[];
  done?: boolean;
  // §5.2 思考过程推送（前端 ThinkingBlock 渲染）
  thinking?: ThinkingChunk;
  // §5.2 联网搜索进度推送
  progress?: { step: string; count?: number };
  // §5.2 图片推送（多模态场景）
  // archivePath: 下载归档到 vault queries/ 后的相对路径，前端用它构造 /api/files 访问
  image?: { url: string; alt: string; width?: number; height?: number; archivePath?: string };
  // v3 PPT 推送：LLM 生成的 Marp Markdown，前端用 @marp-team/marpit 渲染为幻灯片
  // pptxUrl: 由后端解析 Marp 内容后用 pptxgenjs 生成的原生 .pptx 下载地址（公开媒体路由，可选）
  ppt?: { markdown: string; title: string; archivePath: string; pptxUrl?: string };
  // §5.2 追问建议
  followups?: string[];
  // §5.1 done 事件附带的会话信息（供归档用）
  sessionId?: string;
  messageIndex?: number;
  // FR-09-2 多模态结构化输出：done 前追加的思维导图/FAQ/时间线
  multimodal?: MultimodalOutput;
  // §X-1 步骤级追踪：本次问答对应的 harness runId，前端凭此调 /api/query/runs/:runId
  //   拉取每步耗时分解（llmMs/toolMs/tokens/toolNames），定位 143s/282s 级长耗时瓶颈。
  //   缺省不携带：仅 harness 路径（非流式/流式）在 done 事件附上，降级链兜底不携带。
  runId?: string;
  // 意图澄清中断事件：检测到歧义时由澄清门禁产出，前端据此渲染澄清卡片并暂停流。
  //   携带后本 chunk 是「中断」而非「完成」——工作流随之结束，不发 done 事件。
  clarify?: ClarificationPayload;
}

export interface HealthReport {
  // 孤立页面路径
  orphans: string[];
  brokenLinks: Array<{ from: string; to: string }>;
  // 过期页面路径
  stale: string[];
  // FR-18 知识时效过期页面（knowledge_status = stale 的 dated 页面），与 stale（lastModified）概念区分
  knowledgeStale: string[];
  // T04554：坏 frontmatter 页的可见清单。此前四类读点一致地静默跳过（列表退化为 {}、
  // 待标签队列少一页、错位页 type 读空、技能描述回落正文），用户看不到任何痕迹；
  // 这里与 knowledgeStale 复用同一次 listAllPages 扫描，不额外读盘。
  frontmatterErrors: Array<{ path: string; reason: string }>;
}

// §4.6 一键修复输入。issueType 区分修复策略，target 是具体问题目标。
// broken_link 时 target 含 from/to；orphan 时 target 是页面路径字符串。
export interface FixInput {
  issueType: 'broken_link' | 'orphan';
  target: { from: string; to: string } | string;
  // T04563：批量作业的暂停/取消/项级超时经此 signal 中止进行中的 LLM 调用。
  // 单修复路由自带客户端断开短路，无需注入；缺省行为与旧版一致。
  signal?: AbortSignal;
}

// §5.2 fix 事件 schema（L-6）：scan/fixing/fixed/done 四类步骤
export interface FixProgressEvent {
  // scan（扫描）/ fixing（修复中）/ fixed（已修复）/ done（结束）/ update_log
  step: string;
  status: 'running' | 'done' | 'error';
  message: string;
  tool?: string;
  // T02924：终端事件带实测 harness step 数与 token 消耗，批量作业据此累计
  // 「每项平均往返次数/费用」样本（llmCalls 估算不再按 1 项 = 1 次写死）。
  data?: {
    path?: string;
    harnessSteps?: number;
    tokens?: number;
    // T04563：失败分类（budget/timeout/auth/...），供批量作业与前端分流
    category?: string;
    retryable?: boolean;
  };
  // T02954：单修复经定点复检后的裁定（false 随 ineffective 事件下发）
  resolved?: boolean;
  // T04563：批量终态事件附带的失败可重试性与类别（单修复路径不填）
  retryable?: boolean;
  category?: string;
}

// 批量修复请求体：items 为单个修复任务的有序列表，后端按顺序串行执行。
// 为什么串行而非并发：fix 可能写入 vault 文件，并发会导致同一文件交错写入；
// 复用 withCompileLock 队列与 compile 互斥，避免 index.md/log.md 追加竞态。
export interface BatchFixRequest {
  items: FixInput[];
  // 与 items 一一对应的前端稳定 key（如 "orphan:foo.md"），用于日志与列表项状态联动。
  // 为什么写进类型：此前只有前端那份镜像有它，路由只能就地 `& { issueKeys?: string[] }` 补——
  // 跨服务契约的键名一旦漂移，编译器与测试都看不见（T02773 的同形缺陷）。
  issueKeys?: string[];
}

// 批量修复 SSE 事件：包装单个 FixProgressEvent 并附带定位信息。
// - issueIndex：当前修复在 items 数组中的下标（0-based）
// - totalIssues：items 总数，前端据此显示 "3/10" 进度
// - issueKey：前端生成的稳定 key（如 "orphan:foo.md"），便于日志与按钮状态联动
// - issueDone：当前问题是否已完成（fixed/done/error 都算结束），前端据此启用下一个按钮
export interface BatchFixProgressEvent extends FixProgressEvent {
  issueIndex: number;
  totalIssues: number;
  issueKey: string;
  issueDone: boolean;
}

// 内网穿透配置（参考 17_xianyu 项目，适配本架构）。
// localPort=0 表示从 server.port 继承；cpolarAuthtoken 仅 cpolar provider 需要。
// tunnelMode/hostname 等 named tunnel 字段仅 cloudflare provider + named 模式生效。
export interface TunnelConfig {
  provider: 'cloudflare' | 'cpolar' | 'tailscale';
  localPort: number;
  cpolarAuthtoken: string;
  binaryPath: string;
  autoStart: boolean;
  // Cloudflare Named Tunnel：固定域名模式（参考 17_xianyu）
  // quick=临时 trycloudflare 域名（每次重启变化）；named=固定域名（需三步向导配置）
  tunnelMode: 'quick' | 'named';
  tunnelName: string;
  tunnelId: string;
  credentialsFile: string;
  hostname: string;
  certFile: string;
  // Tailscale path prefix：'/wiki/' 用于同 ts.net host 多应用共存场景区分路由
  // 空字符串表示根路径模式（向后兼容旧配置）
  pathPrefix: string;
}

export interface WebSearchConfig {
  provider: 'tavily' | 'bing';
  apiKeyRef: string;
  apiKey?: string;
  maxResults?: number;
}

// 自动更新配置（T00883 引入，T04534 接入 GitHub Releases 通道）。
// 两条远端通道二选一：manifestUrl 非空时走管理员自建的 manifest JSON（T00883 原语义），
//   否则走 githubRepo 声明的 GitHub Releases latest。两者都空则维持本地固定判定。
// 为什么 GitHub 通道可以默认开启：目标主机固定为 api.github.com、仓库名受 owner/repo
//   形态白名单约束，客户端无法指定任意 URL，T00883 担心的 SSRF 面在此通道结构上不存在。
export interface UpdateConfig {
  // 是否启用远端版本检查与下载代理。默认 true（T04534：随发布通道接入而开启）。
  enabled: boolean;
  // 版本 manifest 的 HTTPS 地址：返回 JSON，含 version/latest/downloadUrl/sha256 字段。
  // 该地址是 SSRF 白名单的信任根，下载代理端点只允许转发 manifest 声明的 downloadUrl。
  // 非空时优先于 githubRepo；留空串表示"未配置"，此时回落到 GitHub 通道。
  manifestUrl: string;
  // GitHub 仓库（owner/repo 形态，如 'wangnan05563/KarpathyWiki'）。
  // 走 https://api.github.com/repos/<owner>/<repo>/releases/latest 取 tag_name 与安装包资产。
  githubRepo?: string;
  // GitHub API Token 的环境变量名（默认 GH_TOKEN，回退 GITHUB_TOKEN）。
  // 只存变量名不存明文：未认证请求共享 60 次/小时的出口配额，容易被 403 rate limit；
  // 配置后走 Bearer 认证（5000 次/小时），也支持私有仓库。
  githubTokenRef?: string;
  // 拉取 manifest / GitHub Releases 的超时（毫秒）。默认 8000。
  timeoutMs?: number;
}

// 日志配置：控制 Fastify pino logger 级别与请求级日志开关
// 为什么需要：前端报错时后端日志无反馈，需可配置的请求级日志覆盖 HTTP 层
export interface LoggingConfig {
  // pino 日志级别：'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace'
  level: string;
  // 是否启用 onRequest/onResponse/onError 钩子记录每个 HTTP 请求
  enableRequestLog: boolean;
  // 日志文件落盘路径（相对 api/ 目录解析，与 vaultPath 风格一致）
  // 为什么可选：未配置时仅输出到 stdout，进程退出后日志丢失，配置后双写 stdout + 文件便于事后排障
  // 空串/undefined 表示禁用文件落盘，仅控制台输出
  logFilePath?: string;
}

// 应用配置。
// apiKeyRef 引用环境变量名（向后兼容）；apiKey 可选，前端配置时写入 config.json。
// 读取优先级：config.json.llm.apiKey > process.env[apiKeyRef]（M-7 安全要求）。
// apiKeys：按 provider 索引的多 key 持久化表，切换预设时自动迁移当前 key 到 apiKeys[旧provider]，
//   并从 apiKeys[新provider] 恢复 key，避免切换预设后 apiKey 仍显示旧 provider 的值。
//   为什么需要：单 apiKey 字段在预设切换时无法区分 provider 来源，导致 APIKEY 未跟随模型切换错误显示。
export interface AppConfig {
  vaultPath: string;
  // V1.3 仅 harness
  adapter: 'harness';
  // §真流式开关：stream=true 时 queryWorkflow 走 LLM 逐 token 推送（chatStream）
  // 为什么可选：保留向后兼容，老配置文件无此字段时 queryWorkflow 内部用 false 兜底
  // 权威源：后端 config.json 是默认值，前端可每次请求 body.stream 覆盖
  llm: { provider: string; baseUrl: string; model: string; apiKeyRef: string; apiKey?: string; apiKeys?: Record<string, string>; stream?: boolean; timeoutMs?: number; rateLimit?: Partial<RateLimitConfig> };
  budget: { maxSteps: number; tokenBudget: number };
  // T04564：LLM 调用重试参数（Layer B）。缺省值由 defaultConfig 提供，旧配置文件自动补齐。
  // 为什么可选：保留向后兼容，且允许只覆盖其中一项（其余走默认值）。
  retry?: {
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    retryOn?: ('timeout' | 'rate_limit' | 'network' | 'service_down' | 'tool_error' | 'parse_error')[];
  };
  server: { host: string; port: number };
  localOnly: boolean;
  // T04563：批量修复项级自动重试与超时预算（缺省值由 defaultConfig 提供）
  healthCheck: {
    staleDays: number;
    fixRetry?: { maxRetries?: number; baseDelayMs?: number; maxDelayMs?: number };
    fixItemTimeoutMs?: number;
  };
  tunnel: TunnelConfig;
  webSearch?: WebSearchConfig;
  logging?: LoggingConfig;
  // 批量编译配置：可选，缺失时由 defaultConfig 提供默认值
  batch?: BatchCompileConfig;
  // 可扩展工具配置：MCP 服务器 / CLI 工具 / 场景路由，缺失时无扩展工具
  tools?: ToolsConfig;
  // RBAC 权限管理配置：缺失时使用默认值（启用权限控制 + 默认参数）
  // 为什么可选：保留向后兼容，老配置文件无此字段时不阻断启动
  auth?: AuthConfig;
  // QQ 聊天记录导入子系统配置（qq-ingest/）：缺失时使用 defaultConfig 提供的默认值
  // 为什么可选：保留向后兼容，老配置文件无此字段时不阻断启动；不使用 QQ 导入功能的项目可忽略
  qq?: QqConfig;
  // FR-13-2 OCR config: independent from llm, allows configuring a vision-capable model for OCR
  // Why optional: when not configured, resolveOcrConfig falls back to llm config
  ocr?: OcrConfig;
  // FR-13-3 Audio transcription config: independent from llm for STT (Speech-to-Text)
  // Why optional: when not configured, resolveAudioConfig falls back to llm config;
  // audio/video uploads return error message prompting user to configure audio endpoint
  audio?: AudioConfig;
  // FR-09-3 Podcast config: TTS provider/voice settings for audio overview generation
  // Why optional: when not configured, podcast workflow only generates script without audio
  podcast?: PodcastConfig;
  // URL 爬取子系统配置：缺失时由 DEFAULT_CRAWL_CONFIG 提供默认值
  // 为什么可选：保留向后兼容，不使用 URL 爬取功能的老配置文件无需添加此字段
  urlCrawl?: UrlCrawlConfig;
  // FR-12 AI 伙伴预设列表（V3.1 新增）
  // 为什么可选：保留向后兼容，老配置文件无此字段时不阻断启动
  skills?: SkillPreset[];
  // 当前激活的 AI 伙伴 id（空=无预设，使用默认 query 行为）
  activeSkill?: string;
  // v3 媒体生成配置：Agnes Image/Video API 参数
  // 为什么可选：保留向后兼容，老配置文件无此字段时使用 defaultConfig 提供的默认值
  media?: MediaConfig;
  // 会话持久化配置（对应「问答会话本地存储 + 线程隔离 + 本地记忆」需求）
  // 默认 threadsPersist/conversationsPersist 均为 false：服务端不落盘会话（SRS 核心需求「会话不存服务端、仅本地维护」）。
  // 背景：本应用已引入多用户注册，服务端落盘会话会违反「注册用户间数据隔离 + 会话不上服务端」要求；
  //   会话历史唯一权威源为前端 IndexedDB（含 ownerId 隔离），Query 始终携带完整 history 兜底连续性。
  // threadsPersist=false：ThreadMemoryStore 不写 data/threads/，getHistoryContext 恒返回 []。
  // conversationsPersist=false：/api/conversations 路由族不注册，服务端不暴露任何会话 CRUD 端点（FR-RM-04/FR-RM-08）。
  // 如需开启（单用户本地优先调试）可在 config.json 的 sessionPersistence 显式设 true。
  // 为什么可选：保留向后兼容，老配置文件无此字段时由 defaultConfig 提供默认值（均为 false）。
  sessionPersistence?: { threadsPersist?: boolean; conversationsPersist?: boolean };
  // 上下文记忆治理配置（对应「上下文窗口受限场景下的对话历史主动管理」需求）
  // 默认开启：在把线程记忆注入 LLM 前，自动做语义压缩/清理/重组/容量淘汰。
  // 为什么可选：保留向后兼容，老配置文件无此字段时由 defaultConfig 提供默认值（开启）。
  contextGovernor?: ContextGovernorConfig;
  // 子智能体（多步 Agent）开关：开启时主问答路径自动注册 researcher 子智能体，
  // 父智能体可委派其在隔离上下文独立检索/研读知识库。默认关闭（零破坏，聚焦问答不受影响）。
  // 为什么可选：保留向后兼容，老配置文件无此字段时由 defaultConfig 提供默认值（false）。
  enableSubAgents?: boolean;
  // X-2 可恢复流式（resumable streaming）开关：开启后问答运行与 HTTP 请求解耦，
  // 客户端刷新/断网可凭 runId 重连继续接收同一响应，避免重跑昂贵的长耗时问答。
  // 默认关闭（零破坏）：关闭时路由走原有内联 SSE，完全不启用 StreamRunManager。
  // 为什么可选：保留向后兼容，老配置文件无此字段时由 defaultConfig 提供默认值（false）。
  enableResumableStream?: boolean;
  // 意图澄清配置：问题存在歧义时主动中断提问、列出多义解读选项供用户确认，
  // 再基于确认的意图继续检索回答（降低幻觉/答非所问概率）。参考 Trae/WorkBuddy 中断提问机制。
  // 为什么可选：保留向后兼容，老配置文件无此字段时由 defaultConfig 提供默认值（开启）。
  // 关闭方式：config.json 中 clarify.enabled = false，或请求 middlewares 不含 'clarify'。
  clarify?: ClarifyConfig;
  // MCP 服务端配置：对外暴露知识库能力给外部 AI Agent（MCP Server，Streamable HTTP）
  // 为什么可选：保留向后兼容，老配置文件无此字段时默认关闭（零破坏）。
  mcp?: McpConfig;
  // V4.0 知识校验配置（FR-17/18/19）：均可选，缺失时由 defaultConfig 提供默认值
  knowledge?: KnowledgeConfig;
  graph?: GraphGapsConfig;
  refs?: RefsConfig;
  // T04072 问答召回图拓配置：可选，缺失时由 defaultConfig 提供默认值（关闭，零破坏）
  query?: { graphExpand?: QueryGraphExpandConfig };
  // 自动更新配置（T00883 / T04534）：可选，缺失时由 defaultConfig 提供默认值（GitHub Releases 通道）
  update?: UpdateConfig;
}

// T04072 命中页一跳图拓配置。
// 为什么默认关闭：拓一跳会额外读邻居页并增加 prompt/工具结果体积，需实测 token 增量后再裁决默认值。
// 三个上限共同约束 token 增量：条数（maxNeighbors）、单页摘要（charsPerPage）、总量（totalChars）。
export interface QueryGraphExpandConfig {
  enabled?: boolean;
  maxNeighbors?: number;
  charsPerPage?: number;
  totalChars?: number;
}

// MCP 服务端配置（对外给外部 AI Agent 调用知识库的 MCP Server）
// 为什么 token 双轨：外部 Agent 无法走 Web 登录流程，用配置式 Bearer Token 鉴权。
//  - userToken：可访问查询/检索类工具
//  - adminToken：可访问全部工具（含写/维护类）；未设置时写工具回退用 userToken
//  - 均未设置且 authenticated=false 时 `/mcp` 对内网开放（本地部署便捷），否则 503 关闭
export interface McpConfig {
  // 是否启用 MCP Server 端点
  enabled: boolean;
  // 端点路径，默认 '/mcp'
  endpointPath?: string;
  // 提供能力时声明的 server 信息
  name?: string;
  version?: string;
  // 读/查询工具的 Bearer Token（可空）
  userToken?: string;
  // 写/维护工具的 Bearer Token（可空，未设置时回退到 userToken）
  adminToken?: string;
  // 是否强制鉴权（false 时未配置 token 也可访问；true 时必须配置 token 才可访问）
  authenticated?: boolean;
}

// ============================================================================
// V4.0 知识校验配置（FR-17/18/19 共享基础设施）
// ============================================================================

// 知识时效配置（FR-18）
// staleDays 是过期阈值：knowledge_class=dated 且 updated 距今超过该值即判 stale。
// reviewedAt 保质期思路：人工复核本身也有时效，复核超过同样阈值后页面重新进入 stale，
//   避免一次复核永久免检（对齐竞品 OKM 的事实时效语义）。
// 未覆盖的类别默认 unknown（宁保守不误判）。
export interface KnowledgeConfig {
  staleDays: number;
}

// 知识缺口检测配置（FR-17）
// minPages 是采样下限：页面总数低于该值返回 insufficient-data 而非误报，
//   避免在极小知识库上产生大量孤立/低密度误报。
export interface GraphGapsConfig {
  minPages: number;
}

// 引用权威度映射（FR-19）：source 类别值 → 权威度等级
// 为什么基于类别而非域名：现有 frontmatter.source 是类别枚举（web/manual/qq-chat），无 URL 信息，
//   域名分类需新增 source_url 字段且收益有限，类别粒度在单用户本地库场景已够用。
export interface RefsConfig {
  authorityMap: Record<string, string>;
}


// FR-13-2 OCR configuration structure
// apiKeyRef references env var name (backward compat); apiKey optional, written to config.json from frontend
// Read priority: config.json.ocr.apiKey > process.env[apiKeyRef] > fallback to llm config
export interface OcrConfig {
  provider: string;
  baseUrl: string;
  model: string;
  apiKeyRef?: string;
  apiKey?: string;
}

// FR-13-3 Audio/Video transcription configuration
// Why independent from llm: main LLM may not support audio transcription (e.g., deepseek-chat),
// user may configure a dedicated Whisper/audio model endpoint
// Read priority: config.json.audio.apiKey > process.env[apiKeyRef] > fallback to llm config
export interface AudioConfig {
  provider: string;
  baseUrl: string;
  model: string;
  apiKeyRef?: string;
  apiKey?: string;
}

// FR-09-3 Podcast (Audio Overview) configuration
// Why independent from llm: podcast TTS may use a different voice model (e.g., doubao-tts) than the main LLM
// Why optional: when not configured, podcast workflow only generates script without audio synthesis
export interface PodcastConfig {
  // TTS provider: doubao / openai / minimax (only doubao has backend stub)
  ttsProvider: string;
  // TTS API base URL (e.g., https://openspeech.bytedance.com)
  ttsBaseUrl: string;
  // TTS API key (optional: read from env var ttsApiKeyRef if not set)
  ttsApiKey?: string;
  ttsApiKeyRef?: string;
  // Voice ID for Host A (e.g., BV001_streaming)
  voiceA?: string;
  // Voice ID for Host B (e.g., BV002_streaming)
  voiceB?: string;
  // Speech rate (0.5 - 2.0, default 1.0)
  rate?: number;
}

// FR-09-3 Podcast generation result
export interface PodcastResult {
  // Generated script (Markdown with ## Host A/B sections)
  script: string;
  // Audio file paths relative to vault (empty when TTS not configured)
  audioFiles: string[];
  // Total duration in seconds (estimated from script length when TTS not available)
  durationSec: number;
  // Archive path under queries/ (e.g., queries/podcast-20260728-120000.md)
  archivePath: string;
  // Whether TTS synthesis was performed
  ttsEnabled: boolean;
}

// v3 媒体生成配置：Agnes Image/Video API 参数
// 为什么独立于 llm：图像/视频生成是专用模型，与主 LLM（如 deepseek-chat）解耦
// API key 优先级：media.agnes.apiKey > llm.apiKeys.agnes > process.env[apiKeyRef]
export interface MediaConfig {
  agnes: {
    // API base URL（OpenAI 兼容接口）
    baseUrl: string;
    // 环境变量名（向后兼容，与 apiKey 互斥）
    apiKeyRef: string;
    // 直接配置的 API key（可选，与 llm.apiKeys.agnes 互斥）
    apiKey?: string;
    // 图像生成模型名
    imageModel: string;
    // 视频生成模型名
    videoModel: string;
    // 默认图像尺寸（如 1024x768）
    defaultImageSize: string;
    // 默认图像比例（如 16:9）
    defaultImageRatio: string;
    // 默认视频尺寸（如 1280x720）
    defaultVideoSize: string;
    // 默认视频时长（秒）
    defaultVideoSeconds: number;
  };
  // T00320 管理员全局「共享媒体」配置：默认共享生图/视频，供未配置个人 BYOK 的用户降级使用。
  // 为什么独立于 media.agnes：与「共享AI（LLM）」降级思路一致，管理员在「共享AI」Tab 显式维护
  //   image/video 两组全局共享配置（可各自持有 baseUrl/apiKey/参数/扩展项），
  //   生成时优先级：用户 BYOK > media.shared（管理员共享）> media.agnes（默认兜底）。
  // 为什么 optional：未配置态与既有行为完全一致（个人 BYOK 与 media.agnes 兜底不受影响），向后兼容。
  // 为什么复用 MediaImageUserConfig/MediaVideoUserConfig：字段集合与个人媒体配置带长度一致，
  //   admin 表单/生成覆盖逻辑与 BYOK 共用同一套类型与 applyOverride 语义（type-sync-rule）。
  shared?: {
    image?: MediaImageUserConfig;
    video?: MediaVideoUserConfig;
  };
}

// ===== 媒体生成 BYOK 用户配置 + 预设（生图/视频可配置化）=====
// 为什么独立于服务端 MediaConfig.agnes：与 LLM 问答的 BYOK 一致，每用户生图/视频配置
// 由前端存 IndexedDB（services/mediaConfig.ts），随生成请求体透传给后端，后端不持久化。
// 为什么字段仍是"当前 Agnes 生效字段 + 预留扩展"：Agnes 实际只识别 model/size/ratio（图）与
//   model/size/seconds（视频），故核心配置这些；steps/cfgScale/sampler/seed/negativePrompt/fps/motion
//   为通用扩展，仅在用户显式填写时才追加到请求体（API 不识别则忽略），避免破坏现有请求导致 400。

// 生图用户的 BYOK 配置（图像生成）
export interface MediaImageUserConfig {
  // API base URL（OpenAI 兼容接口）
  baseUrl: string;
  // 用户个人 API key（BYOK，仅存本地，随请求透传，后端不落盘）
  apiKey: string;
  // 图像生成模型名
  model: string;
  // 分辨率，如 1024x768
  size: string;
  // 比例，如 16:9；可选，缺省走服务端默认
  ratio?: string;
  // 预留扩展：步数/CFG/Sampler/Seed/负面词（Agnes 或忽略；显式设置才发送）
  steps?: number;
  cfgScale?: number;
  sampler?: string;
  seed?: number;
  negativePrompt?: string;
}

// 视频生成用户的 BYOK 配置
export interface MediaVideoUserConfig {
  baseUrl: string;
  apiKey: string;
  videoModel: string;
  size: string;
  seconds: number;
  // 预留扩展：帧率/运动强度/Seed/负面词
  fps?: number;
  motion?: number;
  seed?: number;
  negativePrompt?: string;
}

// 前端随请求体透传的整包媒体生成配置（生图 + 视频两组，可只带其一）
export interface MediaGenerationConfig {
  image?: MediaImageUserConfig;
  video?: MediaVideoUserConfig;
}

// 生图预设模板（media-presets.json 一项）；供前端下拉一键应用，可手动微调后存为用户配置
export interface MediaImagePreset {
  key: string;
  label: string;       // 展示用场景名，如"高清写实"
  model: string;
  size: string;
  ratio?: string;
  steps?: number;
  cfgScale?: number;
  sampler?: string;
  seed?: number;
  negativePrompt?: string;
}

// 视频预设模板（media-presets.json 一项）
export interface MediaVideoPreset {
  key: string;
  label: string;       // 展示用场景名
  model: string;
  size: string;
  seconds: number;
  fps?: number;
  motion?: number;
  seed?: number;
  negativePrompt?: string;
}

// media-presets.json 整体结构（生图 + 视频两组预设）
export interface MediaPresetsFile {
  imagePresets: MediaImagePreset[];
  videoPresets: MediaVideoPreset[];
}

// v3 视频生成异步任务结果
// 为什么独立接口：视频生成是异步任务，需轮询状态，与同步的 query/podcast 结果结构不同
export interface VideoTaskResult {
  // Agnes 任务 ID（创建任务时返回）
  taskId: string;
  // Agnes 视频 ID（轮询状态时用）
  videoId: string;
  // 任务状态：queued(排队) → processing(生成中) → completed(完成) / failed(失败)
  status: 'queued' | 'processing' | 'completed' | 'failed';
  // 进度百分比 0-100
  progress: number;
  // 完成后的视频下载 URL（仅 completed 时有值）
  url?: string;
  // 下载归档到 vault queries/ 后的相对路径（仅 completed 时有值）
  archivePath?: string;
  // 失败原因（仅 failed 时有值）
  error?: string;
}

// FR-09-2 多模态结构化输出：query 主问答完成后追加的思维导图/FAQ/时间线/图像/PPT
// 为什么独立接口：多种模式共享 content 字段，type 区分渲染方式
export interface MultimodalOutput {
  type: 'mindmap' | 'faq' | 'timeline' | 'image' | 'ppt';
  content: string;
  // image 模式：图片访问 URL（公开路由 /api/media/file/...，无需认证，浏览器 <img> 可直接加载）
  imageUrl?: string;
  // ppt 模式：Marp Markdown 源码，前端用 @marp-team/marp-core 渲染
  pptMarkdown?: string;
}

// FR-12 AI 伙伴预设：config.json skills 数组项
// 为什么独立于 toolsConfig：Skills 是预设的概念组合（模型+范围+提示词+工具子集），
//   toolsConfig 是底层工具注册配置，两者层级不同
export interface SkillPreset {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  // 可选覆盖 LLM 模型（未设置时使用全局默认）
  model?: string;
  // 检索范围限定：'all' 全库 | { tags: [...] } 标签过滤 | { folder: '...' } 目录过滤
  scope: 'all' | { tags?: string[]; folder?: string };
  // 额外系统提示词（追加到 query prompt 末尾，非替换）
  systemPrompt?: string;
  // 输出格式偏好：qa(问答)/summary(摘要)/podcast(播客)
  outputFormat?: string;
  // 工具子集（空数组=不限制，使用 queryWorkflow 默认工具集）
  tools?: string[];
}

// ============================================================================
// 数据清洗模块类型（data-clean/）
// 被 dedup-engine.ts / quality-scanner.ts / diff-engine.ts / scheduler-manager.ts 共享
// ============================================================================

// 页面质量评分：scanVault 返回的单页评估结果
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
    encoding: string;
    directory: string;
  };
  issues: Array<{ code: string; severity: string; detail: string }>;
  suggestions: Array<{ type: string; detail: string; actionable: boolean }>;
}

// 重复页面对：deduplicatePages 两两判定结果
export interface DuplicatePair {
  pageA: PageQualityScore;
  pageB: PageQualityScore;
  similarity: number;
  matchType: 'exact' | 'near-duplicate' | 'semantic-similar';
  reason: string;
}

// 去重结果：deduplicatePages 返回的汇总
export interface DeduplicateResult {
  matches: DuplicatePair[];
  scannedPages: number;
  uniquePages: number;
  duplicateGroups: Array<{ pages: string[]; representativePath: string; totalWordsInGroup?: number }>;
}

// 合并结果：mergeDuplicatePages 返回
// kept/mergedFrom/updatesApplied/errors/dryRun 为必填：mergeDuplicatePages 初始化时即赋值
// linkReplacements/archiveResult 为可选：仅在链接替换或归档操作实际发生时赋值
export interface MergeResult {
  kept: string;
  mergedFrom: string[];
  updatesApplied: number;
  errors: string[];
  dryRun: boolean;
  linkReplacements?: number;
  archiveResult?: { archived: string[]; errors: string[] };
}

// T02797：存量错位页面（写在页面目录的子目录里，被 flat readdir 跳过 → 列表/搜索/统计/图谱一律看不见）。
// 检测独立于 scanVault 输出：错位页本身不在「页面总数」口径内，把它们混进同一张表会让本页总数
//   与仪表盘重新对不上（T02472 的同源缺陷），所以单列一条契约。
// suggestedPath：按 frontmatter type 反查（page-scope.TYPE_TO_PAGE_DIR）得出的正确落点；
//   type 缺失或未知时留在原顶层目录，只补掉多余的子目录层级。
// conflict：非 null 表示归位会把两页并成一个，此时只报冲突、不自动并页（人工确认后自行处理）。
export interface MisplacedPage {
  path: string;
  title: string;
  type: string;
  suggestedPath: string;
  conflict: string | null;
  // T04554：frontmatter 解析失败时的单行原因。此时 title 已回落为文件名、type 为空，
  // suggestedPath 按「留在原顶层目录」推断——清单要标出「这个建议是因为坏头而不确定」。
  metadataError?: string;
}

// 归位结果：promoteMisplacedPages 返回（dryRun=true 时 promoted 是「将要执行」的预览）
// skipped 与 errors 分开：前者是「按规则不该自动动」（已归位/有冲突），后者是「动手失败」
export interface MisplacedPromoteResult {
  promoted: Array<{ from: string; to: string }>;
  skipped: Array<{ path: string; reason: string }>;
  errors: string[];
  dryRun: boolean;
}

// 预检警告的按类聚合：服务端出分类与数量，前端不做字符串前缀解析（T02907——
// 482 条警告直出会刷屏，「路径里含冒号」「文案改动」都不该成为隐性破功点）。
export interface PrecheckWarningCategory {
  // 稳定键（前端按 key 定样式/定位），label 为可直接展示的中文文案
  key: 'bom' | 'unresolvedLink' | 'misplaced';
  label: string;
  count: number;
}

// 预检结果：precheckVault 返回的编码/frontmatter 健康检查
export interface PrecheckResult {
  scannedFiles: number;
  passed: boolean;
  warnings: string[];
  errors: string[];
  blocked: boolean;
  // 按类聚合的警告计数（T02907 起）：与 warnings 同一次扫描出数，不是二次解析
  warningCategories: PrecheckWarningCategory[];
}

// 定时扫描计划：scheduler-manager 持久化到 JSON 的调度配置
// lastRun/lastResult 可选：新建计划时尚未执行过扫描
export interface ScanSchedule {
  id: string;
  cron: string;
  enabled: boolean;
  lastRun?: string | null;
  lastResult?: { scannedFiles: number; passed: boolean } | null;
}

// 行级差异：diff-engine compareFiles 返回的单行 diff
export interface DiffLine {
  type: 'context' | 'add' | 'del';
  content: string;
  oldLine?: number;
  newLine?: number;
}

// 差异对比结果：diff-engine compareFiles 返回
export interface DiffResult {
  pathA: string;
  pathB: string;
  lines: DiffLine[];
  summary: {
    added: number;
    removed: number;
    unchanged: number;
    similarity: number;
  };
}

// MCP 服务器配置项。
// transport 三种模式：stdio（本地子进程）/ sse（HTTP+SSE）/ http（Streamable HTTP）。
// stdio 模式需要 command+args；sse/http 模式需要 url。
// env 注入子进程环境变量（如 API Key），避免命令行参数泄露。
//   注意：env 仅 stdio 模式生效，http/sse 模式不传递 env（避免 header 泄露 API Key）。
// timeoutMs：JSON-RPC 请求超时（ms），缺失时用 tools.mcpTimeoutMs 或内置默认值。
// triggerKeywords：懒加载触发关键词。非空时，只在用户问题命中任一关键词才连接该 MCP 服务器；
//   空数组/缺失时 auto 模式始终加载（保持兼容）。用于区分 Sequential Thinking 和 Excel 等使用场景。
// placeholderTools：懒加载占位工具列表。未触发关键词时注册占位 ToolDefinition，
//   让 LLM 从 name/description 感知可用能力，实际调用时才连接 MCP 并发现真实工具。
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
  // 懒加载触发关键词（小写匹配，任一命中即启用）
  triggerKeywords?: string[];
  // 懒加载占位工具：name 为工具名（不含 mcp__server__ 前缀，buildLazyToolDef 会自动加上），
  // description 描述能力，parameters 为 JSON Schema
  placeholderTools?: Array<{
    name: string;
    description: string;
    parameters?: object;
  }>;
}

// CLI 工具配置项。
// command 必须在 CLI_EXECUTOR_WHITELIST 白名单内（防注入）。
// argsTemplate 支持 {input} 占位符，由 LLM 工具参数填充。
// timeoutMs 缺省由配置决定，防止恶意长时占用。
export interface CliToolEntry {
  name: string;
  command: string;
  argsTemplate?: string;
  description: string;
  timeoutMs?: number;
  enabled: boolean;
}

// 场景路由规则：关键词命中时启用指定工具。
// tools 字段为工具名列表（MCP 工具名格式：mcp__{server}__{tool}；CLI 工具名即 name）。
export interface SceneRule {
  name: string;
  keywords: string[];
  tools: string[];
  enabled: boolean;
}

// 工具配置总入口。
// routerMode: 'keyword' 关键词匹配场景工具 | 'auto' 注入所有启用工具让 LLM 自主决策。
// mcpTimeoutMs: MCP JSON-RPC 请求全局默认超时（ms），per-server 可用 McpServerEntry.timeoutMs 覆盖。
export interface ToolsConfig {
  mcpServers: McpServerEntry[];
  cliTools: CliToolEntry[];
  scenes: SceneRule[];
  routerMode: 'keyword' | 'auto';
  mcpTimeoutMs?: number;
}

// LLM 预设项（GET /api/ai/presets）。
// 数据源：api/llm-presets.json（外置 JSON，运维可编辑增删厂商预设）。
// vision 字段（F-3.5）：标识模型是否支持图片输入，前端据此决定图片按钮是否灰显。
// 与前端 types.ts 的 LlmPreset 接口对齐（type-sync-rule）。
export interface LlmPreset {
  key: string;
  label: string;
  provider: string;
  baseUrl: string;
  model: string;
  apiKeyRef: string;
  apiKeyUrl: string;
  // T06054：预设说明文案，前端 Config 页以 title 展示；与前端 types.ts 镜像对齐。
  description?: string;
  vision?: boolean;
}

// ===== 系统清理模块类型 =====
// 参考闲鱼项目系统清理模块设计，适配 wiki 项目（无数据库/无浏览器/Node.js 文件系统）。
// 核心机制：dry_run 预览 + 浏览器原生二次确认 + 审计日志 + 4 类清理对象独立配置。

// 清理请求体（4 类清理对象共用同一模型）
// - target: 清理目标，空时由路由默认为 'all'
// - days: 保留天数，仅 run_logs/raw_archive 使用（compile_cache/run_state 与时间无关）
// - dry_run: 预览模式，true 时只列出将删除项不实际执行
export interface CleanupRequest {
  target: string;
  days: number;
  dry_run: boolean;
}

// 清理结果统一结构
export interface CleanupResult {
  target: string;
  days: number;
  dry_run: boolean;
  // 成功列表（dry_run 模式下前缀 [预览]）
  cleaned: string[];
  // 错误列表（任一子项失败不影响其他子项）
  errors: string[];
  // 成功项数
  count: number;
  // 释放空间（MB）：4 类目标真实删除的字节数累加后换算，预览模式（dry_run）与
  // 「本次一个文件都没删」时该字段缺省——前端据此不渲染「释放 X MB」，而不是渲染一个 0。
  // 命名用 snake_case 的理由：本响应体里唯一的多词字段（dry_run）与审计日志字段都是
  // snake_case，前端镜像类型 CleanupResult 与 Cleanup.vue 读的也是 snake_case 名字。
  // T02773：本字段曾写作后端私有 camelCase，而 TS 的 api/frontend 两侧 tsconfig 都只
  // include 各自的 src/**/*，镜像类型不同源，编译器查不出这种跨服务契约错配 →
  // 前端恒取到 undefined，「释放 X MB」在任何清理量下都不显示（数值本身算对了，
  // 审计日志里能看到）。键名一致性由 api/test/cleanup-freed-contract.test.ts 锁死。
  total_freed_mb?: number;
}

// 活跃任务快照（T02655）：真实删除模式下的硬拦截依据。
// - compile / query：当前**已在执行**的任务数（队列中排队的编译不计入）
// - blockedTargets：按当前活跃状态判定「不允许真实删除」的具体清理目标
//   为什么由后端算而不是前端判：前端只能拿到计数，拦截口径必须与 POST 守卫同源，
//   否则置灰规则和 409 规则会漂移（置灰了却还能从别的入口打进来）。
export interface CleanupActiveState {
  compile: number;
  query: number;
  // 只列具体目标，不列 'all'：'all' 由「任一子目标被拦」在前端隐式推出，
  // 避免两套判定入口
  blockedTargets: string[];
  // 与 blockedTargets 对应的原文原因（前端置灰提示直接引用，措辞不各写一份）
  blockedReasons: { target: string; reason: string }[];
}

// 运行状态目录的角色（T02808）。
// 判据与 routes/cleanup.ts 的 isLegacyStateDir 同源：清单首项 = 写入侧规范目录，其余都是历史落点。
// 前端「高级」面板的「当前存放位置 / 旧存放位置」文案按这一档取，两侧不得各写一套判断。
export type CleanupRunStateRole = 'canonical' | 'legacy';

// 「运行状态」一类对象实际扫描的目录（T02808 / T02887 推广到四类清理目标）。
// 为什么要把目录清单随状态一起返回：清理页原先只报一个合并后的数字，用户看不出这些文件
// 落在几个位置、其中多少是升级前的历史落点，也就无法判断「清完会不会再来」。
// path 逐字取自后端真实扫描的目录/根（不做相对化、不做美化），
// 页面显示的路径与后端真实扫描路径因此是同一个字符串。
export interface CleanupRunStateDir {
  path: string;
  // 该位置内的对象个数。口径随目标而变（T02887）：run-state/run-logs/raw 是文件数，
  // compile-cache 是缓存文件里的条目数——与各自卡面计数同口径，保证
  // 「卡面计数 = 各目录计数之和」逐类成立。
  fileCount: number;
  sizeMb: number;
  role: CleanupRunStateRole;
  // 该位置是否存在。compile-cache 指缓存文件、其余指目录：false 时 fileCount 必为 0，
  // 前端据此区分「这个位置还没有产物」与「位置在、但里面是空的」
  exists: boolean;
}

// 存储状态总览（GET /api/cleanup/status 返回结构）
// 统计范围必须与实际清理范围严格一致，避免「显示 0MB 但清理 271 项」歧义
export interface CleanupStorageStatus {
  // 活跃任务快照（T02655：前端据此把被拦的卡按钮置灰并说明原因）
  active: CleanupActiveState;
  // 编译缓存：.harness/compile-cache.json
  compileCache: {
    exists: boolean;
    sizeMb: number;
    entryCount: number;
    // T02887：entryCount = dirs 各项之和（同一批逐根统计求和得出）
    dirs: CleanupRunStateDir[];
  };
  // 运行状态：.harness/state/*.json
  runState: {
    fileCount: number;
    sizeMb: number;
    oldest: string | null;
    // T02808：合并计数的来源目录清单。fileCount = dirs 各项之和（由同一次逐目录统计
    // 求和得出，不是两条代码路径的巧合），前端「高级」面板据此列出真实路径。
    dirs: CleanupRunStateDir[];
  };
  // 运行日志：.harness/logs/*.log
  runLogs: {
    fileCount: number;
    sizeMb: number;
    oldest: string | null;
    // T02887：fileCount = dirs 各项之和
    dirs: CleanupRunStateDir[];
  };
  // 原始资料存档：vault/raw/ 下内部临时前缀文件（wiki-batch-*/wiki-compile-*/input-*）
  rawArchive: {
    fileCount: number;
    sizeMb: number;
    oldest: string | null;
    // T02887：raw 目录单一写入口径，清单恒为单项 canonical
    dirs: CleanupRunStateDir[];
  };
}

// 真实删除被拦截时的 409 响应体（T02655 / T02774）。
// 为什么用结构化原因而不是只回一句 error：前端要把「谁在跑、为什么拦、我该等什么」
// 分开呈现（error 给人看，blocked[] 给判定用，reasons[] 按目标逐条说明代价）。
// 两种 code 的语义不同，前端文案也不同：
//  - cleanup_blocked_by_active_task：有编译/问答在跑，blocked[] 列出被拦目标（可据此置灰）；
//  - cleanup_blocked_by_concurrent_cleanup：上一次真实清理还在删（T02774 的互斥），
//    与「目标是否安全」无关，故 blocked[] 恒为空——前端不能套用置灰逻辑。
//  - cleanup_blocked_by_other_process（T02817）：**另一个服务实例**正在真删。
//    本进程的 held 看不见它，靠 `.harness/cleanup.lock` 才判得出来；blocked[] 同样恒为空。
// T02895：三值联合已被前端镜像（契约测试的属性级字面量比对可见），前端按 code
// 给差异化操作指引；error/reasons 仍由本侧生成、保持「发生了什么」的唯一来源。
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

// ============================================================================
// QQ 聊天记录导入子系统（qq-ingest/）类型定义
// 对应 SRS §6.3，由 qq-preprocess.ts / qq-ingest routes / qq-extract.md 共享
// ============================================================================

// QQ 导入子系统配置：所有参数集中管理，遵循"配置化无硬编码"硬约束
// - noise_rules: 噪声过滤规则开关表（key=规则名，value=是否启用）
// - privacy_patterns: PII 脱敏正则表（key=规则名，value=正则字符串）
//   为什么用字符串而非 RegExp：JSON 不支持正则字面量，运行时由 qq-preprocess 编译
// - max_batch_size: 单次批量抽取的对话块上限，防 LLM 上下文溢出
// - chunk_threshold: 长群聊分块阈值（消息条数），超过则按时间窗口切分
// - extract_model: 价值抽取专用模型（可与主 llm.model 不同，支持按任务选型）
// - extract_base_url: 抽取专用模型 baseUrl（OpenAI 兼容协议）
//   为什么独立：extract_model 可能用不同 provider（如 glm-4-plus vs 主 model agnes-2.5-flash），
//   需独立 baseUrl 避免请求发错端点
// - extract_token_budget: 抽取阶段 token 预算上限，独立于 budget.tokenBudget
//   为什么独立：抽取任务长文本场景多，避免与编译任务争用预算
export interface QqConfig {
  noise_rules: Record<string, boolean>;
  privacy_patterns: Record<string, string>;
  max_batch_size: number;
  chunk_threshold: number;
  extract_model: string;
  extract_base_url: string;
  extract_token_budget: number;
}

// 预清洗阶段输出结构（POST /api/qq-ingest/preview 与 extract 内部共用）
// - rawId: UUID v4，作为整条流水线的唯一标识，用于 draft/compile 阶段溯源
// - meta: 统计元数据，前端进度条与 Browse 视图审核页消费
//   - chatName: 群名/好友昵称（从导出文件头部解析）
//   - dateRange: "YYYY-MM-DD ~ YYYY-MM-DD" 时间跨度
//   - originalCount: 原始消息条数（含噪声）
//   - filteredCount: 噪声过滤后保留条数
//   - redactedCount: 触发 PII 脱敏替换的消息条数
// - rawPath: 落盘到 vault/raw/ 的相对路径（如 "raw/qq-xxx-20260722.json"）
//   为什么落盘：raw/ 不可变是 Karpathy 三层架构硬约束，draft/compile 需基于存档而非内存
export interface QqPreprocessResult {
  rawId: string;
  meta: {
    chatName: string;
    dateRange: string;
    originalCount: number;
    filteredCount: number;
    redactedCount: number;
  };
  rawPath: string;
}

// 价值抽取阶段输出结构（POST /api/qq-ingest/extract 的 SSE done 事件 payload）
// qaPairs 与 solutions 均为候选 draft，需人工审核后才能触发 compile
export interface QqExtractResult {
  qaPairs: QaPair[];
  solutions: QqSolution[];
}

// 业务 Q&A 配对（抽取自群聊中的问答对话）
// - answerer: 答复者昵称（脱敏后保留，用于 frontmatter author 字段）
// - ts: ISO8601 时间戳，对应原文消息时间
// - context: 问答上下文（前后 N 条消息摘要），帮助审核者理解场景
// - original_refs: 原文片段引用数组（RAG 证据约束：LLM 必须基于原文，禁止编造）
//   为什么是数组：一条 Q&A 可能由多条原始消息综合而成
// - tags: LLM 自动标注的标签（如 ["部署","报错"]），用于 compile 阶段归类
export interface QaPair {
  question: string;
  answer: string;
  answerer: string;
  ts: string;
  context: string;
  original_refs: string[];
  tags: string[];
}

// 问题解决方案沉淀（抽取自群聊中"问题描述→排查→解决"的完整片段）
// - background: 问题背景描述（业务场景、触发条件）
// - steps: 解决步骤数组（有序列表，每项为一个操作步骤）
// - caveats: 注意事项/坑点（LLM 从对话中提取的避坑提示）
// - original_refs: 原文片段引用（RAG 证据约束）
// - ts: 首条相关消息的 ISO8601 时间戳
export interface QqSolution {
  title: string;
  background: string;
  steps: string[];
  caveats: string;
  original_refs: string[];
  ts: string;
}

// ============================================================================
// 技能（Skill）导入子系统类型定义
// 对应需求 3：支持上传 ZIP 压缩包或 .skill 格式文件的技能导入功能。
// 存储路径：karpathy-wiki/data/skills/{skillId}/
// 文件格式：.skill（ZIP 归档主格式，内含 SKILL.md + 可选 config/references/assets 等子目录）
//          或 .md（纯 Markdown 辅格式，单文件技能）
// ============================================================================

// 技能元数据（GET /api/skills 列表项 + GET /api/skills/:id 详情头）
// - id: 技能唯一标识（导入时从文件名派生，白名单清洗后作为目录名）
// - name: 技能名称（从 SKILL.md frontmatter name 字段或文件名派生）
// - description: 技能描述（从 SKILL.md frontmatter description 字段或首段文本派生）
// - format: 导入文件格式（'zip' ZIP 归档 | 'md' 纯 Markdown）
// - importedAt: 导入时间戳（ISO8601，落盘时生成）
// - size: 技能目录占用字节数（导入时计算，便于用户感知存储占用）
// - entryFile: 入口文件相对路径（如 'SKILL.md' 或 'skill.md'）
export interface SkillMeta {
  id: string;
  name: string;
  description: string;
  format: 'zip' | 'md';
  importedAt: string;
  size: number;
  entryFile: string;
  // T02917 启用状态：落在 SKILL.md frontmatter 的 enabled 字段。
  // 缺失即视为 true——存量技能升级后不得被静默禁用。
  enabled: boolean;
  // T04554：SKILL.md 的 frontmatter 解析失败时的单行原因。
  // 此时 description 是正文首段回落的产物，与技能作者声明的 description 不是一回事，列表须标注。
  metadataError?: string;
}

// 技能详情（GET /api/skills/:id 返回）
// 在 SkillMeta 基础上扩展内容字段，供前端预览技能全文
export interface SkillDetail extends SkillMeta {
  // SKILL.md 文件全文内容（Markdown）
  content: string;
  // 技能目录下所有文件相对路径列表（便于前端展示技能结构树）
  files: string[];
}

// 技能导入请求体（POST /api/skills/import multipart 上传）
// 由 multipart 解析后填充，file 字段为上传的 ZIP 或 .md 文件
export interface SkillImportResult {
  ok: boolean;
  skill: SkillMeta;
  // 警告信息列表（如跳过的非法文件、超出大小限制的单文件等，不阻断导入但需告知用户）
  warnings: string[];
}

// 技能导入校验错误（POST /api/skills/import 返回 400/500 时）
export interface SkillImportError {
  error: string;
  details?: string;
}
