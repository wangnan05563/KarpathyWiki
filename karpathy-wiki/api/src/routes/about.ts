import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { execSync } from 'node:child_process';
import { getApiDir, getResourcePath, IS_SEA } from '../utils/runtime.js';
import type { AppConfig, UpdateConfig } from '../types.js';

// 关于页面路由：提供系统元信息与版本检查。
// 参考 17_xianyu 项目 about 模块设计，适配本项目 Fastify + 外网发布通道由配置驱动的场景。
//   GET /api/about                 返回版本号、构建日期、Git SHA、Node 版本、平台
//   GET /api/about/check-update    检查更新（两条远端通道都未配置时固定返回 has_update=false）
//   GET /api/about/download-update 代理下载更新包（SSRF 白名单 + sha256 回传 + 流式进度）
//
// 设计取舍（T00883 原始口径，T04534 增补 GitHub 通道与版本源修正）：
//   - 版本号权威源是 workspace 根 package.json，不是 api/package.json（T04534 根因）：
//     bump-version.ps1 只写根清单、scripts/config.json 的 publish.version_source 指根清单、
//     build-exe.ps1 与 installer.iss 也读根清单；api/package.json 是子包清单，version 恒为
//     初始值 0.1.0 且从不被 bump，读它会让 /api/about 与 check-update 的 current 永远停在 0.1.0。
//   - 远端通道二选一：manifestUrl 非空 → 管理员自建 manifest JSON（T00883 原语义，优先级更高）；
//     否则 githubRepo 非空 → GitHub Releases latest（T04534 新增，默认通道）；两者都空或
//     enabled=false → 维持"固定 has_update=false"的本地行为，不发起任何外网请求。
//   - SSRF 白名单（结构防护，非 IP 黑名单）：下载代理端点不接受客户端指定 URL，只转发
//     当前生效通道声明的 downloadUrl。manifest 通道的信任根是管理员配置的 manifestUrl；
//     GitHub 通道的信任根是固定主机 api.github.com + owner/repo 形态白名单（见 GITHUB_REPO_RE），
//     资产地址只能来自该仓库的 releases/latest 响应，客户端同样无法注入任意目标。
//     为何不在信任根上做 IP/私网拦截：本项目常自托管于本机/LAN（manifest
//     与更新包与 wiki 同机托管），拦截 127.0.0.1/私网会误伤合法场景；若信任该更新源，
//     其声明的下载端点与其身具同等信任级（完整性由 sha256 校验兜底）。
//     唯一白名单约束是协议：manifestUrl 与 downloadUrl 都必须是 http/https（杜绝 file: 等）。
//   - sha256：manifest 声明 sha256，下载端点通过 X-Update-Sha256 头回传给前端，
//     由前端在收齐字节后用 WebCrypto 校验再触发安装（流式代理阶段无法回滚已发字节）。
//     GitHub 通道取 release asset 的 digest（API 侧给出的 sha256:<hex>，与资产字节同源、
//     无需改发布链）；旧资产无该字段时为空串，前端按既有语义跳过校验。
//   - 构建日期取权威 package.json 的修改时间（bump 即改它，与发版产物同步）
//   - Git SHA 通过 git rev-parse 获取，无 git 环境时返回 unknown
//   - check-update 后端 5 分钟缓存，避免前端高频调用造成不必要计算与重复外网请求

// 定位版本号权威源：从 api 目录向上找与 pnpm-workspace.yaml 同级的 package.json。
// 为什么用 pnpm-workspace.yaml 作标志：它只存在于 workspace 根，是根清单的唯一结构标志，
//   比硬编码包名或"固定上跳一级"更稳健（源文件所在层级变化时不会指错）。
// SEA 模式不做向上查找：exe 目录就是资源根，越界查找会命中安装目录之外的无关清单。
// 找不到时回退 getResourcePath('package.json')，保持非 workspace 部署可用。
function resolveVersionPackagePath(): string {
  if (!IS_SEA) {
    let dir = getApiDir();
    for (let i = 0; i < 4; i++) {
      const candidate = path.join(dir, 'package.json');
      if (fsSync.existsSync(candidate) && fsSync.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) {
        return candidate;
      }
      const parent = path.resolve(dir, '..');
      if (parent === dir) break;
      dir = parent;
    }
  }
  return getResourcePath('package.json');
}

