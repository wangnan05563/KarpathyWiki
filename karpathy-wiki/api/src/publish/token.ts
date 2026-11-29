import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { PublishError, PublishStore } from './store.js';
import type { PublishActor, ShareTokenRecord, ShareTokenStoreFile } from './types.js';

/** 只持久化 token 摘要；明文只在签发响应当中返回一次。 */
export function hashShareToken(token: string): string {
  return `sha256:${crypto.createHash('sha256').update(token).digest('hex')}`;
}

export interface ShareTokenView {
  id: string;
  spaceId: string;
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
  createdBy: string;
  createdByName: string;
  maxUses?: number;
  usedCount: number;
  remainingUses: number | null;
  usedAt?: string;
  lastUsedAt?: string;
  active: boolean;
  exhausted: boolean;
}

const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 10;

/** 分享 Token 服务：签发、核验、一次性扣减、会话票据与撤销。 */
export class ShareTokenService {
  private readonly store: PublishStore;
  private secret = '';

  constructor(store: PublishStore) {
    this.store = store;
  }

  async init(): Promise<void> {
    const file = path.join(this.store.root, 'token-secret.key');
    try {
      this.secret = (await fs.readFile(file, 'utf8')).trim();
      if (this.secret.length >= 32) return;
    } catch { /* create below */ }
    this.secret = crypto.randomBytes(32).toString('base64url');
    await fs.mkdir(this.store.root, { recursive: true });
    await fs.writeFile(file, this.secret, { encoding: 'utf8', mode: 0o600 });
  }

  async create(spaceId: string, actor: PublishActor, ttlMinutes = 24 * 60, maxUses = 0): Promise<{ token: string; record: ShareTokenView }> {
    if (!this.secret) await this.init();
    const ttl = Math.min(Math.max(Math.trunc(ttlMinutes), 5), 60 * 24 * 30);
    const uses = Math.min(Math.max(Math.trunc(maxUses), 0), 1000);
    const now = new Date();
    const exp = Math.floor(now.getTime() / 1000) + ttl * 60;
    const id = `tok-${crypto.randomUUID()}`;
    const payload = Buffer.from(JSON.stringify({ tid: id, sid: spaceId, exp }), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', this.secret).update(payload).digest('base64url');
    const token = `v1.${payload}.${sig}`;
    const record: ShareTokenRecord = {
      id,
      spaceId,
      tokenHash: hashShareToken(token),
      createdAt: now.toISOString(),
      expiresAt: new Date(exp * 1000).toISOString(),
      createdBy: actor.id,
      createdByName: actor.name,
      maxUses: uses || undefined,
      usedCount: 0,
    };
    await this.withLock(spaceId, async () => {
      const file = await this.store.readShareTokens(spaceId);
      file.records.push(record);
      await this.store.writeShareTokens(spaceId, file);
    });
    await this.store.audit('share-token.create', spaceId, actor, { tokenId: id, ttlMinutes: ttl, maxUses: uses });
    return { token, record: toView(record) };
  }

  async verify(spaceId: string, raw: string | undefined | null): Promise<ShareTokenRecord | null> {
    const file = await this.decodeAndLoad(spaceId, raw);
    return file?.record ?? null;
  }

  /** 兑换一次性/限量口令：在锁内重新读取并原子扣减。 */
  async redeem(spaceId: string, raw: string | undefined | null): Promise<ShareTokenRecord | null> {
    if (!this.secret) await this.init();
    if (!raw || raw.length > 2048) return null;
    return this.withLock(spaceId, async () => {
      const file = await this.store.readShareTokens(spaceId);
      const record = this.match(file, spaceId, raw);
      if (!record || record.revokedAt) return null;
      const max = Number(record.maxUses ?? 0);
      const used = Number(record.usedCount ?? 0);
      if (max > 0 && used >= max) return null;
      record.usedCount = used + 1;
      record.usedAt = new Date().toISOString();
      record.lastUsedAt = record.usedAt;
      await this.store.writeShareTokens(spaceId, file);
      return record;
    });
  }

  /** 签发短期会话票据，避免一次性 Token 在每次页面/资源请求时被重复消费。 */
  async createSession(spaceId: string, ttlMinutes = 24 * 60): Promise<{ token: string; expiresAt: string }> {
    if (!this.secret) await this.init();
    const ttl = Math.min(Math.max(Math.trunc(ttlMinutes), 5), 60 * 24 * 7);
    const exp = Math.floor(Date.now() / 1000) + ttl * 60;
    const payload = Buffer.from(JSON.stringify({ kind: 'session', sid: spaceId, exp }), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', this.secret).update(payload).digest('base64url');
    return { token: `v1.${payload}.${sig}`, expiresAt: new Date(exp * 1000).toISOString() };
  }

  async verifySession(spaceId: string, raw: string | undefined | null): Promise<boolean> {
    if (!this.secret) await this.init();
    const parsed = this.decode(raw);
    if (!parsed || parsed.kind !== 'session' || parsed.sid !== spaceId) return false;
    if (!parsed.exp || parsed.exp * 1000 <= Date.now()) return false;
    return true;
  }

  async touch(spaceId: string, record: ShareTokenRecord): Promise<void> {
    const last = record.lastUsedAt ? Date.parse(record.lastUsedAt) : 0;
    if (Date.now() - last < 60 * 60 * 1000) return;
    await this.withLock(spaceId, async () => {
      const file = await this.store.readShareTokens(spaceId);
      const target = file.records.find((r) => r.id === record.id);
      if (!target || target.revokedAt) return;
      target.lastUsedAt = new Date().toISOString();
      await this.store.writeShareTokens(spaceId, file);
    });
  }

  async list(spaceId: string): Promise<ShareTokenView[]> {
    const file = await this.store.readShareTokens(spaceId);
    return file.records
      .slice()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => toView(r));
  }

  async revoke(spaceId: string, tokenId: string, actor: PublishActor): Promise<ShareTokenView> {
    const record = await this.withLock(spaceId, async () => {
      const file = await this.store.readShareTokens(spaceId);
      const target = file.records.find((r) => r.id === tokenId);
      if (!target) throw new PublishError(404, '分享 Token 不存在');
      if (!target.revokedAt) {
        target.revokedAt = new Date().toISOString();
        await this.store.writeShareTokens(spaceId, file);
      }
      return target;
    });
    await this.store.audit('share-token.revoke', spaceId, actor, { tokenId });
    return toView(record);
  }

  private async decodeAndLoad(spaceId: string, raw: string | undefined | null): Promise<{ file: ShareTokenStoreFile; record: ShareTokenRecord } | null> {
    if (!this.secret) await this.init();
    if (!raw || raw.length > 2048) return null;
    const parsed = this.decode(raw);
    if (!parsed || parsed.kind === 'session' || parsed.sid !== spaceId || !parsed.tid) return null;
    if (!parsed.exp || parsed.exp * 1000 <= Date.now()) return null;
    const file = await this.store.readShareTokens(spaceId);
    const record = file.records.find((r) => r.id === parsed.tid && r.spaceId === spaceId);
    if (!record || record.revokedAt) return null;
    if (record.tokenHash !== hashShareToken(raw)) return null;
    const max = Number(record.maxUses ?? 0);
    if (max > 0 && Number(record.usedCount ?? 0) >= max) return null;
    return { file, record };
  }

  private match(file: ShareTokenStoreFile, spaceId: string, raw: string): ShareTokenRecord | null {
    const parsed = this.decode(raw);
    if (!parsed || parsed.kind === 'session' || parsed.sid !== spaceId || !parsed.tid) return null;
    if (!parsed.exp || parsed.exp * 1000 <= Date.now()) return null;
    const record = file.records.find((r) => r.id === parsed.tid && r.spaceId === spaceId);
    if (!record) return null;
    if (record.tokenHash !== hashShareToken(raw)) return null;
    return record;
  }

  private decode(raw: string | undefined | null): { tid?: string; sid?: string; exp?: number; kind?: string } | null {
    if (!this.secret || !raw || raw.length > 2048) return null;
    const parts = raw.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1') return null;
    const payload = parts[1];
    const sig = parts[2];
    const expected = crypto.createHmac('sha256', this.secret).update(payload).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { tid?: string; sid?: string; exp?: number; kind?: string };
    } catch { return null; }
  }

