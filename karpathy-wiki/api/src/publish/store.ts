import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  BuildReceipt,
  CurrentPointer,
  PublishActor,
  PublishManifest,
  PublishNotificationStoreFile,
  PublishVisibility,
  ReviewStoreFile,
  ShareTokenStoreFile,
  SnapshotSummary,
  SpaceRecord,
} from './types.js';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const RESERVED_SLUGS = new Set(['api', 'p', 'wiki', 'health', 'admin', 'assets']);

export interface CreateSpaceInput {
  name: string;
  slug: string;
  visibility?: PublishVisibility;
  theme?: 'auto' | 'light' | 'dark';
  pageAllowlist?: string[];
  strictReview?: boolean;
  reviewerIds?: string[];
  baseUrl?: string;
}

export interface UpdateSpaceInput {
  name?: string;
  slug?: string;
  visibility?: PublishVisibility;
  theme?: 'auto' | 'light' | 'dark';
  pageAllowlist?: string[];
  strictReview?: boolean;
  reviewerIds?: string[];
  baseUrl?: string;
}

/**
 * 发布数据仓库：所有持久化都落 data/publish，页面正文仍只存在 vault。
 * 为什么用 JSON 而不是新数据库：本期不引入常驻服务/迁移，空间数量小；
 * 快照目录本身即是可备份、可审计的产物。
 */
export class PublishStore {
  readonly root: string;
  readonly spacesRoot: string;

  constructor(dataDir: string) {
    this.root = path.join(dataDir, 'publish');
    this.spacesRoot = path.join(this.root, 'spaces');
  }

  async ensure(): Promise<void> {
    await fs.mkdir(this.spacesRoot, { recursive: true });
    await fs.mkdir(path.join(this.root, 'receipts'), { recursive: true });
  }

  spaceDir(id: string): string {
    assertId(id);
    return path.join(this.spacesRoot, id);
  }

  spaceFile(id: string): string {
    return path.join(this.spaceDir(id), 'space.json');
  }

  currentFile(id: string): string {
    return path.join(this.spaceDir(id), 'current.json');
  }

  snapshotsDir(id: string): string {
    return path.join(this.spaceDir(id), 'snapshots');
  }

  receiptsDir(id: string): string {
    return path.join(this.spaceDir(id), 'receipts');
  }

  snapshotDir(id: string, snapshotId: string): string {
    assertId(snapshotId);
    return path.join(this.snapshotsDir(id), snapshotId);
  }

  reviewsFile(id: string): string {
    return path.join(this.spaceDir(id), 'reviews.json');
  }

  shareTokensFile(id: string): string {
    return path.join(this.spaceDir(id), 'share-tokens.json');
  }

  notificationsFile(id: string): string {
    return path.join(this.spaceDir(id), 'notifications.json');
  }

  idempotencyFile(id: string): string {
    return path.join(this.spaceDir(id), 'receipts', 'idempotency.json');
  }

