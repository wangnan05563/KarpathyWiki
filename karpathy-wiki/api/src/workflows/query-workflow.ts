import type { ToolDefinition, HarnessConfig, StepEvent } from '@wiki/harness';
import { Harness } from '@wiki/harness';
import fs from 'node:fs/promises';
import type { VaultService } from '../vault/vault-service.js';
import type { QueryInput, AnswerChunk, ThinkingChunk, WebRef, WebSearchConfig, ToolsConfig, MediaConfig, MediaImageUserConfig, AppConfig, QueryGraphExpandConfig } from '../types.js';
import { searchPages, type SearchHit } from '../search-util.js';
// T04072 命中页一跳图拓：沿 wikilink/反向链接取邻居摘要，邻居不算一手命中（不给 slot）
import { expandNeighbors, type NeighborHit } from '../search/graph-expand.js';
// T04066 问答接入混合检索：BYOK embedding 配置随问答请求携带，命中时改走 FR-20 双路召回（含懒索引）
import { hybridSearch, type EmbeddingConfig } from '../search/hybrid-search.js';
// T04100：与 /api/search 同源的 mtime 增量同步（不新建第二套同步/缓存口径）
import { ensureIndexSynced } from '../search/indexed-search.js';
// T02921：wikilink 抽取取自 link-parser 单一来源（拆别名/锚点，refs 才能解析到真实页面）
import { extractWikilinkTargets } from '../vault/link-parser.js';
import { createWebSearchTool } from '../tools/web-search.js';
import { loadExtendedTools } from '../tools/registry.js';
// T04176 兜底归因：降级链失败时按 LLM 错误分类记原因，并把「未覆盖」与「服务故障」两种兜底文案分开
import { friendlyLlmError } from '../utils/llm-error.js';
// T04176 降级检索取词：中文问题按空白切词只剩整句，需先抽关键词再交给 searchPages
import { extractSearchKeywords } from '../utils/query-keywords.js';
// FR-19 引用置信：把 harness/fallback 产出的 string[] refs 升级为携带三信号（权威/完整/复核）+ 时效的对象数组。
// 为什么在顶层做统一升级：refs 最终只有 harness/fallback 两处产出，顶层包装一次即可覆盖全部降级链，
// 避免在每个 yield refs 点各插一遍转换逻辑（DRY + 降低遗忘风险）。
import { buildRefSignals } from '../utils/ref-signal.js';
// FR-09-2 多模态输出：主问答完成后追加生成 mindmap/faq/timeline
// 为什么放在主问答之后：避免结构化输出污染主答案的流式体验；失败不阻塞主问答
import { generateMultimodalOutput, getModeLabel, type MultimodalMode } from './multimodal-output-workflow.js';
// v3 媒体生成：图像/PPT 在 done 前推送 image/ppt 事件
import { generateImage, generatePpt } from './media-generation-workflow.js';
// 意图澄清：先澄清后执行的可复用门禁（检测歧义 → 中断列出解读选项 → 用户确认后继续）
import { runClarifyGate } from './clarify/gate.js';
import type { ClarifyConfig } from './clarify/clarify-types.js';
import type { ClarifySessionStore } from './clarify/clarify-store.js';

// 加载 query prompt 单点存储。与 compile 共用 prompts/ 目录，保证两阶段等价（M-3）。
// 路径解析统一走 runtime.ts，兼容开发模式与 SEA 打包模式
import { getPromptPath, getDataDir } from '../utils/runtime.js';
async function loadQueryPrompt(): Promise<string> {
  return fs.readFile(getPromptPath('query.md'), 'utf8');
}

// JSON Schema 简写：所有工具参数均为对象，避免重复样板。
function objSchema(properties: Record<string, unknown>, required: string[]) {
  return {
    type: 'object',
    properties,
    required,
  } as const;
}

// T04066 问答取数：有 BYOK embedding 且无 FR-12 范围限定时走 FR-20 混合检索，其余保持关键词扫描。
// 为什么范围限定场景不放宽：hybridSearch 作用于全库 chunk 索引、没有 folder/tags 过滤能力，
// 带 scopeFilter 的问答改走它会扩大可召回页面集（AI 伙伴预设的范围限定被绕过），故固定走关键词路。
// 为什么零命中也退回：混合检索只覆盖已入索引页面，未索引/刚保存的页面仍需关键词兜底，保证不比现状差。
// T04100：语义路取数前先做增量同步——问答与 /api/search 共用同一份索引 status（同一 ensureIndexSynced），
//   否则「刚保存、还没被搜索页同步过」的新页面在问答里缺席（hybridSearch 的懒索引只补 pending 页，
//   从未入过索引的页面不在补算清单里）。同步自带单飞 + 节流，常态只是一次 mtime 比对。
export async function retrieveForQuery(
  vault: VaultService,
  keywords: string,
  scopeFilter?: { tags?: string[]; folder?: string },
  options: { embedding?: EmbeddingConfig; dataDir?: string; limit?: number } = {},
): Promise<Array<SearchHit & { source: 'keyword' | 'semantic' | 'both' }>> {
  const limit = options.limit ?? 20;
  if (options.embedding?.apiKey && !scopeFilter) {
    const dataDir = options.dataDir ?? getDataDir();
    try {
      await ensureIndexSynced(dataDir, vault);
    } catch {
      // 同步失败（索引库不可写 / vault 读取异常）不阻断问答：仍按现有索引召回，零命中再退回关键词
    }
    try {
      const { hits } = await hybridSearch(dataDir, vault, {
        query: keywords,
        limit,
        embedding: options.embedding,
      });
      if (hits.length > 0) {
        // 语义路的命中数/关键词加权分不适用（它是向量相似度排序），占位 0 表示「非关键词口径」；
        // 契约字段保留是为了让两条取数路径对下游同形（T04560 加 score 时一并补齐）。
        return hits.map((h) => ({ path: h.path, title: h.title, snippet: h.snippet, hits: 0, score: 0, source: h.source }));
      }
    } catch {
      // 混合检索不可用（索引缺失 / embedding 调用失败）：退回关键词扫描，与 FR-20 静默降级一致
    }
  }
  const hits = await searchPages(vault, keywords, limit, scopeFilter ? { folder: scopeFilter.folder, tags: scopeFilter.tags } : undefined);
  return hits.map((h) => ({ ...h, source: 'keyword' as const }));
}

// query 工作流的工具集。仅提供只读工具，query 不允许写 Vault（AC-03-2）。
// §5.2 当 options.webSearch 为 true 时，追加 web_search 工具。
// FR-21 引用溯源：citationSink 收集 search_pages 命中的页面（保持调用顺序）作为
// 引用槽位——槽位编号 n 与 LLM 答案中的 [n] 内联编号一一对应（done 时并入 refs）。
// T04072：graphExpand 开启时额外返回一跳邻居（kind='neighbor'，只有摘要、无 slot），
// neighborSink 收集这些邻居路径供 done 时标记 RefSignal.origin（不计引用槽位）。
export function createQueryTools(
  vault: VaultService,
  options: { webSearch?: boolean; webSearchConfig?: WebSearchConfig; scopeFilter?: { tags?: string[]; folder?: string }; citationSink?: string[]; embedding?: EmbeddingConfig; dataDir?: string; graphExpand?: QueryGraphExpandConfig; neighborSink?: string[] } = {},
): ToolDefinition[] {
  const scopeFilter = options.scopeFilter;
  const tools: ToolDefinition[] = [
    {
      name: 'search_pages',
      description: '按关键词搜索知识库页面。返回匹配页面（kind="hit"，含槽位编号 slot、路径与摘要片段）；图拓开启时还可能返回 kind="neighbor" 的一跳关联页（仅摘要、无 slot，需要全文请用 read_page）。答案中用 [slot] 引用 hit 页面。',
      parameters: objSchema(
        { keywords: { type: 'string', description: '搜索关键词，多个词用空格分隔' } },
        ['keywords'],
      ),
      handler: async (args: unknown) => {
        const { keywords } = args as { keywords: string };
        // FR-12 scopeFilter：AI 伙伴预设的范围限定通过检索范围生效；T04066 配了 embedding 时改走混合检索
        const hits = await retrieveForQuery(vault, keywords, scopeFilter, {
          embedding: options.embedding,
          dataDir: options.dataDir,
        });
        // T04072：命中页拓一跳邻居；关闭时整段跳过（零破坏）
        const neighbors = options.graphExpand?.enabled
          ? await expandNeighbors(vault, hits.map((h) => h.path), options.graphExpand)
          : [];
        // FR-21：命中页面按返回顺序登记为引用槽位（跨多次搜索去重），并把 slot 下发给 LLM
        const sink = options.citationSink;
        const hitEntries = hits.map((h) => {
          let slot = -1;
          if (sink) {
            const existing = sink.indexOf(h.path);
            if (existing >= 0) slot = existing + 1;
            else {
              sink.push(h.path);
              slot = sink.length;
            }
            // 该页已被本次检索正式命中：从邻居集合移除，避免 refs 被误标为 neighbor
            const ns = options.neighborSink;
            const neighborIdx = ns ? ns.indexOf(h.path) : -1;
            if (ns && neighborIdx >= 0) ns.splice(neighborIdx, 1);
          }
          return { kind: 'hit', slot: slot > 0 ? slot : undefined, path: h.path, title: h.title, snippet: h.snippet };
        });
        // 邻居只给摘要与链接方向，不占引用槽位；已作为 slot 引用过的页面不重复展示
        const neighborEntries = neighbors
          .filter((n) => !sink?.includes(n.path))
          .map((n) => {
            if (options.neighborSink && !options.neighborSink.includes(n.path)) {
              options.neighborSink.push(n.path);
            }
            return { kind: 'neighbor', path: n.path, title: n.title, snippet: n.snippet, via: n.via };
          });
        return [...hitEntries, ...neighborEntries];
      },
    },
    {
      name: 'read_page',
      description: '读取知识库中指定页面的完整内容。',
      parameters: objSchema(
        { path: { type: 'string', description: '页面相对路径，如 concepts/llm-wiki.md' } },
        ['path'],
      ),
      handler: async (args: unknown) => {
        const { path: p } = args as { path: string };
        return vault.readFile(p);
      },
    },
  ];

  // §5.2 联网搜索：当配置了 webSearch 且 apiKey 可用时注入工具
  if (options.webSearch && options.webSearchConfig) {
    const webTool = createWebSearchTool(options.webSearchConfig);
    if (webTool) {
      // 适配 ToolDefinition 签名：web-search.ts 的 handler 是单参，harness 的 handler 是双参
      tools.push({
        name: webTool.name,
        description: webTool.description,
        parameters: webTool.parameters,
        handler: async (args: unknown) => webTool.handler(args),
      });
    }
  }

  return tools;
}

