// FR-16-2 GitHub 仓库 Connector：把公开 GitHub 仓库抓取为 Markdown 入库。
//
// 设计取舍（为什么不用 git clone）：
// 1. 零原生依赖原则（同 ocr-convert/audio-convert）：git clone 依赖本机 git 二进制与凭据环境，
//    GitHub 官方 zipball（codeload.github.com）纯 HTTP 即可下载，adm-zip 已是项目依赖
// 2. 仅公开仓库：GitHub API 匿名限速 60 次/小时，单机知识库够用；私有仓库需 token，不在本期范围
// 3. 安全边界：
//    - 域名白名单仅 github.com（防 SSRF）
//    - zip 只在内存中读 entries 不落盘，entry 名防御性过滤 .. 防路径穿越
//    - 压缩包大小 / 展开文本总量 / 文件数三重上限，防 zip bomb
import { fetch as undiciFetch } from 'undici';
import AdmZip from 'adm-zip';

export interface GithubRepoRef {
  owner: string;
  repo: string;
  ref?: string;
}

export interface GithubIngestResult {
  repoFullName: string;
  ref: string;
  fileCount: number;
  skippedCount: number;
  combinedMarkdown: string;
}

// 压缩包下载上限（50MB）：公开仓库源码 zip 通常 <20MB，留余量
const MAX_ZIP_BYTES = 50 * 1024 * 1024;
// 展开后纳入合并的文本总量上限（20MB）：防 zip bomb 与超大单体文件
const MAX_TEXT_BYTES = 20 * 1024 * 1024;
// 纳入合并的文件数上限：超出部分跳过（skip 计数），保证单次 compile 输入可控
const MAX_FILES = 200;
// 网络超时：zipball 下载慢于普通 API，给 60s
const TIMEOUT_MS = 60_000;
// 可入库的文本类扩展名（知识类优先；PDF/Office 需走 file 模式转换，不在本连接器范围）
const ALLOWED_EXT = new Set(['md', 'markdown', 'txt', 'json', 'yaml', 'yml']);
// 无知识价值的目录前缀（依赖/构建产物/二进制资源），命中即跳过整棵子树
const SKIP_DIR_PREFIXES = ['node_modules/', 'dist/', 'build/', '.github/', 'assets/', 'images/', 'img/', 'public/', 'test/', 'tests/', '__tests__/'];
// 无知识价值的锁文件（体积大且不参与页面编译）
const SKIP_FILE_NAMES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', '.gitignore']);

// GitHub 仓库 URL 解析：支持 https://github.com/owner/repo[.git][/tree/ref] 与带 www 前缀。
// 为什么不直接用 new URL：构造函数不拦截任意域名，显式白名单才能防 SSRF。
// ref 段允许斜杠（分支名可含 /，如 feature/x），仅禁止 # ? 空白。
const REPO_URL_PATTERN = /^https?:\/\/(?:www\.)?github\.com\/([^/\s#?]+)\/([^/\s#?]+?)(?:\.git)?(?:\/tree\/([^#?\s]+))?\/?$/i;

export function parseGithubRepoUrl(input: string): GithubRepoRef | null {
  const match = REPO_URL_PATTERN.exec(input.trim());
  if (!match) return null;
  const ref = match[3];
  return { owner: match[1], repo: match[2], ref: ref ? decodeURIComponent(ref) : undefined };
}

// 解析默认分支：公开仓库元数据接口。404 时给出「不存在或私有」的可读错误。
async function resolveDefaultBranch(owner: string, repo: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await undiciFetch(`https://api.github.com/repos/${owner}/${repo}`, {
      signal: controller.signal,
      headers: { 'User-Agent': 'karpathy-wiki', Accept: 'application/vnd.github+json' },
    });
    if (res.status === 404) {
      throw new Error('仓库不存在或为私有仓库（当前仅支持公开仓库）');
    }
    if (!res.ok) {
      throw new Error(`GitHub API 返回 ${res.status}${res.status === 403 ? '（可能触发匿名限速，请稍后再试）' : ''}`);
    }
    const meta = (await res.json()) as { default_branch?: string };
    if (!meta.default_branch) throw new Error('无法获取仓库默认分支');
    return meta.default_branch;
  } finally {
    clearTimeout(timer);
  }
}

// 下载 zipball：流式读并累计字节数，超过上限即中止（不在内存中无限膨胀）
async function downloadRepoZip(owner: string, repo: string, ref: string): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await undiciFetch(`https://codeload.github.com/${owner}/${repo}/zip/${encodeURIComponent(ref)}`, {
      signal: controller.signal,
      headers: { 'User-Agent': 'karpathy-wiki' },
    });
    if (res.status === 404) {
      throw new Error(`分支 ${ref} 不存在`);
    }
    if (!res.ok) {
      throw new Error(`下载仓库压缩包失败：HTTP ${res.status}`);
    }
    if (!res.body) throw new Error('下载仓库压缩包失败：响应无内容');
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of res.body) {
      const buf = Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_ZIP_BYTES) {
        controller.abort();
        throw new Error(`仓库压缩包超过 ${MAX_ZIP_BYTES / 1024 / 1024}MB 上限，无法抓取`);
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(timer);
  }
}

