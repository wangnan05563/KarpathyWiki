import fs from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, sha256Tagged } from './canonical.js';
import type { CheckReport, ManifestFile, PublishManifest, SpaceRecord } from './types.js';

export const COMPILER_VERSION = '3.2.0';

export function compilerConfigHash(): string {
  return sha256Tagged(canonicalJson({
    compiler: 'karpathy-publish',
    version: COMPILER_VERSION,
    markdown: 'karpathy-publish-markdown-v1',
    themes: ['auto', 'light', 'dark'],
    siteRuntime: 'karpathy-public-site-v1',
  }));
}

export function selectedContentHash(pages: Array<{ path: string; hash: string }>): string {
  return sha256Tagged(canonicalJson(pages.map((p) => ({ path: p.path, hash: p.hash })).sort((a, b) => a.path.localeCompare(b.path))));
}

export function makeSnapshotId(inputHash: string): string {
  return `snap-${inputHash.replace(/^sha256:/, '').slice(0, 20)}`;
}

export async function buildManifest(input: {
  space: SpaceRecord;
  snapshotId: string;
  inputHash: string;
  navigationHash: string;
  pages: Array<{ path: string; title: string; slug: string; hash: string; visibility: 'public' | 'unlisted' | 'private'; bytes: number; words: number }>;
  checkReport: CheckReport;
  siteDir: string;
}): Promise<PublishManifest> {
  const files = await listFiles(input.siteDir);
  const deterministicChecks = groupChecks(input.checkReport);
  return {
    schemaVersion: 1,
    snapshotId: input.snapshotId,
    spaceId: input.space.id,
    inputHash: input.inputHash,
    compiler: { name: 'karpathy-publish', version: COMPILER_VERSION, configHash: compilerConfigHash() },
    source: { selectedContentHash: selectedContentHash(input.pages), pageCount: input.pages.length },
    navigationHash: input.navigationHash,
    pages: input.pages
      .map((p) => ({ path: p.path, slug: p.slug, title: p.title, hash: p.hash, visibility: p.visibility, bytes: p.bytes, words: p.words }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    checks: deterministicChecks,
    files,
  };
}

export function serializeManifest(manifest: PublishManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

async function listFiles(root: string): Promise<ManifestFile[]> {
  const relativePaths: string[] = [];
  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(full, rel);
      else if (entry.isFile()) relativePaths.push(rel.replace(/\\/g, '/'));
    }
  }
  await walk(root, '');
  relativePaths.sort((a, b) => a.localeCompare(b));
  const files: ManifestFile[] = new Array(relativePaths.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = cursor++;
      if (index >= relativePaths.length) return;
      const rel = relativePaths[index];
      const bytes = await fs.readFile(path.join(root, ...rel.split('/')));
      files[index] = { path: rel, hash: sha256Tagged(bytes), bytes: bytes.byteLength };
    }
  };
  await Promise.all(Array.from({ length: Math.min(32, relativePaths.length || 1) }, worker));
  return files;
}

function groupChecks(report: CheckReport): Array<{ id: string; status: 'pass' | 'warn' | 'block'; count: number }> {
  const groups = new Map<string, { status: 'pass' | 'warn' | 'block'; count: number }>();
  for (const item of report.items) {
    if (!item.deterministic) continue;
    const current = groups.get(item.id);
    if (!current) groups.set(item.id, { status: item.level, count: 1 });
    else {
      if (levelRank(item.level) > levelRank(current.status)) current.status = item.level;
      current.count++;
    }
  }
  return [...groups.entries()]
    .map(([id, value]) => ({ id, status: value.status, count: value.count }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function levelRank(level: 'pass' | 'warn' | 'block'): number {
  return level === 'block' ? 2 : level === 'warn' ? 1 : 0;
}