// 从最终答案文本中提取 [[页面名]] 引用，并通过 vault.resolvePageName 解析为实际文件相对路径。
// 为什么解析为路径：RefsList 点击参考资料跳转 Browse 时，前端直接把 ref 当 path 传给 /api/files，
// 若传页面名（如 "llm-wiki"）后端 readFile 找不到文件返回 404。解析为路径（如 "concepts/llm-wiki.md"）
// 后跳转即可正常读取。找不到对应文件时保留原页面名（向后兼容，前端仍可展示）。
async function extractRefs(text: string, vault: VaultService): Promise<string[]> {
  // 拆掉别名/锚点取真实目标名：[[page|别名]] / [[page#章节]] 都能解析到实际文件
  const pageNames = extractWikilinkTargets(text);
  // 并行解析每个页面名为文件路径，避免串行 fs.access 等待
  const resolved = await Promise.all(
    Array.from(pageNames).map(async (name) => {
      const path = await vault.resolvePageName(name);
      return path ?? name;
    }),
  );
  // 去重：不同页面名可能解析到同一文件（理论上不会，但防御性去重）
  return Array.from(new Set(resolved));
}

// 构造附件提示文本块。
// 为什么不直接传 base64 给 LLM：harness 的 Message.content 仅支持 string，multimodal 需扩展 harness。
// 当前方案：在 prompt 中告知 LLM 用户上传了附件（文件名 + MIME），LLM 可据此理解用户意图。
// 后续若需真正的 multimodal 支持，需扩展 wiki-harness 的 Message 类型。
function buildAttachmentHint(attachments?: QueryInput['attachments']): string {
  if (!attachments || attachments.length === 0) return '';
  const lines = attachments.map((a, i) =>
    `${i + 1}. 文件名: ${a.filename}, 类型: ${a.mimeType}`,
  );
  return `\n## 用户上传的附件\n用户上传了 ${attachments.length} 个附件，请参考附件信息回答：\n${lines.join('\n')}\n`;
}

// 构造深度思考模式提示。
// §5.2 deep 模式：增加推理深度提示，引导 LLM 展示思考过程
function buildDeepModeHint(mode?: string): string {
  if (mode === 'deep') {
    return '\n## 深度思考模式\n请深入思考用户问题，分步骤推理，确保答案的准确性和完整性。\n';
  }
  return '';
}

// 构造 query 任务的完整 prompt 字符串。
// 提取为独立函数降低 queryWithHarness / queryWithHarnessStream 认知复杂度（S3776），
// 两分支共享同一 prompt 构造逻辑，保证等价（M-3）。
async function buildQueryTask(
  input: QueryInput,
  options: { systemPrompt?: string },
): Promise<string> {
  const promptTemplate = await loadQueryPrompt();
  const historyStr = input.history && input.history.length > 0
    ? input.history.map((h) => `${h.role === 'user' ? '用户' : '助手'}: ${h.content}`).join('\n')
    : '';
  const historySection = historyStr ? `## 历史对话\n${historyStr}` : '';
  const attachmentHint = buildAttachmentHint(input.attachments);
  const deepHint = buildDeepModeHint(input.mode);
  const skillHint = options.systemPrompt ? `\n## AI 伙伴指令\n${options.systemPrompt}\n` : '';
  // 意图澄清：用户已确认的意图注入为最高优先级指令，消除歧义并防再次追问
  const intentHint = input.confirmedIntent
    ? `\n## 已确认的意图\n用户已确认其意图为：${input.confirmedIntent}\n请严格基于该意图回答，不要再就理解分歧追问或列举其他解读。\n`
    : '';

  return `${promptTemplate}

## 用户问题
${input.question}

${historySection}
${attachmentHint}
${deepHint}
${intentHint}
${skillHint}
`;
}

// 基于问题和答案生成追问建议。
// 为什么用规则而非 LLM 二次调用：追问建议是轻量级 UI 辅助，规则方案零延迟零成本。
// 策略：从答案中提取引用页面名构造"详细解释"类问题，从问题关键词构造"对比/扩展"类问题。
function generateFollowups(question: string, answer: string, refs: string[]): string[] {
  const followups: string[] = [];

  // refs 现在是文件相对路径（如 concepts/llm-wiki.md），追问展示用页面名更友好
  // 兼容未解析的页面名（endsWith('.md') 判断区分路径与裸页面名）
  const refNames = refs.map((r) => {
    if (r.endsWith('.md')) {
      const slash = r.lastIndexOf('/');
      return r.slice(slash + 1, -3);
    }
    return r;
  });

  // 策略 1：基于引用页面构造追问
  if (refNames.length > 0) {
    followups.push(`详细解释一下「${refNames[0]}」的概念`);
    if (refNames.length > 1) {
      followups.push(`「${refNames[0]}」和「${refNames[1]}」有什么区别？`);
    }
  }

  // 策略 2：基于问题关键词构造扩展追问
  // 提取问题中的核心词（去掉疑问词后的前 10 个字符）
  const coreQuestion = question
    .replace(/^(什么是|什么是|如何|为什么|怎么|请|能不能|可以|能否)/, '')
    .replaceAll(/[？?]/g, '')
    .slice(0, 15);
  if (coreQuestion) {
    followups.push(`${coreQuestion}有哪些实际应用场景？`);
  }

  // 策略 3：通用追问模板
  if (followups.length < 3) {
    followups.push('知识库中还有哪些相关内容？');
  }

  // 去重并限制 3 条
  return [...new Set(followups)].slice(0, 3);
}

// T04456：「这一轮到底有没有给出答案正文」的单一判据。
// 为什么在消费侧测量、而不是让各级生成器为空答案抛错：空答案来自 HTTP 200（迭代器正常走完），
// 抛错要改三处生成器并牵动 wiki-harness 的判定；测量真正发到 wire 上的正文只需一处口径，
// 且顺带覆盖「只回一串空白」这种看起来成功、实则一只空泡的形态。
// 用类型谓词：收窄后调用方可以直接把结果当非空 string 用，不必再挂断言。
export function hasAnswerBody(text: string | null | undefined): text is string {
  return typeof text === 'string' && text.trim().length > 0;
}

// 计的是「答案正文块」的个数，不是字符数：text 要 trim 后非空；image / ppt 本身就是正文
// （多模态与幻灯片回复可以一个 text 都没有）。thinking / refs / followups / progress 一律不算——
// 「只有思考过程没有答案」正是本单要归因的那种形态。
export function answerBodyChunks(chunk: AnswerChunk): number {
  return (hasAnswerBody(chunk.text) ? 1 : 0) + (chunk.image ? 1 : 0) + (chunk.ppt ? 1 : 0);
}

// 把答案文本按更细粒度（小段）切分，逐块 yield 模拟流式输出。
// v2 优化：从"按句子切分"改为"按短句/短语切分"：
//   1. 句子切分（句号/问号/感叹号边界）后单块仍可能很长（80-200 字），首屏等待仍久
//   2. 短句切分：句号、问号、感叹号、分号、逗号、冒号、换行都作为自然切分点，
//      单块平均 4-10 字，配合前端逐字渲染可获得接近真实 LLM stream 的"打字机"体验
//   3. 标点保护：切分时把标点保留在前一块末尾，避免"票交所接口。"被切成"票交所接口" + "。"
// 全角/半角标点经 NFKC 归一化后等价，去重保留全角作主分隔符（S5869）；
// 显式分组明确 | 优先级（S5850）
function* yieldAnswerInSentences(answer: string): Iterable<AnswerChunk> {
  // 用非贪婪正则按中文常用标点切分，标点跟随前一块；末尾无标点的尾部单独成块
  // 切分字符：。！？；，：、  + 半角 . ! ? ; , :
  const splitRe = /([。！？；，：、.!?;,:]+)|([^。！？；，：、.!?;,:]+$)/g;
  const parts: string[] = [];
  let lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = splitRe.exec(answer)) !== null) {
    if (m.index > lastIndex) {
      // 上一个切分点到本次匹配起点之间的剩余文本
      const tail = answer.slice(lastIndex, m.index);
      if (tail) parts.push(tail);
    }
    if (m[1]) {
      // 标点跟随前一块：把标点合并到最后一个非空 part
      const last = parts.pop();
      parts.push((last || '') + m[1]);
    } else if (m[2]) {
      // 末尾无标点的尾部
      parts.push(m[2]);
    }
    lastIndex = splitRe.lastIndex;
  }
  // 处理最后一段（lastIndex 之后的剩余）
  if (lastIndex < answer.length) {
    parts.push(answer.slice(lastIndex));
  }
  // 兜底：空结果
  if (parts.length === 0 && answer) parts.push(answer);
  for (const s of parts) {
    if (s) {
      yield { text: s };
    }
  }
}

// query 进度步骤与进度事件类型（S4323：提取联合类型为别名，多处复用）
type QueryProgressStep = 'searching' | 'fetching' | 'done';
type QueryProgress = { step: QueryProgressStep; count?: number };

// v2: 多输出模式多选类型与默认值
// 与 QueryInput.outputModes 一致；空数组/未配置时全开
type OutputMode = 'thinking' | 'tool_call' | 'answer' | 'multimodal';
const ALL_OUTPUT_MODES: OutputMode[] = ['thinking', 'tool_call', 'answer', 'multimodal'];

// 判断某类事件是否在用户的 outputModes 集合中
// 为什么提取独立函数：yield 处反复调用，避免重复 includes 表达式（S3358）
function shouldEmit(mode: OutputMode, allowed: Set<OutputMode> | null): boolean {
  // null 表示全开（无配置或未设置）
  return allowed === null || allowed.has(mode);
}

// 中间件开关判断：未配置 middlewares（null）时默认开启，配置后按是否包含 key 决定
// 为什么提取独立函数：内层函数（queryWithHarness/queryWithHarnessStream）多处调用，
// 避免重复 Set 构造与 has 判断（S3358）
// 与 queryWorkflow 顶层 useXxx 派生布尔的关系：顶层用于跨函数传递（effectiveInput），
// 此函数用于内层函数内部判断（extended_tools/followups），职责分离
function shouldRunMiddleware(middlewares: string[] | undefined, key: string): boolean {
  // 未配置 middlewares 或空数组 → 走默认行为（开启），保持向后兼容
  if (!middlewares || middlewares.length === 0) return true;
  return middlewares.includes(key);
}

// afterStep hook 收集的可变状态。
// 提取为独立接口便于在辅助函数间传递，降低 queryWithHarness 与 afterStep hook 认知复杂度（S3776）。
interface AfterStepState {
  thinking: ThinkingChunk[];
  webRefs: WebRef[];
  progress: QueryProgress[];
  webSearchDowngradeNotified: boolean;
}

// harness afterStep 回调的 result 参数结构（按需取字段，避免引入 harness 内部类型）。
interface StepResult {
  toolCalls: Array<{ function: { name: string; arguments: string } }>;
  toolResults: unknown[];
}

// 处理单个 toolCall：解析参数并收集 thinking。
// 提取为独立函数降低 afterStep hook 认知复杂度（S3776）。
function appendToolCallThinking(
  tc: StepResult['toolCalls'][number],
  thinking: ThinkingChunk[],
): void {
  let args: Record<string, unknown> | undefined;
  try {
    args = JSON.parse(tc.function.arguments || '{}');
  } catch {
    args = undefined;
  }
  thinking.push({
    phase: 'tool_call',
    message: `正在调用：${tc.function.name}`,
    tool: tc.function.name,
    args,
  });
}