  private async withLock<T>(spaceId: string, fn: () => Promise<T>): Promise<T> {
    const file = path.join(this.store.spaceDir(spaceId), 'share-tokens.lock');
    await fs.mkdir(path.dirname(file), { recursive: true });
    let locked = false;
    for (let attempt = 0; attempt < 200; attempt++) {
      try {
        const handle = await fs.open(file, 'wx');
        await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
        await handle.close();
        locked = true;
        break;
      } catch (err) {
        if ((err as { code?: string }).code !== 'EEXIST') throw err;
        let stale = false;
        try {
          const info = JSON.parse(await fs.readFile(file, 'utf8')) as { startedAt?: number };
          stale = !info.startedAt || Date.now() - info.startedAt > LOCK_STALE_MS;
        } catch {
          // 锁文件可能刚创建、内容尚未写入：不能把“读不到”当成过期，
          // 否则两个请求会同时删锁并同时扣减。按 mtime 判断真正的陈旧锁。
          try {
            const stat = await fs.stat(file);
            stale = Date.now() - stat.mtimeMs > LOCK_STALE_MS;
          } catch {
            stale = false;
          }
        }
        if (stale) await fs.rm(file, { force: true });
        await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
      }
    }
    if (!locked) throw new PublishError(409, '分享 Token 正在被其他请求更新，请重试');
    try {
      return await fn();
    } finally {
      await fs.rm(file, { force: true }).catch(() => undefined);
    }
  }
}

function toView(record: ShareTokenRecord): ShareTokenView {
  const max = Number(record.maxUses ?? 0);
  const used = Number(record.usedCount ?? 0);
  const exhausted = max > 0 && used >= max;
  const active = !record.revokedAt && Date.parse(record.expiresAt) > Date.now() && !exhausted;
  return {
    id: record.id,
    spaceId: record.spaceId,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    revokedAt: record.revokedAt,
    createdBy: record.createdBy,
    createdByName: record.createdByName,
    maxUses: record.maxUses,
    usedCount: used,
    remainingUses: max > 0 ? Math.max(0, max - used) : null,
    usedAt: record.usedAt,
    lastUsedAt: record.lastUsedAt,
    active,
    exhausted,
  };
}