  async readJson<T>(file: string, fallback: T): Promise<T> {
    try {
      const raw = await fs.readFile(file, 'utf8');
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  async writeJsonAtomic(file: string, value: unknown): Promise<void> {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${crypto.randomUUID()}`;
    await fs.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
    await fs.rm(file, { force: true });
    await fs.rename(tmp, file);
  }

  async listSpaces(includeDeleted = false): Promise<SpaceRecord[]> {
    await this.ensure();
    let dirs: string[] = [];
    try {
      dirs = await fs.readdir(this.spacesRoot);
    } catch {
      return [];
    }
    const rows: SpaceRecord[] = [];
    for (const id of dirs) {
      if (!/^sp-[a-f0-9-]{8,}$/.test(id)) continue;
      const space = await this.readJson<SpaceRecord | null>(this.spaceFile(id), null);
      if (!space) continue;
      if (!includeDeleted && space.deletedAt) continue;
      rows.push(space);
    }
    rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return rows;
  }

  async getSpace(id: string): Promise<SpaceRecord | null> {
    if (!/^sp-[a-f0-9-]{8,}$/.test(id)) return null;
    return this.readJson<SpaceRecord | null>(this.spaceFile(id), null);
  }

  async getRequiredSpace(id: string): Promise<SpaceRecord> {
    const space = await this.getSpace(id);
    if (!space || space.deletedAt) throw new PublishError(404, '发布空间不存在');
    return space;
  }

  async findBySlug(slug: string): Promise<SpaceRecord | null> {
    const spaces = await this.listSpaces();
    return spaces.find((space) => space.slug === slug) ?? null;
  }

  async createSpace(input: CreateSpaceInput, actor: PublishActor): Promise<SpaceRecord> {
    await this.ensure();
    const name = String(input.name ?? '').trim();
    if (!name || name.length > 80) throw new PublishError(400, '空间名称需为 1-80 个字符');
    const slug = String(input.slug ?? '').trim().toLowerCase();
    validateSlug(slug);
    if (await this.findBySlug(slug)) throw new PublishError(409, 'slug 已被使用');
    const allowlist = normalizeAllowlist(input.pageAllowlist ?? []);
    const visibility = normalizeVisibility(input.visibility ?? 'private');
    const now = new Date().toISOString();
    const space: SpaceRecord = {
      schemaVersion: 1,
      id: `sp-${crypto.randomUUID()}`,
      name,
      slug,
      visibility,
      theme: input.theme ?? 'auto',
      pageAllowlist: allowlist,
      strictReview: input.strictReview ?? true,
      ownerId: actor.id,
      ownerName: actor.name,
      reviewerIds: input.reviewerIds ? [...new Set(input.reviewerIds.map(String).filter(Boolean))].slice(0, 50) : [],
      baseUrl: normalizeBaseUrl(input.baseUrl),
      createdAt: now,
      updatedAt: now,
    };
    await fs.mkdir(this.spaceDir(space.id), { recursive: true });
    await this.writeJsonAtomic(this.spaceFile(space.id), space);
    await this.audit('space.create', space.id, actor, { name, slug, visibility });
    return space;
  }

  async updateSpace(id: string, patch: UpdateSpaceInput, actor: PublishActor): Promise<SpaceRecord> {
    const space = await this.getRequiredSpace(id);
    if (patch.name !== undefined) {
      const name = String(patch.name).trim();
      if (!name || name.length > 80) throw new PublishError(400, '空间名称需为 1-80 个字符');
      space.name = name;
    }
    if (patch.slug !== undefined) {
      const slug = String(patch.slug).trim().toLowerCase();
      validateSlug(slug);
      if (slug !== space.slug) {
        const existing = await this.findBySlug(slug);
        if (existing && existing.id !== id) throw new PublishError(409, 'slug 已被使用');
        space.slug = slug;
      }
    }
    if (patch.visibility !== undefined) space.visibility = normalizeVisibility(patch.visibility);
    if (patch.theme !== undefined) {
      if (!['auto', 'light', 'dark'].includes(patch.theme)) throw new PublishError(400, '主题不合法');
      space.theme = patch.theme;
    }
    if (patch.pageAllowlist !== undefined) space.pageAllowlist = normalizeAllowlist(patch.pageAllowlist);
    if (patch.strictReview !== undefined) space.strictReview = Boolean(patch.strictReview);
    if (patch.reviewerIds !== undefined) {
      space.reviewerIds = [...new Set(patch.reviewerIds.map(String).filter(Boolean))].slice(0, 50);
    }
    if (patch.baseUrl !== undefined) space.baseUrl = normalizeBaseUrl(patch.baseUrl);
    space.updatedAt = new Date().toISOString();
    await this.writeJsonAtomic(this.spaceFile(id), space);
    await this.audit('space.update', id, actor, { fields: Object.keys(patch) });
    return space;
  }

  async deleteSpace(id: string, actor: PublishActor): Promise<SpaceRecord> {
    const space = await this.getRequiredSpace(id);
    space.deletedAt = new Date().toISOString();
    space.updatedAt = space.deletedAt;
    // 保留目录与快照，满足“删除需二次确认且保留审计”。
    await this.writeJsonAtomic(this.spaceFile(id), space);
    await this.audit('space.delete', id, actor, { name: space.name, slug: space.slug });
    return space;
  }

  async readReviews(id: string): Promise<ReviewStoreFile> {
    return this.readJson<ReviewStoreFile>(this.reviewsFile(id), { schemaVersion: 1, records: [] });
  }

  async writeReviews(id: string, store: ReviewStoreFile): Promise<void> {
    await this.writeJsonAtomic(this.reviewsFile(id), store);
  }

  async readShareTokens(id: string): Promise<ShareTokenStoreFile> {
    return this.readJson<ShareTokenStoreFile>(this.shareTokensFile(id), { schemaVersion: 1, records: [] });
  }

  async writeShareTokens(id: string, store: ShareTokenStoreFile): Promise<void> {
    await this.writeJsonAtomic(this.shareTokensFile(id), store);
  }

  async readNotifications(id: string): Promise<PublishNotificationStoreFile> {
    return this.readJson<PublishNotificationStoreFile>(this.notificationsFile(id), { schemaVersion: 1, records: [] });
  }

  async writeNotifications(id: string, store: PublishNotificationStoreFile): Promise<void> {
    await this.writeJsonAtomic(this.notificationsFile(id), store);
  }

  async readCurrent(id: string): Promise<CurrentPointer | null> {
    return this.readJson<CurrentPointer | null>(this.currentFile(id), null);
  }

  async writeCurrent(id: string, pointer: CurrentPointer): Promise<void> {
    await this.writeJsonAtomic(this.currentFile(id), pointer);
  }

  async readManifest(id: string, snapshotId: string): Promise<PublishManifest | null> {
    return this.readJson<PublishManifest | null>(path.join(this.snapshotDir(id, snapshotId), 'manifest.json'), null);
  }

  async listSnapshots(id: string): Promise<SnapshotSummary[]> {
    const current = await this.readCurrent(id);
    let dirs: string[] = [];
    try {
      dirs = await fs.readdir(this.snapshotsDir(id));
    } catch {
      return [];
    }
    const rows: SnapshotSummary[] = [];
    for (const snapshotId of dirs) {
      if (!snapshotId.startsWith('snap-')) continue;
      const manifest = await this.readManifest(id, snapshotId);
      if (!manifest) continue;
      let manifestHash = '';
      let createdAt = '';
      try {
        const manifestPath = path.join(this.snapshotDir(id, snapshotId), 'manifest.json');
        const bytes = await fs.readFile(manifestPath);
        manifestHash = `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
        createdAt = (await fs.stat(manifestPath)).mtime.toISOString();
      } catch { /* ignore */ }
      rows.push({
        snapshotId,
        spaceId: id,
        inputHash: manifest.inputHash,
        pageCount: manifest.source.pageCount,
        createdAt,
        manifestHash,
        isCurrent: current?.snapshotId === snapshotId,
      });
    }
    rows.sort((a, b) => b.snapshotId.localeCompare(a.snapshotId));
    return rows;
  }