// 处理 web_search 工具调用结果：收集 webRefs 与 progress，记录超时降级提示。
// 提取为独立函数降低 afterStep hook 认知复杂度（S3776）。
// toolResults 与 toolCalls 一一对应，按位置匹配找到 web_search 调用的结果。
function collectWebSearchResults(result: StepResult, state: AfterStepState): void {
  for (let i = 0; i < result.toolCalls.length; i++) {
    const tc = result.toolCalls[i];
    if (tc.function.name !== 'web_search') continue;
    const toolResult = result.toolResults[i] as
      | Array<{ title: string; url: string; snippet: string }>
      | { error: string }
      | undefined;
    if (!toolResult || !Array.isArray(toolResult)) continue;
    // F-3.10 超时降级提示：web_search 被调用但返回空数组，说明搜索超时或失败
    // 为什么放这里：web-search.ts 的 handler 签名只返回数组，无法直接推送 thinking
    // 用 webSearchDowngradeNotified 布尔避免多次 web_search 调用重复提示
    if (toolResult.length === 0 && !state.webSearchDowngradeNotified) {
      // §5.2 结构化日志：web_search 被调用但未返回任何结果（超时/被限流/无命中）
      console.log('[query-websearch] web_search returned 0 results (timeout/empty), downgrade to local-only');
      state.thinking.push({
        phase: 'thinking',
        message: '联网搜索超时或未返回结果，已降级为仅本地知识库。',
      });
      state.webSearchDowngradeNotified = true;
    }
    // F-3.10 progress 事件：web_search 调用完成，推送 fetching + done
    // 为什么 step='fetching'：searching 状态在调用前无法推送（harness 不支持 beforeToolCall hook）
    const newCount = toolResult.filter((r) => r?.url).length;
    // 单次 push 多个参数保持顺序（S7778）：fetching 与 done 是独立状态事件，按序消费
    state.progress.push({ step: 'fetching', count: newCount }, { step: 'done', count: newCount });
    for (const r of toolResult) {
      if (r?.url) {
        state.webRefs.push({ title: r.title, url: r.url, snippet: r.snippet });
      }
    }
  }
}

// 初始化联网搜索状态：返回是否可用，并推送相应 thinking/progress 到收集器
// 提取为独立函数降低 queryWithHarness 认知复杂度（S3776）
function initWebSearchState(
  input: QueryInput,
  options: { webSearchConfig?: WebSearchConfig },
  collectedThinking: ThinkingChunk[],
  collectedProgress: QueryProgress[],
): boolean {
  if (!input.webSearch) return false;
  if (!options.webSearchConfig) {
    collectedThinking.push({
      phase: 'thinking',
      message: '联网搜索未配置，仅使用本地知识库。',
    });
    return false;
  }
  const wsApiKey = options.webSearchConfig.apiKey || process.env[options.webSearchConfig.apiKeyRef];
  if (!wsApiKey) {
    collectedThinking.push({
      phase: 'thinking',
      message: '联网搜索未配置 API Key，仅使用本地知识库。请在 config.json 中配置 webSearch.apiKey。',
    });
    return false;
  }
  collectedThinking.push({
    phase: 'thinking',
    message: `联网搜索已启用（${options.webSearchConfig.provider}），可获取实时信息...`,
  });
  // F-3.10 progress 事件：联网搜索启动，推送 searching 状态
  // 为什么在 thinking 之前 push：collectedProgress 与 collectedThinking 一起在 run 完成后 yield
  collectedProgress.push({ step: 'searching' });
  return true;
}

// 加载扩展工具并推送加载失败错误到 thinking 收集器
// 提取为独立函数降低 queryWithHarness 认知复杂度（S3776）
async function loadExtendedToolsWithFeedback(
  question: string,
  toolsConfig: ToolsConfig | undefined,
  tools: ToolDefinition[],
  collectedThinking: ThinkingChunk[],
): Promise<void> {
  if (!toolsConfig) return;
  // 需求 4：加载扩展工具（MCP/CLI），根据场景路由动态注入
  // 为什么在 createQueryTools 之后：内置工具优先，扩展工具追加，避免名称冲突时覆盖内置工具
  const extended = await loadExtendedTools(question, toolsConfig);
  tools.push(...extended.tools);
  // 加载失败的错误推送为 thinking，让用户感知哪些工具不可用
  for (const err of extended.errors) {
    collectedThinking.push({
      phase: 'thinking',
      message: `扩展工具加载失败 [${err.source}]: ${err.message}`,
    });
  }
}

// 降级链第 1 级：queryWithHarness
// 走 @wiki/harness ReAct 循环，注入 search_pages/read_page/web_search 工具，由 LLM 自主调用。
// 通过 afterStep hook 收集 thinking 步骤，run 完成后一次性 yield（harness.run 是阻塞 Promise，运行中无法 yield）。
// 失败时（harness.run 抛异常或返回 status='failed'）通过 throw 让上层降级链接管。
// v2: outputModes 透传到内部 yield 过滤（null = 全开）
async function* queryWithHarness( // NOSONAR - S107 - 函数签名需要多个参数，重构为 options 对象会导致调用处大量修改
  harnessConfig: HarnessConfig,
  vault: VaultService,
  input: QueryInput,
  options: { webSearchConfig?: WebSearchConfig; toolsConfig?: ToolsConfig; scopeFilter?: { tags?: string[]; folder?: string }; systemPrompt?: string; appConfig?: AppConfig; neighborSink?: string[] },
  collectedThinking: ThinkingChunk[],
  collectedWebRefs: WebRef[],
  collectedProgress: QueryProgress[],
  outputModes: Set<OutputMode> | null,
): AsyncGenerator<AnswerChunk, void, unknown> {
  // 1. 构造 prompt：复用 buildQueryTask 简化认知复杂度（S3776）
  const task = await buildQueryTask(input, { systemPrompt: options.systemPrompt });

  // 2. 联网搜索可用性检查（委托给 initWebSearchState 降低复杂度 S3776）
  const webSearchAvailable = initWebSearchState(input, options, collectedThinking, collectedProgress);

  // afterStep hook 收集状态：thinking/webRefs/progress 复用入参数组（写后即刷），
  // webSearchDowngradeNotified 为 hook 内部去重标记（harness 多步可能多次调用 web_search）
  const afterStepState: AfterStepState = {
    thinking: collectedThinking,
    webRefs: collectedWebRefs,
    progress: collectedProgress,
    webSearchDowngradeNotified: false,
  };

  // 3. 构造 harness，注入工具与 afterStep hook
  // FR-21：citationSlots 收集 search_pages 命中页面的引用槽位（顺序即 [n] 编号）
  const citationSlots: string[] = [];
  const tools = createQueryTools(vault, {
    webSearch: webSearchAvailable,
    webSearchConfig: options.webSearchConfig,
    // FR-12 scopeFilter：AI 伙伴预设的范围限定通过 search_pages 的 folder/tags 生效
    scopeFilter: options.scopeFilter,
    citationSink: citationSlots,
    // T04066：BYOK embedding 随问答请求下发（input.embedding），有 key 才启用语义路
    embedding: input.embedding,
    // T04072：图拓开关来自配置中心（默认关），邻居路径收集到 neighborSink 供 refs 标 origin
    graphExpand: options.appConfig?.query?.graphExpand,
    neighborSink: options.neighborSink,
  });

  // 加载扩展工具（委托给 loadExtendedToolsWithFeedback 降低复杂度 S3776）
  // 中间件 'extended_tools' 控制：未配置 middlewares 或含 'extended_tools' 时加载
  // 为什么放这里：toolsConfig 存在 ≠ 用户想启用扩展工具，middlewares 给用户最终控制权
  if (shouldRunMiddleware(input.middlewares, 'extended_tools')) {
    await loadExtendedToolsWithFeedback(input.question, options.toolsConfig, tools, collectedThinking);
  }

  const harness = new Harness({
    ...harnessConfig,
    tools,
    hooks: {
      // afterStep hook 委托给模块级辅助函数，降低本函数认知复杂度（S3776）
      afterStep: async (_ctx, _step, result) => {
        const stepResult = result as unknown as StepResult;
        // 每个工具调用转换为 ThinkingChunk
        for (const tc of stepResult.toolCalls) {
          appendToolCallThinking(tc, afterStepState.thinking);
        }
        // §5.2 收集 web_search 工具结果：toolResults 与 toolCalls 一一对应，
        // 按位置匹配找到 web_search 调用的结果（WebSearchResult[]），转换为 WebRef 累加
        collectWebSearchResults(stepResult, afterStepState);
      },
    },
  });

  // 4. 执行问答。harness.run 抛异常时由上层 queryWorkflow catch 触发降级链，此处无需包裹 try/catch
  const hrT0 = Date.now();
  const result = await harness.run({ task, context: { question: input.question } });
  console.log('[query-stage]', JSON.stringify({ ts: Date.now(), phase: 'harness-run-done', elapsedMs: Date.now() - hrT0, status: result.status, q: input.question.slice(0, 24) }));

  if (result.status === 'failed') {
    throw new Error(result.finalContent || 'harness run failed');
  }

  // 5. yield 收集到的 progress 事件（联网搜索进度）
  // 为什么 progress 在 thinking 之前 yield：progress 是更高级别的状态提示，
  // 让前端 searchProgress 立即更新，与 thinking 步骤互补
  // v2: progress 总是发出（不属于可配置 outputModes，是基础设施状态）
  for (const p of collectedProgress) {
    yield { progress: p };
  }

  // 6. yield 收集到的 thinking 步骤（工具调用历史）
  // v2: 每个 thinking chunk 补 ts 字段（前端计算单步耗时）
  // v2: 按 allowed Set 过滤，避免用户在"隐藏思考过程"模式下仍收到所有步骤
  for (const t of collectedThinking) {
    // tool_call 步骤在 outputModes 包含 'tool_call' 时才显示思考细节
    // 但 'thinking' / 'composing' 步骤归入 'thinking' 类别
    const category: OutputMode = t.phase === 'tool_call' ? 'tool_call' : 'thinking';
    if (!shouldEmit(category, outputModes)) continue;
    yield { thinking: { ...t, ts: t.ts || new Date().toISOString() } };
  }

  // 7. 将 finalContent 按句切分，逐块 yield 模拟流式输出
  // T04456：模型回空内容时不再硬编「知识库未覆盖此问题。」——那是把「服务没答上来」说成
  // 「库里没有」，还会让上层把空答案当成功（既不降级也不兜底）。这里留空正文，
  // 由 queryWorkflow 按「零答案正文」降级。
  const answer = hasAnswerBody(result.finalContent) ? result.finalContent : '';
  for (const chunk of yieldAnswerInSentences(answer)) {
    yield chunk;
  }

  // 8. 提取引用并标记完成
  // FR-21：引用槽位（search_pages 命中顺序）优先，[[页面名]] 链接式引用并入去重——
  // refs 数组下标即 LLM 答案中 [n] 的槽位 n-1，前端据此解析角标与浮层
  // T04072：图拓邻居排在槽位之后、链接式引用之前（无 slot，不占用 [n] 编号）
  const refs = mergeCitationSlots(
    mergeCitationSlots(citationSlots, options.neighborSink ?? []),
    await extractRefs(answer, vault),
  );
  // §5.2 联网搜索引用：collectedWebRefs 已在 afterStep 中累加。
  // 去重（同 url 多次出现时只保留首次），无数量限制，展示全部参考资料
  const seenUrls = new Set<string>();
  const webRefs = collectedWebRefs.filter((r) => {
    if (seenUrls.has(r.url)) return false;
    seenUrls.add(r.url);
    return true;
  });
  // §5.2 生成追问建议：基于问题和答案提取关键概念，构造 3 个延伸问题
  // 中间件 'followups' 控制：未配置 middlewares 或含 'followups' 时生成
  // 为什么用 shouldRunMiddleware：与 extended_tools 一致的中间件判断模式
  if (shouldRunMiddleware(input.middlewares, 'followups')) {
    const followups = generateFollowups(input.question, answer, refs);
    if (followups.length > 0) {
      yield { followups };
    }
  }
  // §X-1 步骤级追踪：把本次 harness runId 随 done 事件带回前端，供其拉取每步耗时分解
  yield { refs, webRefs, done: true, runId: result.runId };
}

