import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { PublishError, PublishStore } from './store.js';
import type { PublishActor, ShareTokenRecord } from './types.js';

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
  lastUsedAt?: string;
  active: boolean;
}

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

  async create(spaceId: string, actor: PublishActor, ttlMinutes = 24 * 60): Promise<{ token: string; record: ShareTokenView }> {
    if (!this.secret) await this.init();
    const ttl = Math.min(Math.max(Math.trunc(ttlMinutes), 5), 60 * 24 * 30);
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
    };
    const file = await this.store.readShareTokens(spaceId);
    file.records.push(record);
    await this.store.writeShareTokens(spaceId, file);
    await this.store.audit('share-token.create', spaceId, actor, { tokenId: id, ttlMinutes: ttl });
    return { token, record: toView(record) };
  }

  async verify(spaceId: string, raw: string | undefined | null): Promise<ShareTokenRecord | null> {
    if (!this.secret) await this.init();
    if (!raw || raw.length > 2048) return null;
    const parts = raw.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1') return null;
    const payload = parts[1];
    const sig = parts[2];
    const expected = crypto.createHmac('sha256', this.secret).update(payload).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    let parsed: { tid?: string; sid?: string; exp?: number };
    try {
      parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as typeof parsed;
    } catch { return null; }
    if (parsed.sid !== spaceId || !parsed.tid || typeof parsed.exp !== 'number') return null;
    if (parsed.exp * 1000 <= Date.now()) return null;
    const file = await this.store.readShareTokens(spaceId);
    const record = file.records.find((r) => r.id === parsed.tid && r.spaceId === spaceId);
    if (!record || record.revokedAt) return null;
    if (record.tokenHash !== hashShareToken(raw)) return null;
    return record;
  }

  async touch(spaceId: string, record: ShareTokenRecord): Promise<void> {
    const last = record.lastUsedAt ? Date.parse(record.lastUsedAt) : 0;
    if (Date.now() - last < 60 * 60 * 1000) return;
    const file = await this.store.readShareTokens(spaceId);
    const target = file.records.find((r) => r.id === record.id);
    if (!target || target.revokedAt) return;
    target.lastUsedAt = new Date().toISOString();
    await this.store.writeShareTokens(spaceId, file);
  }

  async list(spaceId: string): Promise<ShareTokenView[]> {
    const file = await this.store.readShareTokens(spaceId);
    return file.records
      .slice()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => toView(r));
  }

  async revoke(spaceId: string, tokenId: string, actor: PublishActor): Promise<ShareTokenView> {
    const file = await this.store.readShareTokens(spaceId);
    const record = file.records.find((r) => r.id === tokenId);
    if (!record) throw new PublishError(404, '分享 Token 不存在');
    if (!record.revokedAt) {
      record.revokedAt = new Date().toISOString();
      await this.store.writeShareTokens(spaceId, file);
      await this.store.audit('share-token.revoke', spaceId, actor, { tokenId });
    }
    return toView(record);
  }
}

function toView(record: ShareTokenRecord): ShareTokenView {
  const active = !record.revokedAt && Date.parse(record.expiresAt) > Date.now();
  return {
    id: record.id,
    spaceId: record.spaceId,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    revokedAt: record.revokedAt,
    createdBy: record.createdBy,
    createdByName: record.createdByName,
    lastUsedAt: record.lastUsedAt,
    active,
  };
}