  async writeBuildReceipt(id: string, receipt: BuildReceipt): Promise<void> {
    const file = path.join(this.receiptsDir(id), 'builds', `${receipt.buildId}.json`);
    await this.writeJsonAtomic(file, receipt);
  }

  async readBuildReceipt(id: string, buildId: string): Promise<BuildReceipt | null> {
    assertId(buildId);
    return this.readJson<BuildReceipt | null>(path.join(this.receiptsDir(id), 'builds', `${buildId}.json`), null);
  }

  async listBuildReceipts(id: string): Promise<BuildReceipt[]> {
    const dir = path.join(this.receiptsDir(id), 'builds');
    let files: string[] = [];
    try {
      files = await fs.readdir(dir);
    } catch {
      return [];
    }
    const rows: BuildReceipt[] = [];
    for (const file of files.filter((f) => f.endsWith('.json'))) {
      const receipt = await this.readJson<BuildReceipt | null>(path.join(dir, file), null);
      if (receipt) rows.push(receipt);
    }
    rows.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return rows;
  }

  async readIdempotency(id: string): Promise<Record<string, { inputHash: string; snapshotId: string; buildId: string }>> {
    return this.readJson(this.idempotencyFile(id), {});
  }

  async writeIdempotency(id: string, value: Record<string, { inputHash: string; snapshotId: string; buildId: string }>): Promise<void> {
    await this.writeJsonAtomic(this.idempotencyFile(id), value);
  }

  async audit(action: string, spaceId: string, actor: PublishActor, detail: Record<string, unknown>): Promise<void> {
    await fs.mkdir(this.root, { recursive: true });
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      action,
      spaceId,
      actorId: actor.id,
      actorName: actor.name,
      detail,
    });
    await fs.appendFile(path.join(this.root, 'audit.log'), `${line}\n`, 'utf8');
  }
}

export class PublishError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function normalizeVisibility(value: unknown): PublishVisibility {
  if (value === 'public' || value === 'unlisted' || value === 'private') return value;
  throw new PublishError(400, '可见性必须为 public / unlisted / private');
}

export function normalizeAllowlist(paths: string[]): string[] {
  const normalized = paths
    .map((p) => String(p).trim().replace(/\\/g, '/'))
    .filter(Boolean);
  for (const p of normalized) assertPagePath(p);
  return [...new Set(normalized)].sort();
}

export function assertPagePath(pagePath: string): void {
  if (!pagePath.endsWith('.md')) throw new PublishError(400, `仅支持 Markdown 页面: ${pagePath}`);
  if (pagePath.startsWith('/') || pagePath.includes('../') || pagePath.includes('\0')) {
    throw new PublishError(400, `页面路径非法: ${pagePath}`);
  }
  if (!/^(entities|concepts|comparisons|queries|qa|solutions)\/[^/]+\.md$/.test(pagePath)) {
    throw new PublishError(400, `页面必须位于正式页面目录: ${pagePath}`);
  }
}

export function validateSlug(slug: string): void {
  if (!SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) {
    throw new PublishError(400, 'slug 需为 2-64 位小写字母/数字/连字符，且不能占用系统路径');
  }
}

export function normalizeBaseUrl(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  let parsed: URL;
  try { parsed = new URL(raw); } catch { throw new PublishError(400, 'baseUrl 必须是合法的 http(s) 地址'); }
  if (!/^https?:$/.test(parsed.protocol)) throw new PublishError(400, 'baseUrl 只支持 http/https');
  if (parsed.username || parsed.password) throw new PublishError(400, 'baseUrl 不能包含账号密码');
  if (parsed.search || parsed.hash) throw new PublishError(400, 'baseUrl 不能包含查询参数或锚点');
  return parsed.toString().replace(/\/$/, '');
}

function assertId(id: string): void {
  if (!/^[a-z0-9-]{6,80}$/.test(id)) throw new PublishError(400, '非法标识');
}