// 提取：处理单个 runStream 事件，返回需要 yield 的 chunks 和副作用
// 为什么提取为独立函数：将 switch 分发逻辑与 generator 循环分离，降低 S3776 认知复杂度
function processStreamEvent(
  evt: StepEvent,
  outputModes: Set<OutputMode> | null,
  collectedThinking: ThinkingChunk[],
): { chunks: AnswerChunk[]; finalAnswerDelta: string; error: Error | null; runId?: string } {
  const chunks: AnswerChunk[] = [];
  let finalAnswerDelta = '';
  let error: Error | null = null;
  // §X-1 步骤级追踪：done/error 事件携带 harness runId（tool-loop 注入），透传给外层
  let runId: string | undefined;

  switch (evt.type) {
    case 'delta':
      // 真流式核心：LLM token 增量即时推送，前端 streamingAnswer 逐字追加
      if (shouldEmit('answer', outputModes)) {
        chunks.push({ text: evt.text });
        finalAnswerDelta = evt.text;
      }
      break;
    case 'tool_call':
      // 工具调用开始：推送 thinking 让前端看到"调用工具 X"
      if (shouldEmit('tool_call', outputModes)) {
        const thinking: ThinkingChunk = {
          phase: 'tool_call',
          message: `调用工具：${evt.toolCall.function.name}`,
          ts: new Date().toISOString(),
        };
        collectedThinking.push(thinking);
        chunks.push({ thinking: { ...thinking, ts: new Date().toISOString() } });
      }
      break;
    case 'tool_result':
      // 工具调用结束：推送 thinking 让前端看到"工具 X 返回"
      if (shouldEmit('tool_call', outputModes)) {
        const thinking: ThinkingChunk = {
          phase: 'tool_call',
          message: `工具 ${evt.toolCall.function.name} 返回结果`,
          ts: new Date().toISOString(),
        };
        collectedThinking.push(thinking);
        chunks.push({ thinking: { ...thinking, ts: new Date().toISOString() } });
      }
      break;
    case 'done':
      // done 事件只在外部处理 finalAnswer，不产生 chunk
      finalAnswerDelta = ''; // NOSONAR - 语义性清空，被 return 语句使用
      runId = evt.runId;
      break;
    case 'error':
      error = new Error(evt.message);
      runId = evt.runId;
      break;
  }
  return { chunks, finalAnswerDelta, error, runId };
}

// 提取：推流进度、思考过程、引用和后续问题
// 为什么提取为独立函数：将 stream 消费后的收尾逻辑与主循环分离，降低 S3776 认知复杂度
// 参数对象模式：参数超过 7 个时用接口封装，避免 S107
interface EmitPostStreamParams {
  collectedProgress: QueryProgress[];
  collectedThinking: ThinkingChunk[];
  collectedWebRefs: WebRef[];
  outputModes: Set<OutputMode> | null;
  finalAnswer: string;
  vault: VaultService;
  input: QueryInput;
  // §X-1 步骤级追踪：流式路径的 harness runId，随 done 事件带回前端拉取耗时分解
  runId?: string;
  // FR-21 引用槽位：search_pages 命中页面（顺序即 [n] 编号），done 时并入 refs
  citationSlots?: string[];
  // T04072 图拓邻居路径：排在槽位之后并入 refs（upgradeRefs 据此标 origin='neighbor'）
  neighborSink?: string[];
}

// FR-21：合并引用槽位与 [[页面名]] 链接式引用——槽位（搜索顺序）在前保证 [n] 对齐，
// 链接式引用并入去重（可能指向槽位外的页面，追加在尾部不占用既有编号）
function mergeCitationSlots(slots: string[], linkRefs: string[]): string[] {
  const merged = [...slots];
  for (const r of linkRefs) {
    if (!merged.includes(r)) merged.push(r);
  }
  return merged;
}

async function* emitPostStreamChunks(
  params: EmitPostStreamParams,
): AsyncGenerator<AnswerChunk, void, unknown> {
  const { collectedProgress, collectedThinking, collectedWebRefs, outputModes, finalAnswer, vault, input, runId, citationSlots, neighborSink } = params;
  // progress 在流式分支也需推送（harness 阶段已收集）
  for (const p of collectedProgress) {
    yield { progress: p };
  }
  // thinking 已在事件中实时推送，但起始模式 thinking（如 deep mode）仍需补发
  for (const t of collectedThinking) {
    const category: OutputMode = t.phase === 'tool_call' ? 'tool_call' : 'thinking';
    if (!shouldEmit(category, outputModes)) continue;
    // 已在事件中推送过的 tool_call thinking 跳过，避免重复
    if (t.phase === 'tool_call') continue;
    yield { thinking: { ...t, ts: t.ts || new Date().toISOString() } };
  }

  // T04456：流式分支同理——真流式下没收到任何非空白 delta 就是没答案，
  // 拿占位句去喂 extractRefs/generateFollowups 会凭空造出一条「未覆盖」结论与追问。
  const answer = hasAnswerBody(finalAnswer) ? finalAnswer : '';
  // FR-21：引用槽位并入 refs（流式分支）
  // T04072：图拓邻居排在槽位之后并入（无 slot，不占用 [n] 编号）
  const refs = mergeCitationSlots(
    mergeCitationSlots(citationSlots ?? [], neighborSink ?? []),
    await extractRefs(answer, vault),
  );
  const seenUrls = new Set<string>();
  const webRefs = collectedWebRefs.filter((r) => {
    if (seenUrls.has(r.url)) return false;
    seenUrls.add(r.url);
    return true;
  });
  // 中间件 'followups' 控制：与 queryWithHarness 一致的判断逻辑
  if (shouldRunMiddleware(input.middlewares, 'followups')) {
    const followups = generateFollowups(input.question, answer, refs);
    if (followups.length > 0) {
      yield { followups };
    }
  }
  // §X-1 步骤级追踪：把流式路径的 harness runId 随 done 事件带回前端
  yield { refs, webRefs, done: true, runId };
}

// §真流式降级链第 1 级：queryWithHarnessStream
//   与 queryWithHarness 平行，差异在调用 harness.runStream 而非 harness.run
//   LLM 逐 delta 即时 yield，工具调用生命周期事件化推送 thinking
//   失败时（harness.runStream 抛异常或 yield error 事件）通过 throw 让上层降级链接管
async function* queryWithHarnessStream( // NOSONAR - S107 - 函数签名需要多个参数，重构为 options 对象会导致调用处大量修改
  harnessConfig: HarnessConfig,
  vault: VaultService,
  input: QueryInput,
  options: { webSearchConfig?: WebSearchConfig; toolsConfig?: ToolsConfig; scopeFilter?: { tags?: string[]; folder?: string }; systemPrompt?: string; appConfig?: AppConfig; neighborSink?: string[] },
  collectedThinking: ThinkingChunk[],
  collectedWebRefs: WebRef[],
  collectedProgress: QueryProgress[],
  outputModes: Set<OutputMode> | null,
): AsyncGenerator<AnswerChunk, void, unknown> { // NOSONAR - 函数签名需要多个参数
  // 复用 buildQueryTask 降低认知复杂度（S3776）
  const task = await buildQueryTask(input, { systemPrompt: options.systemPrompt });

  const webSearchAvailable = initWebSearchState(input, options, collectedThinking, collectedProgress);
  const afterStepState: AfterStepState = {
    thinking: collectedThinking,
    webRefs: collectedWebRefs,
    progress: collectedProgress,
    webSearchDowngradeNotified: false,
  };

  // FR-21：流式分支同样收集引用槽位（emitPostStreamChunks 时并入 refs）
  const citationSlots: string[] = [];
  const tools = createQueryTools(vault, {
    webSearch: webSearchAvailable,
    webSearchConfig: options.webSearchConfig,
    scopeFilter: options.scopeFilter,
    citationSink: citationSlots,
    // T04066：BYOK embedding 随问答请求下发（input.embedding），有 key 才启用语义路
    embedding: input.embedding,
    // T04072：图拓开关来自配置中心（默认关），邻居路径收集到 neighborSink 供 refs 标 origin
    graphExpand: options.appConfig?.query?.graphExpand,
    neighborSink: options.neighborSink,
  });
  // 中间件 'extended_tools' 控制：与 queryWithHarness 一致的判断逻辑
  if (shouldRunMiddleware(input.middlewares, 'extended_tools')) {
    await loadExtendedToolsWithFeedback(input.question, options.toolsConfig, tools, collectedThinking);
  }

  const harness = new Harness({
    ...harnessConfig,
    tools,
    hooks: {
      // 流式分支下 afterStep 仍用于收集 webRefs/progress（thinking 由 runLoopStream 内事件即时推送）
      afterStep: async (_ctx, _step, result) => {
        const stepResult = result as unknown as StepResult;
        collectWebSearchResults(stepResult, afterStepState);
      },
    },
  });

  // §消费 runStream 事件流：通过 processStreamEvent 分发事件，降低 S3776 认知复杂度
  let finalAnswer = '';
  let encounteredError: Error | null = null;
  const hsT0 = Date.now();
  let firstDeltaLogged = false;
  let streamEventCount = 0;
  // §X-1 步骤级追踪：捕获流式 harness runId（done/error 事件透传），用于 done 时带回前端
  let queryRunId: string | undefined;

  for await (const evt of harness.runStream({ task, context: { question: input.question }, signal: input.signal })) {
    const { chunks, finalAnswerDelta, error, runId } = processStreamEvent(evt, outputModes, collectedThinking);
    for (const chunk of chunks) {
      yield chunk;
    }
    finalAnswer += finalAnswerDelta;
    streamEventCount++;
    // §X-1 步骤级追踪：记录终端事件带来的 runId（done/error 各一次）
    if (runId) queryRunId = runId;
    if (evt.type === 'delta' && !firstDeltaLogged) {
      firstDeltaLogged = true;
      console.log('[query-stage]', JSON.stringify({ ts: Date.now(), phase: 'stream-first-delta', elapsedMs: Date.now() - hsT0, q: input.question.slice(0, 24) }));
    }
    if (evt.type === 'done') {
      // finalContent 与累积的 finalAnswer 应一致；如未累积（outputModes 关闭 answer），用 done.finalContent
      finalAnswer = finalAnswer || evt.finalContent;
    }
    if (error) {
      encounteredError = error;
      break;
    }
  }
  console.log('[query-stage]', JSON.stringify({ ts: Date.now(), phase: 'stream-done', elapsedMs: Date.now() - hsT0, events: streamEventCount, q: input.question.slice(0, 24) }));

  if (encounteredError) {
    throw encounteredError;
  }

  // §收尾推流：通过 emitPostStreamChunks 处理 progress/thinking/refs/followups
  yield* emitPostStreamChunks({ collectedProgress, collectedThinking, collectedWebRefs, outputModes, finalAnswer, vault, input, runId: queryRunId, citationSlots, neighborSink: options.neighborSink });
}