// 路径解析统一走 runtime.ts，兼容开发模式与 SEA 打包模式
const PACKAGE_JSON_PATH = resolveVersionPackagePath();

// 5 分钟缓存：与闲鱼项目一致，避免前端轮询造成不必要计算；也避免每次重复请求远端 manifest
const CHECK_UPDATE_CACHE_TTL_MS = 5 * 60 * 1000;

// 远端 manifest 拉取的 User-Agent：标识更新代理身份
const UPDATE_UA = 'KarpathyWikiUpdate/1.0';

// 版本 manifest 结构：两条远端通道归一化后的同一形状（字符串字段，缺失按空串安全兜底）。
// manifest 通道直接来自 update.manifestUrl 指向的 JSON；GitHub 通道由 releases/latest 映射而来。
// 为什么字段名非缩写：admin 手写配置，用全拼降低拼错概率。
interface UpdateManifest {
  // 远端最新版本号（如 "1.2.3"），与当前版本比较判定是否有更新
  version: string;
  // 更新包下载地址（仅允许 http/https），是下载代理端点的唯一可转发目标
  downloadUrl: string;
  // 更新包的 sha256 十六进制摘要（可选）：前端收齐后校验，防下载损坏/篡改
  sha256: string;
  // 发布/更新日期（可选），透传给前端展示
  publishedAt: string;
}

let checkUpdateCache: { data: CheckUpdateData; ts: number } | null = null;

// check-update 响应结构。
// source 区分数据来源：'local'（两条通道都未配置，固定判定）/'remote'（manifest 通道判定）
//   /'github'（GitHub Releases 通道判定）/'local-fallback'（远端检查失败回退，不草率判定有新版本）。
interface CheckUpdateData {
  current: string;
  latest: string;
  has_update: boolean;
  release_url: string;
  download_url: string;
  sha256: string;
  published_at: string;
  checked_at: string;
  source: 'local' | 'remote' | 'github' | 'local-fallback';
  // T04568：本地分支的原因，供前端给出准确提示（旧版配置升级后 enabled=false 不会
  // 自动继承新默认值）。source 枚举保持不变，避免既有消费方破坏。
  //   disabled     = 配置显式关闭（升级安装的旧 config.json 常见）
  //   unconfigured = 已启用但 manifestUrl/githubRepo 都没填
  //   remote-error = 远端检查失败回退（网络/仓库不可达）
  reason?: 'disabled' | 'unconfigured' | 'remote-error';
  // T05702：失败细分。旧实现 catch {} 把「配置错误 / HTTP 404 / 非法 JSON / 网络中断」
  // 一律压成 remote-error，前端只能笼统提示"远端更新源不可达"；而仓库当时无 published
  // Release 时 /releases/latest 返回的是 404，属于"远端暂无版本"而非网络不可达。
  // reason 保持旧枚举不变（既有消费方不受影响），细分信息走这两个新字段。
  error_kind?: UpdateErrorKind;
  error_detail?: string;
}

// 远端失败的五类：配置（地址/仓库形态非法）、网络（DNS/连接/超时）、
// HTTP（远端明确返回非 2xx）、限流（GitHub 403/429 配额耗尽）、响应（拿到响应但解析/结构不对）。
// T06055：GitHub 未认证配额只有 60 次/小时/出口 IP，403/429 属于「限流」而非普通 HTTP 故障，
// 单独成类，前端才能提示「稍后重试或配置 Token」而不是笼统的「更新源返回异常」。
type UpdateErrorKind = 'config' | 'network' | 'http' | 'rate_limit' | 'response';

class UpdateSourceError extends Error {
  constructor(
    readonly kind: UpdateErrorKind,
    message: string,
    readonly detail = message,
  ) {
    super(message);
    this.name = 'UpdateSourceError';
  }
}

function classifyUpdateError(err: unknown): { kind: UpdateErrorKind; detail: string } {
  if (err instanceof UpdateSourceError) return { kind: err.kind, detail: err.detail };
  // 未预期异常按网络层兜底，避免把解析/逻辑错误误报成"不可达"之外的空白状态
  return { kind: 'network', detail: err instanceof Error ? err.message : String(err) };
}

