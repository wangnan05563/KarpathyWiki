import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PublishError, PublishStore } from './store.js';
import type { GitExportResult, PublishActor, SpaceRecord } from './types.js';

const execFileAsync = promisify(execFile);
const BRANCH_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/;

export interface GitExportOptions {
  branch?: string;
  message?: string;
  actor: PublishActor;
}

/** 将只读快照导出为裸仓库分支；提交成功后才更新分支指针，失败可直接重试。 */
export async function exportSnapshotToGit(
  store: PublishStore,
  space: SpaceRecord,
  snapshotId: string,
  options: GitExportOptions,
): Promise<GitExportResult> {
  const manifest = await store.readManifest(space.id, snapshotId);
  if (!manifest) throw new PublishError(404, '快照不存在');
  const snapshotDir = store.snapshotDir(space.id, snapshotId);
  try { await fs.access(path.join(snapshotDir, 'manifest.json')); } catch { throw new PublishError(404, '快照文件不完整'); }

  const branch = normalizeBranch(options.branch);
  const message = normalizeMessage(options.message, snapshotId);
  const repoPath = path.join(store.root, 'git-exports', `${space.id}.git`);
  await fs.mkdir(path.dirname(repoPath), { recursive: true });
  if (!await pathExists(path.join(repoPath, 'HEAD'))) {
    await git(['init', '--bare', '--initial-branch=main', repoPath], {});
  }

  const indexFile = path.join(store.root, 'git-exports', `${space.id}-${snapshotId}-${Date.now()}-${process.pid}.index`);
  const env = {
    ...process.env,
    GIT_INDEX_FILE: indexFile,
    GIT_AUTHOR_NAME: options.actor.name || 'KarpathyWiki Publisher',
    GIT_AUTHOR_EMAIL: 'publish@karpathywiki.local',
    GIT_COMMITTER_NAME: options.actor.name || 'KarpathyWiki Publisher',
    GIT_COMMITTER_EMAIL: 'publish@karpathywiki.local',
  };
  try {
    await git(['--git-dir', repoPath, '--work-tree', snapshotDir, 'add', '-A'], env);
    const tree = (await git(['--git-dir', repoPath, 'write-tree'], env)).trim();
    const parent = await tryGit(['--git-dir', repoPath, 'rev-parse', '--verify', `refs/heads/${branch}`], env);
    const reusable = parent ? await tryGit(['--git-dir', repoPath, 'rev-parse', `refs/heads/${branch}^{tree}`], env) : null;
    const oldMessage = parent ? await tryGit(['--git-dir', repoPath, 'log', '-1', '--format=%B', `refs/heads/${branch}`], env) : null;
    if (parent && reusable?.trim() === tree && oldMessage?.trim() === message) {
      return {
        repoPath,
        branch,
        commit: parent.trim(),
        snapshotId,
        fileCount: manifest.files.length + 1,
        message,
        reused: true,
      };
    }

    const commitArgs = ['--git-dir', repoPath, 'commit-tree', tree, '-m', message];
    if (parent) commitArgs.push('-p', parent.trim());
    const commit = (await git(commitArgs, env)).trim();
    await git(['--git-dir', repoPath, 'update-ref', `refs/heads/${branch}`, commit], env);
    await git(['--git-dir', repoPath, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`], env);
    await store.audit('snapshot.git-export', space.id, options.actor, { snapshotId, branch, commit });
    return {
      repoPath,
      branch,
      commit,
      snapshotId,
      fileCount: manifest.files.length + 1,
      message,
      reused: false,
    };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    throw new PublishError(502, `Git 导出失败，可重试：${raw.slice(0, 300)}`);
  } finally {
    await fs.rm(indexFile, { force: true }).catch(() => undefined);
  }
}

function normalizeBranch(value: unknown): string {
  const branch = String(value ?? 'publish').trim();
  if (!BRANCH_RE.test(branch)) throw new PublishError(400, '分支名非法：仅允许字母、数字、点、下划线、斜杠和连字符，且不能以 - 开头');
  return branch;
}

function normalizeMessage(value: unknown, snapshotId: string): string {
  const base = String(value ?? '').trim();
  if (base.length > 120) throw new PublishError(400, '提交信息最多 120 个字符');
  return base ? `${base} [snapshot:${snapshotId}]` : `publish snapshot ${snapshotId}`;
}

async function pathExists(target: string): Promise<boolean> {
  try { await fs.access(target); return true; } catch { return false; }
}

async function git(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { env, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  return String(stdout);
}

async function tryGit(args: string[], env: NodeJS.ProcessEnv): Promise<string | null> {
  try { return await git(args, env); } catch { return null; }
}