// 降级链第 2 级：queryWithSearchFallback
// 决策理由：harness.run 失败（LLM 限流、工具循环异常、预算耗尽）时，绕过 ReAct 循环，
// 直接调 searchPages 拿到 Top-K 相关页面，拼到 prompt 里让 LLM 单轮回答。
// 无工具循环、无 ReAct，故障面小，给用户一个降级但可用的回答。
// 实现关键：复用 harnessConfig 的 llm 配置，但 tools=[] + maxSteps=1 强制单轮。
/** 邻居链接方向的中文标签 */
function viaLabel(via: NeighborHit['via']): string {
  if (via === 'outlink') return '正文链接';
  if (via === 'backlink') return '反向链接';
  return '双向链接';
}

/** 一跳邻居分区：只给摘要、单独成段，避免与一手依据混淆 */
function buildNeighborSection(neighbors: NeighborHit[]): string {
  if (neighbors.length === 0) return '';
  const lines = neighbors
    .map((n) => `- [[${n.title}]]（${n.path}，${viaLabel(n.via)}）：${n.snippet}`)
    .join('\n');
  return `\n## 关联参考（一跳邻居，仅摘要，供线索参考）\n${lines}\n`;
}

async function* queryWithSearchFallback(
  harnessConfig: HarnessConfig,
  vault: VaultService,
  input: QueryInput,
  // T04072：降级路径同样支持图拓——邻居摘要分区拼入 prompt，路径并入 refs 并标 origin
  options: { appConfig?: AppConfig; neighborSink?: string[] } = {},
): AsyncGenerator<AnswerChunk, void, unknown> {
  // 1. 直接调 searchPages 拿到 Top-K 相关页面
  // 截断避免长问题拖慢搜索（searchPages 按 includes 匹配，长字符串扫描慢）
  // T04176：先抽关键词再搜。为什么不能直接把问题原文丢给 searchPages：searchPages 的口径是
  // 「按空白切词 + 逐词 includes」，中文没有空格，整句会作为**一个**词项去匹配——页面正文必须
  // 逐字包含整句才算命中，中文问句因此几乎必然 0 命中、必然 throw、必然落到兜底文案。
  // 抽不出词（纯符号/纯虚词问句）时退回原文，保持与改造前一致，不让它变成「无需检索」。
  const rawQuestion = input.question.slice(0, 100);
  const keywords = extractSearchKeywords(rawQuestion) || rawQuestion;
  const hits = await searchPages(vault, keywords, 5);

  if (hits.length === 0) {
    // 无命中：让上层降级链落到兜底
    throw new Error('search fallback: no hits');
  }

  // 2. 读取命中页面完整内容（需求2：去掉单页截断限制，确保回答详尽完整）
  // 为什么用 h.path 而非 h.title 收集 refs：refs 统一为文件相对路径形式，
  // 保证前端跳转 Browse 时 /api/files?path=<ref> 能直接命中文件
  const pageContents: string[] = [];
  const refPaths: string[] = [];
  for (const h of hits) {
    try {
      const content = await vault.readFile(h.path);
      pageContents.push(`## ${h.title}\n${content}`);
      refPaths.push(h.path);
    } catch {
      // 跳过读取失败的页面
    }
  }

  if (pageContents.length === 0) {
    throw new Error('search fallback: all page reads failed');
  }

  // T04072：命中页拓一跳邻居（关闭时为空），只给摘要，单独分区展示，避免与一手依据混淆
  const graphExpandConfig = options.appConfig?.query?.graphExpand;
  const neighbors = graphExpandConfig?.enabled
    ? await expandNeighbors(vault, hits.map((h) => h.path), graphExpandConfig)
    : [];
  for (const n of neighbors) {
    refPaths.push(n.path);
    if (options.neighborSink && !options.neighborSink.includes(n.path)) {
      options.neighborSink.push(n.path);
    }
  }
  const neighborSection = buildNeighborSection(neighbors);

  // 3. 构造单轮 prompt：检索结果 + 用户问题（+ 用户已确认的意图）
  const intentHint = input.confirmedIntent
    ? `\n用户已确认其意图为：${input.confirmedIntent}，请严格基于该意图回答。\n`
    : '';
  const fallbackPrompt = `你是知识库助手。以下是检索到的相关页面：

${pageContents.join('\n\n---\n\n')}
${neighborSection}
## 用户问题
${input.question}
${intentHint}

请基于上述页面内容回答，并在合适位置使用 [[页面名]] 引用对应页面。`;

  // 4. 复用 harnessConfig 的 LLM 配置，但禁用工具（强制单轮）
  // 为什么 maxSteps:1：单轮 LLM 调用即可，不需要 ReAct 循环
  // 为什么 tokenBudget 缩小：避免 fallback 也耗光预算
  const fallbackConfig: HarnessConfig = {
    ...harnessConfig,
    tools: [],
    budget: { maxSteps: 1, tokenBudget: 8000 },
    hooks: {},
  };
  const harness = new Harness(fallbackConfig);

  // harness.run 抛异常时由上层 queryWorkflow catch 触发降级链落到兜底，无需此处包裹 try/catch
  const result = await harness.run({ task: fallbackPrompt });

  if (result.status === 'failed') {
    throw new Error(result.finalContent || 'fallback harness run failed');
  }

  // 5. 流式输出
  // T04456：本级是「已经检索到页面、只等模型组织答案」，模型回空却报「知识库未覆盖此问题」
  // 错得最直白——库里明明有。留空正文交给上层判「零答案正文」。
  const answer = hasAnswerBody(result.finalContent) ? result.finalContent : '';
  for (const chunk of yieldAnswerInSentences(answer)) {
    yield chunk;
  }

  // 6. 提取引用（合并 search hits 路径与 [[页面名]] 解析后的路径）
  // 需求2：去掉 refs 数量限制，返回所有相关引用
  const extractedRefs = new Set<string>(refPaths);
  for (const r of await extractRefs(answer, vault)) {
    extractedRefs.add(r);
  }
  const refs = Array.from(extractedRefs);
  yield { refs, done: true };
}

// FR-09-2 多模态输出包装器：在 done 事件之前 yield multimodal
// 为什么放在 done 之前：前端 SSE 处理通常在 done 之后停止监听，multimodal 必须在 done 之前到达
// 为什么先 yield thinking：让前端立即显示"正在生成思维导图..."状态，避免用户以为卡住
// 为什么传 chunk.refs：主问答已通过 search_pages 工具搜到最相关页面，复用这些路径作为
// multimodal 生成上下文，避免 collectContextPages 用整句问题做关键词搜索时命中失败
// 失败策略：catch 错误后 yield thinking 提示失败原因，不阻塞主问答的 done 事件
// v2: outputModes 过滤 multimodal 事件；用户在配置中关闭 multimodal 时跳过生成

// 按 mode 分发 multimodal 生成逻辑，返回对应的 AsyncGenerator。
// 提取为独立函数降低 wrapWithMultimodal 认知复杂度（S3776）。
// S107 修复：多个位置参数收敛为单个 options 对象参数（行为不变）。
interface MultimodalByModeOptions {
  mode: string;
  harnessConfig: HarnessConfig;
  vault: VaultService;
  question: string;
  refs: string[] | undefined;
  mediaConfig?: MediaConfig;
  appConfig?: AppConfig;
  imageOverride?: MediaImageUserConfig;
}

async function* yieldMultimodalByMode(
  options: MultimodalByModeOptions,
): AsyncGenerator<AnswerChunk, void, unknown> {
  const { mode, harnessConfig, vault, question, refs, mediaConfig, appConfig, imageOverride } = options;
  if (mode === 'image') {
    yield {
      thinking: {
        phase: 'composing',
        message: '正在生成图像...',
        ts: new Date().toISOString(),
      },
    };
    const imageResult = await generateImage(harnessConfig, vault, question, refs, mediaConfig, appConfig, imageOverride);
    yield {
      image: {
        url: imageResult.url,
        alt: imageResult.alt,
        archivePath: imageResult.archivePath,
      },
    };
  } else if (mode === 'ppt') {
    yield {
      thinking: {
        phase: 'composing',
        message: '正在生成 PPT 幻灯片...',
        ts: new Date().toISOString(),
      },
    };
    const pptResult = await generatePpt(harnessConfig, vault, question, refs);
    yield {
      ppt: {
        markdown: pptResult.markdown,
        title: pptResult.title,
        archivePath: pptResult.archivePath,
        pptxUrl: pptResult.pptxUrl,
      },
    };
  } else {
    const multimodalMode = mode as MultimodalMode;
    yield {
      thinking: {
        phase: 'composing',
        message: `正在生成${getModeLabel(multimodalMode)}...`,
        ts: new Date().toISOString(),
      },
    };
    const multimodal = await generateMultimodalOutput(harnessConfig, vault, question, multimodalMode, refs);
    yield { multimodal };
  }
}

// 获取 mode 对应的中文标签，用于错误提示。
// 提取为独立函数避免嵌套三元表达式（S3358）。
function getModeLabelForError(mode: string): string {
  if (mode === 'image') return '图像';
  if (mode === 'ppt') return 'PPT';
  return getModeLabel(mode as MultimodalMode);
}

// S107 修复：多个位置参数收敛为单个 options 对象参数（行为不变）。
interface WrapWithMultimodalOptions {
  source: AsyncIterable<AnswerChunk>;
  harnessConfig: HarnessConfig;
  vault: VaultService;
  input: QueryInput;
  outputModes: Set<OutputMode> | null;
  // v3 媒体生成：image 模式需要 mediaConfig 调用 Agnes API，appConfig 解析 API key
  mediaConfig?: MediaConfig;
  appConfig?: AppConfig;
  imageOverride?: MediaImageUserConfig;
}