// 读取权威 package.json（workspace 根，见 resolveVersionPackagePath）中的版本号。
// 失败时回退 '0.0.0' 保证 UI 不崩。
async function readVersion(): Promise<string> {
  try {
    const raw = await fs.readFile(PACKAGE_JSON_PATH, 'utf8');
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// 读取 package.json 的 mtime 作为构建日期（ISO 8601 YYYY-MM-DD)。
// 为什么用 mtime 而非内置 build_info：本项目无构建脚本生成 _build_info，mtime 已足够。
async function readBuildDate(): Promise<string> {
  try {
    const stat = await fs.stat(PACKAGE_JSON_PATH);
    return stat.mtime.toISOString().slice(0, 10);
  } catch {
    return '';
  }
}

// 读取 Git SHA（7 位短哈希）。无 git 环境或非 git 仓库时返回 unknown。
function readGitSha(): string {
  try {
    const sha = execSync('git rev-parse --short HEAD', {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return sha || 'unknown';
  } catch {
    return 'unknown';
  }
}

// 进程级元信息缓存。
// 为什么可以永久缓存：版本号/构建日期/Git SHA 只在构建或发版时变化，而变化必然伴随进程重启。
// 为什么必须缓存：readGitSha 走同步 execSync，单次约 300ms 的事件循环阻塞——
//   压测中 /api/about 平均 293ms、P99 722ms 全由它造成，而该接口被前端轮询高频调用。
interface AboutMeta {
  version: string;
  buildDate: string;
  gitSha: string;
}

let aboutMetaPromise: Promise<AboutMeta> | null = null;

// 首次调用计算并复用同一 Promise：并发首请求共享一次 git 调用，不会出现惊群。
function getAboutMeta(): Promise<AboutMeta> {
  if (!aboutMetaPromise) {
    aboutMetaPromise = (async () => {
      const [version, buildDate] = await Promise.all([readVersion(), readBuildDate()]);
      return { version, buildDate, gitSha: readGitSha() };
    })();
  }
  return aboutMetaPromise;
}

// GitHub Releases API 主机固定：仓库名只拼进路径，不接受客户端传入的任意 URL（结构白名单）。
const GITHUB_API_BASE = 'https://api.github.com';

// owner/repo 形态白名单：杜绝 '../'、协议头、查询串等把请求指向 GitHub API 的其它端点。
// 为什么允许 '.'：GitHub 仓库名可含点（如 owner/repo.js），与路径穿越的 '..' 由整段形态区分。
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

// 判定当前生效的远端通道：null 表示不发外网请求（维持本地固定判定）。
// 优先级：manifestUrl（管理员显式配置的信任根）> githubRepo（默认发布通道）。
// check-update 与 download-update 共用同一判定，避免两个端点的启用口径漂移。
function updateChannel(cfg: UpdateConfig | undefined): 'manifest' | 'github' | null {
  if (!cfg?.enabled) return null;
  if (cfg.manifestUrl?.trim()) return 'manifest';
  if (cfg.githubRepo?.trim()) return 'github';
  return null;
}

// 字段缺失/类型不符一律安全兜底为空串，两条通道共用。
function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

// 拉取远端版本 manifest：按生效通道分派。调用方须先用 updateChannel 判非 null。
async function fetchManifest(cfg: UpdateConfig): Promise<UpdateManifest> {
  return updateChannel(cfg) === 'manifest' ? fetchRemoteManifest(cfg) : fetchGithubRelease(cfg);
}

// 通道一：管理员自建 manifest（update.manifestUrl，T00883 原语义逐字保留）。
// 协议白名单：只允许 http/https，杜绝 file:/data: 等非网络协议（fetch 实际也不支持，显式拦住更清晰）。
// trust-root 语义：manifestUrl 是管理员配置的信任根，不额外做 IP/私网拦截（见文件头设计取舍）。
// 为什么 schedule 超时：网络挂起时若没有超时，check-update 会长时间阻塞前端轮询。
async function fetchRemoteManifest(cfg: UpdateConfig): Promise<UpdateManifest> {
  // T05702：协议白名单失败属"配置错误"。assertHttpUrl 同时被 download-update 复用，
  // 故分类只在调用处包一层，不改变工具函数本身的 Error 语义。
  try {
    assertHttpUrl(cfg.manifestUrl);
  } catch (err) {
    throw new UpdateSourceError('config', err instanceof Error ? err.message : String(err));
  }
  const controller = new AbortController();
  const timeoutMs = cfg.timeoutMs ?? 8000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetch(cfg.manifestUrl, {
        signal: controller.signal,
        headers: { 'User-Agent': UPDATE_UA },
      });
    } catch (err) {
      // fetch 抛错/abort 超时都归网络层；与"响应 200 但 JSON 解析失败"严格区分
      throw new UpdateSourceError('network', err instanceof Error ? err.message : String(err));
    }
    if (!res.ok) {
      throw new UpdateSourceError('http', `manifest HTTP ${res.status}`, `HTTP ${res.status}`);
    }
    let data: Record<string, unknown>;
    try {
      data = (await res.json()) as Record<string, unknown>;
    } catch {
      throw new UpdateSourceError('response', 'manifest 响应不是合法 JSON');
    }
    if (!data || typeof data !== 'object') {
      throw new UpdateSourceError('response', 'manifest 响应不是对象');
    }
    return {
      version: str(data.version),
      downloadUrl: str(data.downloadUrl),
      sha256: str(data.sha256),
      publishedAt: str(data.publishedAt),
    };
  } finally {
    clearTimeout(timer);
  }
}

// T06055：解析 GitHub API Token。配置只存环境变量名（githubTokenRef），
// 不把明文写进 config.json；未配置 ref 时兼容 GH_TOKEN / GITHUB_TOKEN 两种常见变量，
// 都没有则保持匿名请求（仍可用，只是 60 次/小时配额，易被共享出口 IP 触发 403）。
function resolveGithubToken(cfg: UpdateConfig): string {
  const ref = (cfg.githubTokenRef ?? '').trim();
  const explicit = ref ? (process.env[ref] ?? '').trim() : '';
  if (explicit) return explicit;
  // 配置的变量名未注入时，仍兼容两种 GitHub 常见变量名，避免升级用户因变量名差异退化为匿名请求。
  return (process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '').trim();
}

// 通道二：GitHub Releases latest（T04534 新增，默认通道）。
// 为什么取 releases/latest 而不是 tags：latest 已由 GitHub 排除 draft/prerelease，
//   且带 assets（安装包下载地址）与 published_at，一次请求即可归一化成 UpdateManifest。
// 版本号取 tag_name 原样（本仓 tag 无 v 前缀，资产名里的 v 只是命名前缀，不属版本号）；
//   比较时由 compareVersions 统一剥 ^[vV]，故带不带前缀都能正确判定新旧。
// sha256：GitHub 为 release asset 提供 digest（sha256:<hex>），与下载字节同源、
//   又独立于资产下载主机，可在不改发布链的前提下作为完整性锚点。旧资产无该字段时留空，
//   前端按既有"声明了才校验"语义跳过（见文件头）。
/** 限流提示文案：剩余额度为 0 时附带重置时间，便于用户安排重试。 */
function describeRateLimit(res: Response): string {
  const remaining = res.headers?.get?.('x-ratelimit-remaining');
  if (remaining !== '0') return `HTTP ${res.status}`;
  const reset = res.headers?.get?.('x-ratelimit-reset');
  const resetText = reset && /^\d+$/.test(reset) ? new Date(Number(reset) * 1000).toISOString() : '';
  return `HTTP ${res.status}${resetText ? `（GitHub API 限额已用尽，重置于 ${resetText}）` : '（GitHub API 限额已用尽）'}`;
}

/** 取第一个带下载地址的资产；摘要必须与该资产同源，否则安装包与校验值错配。
 *  本项目 release 只挂一个安装包，因此取首个可用资产即可。 */
function pickReleaseAsset(assets: unknown): { downloadUrl: string; sha256: string } {
  const list = Array.isArray(assets) ? assets : [];
  for (const asset of list) {
    const rec = asset as Record<string, unknown> | null;
    const url = str(rec?.browser_download_url);
    if (url) return { downloadUrl: url, sha256: parseAssetDigest(rec?.digest) };
  }
  return { downloadUrl: '', sha256: '' };
}

/** 发请求：带 Token 时走认证请求（5000 次/小时），避免与同出口 IP 的匿名请求共享 60 次/小时配额；
 *  Token 只放 Authorization 头，不进 URL/日志。 */
async function requestGithubRelease(repo: string, cfg: UpdateConfig, signal: AbortSignal): Promise<Response> {
  const token = resolveGithubToken(cfg);
  const headers: Record<string, string> = {
    'User-Agent': UPDATE_UA,
    Accept: 'application/vnd.github+json',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    return await fetch(`${GITHUB_API_BASE}/repos/${repo}/releases/latest`, { signal, headers });
  } catch (err) {
    throw new UpdateSourceError('network', err instanceof Error ? err.message : String(err));
  }
}

/** 读取并校验响应体形态：失败统一归为 response 类错误，供前端如实提示。 */
async function readReleaseJson(res: Response): Promise<Record<string, unknown>> {
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new UpdateSourceError('response', 'GitHub 响应不是合法 JSON');
  }
  if (!data || typeof data !== 'object') {
    throw new UpdateSourceError('response', 'GitHub 响应不是对象');
  }
  return data as Record<string, unknown>;
}

async function fetchGithubRelease(cfg: UpdateConfig): Promise<UpdateManifest> {
  const repo = (cfg.githubRepo ?? '').trim();
  // T05702：仓库形态非法属配置错误，不是网络不可达
  if (!GITHUB_REPO_RE.test(repo)) throw new UpdateSourceError('config', 'invalid githubRepo');
  const controller = new AbortController();
  const timeoutMs = cfg.timeoutMs ?? 8000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await requestGithubRelease(repo, cfg, controller.signal);
    // 404 = 仓库尚无 published Release（本单用户实际遇到的场景），
    // 403/429 = 限流（未认证 60 次/小时耗尽，或 Token 失效/权限不足），
    // 5xx = 上游故障；都不是"网络不可达"，带状态码交给前端如实提示。
    if (res.status === 403 || res.status === 429) {
      throw new UpdateSourceError('rate_limit', `github releases HTTP ${res.status}`, describeRateLimit(res));
    }
    if (!res.ok) {
      throw new UpdateSourceError('http', `github releases HTTP ${res.status}`, `HTTP ${res.status}`);
    }
    const data = await readReleaseJson(res);
    const { downloadUrl, sha256 } = pickReleaseAsset(data.assets);
    return {
      version: str(data.tag_name),
      downloadUrl: downloadUrl || str(data.html_url),
      sha256,
      publishedAt: str(data.published_at),
    };
  } finally {
    clearTimeout(timer);
  }
}

