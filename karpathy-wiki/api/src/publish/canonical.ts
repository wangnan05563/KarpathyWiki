import crypto from 'node:crypto';

/**
 * 规范化 JSON：UTF-8 语义、对象键按 Unicode 码点递归升序、无空白。
 * 为什么不用 JSON.stringify 的默认键序：对象字段插入顺序会随调用路径变化，
 * manifest/inputHash 的“同一输入字节一致”必须与调用顺序无关。
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonicalJson: non-finite number');
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      const v = obj[key];
      if (v === undefined) continue;
      out[key] = canonicalize(v);
    }
    return out;
  }
  throw new Error(`canonicalJson: unsupported type ${typeof value}`);
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function sha256Tagged(input: string | Buffer): string {
  return `sha256:${sha256Hex(input)}`;
}

/** Markdown 统一 UTF-8/LF；避免同一内容在 Windows/Unix 检出后 hash 不一致。 */
export function normalizeMarkdown(raw: string): string {
  return raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function shortHash(hash: string, length = 20): string {
  return hash.replace(/^sha256:/, '').slice(0, length);
}