async function* wrapWithMultimodal(
  options: WrapWithMultimodalOptions,
): AsyncGenerator<AnswerChunk, void, unknown> {
  const { source, harnessConfig, vault, input, outputModes, mediaConfig, appConfig, imageOverride } = options;
  // 用户在多输出模式中关闭 multimodal 时跳过整个 multimodal 生成（节省 LLM token）
  // 单独的 'composing' thinking 提示（"正在生成思维导图"）也跟着被前置 filter 处理
  for await (const chunk of source) {
    if (chunk.done && input.outputMode && input.outputMode !== 'normal' && shouldEmit('multimodal', outputModes)) {
      const mode = input.outputMode;
      // 委托 yieldMultimodalByMode 分发各模式生成逻辑，降低本函数认知复杂度（S3776）
      try {
        for await (const multimodalChunk of yieldMultimodalByMode({
          mode, harnessConfig, vault, question: input.question,
          refs: (chunk.refs ?? []).map((r) => (typeof r === "string" ? r : r.path)),
          mediaConfig, appConfig, imageOverride,
        })) {
          yield multimodalChunk;
        }
      } catch (err) {
        // multimodal/image/ppt 失败不阻塞主问答，推送 thinking 提示失败原因
        yield {
          thinking: {
            phase: 'composing',
            message: `${getModeLabelForError(mode)} 生成失败：${err instanceof Error ? err.message : String(err)}`,
            ts: new Date().toISOString(),
          },
        };
      }
    }
    yield chunk;
  }
}

// 执行 query，返回 AsyncIterable<AnswerChunk>。

// 创建带 multimodal 包装的 harness generator。
// 提取为独立函数降低 queryWorkflow 认知复杂度（S3776）。
function createHarnessWithMultimodal( // NOSONAR - S107 - 参数过多是函数签名要求，重构为 options 对象会导致调用处大量修改
  useStream: boolean,
  harnessConfig: HarnessConfig,
  vault: VaultService,
  effectiveInput: QueryInput,
  options: {
    webSearchConfig?: WebSearchConfig;
    toolsConfig?: ToolsConfig;
    scopeFilter?: { tags?: string[]; folder?: string };
    systemPrompt?: string;
    mediaConfig?: MediaConfig;
    appConfig?: AppConfig;
    mediaImageConfig?: MediaImageUserConfig;
    // T04072：图拓邻居收集器（由 queryWorkflow 创建并透传给 refs 升级）
    neighborSink?: string[];
  },
  collectedThinking: ThinkingChunk[],
  collectedWebRefs: WebRef[],
  collectedProgress: QueryProgress[],
  outputModes: Set<OutputMode> | null,
): AsyncIterable<AnswerChunk> {
  const harnessFlow = useStream
    ? queryWithHarnessStream(harnessConfig, vault, effectiveInput, options, collectedThinking, collectedWebRefs, collectedProgress, outputModes)
    : queryWithHarness(harnessConfig, vault, effectiveInput, options, collectedThinking, collectedWebRefs, collectedProgress, outputModes);
  return wrapWithMultimodal({
    source: harnessFlow, harnessConfig, vault, input: effectiveInput, outputModes,
    mediaConfig: options.mediaConfig, appConfig: options.appConfig, imageOverride: options.mediaImageConfig,
  });
}

// 创建带 multimodal 包装的 fallback generator。
// 提取为独立函数降低 queryWorkflow 认知复杂度（S3776）。
function createFallbackWithMultimodal(
  harnessConfig: HarnessConfig,
  vault: VaultService,
  input: QueryInput,
  options: { mediaConfig?: MediaConfig; appConfig?: AppConfig; mediaImageConfig?: MediaImageUserConfig; neighborSink?: string[] },
  outputModes: Set<OutputMode> | null,
): AsyncIterable<AnswerChunk> {
  return wrapWithMultimodal({
    source: queryWithSearchFallback(harnessConfig, vault, input, { appConfig: options.appConfig, neighborSink: options.neighborSink }),
    harnessConfig, vault, input, outputModes,
    mediaConfig: options.mediaConfig, appConfig: options.appConfig, imageOverride: options.mediaImageConfig,
  });
}

// 降级链第 2 级的执行体：发「降级搜索中」提示 → 跑检索+单轮生成 → 失败原因记进 failures。
// 返回是否成功（true 时 queryWorkflow 直接 return，不再发兜底文案）。
// 提取为独立函数降低 queryWorkflow 认知复杂度（S3776）；T04479 的跳过判定也放在这里，
// 免得在主流程里再加一层 if/else。
async function* runSearchFallbackLevel(ctx: {
  harnessConfig: HarnessConfig;
  vault: VaultService;
  input: QueryInput;
  options: { mediaConfig?: MediaConfig; appConfig?: AppConfig; mediaImageConfig?: MediaImageUserConfig; neighborSink: string[] };
  outputModes: Set<OutputMode> | null;
  failures: QueryFailure[];
  neighborSink: string[];
  // T04516：把本级实际流出的答案正文块数回传给 queryWorkflow，供第 3 级判「本轮是否已有部分答案」
  answerBodySink: { count: number };
  skipCategory?: string;
  stage: (phase: string, extra?: Record<string, unknown>) => void;
}): AsyncGenerator<AnswerChunk, boolean, unknown> {
  // 解构出来用，是为了让「透传 neighborSink」这条接线形状与 harness 分支保持一致
  // ——graph-expand.test.ts 按出现次数锁这条接线，写成 ctx.xxx 会让计数少一次
  const { harnessConfig, vault, input, options, outputModes, neighborSink } = ctx;
  if (ctx.skipCategory !== undefined) {
    // 不往 failures 记 fallback 级失败：记了会让 composeFallbackText 的「最后一级」落在本级上，
    // 把「服务不可用」误判成「知识库未覆盖」。跳过的事实由 stage 日志与文案本身承载。
    ctx.stage('fallback-skipped', { category: ctx.skipCategory, reason: '账号级错误，降级检索复用同一 provider/密钥，重试必然同样失败' });
    return false;
  }
  if (shouldEmit('thinking', outputModes)) {
    yield { thinking: { phase: 'composing', message: '降级搜索中...', ts: new Date().toISOString() } };
  }
  ctx.stage('fallback-start');
  let answerBodies = 0;
  try {
    for await (const chunk of upgradeRefs(
      createFallbackWithMultimodal(
      harnessConfig, vault, input, options, outputModes,
    ), vault, options.appConfig, neighborSink)) {
      const bodies = answerBodyChunks(chunk);
      answerBodies += bodies;
      ctx.answerBodySink.count += bodies;
      yield chunk;
    }
    // T04456：本级走完却没吐出正文（模型回空/仅空白），不能算成功——
    // 算成功就等于「降级检索已答」，第 3 级兜底永远不触发，用户看到的还是空泡。
    // 检索没命中是另一回事：那条路走 throw（no_hits → kind=no_coverage），不会落到这里。
    if (answerBodies === 0 && shouldEmit('answer', outputModes)) {
      const failure = emptyAnswerFailure('fallback');
      ctx.failures.push(failure);
      ctx.stage('fallback-empty-answer', { kind: failure.kind, category: failure.category, reason: failure.reason });
      return false;
    }
    ctx.stage('fallback-done');
    return true;
  } catch (err) {
    // fallback 也失败，落入兜底
    // T04176：记下原因，兜底文案要能对上真实原因
    const failure = describeQueryFailure('fallback', err);
    ctx.failures.push(failure);
    ctx.stage('fallback-failed', { kind: failure.kind, category: failure.category, reason: failure.reason });
    return false;
  }
}

// 中间件解析与有效输入构造：从 middlewares 数组派生布尔开关与覆盖后的 input。
// 提取为独立函数降低 queryWorkflow 认知复杂度（S3776）。
function buildMiddlewareContext(input: QueryInput): {
  middlewareSet: Set<string> | null;
  useWebSearch: boolean;
  useDeepThinking: boolean;
  useStream: boolean;
  effectiveInput: QueryInput;
} {
  const middlewareSet: Set<string> | null = input.middlewares && input.middlewares.length > 0
    ? new Set(input.middlewares)
    : null;
  const useWebSearch = middlewareSet != null ? middlewareSet.has('web_search') : !!input.webSearch; // NOSONAR
  const useDeepThinking = middlewareSet != null ? middlewareSet.has('deep_thinking') : input.mode === 'deep'; // NOSONAR
  const useStream = middlewareSet != null ? middlewareSet.has('stream') : !!input.stream; // NOSONAR
  // §5.2 结构化日志：输出中间件解析决策，便于排查"联网搜索默认勾选却未生效"类问题。
  // middlewareSet 为 null 即历史 bug 触发点（前端省略 middlewares → 各开关回退到废弃字段）。
  console.log(
    `[query-mw] resolve middlewareSet=${middlewareSet ? '[' + [...middlewareSet].join(',') + ']' : 'null'} ` +
      `=> webSearch=${useWebSearch} deepThinking=${useDeepThinking} stream=${useStream}`,
  );
  let effectiveMode: string;
  if (useDeepThinking) {
    effectiveMode = 'deep';
  } else if (input.mode === 'deep') {
    effectiveMode = '';
  } else {
    effectiveMode = input.mode ?? '';
  }
  const effectiveInput: QueryInput = middlewareSet
    ? { ...input, webSearch: useWebSearch, mode: effectiveMode, stream: useStream }
    : input;
  return { middlewareSet, useWebSearch, useDeepThinking, useStream, effectiveInput };
}

// FR-19 refs 对象化升级包装器：done chunk 携带的 string[] refs 升级为 RefSignal 对象数组。
// 为什么只在 done 时升级：refs 只在 done 事件附带，中间文本块无 refs，避免对每块无谓转换。
// 单页读失败由 buildRefSignals 内部兜底（信号置 unknown/false 但不丢弃引用），保证 AC-19-6 全部引用可见。
// 为什么导出：供测试单独验证 refs 对象化传输链路（T3-3 传输单测）
export async function* upgradeRefs(
  source: AsyncIterable<AnswerChunk>,
  vault: VaultService,
  appConfig?: AppConfig,
  // T04072：图拓邻居路径，用于把 refs 标为 origin='neighbor'
  neighborPaths?: Iterable<string>,
): AsyncGenerator<AnswerChunk, void, unknown> {
  for await (const chunk of source) {
    if (chunk.done && Array.isArray(chunk.refs) && chunk.refs.length > 0) {
      // 双形态兼容：既有对象则取其 path，纯字符串直接作为路径
      const paths = chunk.refs.map((r) => (typeof r === 'string' ? r : r.path));
      const signals = await buildRefSignals(paths, vault, appConfig, neighborPaths);
      yield { ...chunk, refs: signals };
    } else {
      yield chunk;
    }
  }
}