// GitHub release asset 的 digest 形如 "sha256:<64 hex>"。只接受 sha256（前端 WebCrypto
// 只实现这一种）；其它算法或格式异常一律按空串处理，维持"声明了才校验"的旧语义，
// 避免用错算法把正常包误判为被篡改。
function parseAssetDigest(v: unknown): string {
  const m = /^sha256:([0-9a-f]{64})$/i.exec(str(v));
  return m ? m[1].toLowerCase() : '';
}

// 语义化版本号比较：a > b 返回 1，a < b 返回 -1，相等返回 0。
// 为什么自实现而非引入 semver 依赖：本项目遵守"不引入冲突第三方依赖"，且只需要三段数值比较，
//   已满足"是否有新版本"的判定需求。剥离前导 v/V，段缺失视为 0。
function compareVersions(a: string, b: string): number {
  const pa = (a || '').replace(/^[vV]/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = (b || '').replace(/^[vV]/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

// 协议白名单校验：仅允许 http/https URL。非法时上抛，由调用方分类处理。
// 为什么不用 IP 黑名单：信任根模型下，"只能转发 manifest 声明地址"已是结构白名单，
//   对自托管的本机/LAN 更新源做 IP 拦截反而误伤（见文件头设计取舍）。
function assertHttpUrl(raw: string): void {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('invalid URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('only http/https allowed');
  }
}

// 从 downloadUrl 的 pathname 提取纯 ASCII 文件名（用于 Content-Disposition）。
// 为什么必须只保留 [A-Za-z0-9._-]：文件名会拼进响应头，含引号/分号/换行的原始 basename
//   可伪造或注入 HTTP 头；此处显式白名单化，超长时截断。
function deriveFileName(downloadUrl: string): string {
  try {
    const base = new URL(downloadUrl).pathname.split('/').pop() || '';
    const safe = base.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
    return safe || 'karpathy-wiki-update.bin';
  } catch {
    return 'karpathy-wiki-update.bin';
  }
}

// 构造本地兜底的 check-update 响应（未启用更新 / 远端检查失败时共用）。
function localData(
  current: string,
  source: 'local' | 'local-fallback',
  reason?: CheckUpdateData['reason'],
): CheckUpdateData {
  return {
    current,
    latest: current,
    has_update: false,
    release_url: '',
    download_url: '',
    sha256: '',
    published_at: '',
    checked_at: new Date().toISOString(),
    source,
    ...(reason ? { reason } : {}),
  };
}

/** 远端可用时的检查结果：最新版高于当前版本才判 has_update=true。 */
function buildUpdateData(current: string, manifest: UpdateManifest, channel: 'manifest' | 'github'): CheckUpdateData {
  const latest = manifest.version || current;
  const hasUpdate = compareVersions(latest, current) > 0;
  return {
    current,
    latest,
    has_update: hasUpdate,
    release_url: hasUpdate ? manifest.downloadUrl : '',
    download_url: hasUpdate ? manifest.downloadUrl : '',
    sha256: hasUpdate ? manifest.sha256 : '',
    published_at: manifest.publishedAt || '',
    checked_at: new Date().toISOString(),
    source: channel === 'github' ? 'github' : 'remote',
  };
}

/** 远端检查失败：T05702 不再吞掉异常，把细分原因透传给前端做准确提示。 */
function buildUpdateError(current: string, err: unknown): CheckUpdateData {
  const data = localData(current, 'local-fallback', 'remote-error');
  const failure = classifyUpdateError(err);
  data.error_kind = failure.kind;
  data.error_detail = failure.detail;
  return data;
}

/** 通道未启用/未配置：T04568 区分「显式关闭」与「启用但没填通道」，前端据此给出可操作提示。
 *  不静默改写用户配置——升级安装的 config.json 里 enabled=false 是显式状态，
 *  自动翻成 true 会背着管理员发外网请求。 */
function buildUpdateLocal(current: string, updateCfg: UpdateConfig | undefined): CheckUpdateData {
  const reason = updateCfg?.enabled === false ? 'disabled' : 'unconfigured';
  return localData(current, 'local', reason);
}

/** T05702：失败结果不进缓存（否则用户点「重试」在 TTL 内拿到的仍是旧失败）；
 *  成功结果按 TTL 缓存，避免前端轮询重复打外网。 */
function rememberUpdateResult(data: CheckUpdateData, now: number): void {
  checkUpdateCache = data.source === 'local-fallback' ? null : { data, ts: now };
}

export function registerAboutRoute(app: FastifyInstance, config: AppConfig): void {
  // GET /api/about：返回系统元信息。所有字段失败时回退安全值，UI 不白屏。
  app.get('/api/about', async (_req: FastifyRequest, reply: FastifyReply) => {
    const meta = await getAboutMeta();

    reply.send({
      product: 'Karpathy Wiki',
      version: meta.version,
      build_date: meta.buildDate,
      git_sha: meta.gitSha,
      node: process.versions.node,
      platform: process.platform,
    });
  });

  // GET /api/about/check-update：检查更新。缓存 5 分钟减少重复读取与外网请求。
  // 两条远端通道都未配置（enabled=false 或 manifestUrl/githubRepo 均空）→ 固定 has_update=false；
  // 否则按生效通道拉取远端版本对比，最新版高于当前版本才判 has_update=true；
  //   远端检查失败回退 has_update=false（不草率提示更新）。
  app.get('/api/about/check-update', async (_req: FastifyRequest, reply: FastifyReply) => {
    const now = Date.now();
    if (checkUpdateCache && (now - checkUpdateCache.ts) < CHECK_UPDATE_CACHE_TTL_MS) {
      return reply.send(checkUpdateCache.data);
    }

    // 复用 /api/about 的进程级缓存，check-update 不必再单独读盘取版本
    const current = (await getAboutMeta()).version;
    const updateCfg = config.update;
    const channel = updateChannel(updateCfg);

    let data: CheckUpdateData;
    if (channel && updateCfg) {
      try {
        const manifest = await fetchManifest(updateCfg);
        data = buildUpdateData(current, manifest, channel);
      } catch (err) {
        data = buildUpdateError(current, err);
      }
    } else {
      data = buildUpdateLocal(current, updateCfg);
    }

    rememberUpdateResult(data, now);
    return reply.send(data);
  });

  // GET /api/about/download-update：代理下载更新包。
  // SSRF 白名单：客户端无权指定下载目标，端点只转发生效通道声明的 downloadUrl。
  // 返回原始字节流（附 Content-Length 供前端算进度），sha256 经 X-Update-Sha256 头回传，
  //   由前端收齐后校验（流式阶段无法回滚已发字节）。
  app.get('/api/about/download-update', async (_req: FastifyRequest, reply: FastifyReply) => {
    const updateCfg = config.update;
    const channel = updateChannel(updateCfg);
    if (!channel || !updateCfg) {
      return reply.code(409).send({ error: 'update-disabled' });
    }

    let manifest: UpdateManifest;
    try {
      manifest = await fetchManifest(updateCfg);
    } catch (err) {
      return reply.code(502).send({ error: 'manifest-unreachable', message: err instanceof Error ? err.message : String(err) });
    }
    if (!manifest.downloadUrl) {
      return reply.code(409).send({ error: 'no-download-url' });
    }

    // 协议白名单：downloadUrl 与 manifestUrl 一样须为 http/https（结构白名单的第二道闸）
    try {
      assertHttpUrl(manifest.downloadUrl);
    } catch (err) {
      return reply.code(400).send({ error: 'ssrf-blocked', message: err instanceof Error ? err.message : String(err) });
    }

    // 只对"拿到上游响应头"这一阶段限时；此后需流式传输大文件，不能继续用同一超时 abort
    const controller = new AbortController();
    const timeoutMs = updateCfg.timeoutMs ?? 8000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let upstream: Response;
    try {
      upstream = await fetch(manifest.downloadUrl, {
        signal: controller.signal,
        headers: { 'User-Agent': UPDATE_UA },
      });
    } catch (err) {
      clearTimeout(timer);
      return reply.code(502).send({ error: 'download-failed', message: err instanceof Error ? err.message : String(err) });
    }
    clearTimeout(timer);

    if (!upstream.ok || !upstream.body) {
      return reply.code(502).send({ error: 'download-failed', message: `upstream HTTP ${upstream.status}` });
    }

    reply
      .code(200)
      .header('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream')
      .header('Content-Disposition', `attachment; filename="${deriveFileName(manifest.downloadUrl)}"`)
      .header('X-Update-Sha256', manifest.sha256 || '');
    // 透传 Content-Length 让前端能计算精确进度；上游未提供（chunked）时省略，前端按未知总量处理
    const contentLength = upstream.headers.get('content-length');
    if (contentLength) reply.header('Content-Length', contentLength);

    // 用 node:stream 的 Readable 包装 Web ReadableStream，交给 Fastify 逐块转发给客户端
    // 为什么 cast：undici 的 Response.body 泛型参数是 Uint8Array<ArrayBuffer>，与 node:stream/web
    //   的 ReadableStream 在 pipeThrough 上存在 readonly 数组类型协变不兼容，运行时行为一致。
    return reply.send(Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream));
  });
}

// 工具函数：导出供测试或外部模块复用（按需调用，避免每次启动都执行 git 命令）
export function _readPackageJsonSync(): { version: string; exists: boolean } {
  try {
    if (!fsSync.existsSync(PACKAGE_JSON_PATH)) {
      return { version: '0.0.0', exists: false };
    }
    const raw = fsSync.readFileSync(PACKAGE_JSON_PATH, 'utf8');
    const parsed = JSON.parse(raw) as { version?: string };
    return { version: parsed.version ?? '0.0.0', exists: true };
  } catch {
    return { version: '0.0.0', exists: false };
  }
}