// 把 zip entries 合并为单份 Markdown：每文件一个二级标题 + 内容。
// 为什么合并而不是逐文件 compile：与书签导入同构（parse → 单份 Markdown → text 模式 compile），
// 让 LLM 在 compile 阶段按 SCHEMA 自行拆页，而不是预先决定文件切分策略。
export function zipToMarkdown(zip: AdmZip, owner: string, repo: string, ref: string): { combinedMarkdown: string; fileCount: number; skippedCount: number } {
  let fileCount = 0;
  let skippedCount = 0;
  let totalBytes = 0;
  const sections: string[] = [];
  const entries = zip.getEntries().sort((a, b) => a.entryName.localeCompare(b.entryName));

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    // 路径穿越防御：zip 内条目不允许含 ..（不落盘也拒绝，防下游消费方误用）
    if (entry.entryName.includes('..')) {
      skippedCount += 1;
      continue;
    }
    const name = entry.entryName;
    if (SKIP_DIR_PREFIXES.some((p) => name.startsWith(p))) {
      skippedCount += 1;
      continue;
    }
    const base = name.split('/').pop() ?? name;
    if (SKIP_FILE_NAMES.has(base.toLowerCase())) {
      skippedCount += 1;
      continue;
    }
    const ext = base.includes('.') ? base.split('.').pop()!.toLowerCase() : '';
    if (!ALLOWED_EXT.has(ext)) {
      skippedCount += 1;
      continue;
    }
    if (fileCount >= MAX_FILES) {
      skippedCount += 1;
      continue;
    }
    let text: string;
    try {
      text = entry.getData().toString('utf8');
    } catch {
      skippedCount += 1;
      continue;
    }
    // 二进制/乱码兜底：含大量替换符的视为非文本跳过
    if (text.includes('\u0000')) {
      skippedCount += 1;
      continue;
    }
    if (totalBytes + Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
      skippedCount += 1;
      continue;
    }
    totalBytes += Buffer.byteLength(text, 'utf8');
    fileCount += 1;
    sections.push(`## ${name}\n\n${text.trim()}`);
  }

  const header = `# GitHub 仓库：${owner}/${repo}（${ref}）\n\n> 外部来源，抓取后经 compile 编译入库。原始仓库：https://github.com/${owner}/${repo}\n`;
  return { combinedMarkdown: header + '\n' + sections.join('\n\n---\n\n'), fileCount, skippedCount };
}

// 入口：解析后的仓库引用 → 默认分支 → zipball → Markdown。
export async function fetchGithubRepo(input: GithubRepoRef): Promise<GithubIngestResult> {
  const ref = input.ref ?? (await resolveDefaultBranch(input.owner, input.repo));
  const buf = await downloadRepoZip(input.owner, input.repo, ref);
  let zip: AdmZip;
  try {
    zip = new AdmZip(buf);
  } catch {
    throw new Error('仓库压缩包解析失败，可能不是有效的 GitHub 仓库');
  }
  const result = zipToMarkdown(zip, input.owner, input.repo, ref);
  if (result.fileCount === 0) {
    throw new Error('仓库中没有可入库的文本文件（支持 md/txt/json/yaml 等，PDF/Office 请用文件投递）');
  }
  return { repoFullName: `${input.owner}/${input.repo}`, ref, ...result };
}