// v2: 解析 outputModes 过滤集合（提取为独立函数降低 queryWorkflow 认知复杂度，S3776）。
// input.outputModes 为空/未设置 → null（表示全开，让所有事件照常发送）
// 设置了非空数组 → Set 形式（O(1) 查找）
// 类型断言：QueryInput.outputModes 声明为 string[]（JSON 序列化兼容），此处运行时已确保
// 元素为 OutputMode 联合成员，断言为 OutputMode[] 以匹配 Set<OutputMode> 类型
function resolveOutputModes(input: QueryInput): Set<OutputMode> | null {
  return input.outputModes && input.outputModes.length > 0
    ? new Set(input.outputModes as OutputMode[])
    : null;
}

// 意图澄清门禁阶段结果（提取为独立函数降低 queryWorkflow 认知复杂度，S3776）：
// interrupt → 调用方 yield 该 chunk 后直接结束本轮；continue → 携带应继续执行的输入。
type ClarifyStageOutcome =
  | { kind: 'interrupt'; chunk: AnswerChunk }
  | { kind: 'continue'; input: QueryInput };

// ── 意图澄清门禁：先澄清、后执行 ──
// 检测到歧义（置信度达标 + 轮次未耗尽）→ 中断并下发澄清卡片，本轮不发 done（前端凭 clarify 事件识别中断）；
// 用户确认意图后续答（携带 clarifyId + choiceIndex）→ 注入 confirmedIntent 到 prompt，再走正常检索回答。
// 触发条件全配置化（options.clarify）+ 中间件 'clarify' 开关；未传或配置关闭时整条澄清链路跳过（零破坏向后兼容）。
// 任何异常 fail-open 不阻断主问答。yield/return 时机由调用方按返回的 kind 决定，行为与原内联逻辑一致。
async function runClarifyStage(params: {
  harnessConfig: HarnessConfig;
  clarify?: ClarifyConfig;
  clarifyStore?: ClarifySessionStore;
  input: QueryInput;
  stage: (phase: string, extra?: Record<string, unknown>) => void;
}): Promise<ClarifyStageOutcome> {
  const { harnessConfig, clarify, clarifyStore, input, stage } = params;
  if (!clarify || !clarifyStore || !shouldRunMiddleware(input.middlewares, 'clarify')) {
    return { kind: 'continue', input };
  }
  stage('clarify-start');
  let nextInput = input;
  try {
    const gate = await runClarifyGate({
      harnessConfig,
      config: clarify,
      store: clarifyStore,
      question: input.question,
      clarifyId: input.clarifyId,
      choiceIndex: input.choiceIndex,
      threadId: input.threadId ?? null,
      outputMode: input.outputMode,
      hasAttachments: (input.attachments?.length ?? 0) > 0,
      history: input.history,
    });
    if (gate.type === 'interrupt') {
      stage('clarify-interrupt', { round: gate.payload.round });
      // 附加归属线程 id：澄清续答需携带同一 threadId，后端才能找回同一会话并递增轮次
      return { kind: 'interrupt', chunk: { clarify: { ...gate.payload, threadId: input.threadId ?? undefined } } };
    }
    if (gate.confirmedIntent) {
      // 用户已确认意图：注入 prompt 继续；清除澄清透传字段，避免下一轮任务重复解析歧义
      nextInput = {
        ...input,
        confirmedIntent: gate.confirmedIntent,
        clarifyId: undefined,
        choiceIndex: undefined,
      };
    }
    stage('clarify-continue', { skip: gate.skipReason, confirmed: !!gate.confirmedIntent });
  } catch (err) {
    // fail-open：澄清链路异常绝不阻断主问答（降级为直接回答）
    stage('clarify-error');
    console.log('[clarify] gate error, skip clarification:', err instanceof Error ? err.message : String(err));
  }
  return { kind: 'continue', input: nextInput };
}

// ── T04176 降级链失败归因 ──
// 为什么需要：改造前两级是 `catch { stage('harness-failed') }`，错误对象被丢掉，日志只有 phase
// 没有原因；用户侧则永远只看到同一句「知识库未覆盖此问题，或当前问答服务暂不可用。」。
// 「库里没有」和「服务挂了」是两件事，混在一句话里等于两件事都没说——SRS 统计 45 条问答里 39 条
// 落到这里，靠这句文案无法归因，只能靠人肉复现。现在按原因分类记日志，并给对应的文案。

// 降级链第 2 级用固定消息表达「检索没命中」/「命中页全部读取失败」：那是内容缺失，不是服务故障
const NO_COVERAGE_PATTERN = /^search fallback: (no hits|all page reads failed)$/;

// 记日志前先把疑似密钥抹掉：provider 的错误信息有时会把请求 URL 整条回显，
// BYOK 场景下那条 URL 可能就带着用户自己的 key。兜底归因不该顺手把密钥写进日志文件。
// 脱敏口径：拆成三条简单正则（单条复杂度与回溯风险都更低），逐条独立替换。
// 字符类只写小写：外层用 'i' 标志时 [A-Za-z] 等价于 [a-z]，重复声明大小写会被判为冗余。
const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /sk-[a-z0-9_-]{6,}/i, // 显式 sk- 前缀密钥
  /Bearer\s+\S+/i, // Authorization: Bearer <token>
  /(?:api[_-]?key|access[_-]?token|secret|key|token)=[^\s&]+/i, // 键值对里的凭据
];

/** 把疑似凭据片段替换为占位符；仅用于服务端日志，不改变用户可见文案。 */
function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((acc, re) => acc.replace(new RegExp(re.source, 'gi'), '[已脱敏]'), text);
}

export type QueryFailureKind = 'no_coverage' | 'service_error';

export interface QueryFailure {
  level: 'harness' | 'fallback';
  kind: QueryFailureKind;
  // 细分来源：no_hits / page_read_failed，或 LLM 错误分类（service_down、timeout、auth…）
  category: string;
  // 压成一行、截断、脱敏，只进服务端日志，不透给前端（原始错误可能带 provider 的整页 HTML）
  reason: string;
}

export function describeQueryFailure(level: QueryFailure['level'], err: unknown): QueryFailure {
  const message = err instanceof Error ? err.message : String(err);
  const reason = redactSecrets(message.split('\n')[0].slice(0, 160));
  if (NO_COVERAGE_PATTERN.test(message)) {
    return {
      level,
      kind: 'no_coverage',
      category: message === 'search fallback: no hits' ? 'no_hits' : 'page_read_failed',
      reason,
    };
  }
  // 复用 LLM 错误分类：provider 故障/超时/限流/认证各有特征，比这里再造一套正则口径靠谱
  return { level, kind: 'service_error', category: friendlyLlmError(err).category, reason };
}

// 用户可见文案。两条都保留需求 AC-03-2 要求的「明确说明未覆盖」语义，但各自只讲自己那件事，
// 并把下一步动作写清楚（换关键词 vs 查配置），避免用户对着同一句话反复重试。
export const FALLBACK_NO_COVERAGE_TEXT =
  '知识库未覆盖此问题：没有检索到与问题相关的页面。' +
  '可以换个说法、改用页面里出现过的关键词再问一次；若相关内容是刚投递的，请先确认它已编译入库。';
export const FALLBACK_SERVICE_ERROR_TEXT =
  '当前问答服务暂不可用：深度问答与降级检索两次尝试都没有完成，' +
  '原因已记入服务端日志（[query-stage] harness-failed / fallback-failed）。请稍后重试；' +
  '若持续出现，请在「配置中心 → AI 服务」检查模型配置与网络。';

// T04516 口径a：本轮已流出部分答案却中途失败时，先显式标记「未完成」再附兜底原因。
// 不标记的话，半截答案会与「服务暂不可用」无缝拼在同一气泡里，用户误以为那就是完整回答。
export const INCOMPLETE_ANSWER_NOTICE = '以上回答未完成。';

// T04479：按 LLM 错误分类补一句「当下能做的下一步」。
// 主诉现场不是代码缺陷，而是上游模型回 HTTP 429（免费额度限流）；但默认文案的指引是
// 「检查模型配置与网络」——配置和网络都没有错，用户照着这句话把同一个问题重试了三轮
// （logs/api-dev.log：三连 harness-failed + fallback-failed，category 全是 rate_limit）。
// 分类口径直接复用 friendlyLlmError 的结果，不在这里另起一套正则。
const SERVICE_ERROR_GUIDE_BY_CATEGORY: Record<string, string> = {
  rate_limit:
    '上游模型限流或免费额度已用尽（429）：这与知识库是否覆盖此问题无关，换关键词或立刻重试都会撞上同一个限制。' +
    '请降低请求频率、稍后再试，或在「配置中心 → AI 服务」换用有额度的密钥 / 其他 provider。',
  network:
    '无法连接 LLM 服务（DNS 解析失败 / 连接被重置等）：请检查本机网络与代理设置后重试；' +
    '这是本机到 provider 的链路问题，与知识库是否覆盖此问题无关。',
  auth: 'LLM API 认证失败（401/403）：请在「配置中心 → AI 服务」检查 API Key 是否有效或已过期；这类错误重试不会改变结果。',
  request_too_large: '内容超出模型请求上限（413）：请缩短问题、限定页面范围（文件夹 / 标签）减少参与问答的内容，或拆分后分次提问。',
  empty_answer:
    '模型这一轮没有返回任何答案正文（请求成功、内容为空）：这与知识库是否覆盖此问题无关，' +
    '换个问法或稍后重试通常就能拿到答案；若持续为空，请在「配置中心 → AI 服务」检查所选模型的最大输出长度与思考模式设置。',
};

// T04479：账号级错误下再跑降级第 2 级是必然失败的空转。
// 第 2 级复用同一个 provider / 同一把密钥，现场实测两级在 1s 内回同一个 429，
// 多打一次只是多烧一次请求、多让用户等一轮。
// 只跳「同一输入必然同样失败」的两类；不跳 service_down / timeout（换个时间可能成）
// 与 request_too_large（第 2 级的上下文比深度问答小，可能正好落回上限内）。
const ACCOUNT_LEVEL_CATEGORIES = new Set(['rate_limit', 'auth']);

export function isAccountLevelFailure(failure: QueryFailure | undefined): boolean {
  return !!failure && failure.kind === 'service_error' && ACCOUNT_LEVEL_CATEGORIES.has(failure.category);
}

// T04456：空答案（HTTP 成功但正文为空/仅空白）是一类真实的 service_error。
// 必须进 failures：不进就既不降级也不兜底，用户只剩一只空泡；记成 no_coverage 又会把
// 「服务没答上来」说成「库里没有」——那正是本族单要消灭的误归因。
export const EMPTY_ANSWER_CATEGORY = 'empty_answer';

export function emptyAnswerFailure(level: QueryFailure['level']): QueryFailure {
  return {
    level,
    kind: 'service_error',
    category: EMPTY_ANSWER_CATEGORY,
    reason: '迭代器正常结束但零答案正文（HTTP 成功、内容为空或仅空白）',
  };
}

/** 失败文案里的「尝试结果」小节：三种形态各自只讲自己那件事。
 *   - 降级被跳过：说明受同一限制约束（别让人以为降级没跑）
 *   - 空答案：两级都走完但零正文（该查模型侧输出而不是网络）
 *   - 其余：两次尝试都没完成 */
