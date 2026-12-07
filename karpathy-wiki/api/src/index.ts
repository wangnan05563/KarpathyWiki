import Fastify, { type FastifyInstance } from 'fastify';
import path from 'node:path';
import fs from 'node:fs';
import { mkdir, appendFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { execSync, spawn } from 'node:child_process';
import multipart from '@fastify/multipart';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { registerCompression } from './compression.js';
import { loadConfig, getEffectiveApiKey } from './config.js';
import { setupSpaStatic } from './spa-static.js';
// T02930：优雅停服（app.close + 在途 SSE 收尾 + 超时兜底）
import { runShutdown } from './utils/shutdown.js';
import { DEFAULT_GOVERNOR_CONFIG } from './engine/context-governor.js';
import { VaultService } from './vault/vault-service.js';
import { HarnessAdapter, resolveSubAgents } from './engine/harness-adapter.js';
// T02772：运行状态落盘目录合流（写入规范目录，读取回退遗留目录）
import { createRunStateStore } from './engine/run-state-store.js';
import { getRunStateDirs, getCanonicalRunStateDir, getCanonicalRunStateDirFromVault } from './utils/run-state-dirs.js';
import { getHarnessDirs, getHarnessDirFromVault, getCanonicalHarnessDir, auditFileIn } from './utils/harness-dirs.js';
// T02817：跨进程清理/活跃协调
import { activityDirIn, cleanupMarkerFileIn, pruneStaleCoordinationFiles, setCoordinationPaths } from './cleanup-cross-process.js';
// T02622：受控重启的拉起/等待端口
import { awaitPortReleaseForRestart, RESTART_EXIT_DELAY_MS } from './restart.js';
import { registerCompileRoute } from './routes/compile.js';
// T03611：投递原始文档留存与下载
import { UploadStore } from './uploads/upload-store.js';
import { registerUploadsRoute } from './routes/uploads.js';
import { registerQueryRoute, registerQueryArchiveRoute } from './routes/query.js';
import { registerHealthCheckRoute } from './routes/health-check.js';
import { registerFilesRoutes, registerPublicMediaServeRoute } from './routes/files.js';
import { registerGraphRoute } from './routes/graph.js';
import { registerStatsRoute } from './routes/stats.js';
import { registerSchemaRoutes } from './routes/schema.js';
import { registerConfigRoute } from './routes/config.js';
import { registerRunsRoute } from './routes/runs.js';
import { registerSearchRoute, registerWebSearchRoute } from './routes/search.js';
import { registerVaultRoute } from './routes/vault.js';
import { registerAiRoute } from './routes/ai.js';
import { registerCleanupRoute, rotateAuditLog, AUDIT_ROTATE_BYTES } from './routes/cleanup.js';
import { registerDataCleanRoute } from './routes/data-clean.js';
import { registerQqIngestRoute } from './routes/qq-ingest.js';
import { registerUrlIngestRoute } from './routes/url-ingest.js';
import { registerRawIngestRoute } from './routes/raw-ingest.js';
import { registerBookmarkIngestRoute } from './routes/bookmark-ingest.js';
import { registerGithubIngestRoute } from './routes/github-ingest.js';
import { registerConversationsRoute } from './routes/conversations.js';
import { ThreadMemoryStore } from './engine/thread-memory-store.js';
import { registerThreadsRoute } from './routes/threads.js';
import { registerTunnelRoute } from './routes/tunnel.js';
import { registerAboutRoute } from './routes/about.js';
import { registerToolsRoute } from './routes/tools.js';
// MCP Server 端点：对外暴露知识库能力给外部 AI Agent（Streamable HTTP /mcp）
import { registerMcpRoute } from './routes/mcp-route.js';
import { registerSkillRoute } from './routes/skill.js';
import { applyActivePresetToAdapter } from './skill/active-preset.js';
// FR-10-1 AI 自动打标签路由：列出待审核 / 手动触发建议 / 确认 tag
import { registerTagsRoute } from './routes/tags.js';
// FR-16-1 Discover Sources 路由：基于双链拓扑推荐相关笔记 + 一键建立双链
import { registerDiscoverRoute } from './routes/discover.js';
// FR-17 知识缺口检测路由：拓扑缺口检测（孤立节点/低密度社区/同标签未双链对）
import { registerGapsRoute } from './routes/gaps.js';
// FR-14-2 Prompt IDE 路由：列出/编辑/试运行 prompts/*.md
import { registerPromptsRoute } from './routes/prompts.js';
// FR-09-3 Podcast 路由：生成对话式播客脚本 + 可选 TTS 合成 + 归档到 queries/
import { registerPodcastRoute } from './routes/podcast.js';
// v3 媒体生成路由：视频生成异步任务
import { registerMediaRoute } from './routes/media.js';
// Edge TTS 朗读路由：微软神经网络语音合成（免费、无 API Key）
import { registerTtsRoute } from './routes/tts.js';
// 四期 Publishing：Space 工作台 API + 只读公开站点（/p、/wiki/p）
import { PublishStore } from './publish/store.js';
import { ShareTokenService } from './publish/token.js';
import { registerPublishRoutes } from './publish/routes.js';
import { registerPublicRoutes } from './publish/public.js';
import { initAuthModule, registerAuthRoute } from './routes/auth.js';
import { createIsolationGuards } from './middleware/auth.js';
import { shutdownToolRegistry } from './tools/registry.js';
import { TunnelService } from './tunnel/tunnel-service.js';
// 全局代理：Node.js fetch（undici）不自动读取系统/IE 代理设置，需显式配置 ProxyAgent
import { ProxyAgent, setGlobalDispatcher } from 'undici';

// 路径解析与打包模式检测统一走 runtime.ts，兼容开发模式与 SEA 打包模式
// 为什么移除 fileURLToPath + import.meta.url：SEA 模式下 __filename 指向构建时 bundle.cjs，
// 用户机器不存在，派生的 dirname 不可用，导致日志/SPA 路径解析失败
// 为什么不用 process.pkg 检测：SEA 模式下 process.pkg 不存在（仅传统 pkg 有），
// IS_SEA 基于 __filename 是否存在检测，兼容 SEA 与 pkg 两种打包模式
import { IS_SEA, getApiDir, getDataDir } from './utils/runtime.js';
import { buildEnvFileCandidates, loadEnvFile as loadEnvFileFromCandidates } from './utils/env-file.js';

// 向后兼容别名：IS_PACKAGED 语义 = 打包模式（SEA 或 pkg），等价于 IS_SEA
const IS_PACKAGED = IS_SEA;

// T02622：进程身份。前端靠 bootId 判断「重启后是不是新进程」——/health 只回 {ok:true}
// 时无法区分「旧实例还没死」与「新实例已经起来」，那就会把没重启成功报成成功。
const BOOT_ID = randomUUID();
const STARTED_AT = new Date().toISOString();

/**
 * 加载 .env 文件环境变量（pkg 打包模式需要手动加载）
 * 为什么需要：开发模式由 start.ps1 加载，打包后需自行加载
 * 候选顺序与命中日志见 utils/env-file.ts（T04557：补 exe 同级候选，去 CWD 依赖）
 */
function loadEnvFile(): void {
  loadEnvFileFromCandidates(buildEnvFileCandidates());
}

/**
 * 端口清理：杀掉占用目标端口的残留进程（pkg 打包模式）?
 * 为什么需要：上次异常退出可能残留进程占用端口?
 */

function killPid(pid: string): boolean {
  // 入参先做数字白名单校验：pid 来自 netstat 文本解析，虽已由正则约束为 (\d+)，
  // 但 taskkill 命令行拼接属 OS 命令执行入口，显式校验可彻底排除注入面（Sonar 热点 command-injection）
  if (!/^\d+$/.test(pid)) return false;
  try {
    execSync(`taskkill /F /T /PID ${pid}`, { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function cleanupPort(port: number): void {
  if (!IS_PACKAGED) return;
  // 初始化为空串：execSync 失败时（catch 分支）仍保证下方 output.split 不抛 TypeError（TS2454 + 运行时隐患）
  let output = '';
  try {
    output = execSync('netstat -aon', { encoding: 'utf8', timeout: 5000 });
  } catch {

  }

  const pattern = new RegExp(String.raw`:${port}\s+\S+\s+\S+\s+LISTENING\s+(\d+)`);
  const killed = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    // 用 exec 从当前行提取占用端口的 PID；未匹配返回 null 跳过
    const m = pattern.exec(line);
    if (m && !killed.has(m[1]) && killPid(m[1])) {
      killed.add(m[1]);
    }
  }
}

/**
 * 自动打开浏览器（pkg 打包模式）?
 */
function openBrowser(url: string): void {
  if (!IS_PACKAGED) return;
  // 托盘宿主以静默方式拉起本进程时应只留托盘图标，主界面由用户从托盘菜单打开（T08596）。
  if (process.env.KW_NO_OPEN_BROWSER === '1') {
    console.log('[启动] 静默模式：跳过自动打开浏览器，等待托盘菜单唤醒');
    return;
  }
  try {
    spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore', windowsHide: true });
    console.log(`[启动] 已打开浏览器：${url}`);
  } catch {
    console.log(`[提示] 请手动访问：${url}`);
  }
}

// 日志双写流设置：同时输出到 stdout 和文件
// 提取为独立函数降低 main 认知复杂度（S3776）
// 降级策略：目录创建/文件打开失败时降级到仅 stdout，不阻断主服务
// O9：按块缓冲后再落盘/输出。逐条 write 时 pino 每行都会做一次字符串→Buffer 转换
//   （分配来源的 88–95%），高频请求下把短命垃圾推高到 GB 级；改成 64 KB/250 ms 批量刷新，
//   每批只转换一次，同时显著减少 stdout/文件 syscall 次数。
const LOG_FLUSH_INTERVAL_MS = 250;
const LOG_FLUSH_BYTES = 64 * 1024;

async function setupLoggerStream(loggingConfig: { level: string; enableRequestLog: boolean; logFilePath?: string }): Promise<{
  loggerStream: NodeJS.WritableStream | undefined;
  logFileStream: fs.WriteStream | undefined;
  flushLogs: () => Promise<void>;
}> {
  const noop = async () => {};
  if (!loggingConfig.logFilePath) return { loggerStream: undefined, logFileStream: undefined, flushLogs: noop };
  const logPath = path.resolve(getApiDir(), '..', loggingConfig.logFilePath);
  try {
    await fs.promises.mkdir(path.dirname(logPath), { recursive: true });
    // 预检：以追加模式同步打开并立即关闭，确认目录/文件可写
    const testFd = fs.openSync(logPath, 'a');
    fs.closeSync(testFd);
    const fileStream = fs.createWriteStream(logPath, { flags: 'a', highWaterMark: LOG_FLUSH_BYTES });
    let fileStreamHealthy = true;
    fileStream.on('error', (err) => {
      if (fileStreamHealthy) {
        console.warn(`[日志] 日志文件写入失败，降级到仅 stdout：`, err);
        fileStreamHealthy = false;
      }
    });
    let pending = '';
    let flushTimer: NodeJS.Timeout | null = null;
    const flush = (): void => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (!pending) return;
      const chunk = pending;
      pending = '';
      process.stdout.write(chunk);
      if (fileStreamHealthy && !fileStream.destroyed) fileStream.write(chunk);
    };
    const loggerStream = new Writable({
      // 保留字符串形态，批量拼接后才在 flush 时一次性转换
      decodeStrings: false,
      write(chunk, _encoding, callback) {
        pending += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (pending.length >= LOG_FLUSH_BYTES) {
          flush();
        } else if (!flushTimer) {
          flushTimer = setTimeout(flush, LOG_FLUSH_INTERVAL_MS);
          flushTimer.unref();
        }
        callback();
      },
      final(callback) {
        flush();
        callback();
      },
    });
    loggerStream.on('error', () => {});
    console.log(`[日志] 日志文件：${logPath}`);
    const flushLogs = async (): Promise<void> => {
      flush();
      await new Promise<void>((resolve) => {
        if (fileStream.destroyed) return resolve();
        const timer = setTimeout(resolve, 1000);
        fileStream.end(() => { clearTimeout(timer); resolve(); });
      });
    };
    return { loggerStream, logFileStream: fileStream, flushLogs };
  } catch (err) {
    console.warn(`[日志] 日志文件创建失败，降级到仅 stdout：`, err);
    return { loggerStream: undefined, logFileStream: undefined, flushLogs: noop };
  }
}

interface BuiltApp {
  app: FastifyInstance;
  config: Awaited<ReturnType<typeof loadConfig>>;
  shutdown: (signal: string) => Promise<void>;
}

/**
 * 构建 Fastify 应用实例：加载配置、初始化 Vault/Adapter、注册全部插件与路由、挂载 SPA 静态。
 * 不调用 listen —— 便于进程内 app.inject 冒烟复用（绕过沙箱跨进程 TCP 拦截）。
 * 监听与优雅停止由 main() 负责。
 */
export async function buildApp(): Promise<BuiltApp> {

  loadEnvFile();

  // 全局代理配置：检测 HTTPS_PROXY/HTTP_PROXY 环境变量，配置 undici ProxyAgent
  // 为什么需要：Node.js fetch（undici）不自动读取系统/IE 代理设置，
  // 企业网络环境通过代理访问外网时，需显式配置否则所有外部 API 调用超时
  // 影响范围：Agnes API（图像/视频）、Tavily 搜索、URL 爬取等所有 fetch 调用
  const proxyUrl = process.env.HTTPS_PROXY || process.env.HTTP_PROXY
    || process.env.https_proxy || process.env.http_proxy;
  if (proxyUrl) {
    setGlobalDispatcher(new ProxyAgent(proxyUrl));
    console.log(`[启动] 全局代理已配置：${proxyUrl}`);
  }

  const config = await loadConfig();

  // 权限隔离守卫：统一为配置/数据写接口与敏感读接口提供 auth 感知守卫。
  // auth 未启用（单租户）时所有守卫放行，保持既有部署形态；启用时按登录/管理员校验。
  const isolationGuards = createIsolationGuards(config.auth);

  // pkg 打包模式：清理残留端口
  if (IS_PACKAGED) {
    // T02622：受控重启拉起的子实例先等旧实例交出端口。旧实例要先回 202 再退出，
    // 这段时间套接字仍被占着；直接 listen 会 EADDRINUSE 让「重启」变成「起不来」。
    // 不能只靠下面的 cleanupPort 兜底：它是 taskkill /F /T，会把优雅重启变成硬杀。
    await awaitPortReleaseForRestart(config.server.port);
    console.log('[启动] Karpathy-Wiki 打包模式，清理残留端口...');
    cleanupPort(config.server.port);
  }

  // Vault 是知识库内容的唯一存储位置，启动时确保目录结构存在（AC-01-5）
  const vault = new VaultService(config.vaultPath);
  await vault.init();
  // § P2-7：启动 chokidar 文件监听器，外部编辑器（Obsidian）修改 vault 时自动失效缓存
  // 失败不阻断主服务，仅 console.warn 提示
  await vault.startFileWatcher().catch((err) => {
    console.warn('[vault] 文件监听器启动失败，缓存失效依赖 writeFile + mtime 检测:', err);
  });

  // 为什么用 getEffectiveApiKey：开发模式不加载 .env，仅靠环境变量会拿到空串导致 401

  const apiKey = getEffectiveApiKey(config);

  // §P3-SubAgent 显式配置：默认关闭（零破坏）。由 config.json 的 enableSubAgents 控制，
  // 可在前端 Config 页面「系统配置」实时开关；开启时注入 researcher 子智能体
  // （隔离上下文独立检索/研读知识库，返回聚焦结论）。亦可在运行时经 updateConfig 切换。
  const subAgentsConfig = resolveSubAgents(config.enableSubAgents);

  // T02772：run-state 目录清单在此一次组装，写入（stateStore）、续传/追踪读取（runs 路由）
  // 与清理（cleanup 路由）共用同一份，避免三处各算一套又算不一致。
  // 清单首项 = 写入侧规范目录（getDataDir()/.harness/state）；次项 = 与 vault 同级的历史口径
  // （用户把 vault 配到别处时两者不同值，两处都得算进清理范围）；
  // 其后是遗留目录（进程 CWD / api 目录），即历史上状态文件的真实落点。
  const runStateDirs = getRunStateDirs({
    primaryDirs: [getCanonicalRunStateDir(), getCanonicalRunStateDirFromVault(vault.getVaultPath())],
  });

  // T02809：`.harness` 根目录清单与 runStateDirs 同族在此组装，只交给清理路由。
  // 首项必须是 compile-workflow 的写入锚点（与 vault 同级的 .harness）——编译缓存与运行日志
  // 一直写在这里；次项是数据目录下的 .harness（run-state 的规范根，与首项通常同值）；
  // 其后是历史上按进程 CWD 展开的候选，让改口径之前散出去的缓存/日志仍能被扫到。
  const harnessDirs = getHarnessDirs({
    primaryDirs: [getHarnessDirFromVault(vault.getVaultPath()), getCanonicalHarnessDir()],
  });

  // T02817：跨进程协调文件（cleanup.lock 与 activity/<pid>.json）的位置在此一次算定。
  // 为什么只认 harnessDirs[0]（写入锚点）而不铺整份清单：这两样是**实时协调**产物，
  // 只在「此刻」有意义；多根回退那套是给升级前散出去的历史文件用的，这里没有历史可言。
  // 漏接的后果是退回 T02774 的纯进程内语义（不会误删用户文件），由源码锁守住。
  setCoordinationPaths({
    markerFile: cleanupMarkerFileIn(harnessDirs[0]),
    activityDir: activityDirIn(harnessDirs[0]),
    instance: `pid ${process.pid} @ :${config.server.port}`,
  });

  // T02896：启动即回收崩溃残留的协调文件（死 pid 的 activity/<pid>.json、陈旧 cleanup.lock）。
  // 只删「pid 已死或心跳超时」的条目，活条目不碰（判定复用读取侧同款口径）；回收逐条落
  // cleanup-audit.log（字段 coordination_stale_pruned，与 T02817 的 cleanup_marker_stale_purged
  // 同族，便于区分「启动自查回收」与「别人抢标时顺带回收」）。失败静默：回收是卫生动作，
  // 不能因为目录读不到而挡启动。
  {
    const coordinationAuditFile = auditFileIn(harnessDirs[0]);
    void pruneStaleCoordinationFiles({
      markerFile: cleanupMarkerFileIn(harnessDirs[0]),
      activityDir: activityDirIn(harnessDirs[0]),
      onPruned: async (entry) => {
        try {
          await mkdir(harnessDirs[0], { recursive: true });
          await rotateAuditLog(coordinationAuditFile, AUDIT_ROTATE_BYTES);
          await appendFile(
            coordinationAuditFile,
            `${JSON.stringify({ ts: new Date().toISOString(), coordination_stale_pruned: true, ...entry })}\n`,
            'utf8',
          );
        } catch {
          /* 审计失败不影响回收 */
        }
      },
    }).catch(() => undefined);
  }

  const adapter = new HarnessAdapter(
    {
      llm: {
        provider: config.llm.provider,
        baseUrl: config.llm.baseUrl,
        model: config.llm.model,
        apiKey: apiKey ?? '',
        // T04564：单次请求超时从配置读取，缺省 60s（与 harness 默认值一致）
        timeoutMs: config.llm.timeoutMs ?? 60000,
        // T04565-A：出站速率闸配置透传（缺省 undefined = 闸门禁用，保持历史行为）
        rateLimit: config.llm.rateLimit,
      },
      tools: [],
      budget: config.budget,
      // T04564：重试参数从配置读取（429/5xx/网络/超时），缺省值与 harness DEFAULT_RETRY 对齐
      retry: {
        maxRetries: config.retry?.maxRetries ?? 3,
        baseDelayMs: config.retry?.baseDelayMs ?? 1000,
        maxDelayMs: config.retry?.maxDelayMs ?? 30000,
        retryOn: config.retry?.retryOn ?? ['timeout', 'rate_limit', 'network', 'service_down'],
      },
      // T02772：显式注入 stateStore。不传时 harness 会用默认 FileStateStore，
      // 其目录是相对**进程 CWD** 的 `.harness/state`——开发模式落到 api/ 下、
      // SEA 模式取决于用户从哪个目录起进程（甚至可能是只读安装目录），
      // 导致清理与续传读取都追不上实际写入位置。这里把写入钉到规范目录，
      // 并保留「读不到就回退遗留目录」，使升级前的历史运行仍可断点续传。
      stateStore: createRunStateStore(runStateDirs),
    },
    vault,
    config.healthCheck.staleDays,
    config.webSearch,
    config.tools,
    config,
    subAgentsConfig,
  );

  // T02917：启动即按落盘配置恢复「AI 伙伴」，禁用项不恢复。
  // 此前伙伴提示词只在 PUT /api/ai/config 时灌进 adapter，重启后界面仍显示已选伙伴、
  // 问答却不带指令；启用/禁用也就无从生效。
  applyActivePresetToAdapter(adapter, config);


  const loggingConfig = config.logging ?? { level: 'info', enableRequestLog: true, logFilePath: '' };

  // 日志双写：同时输出到 stdout 和文件（提取为独立函数降低 main 认知复杂度）
  const { loggerStream, flushLogs } = await setupLoggerStream(loggingConfig);

  const app = Fastify({
    logger: {
      level: loggingConfig.level,
      // 序列化请求关键字段，避免日志中包含敏感的完整 body
      serializers: {
        req(req) {
          return { method: req.method, url: req.url };
        },
      },
      // 双写 stream：stdout + 文件（loggerStream 未创建时省略，用 pino 默认 stdout）
      ...(loggerStream ? { stream: loggerStream } : {}),
    },
    // O9：Fastify 默认还会打 incoming/completed 两行，与本文件的钩子叠加成每请求 4 行。
    // 统一由下方钩子输出（可采样、只打 1 行），避免重复分配。
    disableRequestLogging: true,
    // 50MB：支持多附件上传场景，超过此大小的请求体直接拒绝
    bodyLimit: 50 * 1024 * 1024,
    pluginTimeout: 60000,
    // M5：keep-alive 与响应超时。
    // Node 默认 keepAliveTimeout=5s，前端轮询/压测客户端每 5 秒就要重建 TCP 连接；
    // 72s 与浏览器/反向代理的常见空闲阈值对齐（Funnel/Nginx 默认 60-75s），连接复用率显著提升。
    keepAliveTimeout: 72_000,
    // 请求头接收超时：慢客户端（含被墙的隧道连接）不应无限占用连接槽
    connectionTimeout: 30_000,
  });
  // 请求级日志钩子：覆盖 HTTP 层，确保前端报错时后端日志有反馈

  if (loggingConfig.enableRequestLog) {
    // O9：默认只保留 1 行完成日志；入站日志降为 debug（level=info 时零输出）。
    // 采样率可用 WIKI_REQUEST_LOG_SAMPLE（0–1）临时下调，错误日志不受采样影响。
    const rawSample = Number(process.env.WIKI_REQUEST_LOG_SAMPLE);
    const sampleRate = Number.isFinite(rawSample) ? Math.min(1, Math.max(0, rawSample)) : 1;

    app.addHook('onRequest', async (request) => {
      request.log.debug({ method: request.method, url: request.url }, 'incoming request');
    });

    app.addHook('onResponse', async (request, reply) => {
      if (sampleRate < 1 && Math.random() >= sampleRate) return;
      const elapsedMs = reply.elapsedTime.toFixed(2);
      request.log.info(
        { method: request.method, url: request.url, statusCode: reply.statusCode, elapsedMs },
        'request completed',
      );
    });
  }

  // 错误日志与请求日志开关解耦：即使关闭请求日志，异常也必须留痕
  app.addHook('onError', async (request, reply, error) => {
    request.log.error(
      { method: request.method, url: request.url, statusCode: reply.statusCode, err: error },
      'request error',
    );
  });

    // setErrorHandler：兜底所有未处理的错误（包括 reply.send 内部抛出的 FST_ERR_REP_*）
    // 为什么必须：handler 内部 reply.send 抛错（如 FST_ERR_REP_INVALID_PAYLOAD_TYPE）时，
    //   onError hook 只负责记录不阻止 fastify 重新构造响应，部分 FST_ERR_* 在错误路径上
    //   仍会同步抛到 node 顶层 → 进程崩溃连带 tsx watch 退出。
    //   setErrorHandler 是 fastify 官方兜底，处理后必须返回合法响应，不能再次抛错。
    app.setErrorHandler((error, request, reply) => {
      request.log.error(
        { method: request.method, url: request.url, err: error },
        'unhandled error caught by setErrorHandler',
      );
      // reply 已发送（如 SSE 流中途出错）不能再 send，否则触发 FST_ERR_REP_ALREADY_SENT
      // 为什么不能断开连接：fastify reply 没有显式 abort，只能让 onClose 触发后续清理
      if (reply.sent) return reply;
      const statusCode = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
      // 统一 JSON 错误响应：与现有错误响应格式保持一致（{ error, code }）
      return reply.code(statusCode).send({
        error: error.message || 'internal server error',
        code: error.code || 'INTERNAL_ERROR',
      });
    });

  // process 级兜底：捕获真正逃逸到 node 顶层的事件循环异常与未处理 Promise 拒绝
  // 为什么必须：setErrorHandler 仅覆盖 fastify reply 路径，未捕获的 async 异常 / 不在
  //   reply 流程中的 throw 仍会触发 uncaughtException 让进程退出。
  // 为什么只 log 不退出：开发期 tsx watch 下，进程崩溃需要手动重启浪费排障时间；
  //   让进程继续运行便于保留现场日志；生产期由监控进程负责重启，崩溃退出反而更可控。
  process.on('uncaughtException', (err) => {
    console.error('[uncaughtException]', err);
    if (loggerStream) {
      try { loggerStream.write(JSON.stringify({ level: 50, msg: 'uncaughtException', err }) + '\n'); } catch { /* 二次失败静默 */ }
    }
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection]', reason);
    if (loggerStream) {
      try { loggerStream.write(JSON.stringify({ level: 50, msg: 'unhandledRejection', reason }) + '\n'); } catch { /* 二次失败静默 */ }
    }
  });



  const tunnel = new TunnelService();



  await app.register(cors, {
    origin: (origin, cb) => {

      if (!origin || origin.startsWith('http://localhost') || origin.startsWith('http://127.0.0.1')) {
        cb(null, true);
        return;
      }

      const tunnelUrl = tunnel.publicUrl;
      if (tunnelUrl) {
        try {
          const u = new URL(tunnelUrl);
          if (origin === `${u.protocol}//${u.host}`) {
            cb(null, true);
            return;
          }
        } catch {

        }
      }

      if (config.tunnel.hostname && origin === `https://${config.tunnel.hostname}`) {
        cb(null, true);
        return;
      }
      cb(new Error('Not allowed by CORS'), false);
    },
    credentials: true,
  });


  // 冒烟环境(WIKI_SMOKE=1)跳过 helmet：@fastify/helmet 通过 onSend 钩子注入安全头，
  // 与本项目 Fastify 版本的 app.inject 不兼容（响应挂起、onResponse 永不触发）。
  // 仅绕过头部注入，不影响 API 行为契约验证；生产不受影响。
  if (process.env.WIKI_SMOKE !== '1') {
    await app.register(helmet, {
      contentSecurityPolicy: false,
    });
  }

  // Rate-limit 分级策略（P1-4）：
  //   - 全局默认 60 req/min：兜底写操作（POST/PUT/DELETE），防 LLM token 耗尽攻击与批量写入
  //   - 只读 GET 路由（/api/files, /api/graph, /api/stats, /api/schema, /api/tags/pending）
  //     在各路由 register 中通过 config.rateLimit 覆盖为 300 req/min，提升浏览体验
  //   - 破坏性端点（compile/tags-suggest）在路由级设置更严格限流（10 req/min）
  // 为什么 GET 用 300：Dashboard 一次刷新触发 graph+stats+files 多请求，60/min 易触发 429
  // PERF-TEST HOOK: 当 WIKI_DISABLE_RATE_LIMIT=1 时，**完全跳过插件注册**——
  // 这样全局 60/min 与路由级 config.rateLimit 覆盖（300/min 等）都会一并失效，
  // 暴露真实吞吐上限。注意：本版本 @fastify/rate-limit 会**忽略** `enable:false` 选项，
  // 仅设 enable 不能真正关闭限流，必须改为条件注册。
  if (process.env.WIKI_DISABLE_RATE_LIMIT !== '1' && process.env.WIKI_SMOKE !== '1') {
    await app.register(rateLimit, {
      max: 60,
      timeWindow: '1 minute',
    });
  }

  // 响应压缩（P2-6）：
  //   - 对 >1KB 的 JSON 响应自动启用 gzip/brotli
  //   - 为什么需要：/api/files/pages ~58KB、/api/graph ~36KB，Tailscale Funnel 公网访问带宽受限
  //   - 为什么阈值 1KB：小响应压缩收益小于 CPU 开销，1KB 以上压缩比通常 > 60%
  //   - 为什么优先 brotli：压缩率比 gzip 高 15-20%，主流浏览器均支持
  //   - 实现说明：原 @fastify/compress 的流式压缩在 Windows 环境下间歇返回损坏/空压缩体
  //     （见 src/compression.ts 注释），已替换为同步压缩钩子，100% 可靠。
  registerCompression(app, { threshold: 1024 });


  await app.register(multipart, {
    limits: { fileSize: 1024 * 1024 * 10 }, // 10MB 上限，防止超大文件耗尽内存
  });

  // 运行时数据根目录（与 vault 同级：data/），会话与记忆持久化到此
  const dataDir = getDataDir();
  // 四期发布工作台：空间元数据、快照与 Token 均落在 data/publish，页面正文仍只读 vault。
  const publishStore = new PublishStore(dataDir);
  await publishStore.ensure();
  const publishTokens = new ShareTokenService(publishStore);
  await publishTokens.init();
  registerPublishRoutes(app, {
    vault,
    store: publishStore,
    tokens: publishTokens,
    authEnabled: config.auth?.enabled ?? false,
    requireAuth: isolationGuards.requireAuth,
  });
  // 公开路由必须先于 SPA 通配注册，否则 /wiki/p/* 会被 SPA 静态兜底成 index.html。
  registerPublicRoutes(app, publishStore, publishTokens);
  // 线程隔离的本地会话 / 记忆存储引擎
  // persist 由 sessionPersistence.threadsPersist 控制（默认 false：服务端不落盘会话，前端以 history 兜底连续性）
  const threadsPersist = config.sessionPersistence?.threadsPersist ?? false;
  const threadStore = new ThreadMemoryStore(dataDir, threadsPersist);
  // T03611：投递原件留存目录 data/uploads/（与 conversations 同级，独立于 vault）
  const uploadStore = new UploadStore(path.join(dataDir, 'uploads'));
  registerCompileRoute(app, adapter, config.batch, config, uploadStore);
  registerUploadsRoute(app, uploadStore, isolationGuards);
  // 上下文记忆治理配置：默认开启，注入 LLM 前主动压缩/清理/重组/淘汰历史
  const governorConfig = config.contextGovernor ?? DEFAULT_GOVERNOR_CONFIG;
  registerQueryRoute(app, adapter, threadStore, governorConfig, isolationGuards, config.enableResumableStream ?? false);
  // v3 媒体生成：视频任务创建与轮询
  registerMediaRoute(app, adapter, config, isolationGuards);
  registerQueryArchiveRoute(app, vault, threadStore, isolationGuards);
  // 线程 / 会话 / 记忆 管理路由（创建/列表/删除线程、读/写/清记忆与会话）
  // T00265：重新启用 registerThreadsRoute——上下文占用徽章依赖 GET /threads/:id/context
  //   （拉取当前上下文 token 数与 maxTokens）与 POST /threads/:id/compact（手动压缩）
  registerThreadsRoute(app, threadStore, governorConfig, isolationGuards);
  // T04563：批量修复的项级重试/超时预算来自 healthCheck 配置（缺省值见 config.ts）
  registerHealthCheckRoute(app, adapter, isolationGuards, undefined, {
    maxRetries: config.healthCheck.fixRetry?.maxRetries,
    baseDelayMs: config.healthCheck.fixRetry?.baseDelayMs,
    maxDelayMs: config.healthCheck.fixRetry?.maxDelayMs,
    itemTimeoutMs: config.healthCheck.fixItemTimeoutMs,
  });
  // files/graph/stats 路由直接操作 Vault，不经过 adapter（纯确定性操作）
  // FR-18：末尾传 knowledge.staleDays 供 /files/pages 注入每页知识时效状态（Browse 角标）
  registerFilesRoutes(app, vault, isolationGuards, { filesReadAuthRequired: config.auth?.filesReadAuthRequired ?? false }, config.knowledge?.staleDays ?? 365);
  // 公开媒体文件服务：queries/ 下生成的图像/视频无需认证（浏览器 img/video 标签无法带 Authorization header）
  registerPublicMediaServeRoute(app, vault);
  registerGraphRoute(app, vault);
  registerStatsRoute(app, vault);
  registerSchemaRoutes(app, vault, isolationGuards);
  // T02622：受控重启。shutdown 在本函数后半段才定义，用可变引用接上；
  // 只有打包通道需要自己关停——dev 通道由 tsx watch 杀旧进程（自己退出会让 watch 不再重跑，实测）。
  let shutdownOnRestart: (() => void) | null = null;
  registerConfigRoute(app, adapter, {
    bootId: () => BOOT_ID,
    afterRestart: (mode) => {
      if (mode !== 'packaged') return;
      setTimeout(() => { shutdownOnRestart?.(); }, RESTART_EXIT_DELAY_MS);
    },
  }, isolationGuards);
  // §11.2 断点续传：查询中断任务列表（完整 resume 待详细设计）
  // T02772：stateDir 即 runStateDirs 首项（规范目录），清单整体传给路由，
  // 这样升级前写在遗留目录里的运行仍能在「中断任务/步骤追踪」里看到。
  const stateDir = runStateDirs[0];
  registerRunsRoute(app, stateDir, isolationGuards, runStateDirs);
  // 历史会话后端持久化（dataDir/conversations/）默认关闭（对应「会话不存服务端、仅本地维护」核心需求）。
  // 仅当 sessionPersistence.conversationsPersist === true 才注册 /api/conversations 路由，
  // 后端将历史会话落盘 data/conversations/；默认 false 即服务端不暴露任何会话 CRUD 端点（FR-RM-04/FR-RM-08）。
  const conversationsPersist = config.sessionPersistence?.conversationsPersist ?? false;
  if (conversationsPersist) {
    registerConversationsRoute(app, dataDir, isolationGuards);
  }

  // §5.2 联网搜索路由：供前端直接调用展示搜索结果
  // FR-20：传入 dataDir（SQLite 索引库 wiki-index.db 所在目录），启用混合检索/重建/状态端点
  // T01771 安全复核：传入 isolationGuards——chunks（引用溯源）要求登录防匿名泄露，
  // rebuild/reindex-page（写操作）要求管理员
  registerSearchRoute(app, vault, dataDir, isolationGuards);
  registerWebSearchRoute(app, config.webSearch);
  registerVaultRoute(app, vault, isolationGuards);

  registerAiRoute(app, adapter, isolationGuards);
  // T02772：传入合并后的 run-state 目录清单，清理才能既覆盖规范目录也覆盖遗留目录
  // T02809：再传入 `.harness` 根清单，编译缓存/运行日志两类目标同样覆盖历史散落的根
  registerCleanupRoute(app, vault, isolationGuards, runStateDirs, harnessDirs);
registerDataCleanRoute(app, vault, isolationGuards);
  // QQ 聊天记录导入子系统（SRS §6.1 路由族）

  registerQqIngestRoute(app, adapter, vault, config, isolationGuards);


  registerUrlIngestRoute(app, adapter, vault, config, isolationGuards);
  // A1 网页捕获（书签捕获）：接收 bookmarklet 抓回的 outerHTML → 提取正文 → 合并 Markdown，供前端走 /api/compile text 模式
  registerRawIngestRoute(app, config, isolationGuards);
  // FR-16-2 浏览器书签导入：解析书签 HTML → Markdown → raw/ → compile
  // 为什么传入 vaultPath：路由需要将 combinedMarkdown 写入 raw/ 目录
  registerBookmarkIngestRoute(app, config.vaultPath, isolationGuards);
  // FR-16-2 GitHub 仓库 Connector：抓取公开仓库文本文件 → Markdown → raw/ → compile
  registerGithubIngestRoute(app, config.vaultPath, isolationGuards);

  registerAboutRoute(app, config);

  registerToolsRoute(app, adapter, isolationGuards);
  // MCP Server 端点：对外暴露知识库能力给外部 AI Agent。
  // 为什么独立于 isolationGuards：外部 Agent 无 Web 会话，改用 mcp.userToken/adminToken 双轨鉴权。
  registerMcpRoute(app, vault, adapter, config);


  // 传入真实守卫（T02917）：此前不传时 registerSkillRoute 用默认 createIsolationGuards()，
  // 其 enabled 默认为 false ⇒ 该路由上任何 preHandler 都是空转。
  registerSkillRoute(app, isolationGuards);
  // FR-10-1 AI 自动打标签：compile 末尾追加 ai_tags 建议 + 手动触发 + 确认
  // 为什么需要 config 完整对象：POST /api/tags/suggest 调用 LLM 需读取 llm.baseUrl/model/apiKey
  // T04571：suggest 消耗共享 Key，传真实守卫（此前不传时默认守卫 enabled=false，preHandler 空转）
  registerTagsRoute(app, vault, config, isolationGuards);
  // FR-16-1 Discover Sources：基于双链拓扑推荐"邻近但未连接"的相关笔记 + 一键建立双链
  // 为什么不需要 config：纯拓扑计算（同目录/同标签/同作者），不调用 LLM
  registerDiscoverRoute(app, vault);
  // FR-17 知识缺口检测：纯拓扑计算（孤立节点/低密度社区/同标签未双链对），需要 config.graph.minPages
  // T04537：analyze 分支消耗共享 LLM Key，传真实守卫（此前不传时默认守卫 enabled=false，preHandler 空转）
  registerGapsRoute(app, vault, config, isolationGuards);
  // FR-14-2 Prompt IDE：列出/编辑/试运行 prompts/*.md
  // 为什么需要 adapter 与 config：试运行端点调用 adapter.compile，需要 config 提供 LLM 配置
  // T04571：test-run 覆写 prompts/*.md + 消耗共享 Key，传真实守卫并要求管理员
  registerPromptsRoute(app, adapter, isolationGuards, config);
  // FR-09-3 Podcast：生成对话式播客脚本 + 可选 TTS 合成 + 归档到 queries/
  // 为什么需要 adapter 与 config：adapter.podcast 调用 generatePodcast workflow，
  //   config 提供 podcast.ttsApiKey/ttsBaseUrl 决定是否启用 TTS 合成
  registerPodcastRoute(app, adapter, config);
  // Edge TTS 朗读：微软神经网络语音合成（免费、无 API Key），供前端朗读功能调用
  registerTtsRoute(app);



  // 必须在路由注册前调用，否则已注册的路由不会经过认证中间件
  if (config.auth) {
    await initAuthModule(config.auth, config.vaultPath, config.localOnly);
    registerAuthRoute(app);
    console.log(`[auth] 权限控制：${config.auth.enabled ? '启用' : '禁用'}`);
  } else {
    console.warn('[auth] 未配置 auth 字段，权限控制未启用');
  }


  registerTunnelRoute(app, tunnel, isolationGuards);
  // autoStart 开启时服务启动即建立隧道，失败不阻断主服务。
  // T02469（PRD §11 T1）：原「失败只写日志」= 前端完全静默。现把 source='boot' 传给
  // TunnelService，失败原因记入 lastStartError，由 /api/tunnel/status 透出给前端渲染内联告警条。
  if (config.tunnel.autoStart) {
    tunnel.start(config.tunnel, config.server.port, { source: 'boot' }).catch((err) => {
      app.log.error({ err }, 'Tunnel boot self-start failed');
    });
  }


  const healthPayload = () => ({
    ok: true,
    // T02622：重启确认口径。前端等 bootId 变化，而不是等端口重新可连——
    // 「连上了」可能只是旧实例还没退出，把它当成重启成功就是假成功。
    bootId: BOOT_ID,
    pid: process.pid,
    mode: IS_PACKAGED ? 'packaged' : 'dev',
    startedAt: STARTED_AT,
  });
  app.get('/health', async () => healthPayload());
  // 页面 base 是 /wiki/，前端轮询的是 /wiki/health；而 SPA 的 /wiki/* 通配会把
  // 未命中磁盘文件的路径回成 index.html，前端解析不到 bootId 就会永远判「没重启」。
  // 额外给一个同源别名（Tailscale 剥掉 /wiki 前缀后仍走上面的 /health）。
  app.get('/wiki/health', async () => healthPayload());

  // SPA 静态资源托管（提取为独立函数降低 main 认知复杂度）
  await setupSpaStatic(app);


  // shutdown 优雅停止：顺序见 utils/shutdown.ts —— 先停隧道，再收尾 SSE 与在途请求
  // （app.close），最后释放工具/Vault/日志等进程级资源；整体有超时兜底，不会吊住进程。
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    // SIGINT/SIGTERM 可能连续到达（Ctrl+C 两次 / 关窗+系统关机），重复拆线会打断正在 drain 的请求
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[关闭] 收到 ${signal}，正在停止接收新连接并收尾在途请求...`);
    await runShutdown({
      tunnelStop: () => tunnel.stop(),
      closeServer: () => app.close(),
      shutdownTools: () => shutdownToolRegistry(),
      // § P2-7：关闭 chokidar 监听器，清空 VaultService 缓存
      disposeVault: () => vault.dispose(),
      // 关闭日志文件流，确保缓冲写入落盘（GS-1：长连接资源清理）
      // O9：批量缓冲后必须先 flush 再 end，否则最后 250 ms 内的日志会丢
      flushLogs: () => flushLogs(),
    });
  };
  shutdownOnRestart = () => { void shutdown('restart'); };
  return { app, config, shutdown };
}

async function main(): Promise<void> {
  const { app, config, shutdown } = await buildApp();
  try {
    await app.listen({ host: config.server.host, port: config.server.port });
    const url = `http://${config.server.host}:${config.server.port}`;
    console.log(`Wiki API running at ${url}`);
    openBrowser(url);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
}

async function bootstrap(): Promise<void> {
  try {
    await main();
  } catch (err) {
    console.error('启动失败:', err);
    process.exit(1);
  }
}

if (process.env.WIKI_SMOKE !== '1') {
  // 用具名 async 函数 + void 调用，而非 async IIFE（S7785）。
  // 不能改成顶层 await：esbuild 固定 --format=cjs（见 scripts/build-exe.ps1 / deploy-linux/deploy.sh），
  // CJS 不支持顶层 await；错误处理已在 bootstrap 内部完成，不会产生未处理的 Promise 拒绝。
  void bootstrap();
}