function describeAttempts(fallbackSkipped: boolean, emptyAnswer: boolean): string {
  if (fallbackSkipped) return '深度问答未完成，降级检索受同一个限制约束、已跳过';
  if (emptyAnswer) return '深度问答与降级检索都没有拿到答案正文';
  return '深度问答与降级检索两次尝试都没有完成';
}

export function composeFallbackText(failures: readonly QueryFailure[], fallbackSkipped = false): string {
  // 定性看「最后一级」（降级链第 2 级）的失败原因：它是「纯检索 + 单轮生成」，
  // 由它说「没检索到」就是库里真没有；此时 harness 的异常只补一句，不抢主线。
  // 反过来，若第 2 级本身是故障（LLM 不可达/限流…），就不能对用户说「未覆盖」——
  // 那正是本单主诉：把可修复的配置故障伪装成知识库缺陷，用户反复换关键词也没用。
  const proximate = [...failures].reverse().find((f) => f.level === 'fallback') ?? failures[failures.length - 1];
  if (proximate?.kind === 'no_coverage') {
    const harnessBroke = failures.some((f) => f.level === 'harness' && f.kind === 'service_error');
    return harnessBroke
      ? `${FALLBACK_NO_COVERAGE_TEXT}\n另：本轮深度问答未完成（原因已记入服务端日志），可稍后重试。`
      : FALLBACK_NO_COVERAGE_TEXT;
  }
  // 兜底链全故障，或异常发生在本不该出现的时机（failures 为空）——一律按「暂不可用」说更安全
  const guide = proximate ? SERVICE_ERROR_GUIDE_BY_CATEGORY[proximate.category] : undefined;
  if (!guide) return FALLBACK_SERVICE_ERROR_TEXT;
  // T04456：空答案那一路要说「没拿到正文」而不是「两次尝试都没完成」——两级其实都走完了，
  // 只是谁也没吐出正文；混着说会把人支去查网络，而该查的是模型侧的输出设置。
  const emptyAnswer = proximate?.category === EMPTY_ANSWER_CATEGORY;
  const attempts = describeAttempts(fallbackSkipped, emptyAnswer);
  // 日志指针按 failures 里真实记下的原因拼：混着空答案与抛错时（第 1 级空、第 2 级炸）
  // 固定写 harness-failed / fallback-failed 会让用户去 grep 一个不存在的阶段名。
  const stages = fallbackSkipped
    ? 'harness-failed / fallback-skipped'
    : failures.map((f) => (f.category === EMPTY_ANSWER_CATEGORY ? `${f.level}-empty-answer` : `${f.level}-failed`)).join(' / ');
  return `当前问答服务暂不可用：${guide}${attempts}原因已记入服务端日志（[query-stage] ${stages}）。`;
}

export async function* queryWorkflow(
  harnessConfig: HarnessConfig,
  vault: VaultService,
  input: QueryInput,
  options: {
    webSearchConfig?: WebSearchConfig;
    toolsConfig?: ToolsConfig;
    // FR-12 AI 伙伴预设：scope 限定检索范围，systemPrompt 追加到 query prompt 末尾
    scopeFilter?: { tags?: string[]; folder?: string };
    systemPrompt?: string;
    // v3 媒体生成：image 模式需要 mediaConfig 调用 Agnes API，appConfig 解析 API key
    mediaConfig?: MediaConfig;
    appConfig?: AppConfig;
    // 生图 BYOK：前端透传的用户生图配置（baseUrl/key/model/size 等），优先生效并追加预留扩展字段
    mediaImageConfig?: MediaImageUserConfig;
    // 意图澄清：配置（AppConfig.clarify 合并默认值）+ 跨请求共享的会话 store。
    // 未传或配置关闭时整条澄清链路跳过（零破坏向后兼容）。
    clarify?: ClarifyConfig;
    clarifyStore?: ClarifySessionStore;
  } = {},
): AsyncIterable<AnswerChunk> {
  // thinking 收集器：harness 阶段收集，fallback 阶段不再追加
  const collectedThinking: ThinkingChunk[] = [];
  // webRefs 收集器：仅 harness 阶段（联网搜索）收集
  const collectedWebRefs: WebRef[] = [];
  // F-3.10 progress 收集器：harness afterStep 中收集 web_search 进度
  const collectedProgress: QueryProgress[] = [];
  // T04072 图拓邻居收集器：harness/fallback 的 search_pages 命中页拓到的邻居路径，
  // 供 done 时 upgradeRefs 标记 origin='neighbor'（配置关闭时恒为空数组）
  const neighborSink: string[] = [];
  // T04176 降级链失败收集器：两级各自的失败原因（kind/category/reason），
  // 兜底文案据此在「库里没有」与「服务没通」之间二选一
  const failures: QueryFailure[] = [];

  // ── 阶段耗时埋点（logs-review 诊断项，纯增量）──
  // 与路由层 query-pipeline 日志（accepted/first-token/done）配合，定位 143s 级长耗时卡点。
  // 用 console.log('[query-stage]') 与现有 [query-mw]/[query-websearch] 约定一致，按时间戳 +
  // 截断问题文本(q) 与路由日志串成完整时间线；不改任何业务行为。
  const t0 = Date.now();
  const stage = (phase: string, extra?: Record<string, unknown>): void => {
    console.log('[query-stage]', JSON.stringify({ ts: Date.now(), phase, elapsedMs: Date.now() - t0, q: input.question.slice(0, 24), ...extra }));
  };
  stage('workflow-start');

  // v2: 解析 outputModes 过滤集合（逻辑见 resolveOutputModes，S3776 降复杂度）
  const outputModes = resolveOutputModes(input);

  // 中间件与有效输入构造：提取为独立函数降低 queryWorkflow 认知复杂度（S3776）
  const { useDeepThinking, useStream, effectiveInput } = buildMiddlewareContext(input);
  stage('mw-resolved', { stream: useStream, web: !!input.webSearch, deep: useDeepThinking });

  // 模式提示 thinking：在降级链各分支前 push 一次，harness 阶段 yield 出来
  // 为什么改用 useDeepThinking：middlewares 配置后覆盖 input.mode 判断
  if (useDeepThinking) {
    collectedThinking.push({
      phase: 'thinking',
      message: '深度思考模式已启用，正在深入分析问题...',
      ts: new Date().toISOString(),
    });
  }

  // 起始 thinking 事件（让前端立即看到"正在思考"动画）
  // v2: 起始思考也按 outputModes.thinking 过滤（关闭思考时不发起始）
  if (shouldEmit('thinking', outputModes)) {
    yield { thinking: { phase: 'thinking', message: '正在思考...', ts: new Date().toISOString() } };
  }

  // ── 意图澄清门禁：先澄清、后执行（逻辑见 runClarifyStage，S3776 降复杂度）──
  // 中断时 yield 澄清卡片 chunk 后直接 return（本轮不发 done）；否则携带确认后的输入继续降级链。
  const clarifyOutcome = await runClarifyStage({
    harnessConfig,
    clarify: options.clarify,
    clarifyStore: options.clarifyStore,
    input: effectiveInput,
    stage,
  });
  if (clarifyOutcome.kind === 'interrupt') {
    yield clarifyOutcome.chunk;
    return;
  }
  const clarifyInput = clarifyOutcome.input;

  // 降级链第 1 级：queryWithHarness（默认）或 queryWithHarnessStream（真流式）
  // 委托 createHarnessWithMultimodal 处理流式切换与 multimodal 包装，降低认知复杂度（S3776）
  let harnessSucceeded = false;
  stage('harness-start');
  let harnessAnswerBodies = 0;
  try {
    for await (const chunk of upgradeRefs(
      createHarnessWithMultimodal(
      useStream, harnessConfig, vault, clarifyInput, { ...options, neighborSink },
      collectedThinking, collectedWebRefs, collectedProgress, outputModes,
    ), vault, options.appConfig, neighborSink)) {
      harnessAnswerBodies += answerBodyChunks(chunk);
      yield chunk;
    }
    // T04456：迭代器正常走完但零正文（模型回空内容/仅空白）不算成功。
    // 关闭 answer 输出时零正文是预期内的，不能拿它当失败去降级。
    harnessSucceeded = harnessAnswerBodies > 0 || !shouldEmit('answer', outputModes);
    if (harnessSucceeded) {
      stage('harness-done');
    } else {
      const failure = emptyAnswerFailure('harness');
      failures.push(failure);
      stage('harness-empty-answer', { kind: failure.kind, category: failure.category, reason: failure.reason });
    }
  } catch (err) {
    // harness 失败（LLM 异常、预算耗尽、工具循环错误），落入降级链
    // T04176：记下原因（旧实现 `catch {}` 丢掉 err，线上无从归因）
    const failure = describeQueryFailure('harness', err);
    failures.push(failure);
    stage('harness-failed', { kind: failure.kind, category: failure.category, reason: failure.reason });
  }

  if (harnessSucceeded) return;

  // 降级链第 2 级：queryWithSearchFallback
  // T04479：harness 因账号级错误（限流/额度、认证）失败时跳过本级——同一个 provider、同一把密钥，
  // 再打一次必然同样失败（现场：两级在 1s 内各回一次 429），只是多烧一次请求、多让用户等一轮。
  const harnessFailure = failures.find((f) => f.level === 'harness');
  const fallbackSkipped = isAccountLevelFailure(harnessFailure);
  const fallbackAnswerBodies = { count: 0 };
  const fallbackSucceeded = yield* runSearchFallbackLevel({
    harnessConfig, vault, input: clarifyInput,
    options: { ...options, neighborSink }, outputModes, failures, neighborSink,
    answerBodySink: fallbackAnswerBodies,
    skipCategory: fallbackSkipped ? harnessFailure?.category : undefined, stage,
  });

  if (fallbackSucceeded) return;

  // 降级链第 3 级：兜底提示
  // 为什么不包装兜底：兜底是无相关结果场景，multimodal 必然失败（无 context pages），直接 yield 节省调用
  // 兜底文本也按 outputModes.answer 过滤（关闭 answer 时不发任何兜底文本）
  if (shouldEmit('answer', outputModes)) {
    // T04176：按失败原因选文案——库里真没有 vs 服务没跑通，是两句不同的话
    // T04479：第 2 级被跳过时要说「已跳过」，不能对用户声称「两次尝试都没有完成」
    // T04516 口径a：本轮已流出部分答案（任一级）时，先显式标记「未完成」再附兜底，避免半截答案与兜底无缝混排
    const partialAnswerEmitted = harnessAnswerBodies + fallbackAnswerBodies.count > 0;
    const fallbackText = composeFallbackText(failures, fallbackSkipped);
    yield { text: partialAnswerEmitted ? `\n\n${INCOMPLETE_ANSWER_NOTICE}\n\n${fallbackText}` : fallbackText };
  }
  stage('workflow-done');
  yield { refs: [], done: true };
}
