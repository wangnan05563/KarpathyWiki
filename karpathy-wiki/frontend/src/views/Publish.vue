<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { API_BASE, apiFetch } from '../utils/apiBase';
import NavIcons from '../components/NavIcons.vue';
import StateBlock from '../components/StateBlock.vue';

interface SpaceState {
  currentSnapshotId: string | null;
  switchedAt: string | null;
  snapshotCount: number;
  latestBuild: { buildId: string; snapshotId: string; error: string | null; finishedAt: string } | null;
}
interface Space {
  id: string;
  name: string;
  slug: string;
  visibility: 'public' | 'unlisted' | 'private';
  theme: 'auto' | 'light' | 'dark';
  pageAllowlist: string[];
  strictReview: boolean;
  ownerId: string;
  ownerName: string;
  reviewerIds: string[];
  baseUrl?: string;
  state: SpaceState;
  snapshots?: Snapshot[];
  receipts?: BuildReceipt[];
}
interface PageItem { path: string; title?: string; name?: string; summary?: string; private?: boolean; bytes?: number; words?: number; frontmatter?: Record<string, unknown>; }
interface CheckItem { id: string; level: 'pass' | 'warn' | 'block'; title: string; message: string; pagePath?: string; fixHint?: string; deterministic: boolean; }
interface CheckReport { status: 'pass' | 'warn' | 'block'; counts: { pass: number; warn: number; block: number }; items: CheckItem[]; generatedAt: string; }
interface Snapshot { snapshotId: string; inputHash: string; pageCount: number; createdAt: string; manifestHash: string; isCurrent: boolean; }
interface BuildReceipt { buildId: string; snapshotId: string; startedAt: string; finishedAt: string; durationMs: number; pageCount: number; sizeBytes: number; warningConfirmed: boolean; error?: string; log: string[]; externalChecks?: CheckItem[]; incremental?: { rendered: number; reused: number; total: number }; }
interface ShareToken { id: string; createdAt: string; expiresAt: string; revokedAt?: string; active: boolean; exhausted: boolean; createdByName: string; maxUses?: number; usedCount: number; remainingUses: number | null; usedAt?: string; lastUsedAt?: string; }
interface ReviewComment { id: string; authorName: string; body: string; createdAt: string; }
interface ReviewRecord { id: string; path: string; status: 'pending' | 'approved' | 'rejected'; contentHash: string; submittedAt: string; reviewerName?: string; comment?: string; aiGenerated?: boolean; aiConfirmedHash?: string; aiConfirmedByName?: string; comments?: ReviewComment[]; }
interface PublishNotification { id: string; type: string; message: string; createdAt: string; readAt?: string; path?: string; actorName: string; }
interface GitExportResult { repoPath: string; branch: string; commit: string; snapshotId: string; fileCount: number; message: string; reused: boolean; }
interface DiffResult { from: string; to: string; pagesAdded: string[]; pagesRemoved: string[]; pagesChanged: string[]; filesChanged: string[]; }

const spaces = ref<Space[]>([]);
const active = ref<Space | null>(null);
const pages = ref<PageItem[]>([]);
const loading = ref(false);
const busy = ref('');
const error = ref('');
const notice = ref('');
const tab = ref<'pages' | 'checks' | 'snapshots' | 'settings'>('pages');
const fileSearch = ref('');
const selectedPaths = ref<string[]>([]);
const draftVisibility = ref<Space['visibility']>('private');
const draftTheme = ref<Space['theme']>('auto');
const draftStrictReview = ref(false);
const draftReviewers = ref('');
const draftBaseUrl = ref('');
const report = ref<CheckReport | null>(null);
const externalLinks = ref(false);
const reviews = ref<ReviewRecord[]>([]);
const selectedReviewIds = ref<string[]>([]);
const commentDrafts = ref<Record<string, string>>({});
const notifications = ref<PublishNotification[]>([]);
const notificationUnread = ref(0);
const snapshots = ref<Snapshot[]>([]);
const receipts = ref<BuildReceipt[]>([]);
const tokens = ref<ShareToken[]>([]);
const gitExports = ref<Record<string, GitExportResult>>({});
const previewPage = ref('');
const previewPages = ref<Array<{ slug: string; title: string; path: string }>>([]);
const previewWidth = ref<'desktop' | 'mobile'>('desktop');
const previewHtml = ref('');
const diff = ref<DiffResult | null>(null);
const compareAgainst = ref('');
const buildProgress = ref(0);
const buildPhase = ref('');
const showCreate = ref(false);
const createForm = ref({ name: '', slug: '', visibility: 'private' as Space['visibility'], theme: 'auto' as Space['theme'], strictReview: false });
const showDelete = ref(false);
const tokenTtl = ref(1440);
const tokenMaxUses = ref(1);
const issuedToken = ref('');
const issuedTokenExpiry = ref('');
const showTokenPanel = ref(false);

const canManage = computed(() => !!active.value);
const currentSnapshot = computed(() => snapshots.value.find((s) => s.isCurrent) || null);
const filteredPages = computed(() => {
  const q = fileSearch.value.trim().toLowerCase();
  return pages.value.filter((p) => !q || p.path.toLowerCase().includes(q) || (p.title || p.name || '').toLowerCase().includes(q));
});
const groupedPages = computed(() => {
  const groups = new Map<string, PageItem[]>();
  for (const page of filteredPages.value) {
    const dir = page.path.split('/')[0] || '其他';
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir)!.push(page);
  }
  return [...groups.entries()].map(([dir, items]) => ({ dir, items }));
});
const publicUrl = computed(() => {
  if (!active.value) return '';
  const base = import.meta.env.BASE_URL.replace(/\/$/, '');
  return `${base}/p/${active.value.slug}/`;
});
const buildDisabled = computed(() => !active.value || !active.value.pageAllowlist.length || busy.value === 'build');
const reviewCounts = computed(() => ({
  pending: reviews.value.filter((r) => r.status === 'pending').length,
  approved: reviews.value.filter((r) => r.status === 'approved').length,
  rejected: reviews.value.filter((r) => r.status === 'rejected').length,
}));
const displayPages = computed(() => pages.value.map((p) => ({
  ...p,
  title: p.title || p.name || p.path.split('/').pop()?.replace(/\.md$/, '') || p.path,
})));
const selectedStats = computed(() => {
  const chosen = pages.value.filter((p) => selectedPaths.value.includes(p.path));
  return {
    count: chosen.length,
    words: chosen.reduce((sum, p) => sum + (p.words || 0), 0),
    bytes: chosen.reduce((sum, p) => sum + (p.bytes || 0), 0),
  };
});
function formatBytes(value = 0): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await apiFetch(`${API_BASE}/publish${path}`, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `请求失败 (${response.status})`);
  return data as T;
}

async function loadSpaces(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const data = await api<{ spaces: Space[] }>('/spaces');
    spaces.value = data.spaces;
    if (!active.value && spaces.value.length) await selectSpace(spaces.value[0].id);
  } catch (e) {
    error.value = errorText(e);
  } finally {
    loading.value = false;
  }
}

async function loadPages(): Promise<void> {
  try {
    const data = await apiFetch(`${API_BASE}/publish/pages`).then((r) => r.json()) as { pages?: PageItem[] };
    pages.value = (data.pages || []).filter((p) => /^(entities|concepts|comparisons|queries|qa|solutions)\//.test(p.path) && p.path.endsWith('.md'));
  } catch {
    pages.value = [];
  }
}

async function selectSpace(id: string): Promise<void> {
  busy.value = 'load';
  error.value = '';
  try {
    const data = await api<Space>(`/spaces/${id}`);
    active.value = data;
    selectedPaths.value = [...data.pageAllowlist];
    draftVisibility.value = data.visibility;
    draftTheme.value = data.theme;
    draftStrictReview.value = data.strictReview;
    draftReviewers.value = data.reviewerIds.join(', ');
    draftBaseUrl.value = data.baseUrl || '';
    selectedReviewIds.value = [];
    commentDrafts.value = {};
    notifications.value = [];
    notificationUnread.value = 0;
    report.value = null;
    diff.value = null;
    previewHtml.value = '';
    previewPage.value = '';
    previewPages.value = [];
    issuedToken.value = '';
    issuedTokenExpiry.value = '';
    snapshots.value = data.snapshots || [];
    receipts.value = data.receipts || [];
    await Promise.all([loadPages(), loadReviews(), loadTokens(), loadNotifications()]);
    if (data.state.currentSnapshotId) await loadPreview();
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = '';
  }
}

async function loadReviews(): Promise<void> {
  if (!active.value) return;
  try {
    const data = await api<{ records: ReviewRecord[] }>(`/spaces/${active.value.id}/reviews`);
    reviews.value = data.records;
  } catch { reviews.value = []; }
}

async function loadTokens(): Promise<void> {
  if (!active.value) return;
  try {
    const data = await api<{ tokens: ShareToken[] }>(`/spaces/${active.value.id}/share-tokens`);
    tokens.value = data.tokens;
  } catch { tokens.value = []; }
}

async function loadNotifications(): Promise<void> {
  if (!active.value) return;
  try {
    const data = await api<{ notifications: PublishNotification[]; unread: number }>(`/spaces/${active.value.id}/notifications`);
    notifications.value = data.notifications.slice(0, 8);
    notificationUnread.value = data.unread;
  } catch { notifications.value = []; notificationUnread.value = 0; }
}

async function markNotificationsRead(): Promise<void> {
  if (!active.value) return;
  try {
    await api(`/spaces/${active.value.id}/notifications/read`, { method: 'POST', body: JSON.stringify({}) });
    await loadNotifications();
  } catch (e) { error.value = errorText(e); }
}

function toggleReviewSelection(id: string): void {
  selectedReviewIds.value = selectedReviewIds.value.includes(id)
    ? selectedReviewIds.value.filter((item) => item !== id)
    : [...selectedReviewIds.value, id];
}

async function batchDecide(status: 'approved' | 'rejected'): Promise<void> {
  if (!active.value || !selectedReviewIds.value.length) return;
  if (!window.confirm(`确认批量${status === 'approved' ? '批准' : '退回'} ${selectedReviewIds.value.length} 条？`)) return;
  busy.value = 'review-batch';
  try {
    await api(`/spaces/${active.value.id}/reviews/batch`, {
      method: 'POST',
      body: JSON.stringify({ ids: selectedReviewIds.value, status, comment: `批量${status === 'approved' ? '批准' : '退回'}` }),
    });
    selectedReviewIds.value = [];
    await Promise.all([loadReviews(), loadNotifications()]);
    notice.value = `已批量${status === 'approved' ? '批准' : '退回'}。`;
  } catch (e) { error.value = errorText(e); } finally { busy.value = ''; }
}

async function addReviewComment(record: ReviewRecord): Promise<void> {
  if (!active.value) return;
  const body = (commentDrafts.value[record.id] || '').trim();
  if (!body) return;
  try {
    await api(`/spaces/${active.value.id}/reviews/${record.id}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
    commentDrafts.value[record.id] = '';
    await Promise.all([loadReviews(), loadNotifications()]);
  } catch (e) { error.value = errorText(e); }
}

async function confirmAiMark(record: ReviewRecord, confirmed: boolean): Promise<void> {
  if (!active.value) return;
  try {
    await api(`/spaces/${active.value.id}/reviews/${record.id}/ai-confirm`, { method: 'POST', body: JSON.stringify({ confirmed }) });
    await Promise.all([loadReviews(), loadNotifications()]);
    notice.value = confirmed ? 'AI 标记已确认；内容变更后需重新确认。' : '已取消 AI 标记确认。';
  } catch (e) { error.value = errorText(e); }
}

async function exportGit(snapshot: Snapshot): Promise<void> {
  if (!active.value) return;
  const branch = window.prompt('导出到哪个 Git 分支？', 'publish');
  if (!branch) return;
  busy.value = `git-export-${snapshot.snapshotId}`;
  error.value = '';
  try {
    const data = await api<{ export: GitExportResult }>(`/spaces/${active.value.id}/snapshots/${snapshot.snapshotId}/git-export`, {
      method: 'POST',
      body: JSON.stringify({ branch, message: `publish ${active.value.slug}` }),
    });
    gitExports.value[snapshot.snapshotId] = data.export;
    notice.value = `Git 导出完成：${data.export.branch} @ ${data.export.commit.slice(0, 8)}`;
  } catch (e) { error.value = errorText(e); } finally { busy.value = ''; }
}

async function refreshSpace(): Promise<void> {
  if (!active.value) return;
  const data = await api<Space>(`/spaces/${active.value.id}`);
  active.value = data;
  snapshots.value = data.snapshots || [];
  receipts.value = data.receipts || [];
}

function togglePage(path: string): void {
  if (pages.value.find((p) => p.path === path)?.private) return;
  selectedPaths.value = selectedPaths.value.includes(path)
    ? selectedPaths.value.filter((p) => p !== path)
    : [...selectedPaths.value, path].sort();
}

async function savePages(): Promise<void> {
  if (!active.value) return;
  busy.value = 'save-pages';
  error.value = '';
  try {
    await api(`/spaces/${active.value.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ pageAllowlist: selectedPaths.value }),
    });
    await refreshSpace();
    notice.value = '选页已保存；发布前请运行检查。';
  } catch (e) { error.value = errorText(e); } finally { busy.value = ''; }
}

async function saveSettings(): Promise<void> {
  if (!active.value) return;
  busy.value = 'save-settings';
  error.value = '';
  try {
    const reviewerIds = draftReviewers.value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    await api(`/spaces/${active.value.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        visibility: draftVisibility.value,
        theme: draftTheme.value,
        strictReview: draftStrictReview.value,
        reviewerIds,
        baseUrl: draftBaseUrl.value,
      }),
    });
    await refreshSpace();
    notice.value = '空间设置已保存。';
  } catch (e) { error.value = errorText(e); } finally { busy.value = ''; }
}

async function createSpace(): Promise<void> {
  error.value = '';
  try {
    const created = await api<Space>('/spaces', {
      method: 'POST',
      body: JSON.stringify(createForm.value),
    });
    showCreate.value = false;
    createForm.value = { name: '', slug: '', visibility: 'private', theme: 'auto', strictReview: false };
    await loadSpaces();
    await selectSpace(created.id);
  } catch (e) { error.value = errorText(e); }
}

async function deleteSpace(): Promise<void> {
  if (!active.value) return;
  busy.value = 'delete';
  try {
    await api(`/spaces/${active.value.id}`, { method: 'DELETE' });
    showDelete.value = false;
    active.value = null;
    await loadSpaces();
    notice.value = '空间已删除；审计记录与历史快照仍保留在 data/publish。';
  } catch (e) { error.value = errorText(e); } finally { busy.value = ''; }
}

async function runCheck(): Promise<void> {
  if (!active.value) return;
  busy.value = 'check';
  error.value = '';
  try {
    const data = await api<{ report: CheckReport }>(`/spaces/${active.value.id}/check`, {
      method: 'POST',
      body: JSON.stringify({ externalLinks: externalLinks.value }),
    });
    report.value = data.report;
    await loadReviews();
    notice.value = data.report.status === 'pass' ? '检查通过，可以发布。' : data.report.status === 'warn' ? '检查有警告，发布时需要确认。' : '检查存在阻断项，请先修复。';
  } catch (e) { error.value = errorText(e); } finally { busy.value = ''; }
}

async function submitReviews(): Promise<void> {
  if (!active.value) return;
  busy.value = 'submit-review';
  try {
    const data = await api<{ records: ReviewRecord[] }>(`/spaces/${active.value.id}/reviews/submit`, {
      method: 'POST',
      body: JSON.stringify({ paths: selectedPaths.value }),
    });
    reviews.value = data.records;
    notice.value = '已把选中页当前内容 hash 提交审阅；内容再改需重新提交。';
  } catch (e) { error.value = errorText(e); } finally { busy.value = ''; }
}

async function decideReview(record: ReviewRecord, status: 'approved' | 'rejected'): Promise<void> {
  if (!active.value) return;
  try {
    await api(`/spaces/${active.value.id}/reviews/${record.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
    await loadReviews();
    notice.value = status === 'approved' ? '已批准。' : '已退回。';
  } catch (e) { error.value = errorText(e); }
}

async function buildSnapshot(confirmWarnings = false): Promise<void> {
  if (!active.value) return;
  if (report.value?.status === 'block') { error.value = '检查存在阻断项，不能构建。'; tab.value = 'checks'; return; }
  if (report.value?.status === 'warn' && !confirmWarnings) {
    const ok = window.confirm(`检查有 ${report.value.counts.warn} 个警告，仍要发布吗？未批准页可能被排除。`);
    if (!ok) return;
    confirmWarnings = true;
  }
  busy.value = 'build';
  error.value = '';
  buildProgress.value = 0;
  buildPhase.value = '等待构建';
  tab.value = 'snapshots';
  try {
    const response = await apiFetch(`${API_BASE}/publish/spaces/${active.value.id}/snapshots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ confirmWarnings, externalItems: report.value?.items || [] }),
    });
    if (!response.ok || !response.body) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || '构建请求失败');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split('\n\n');
      buffer = chunks.pop() || '';
      for (const chunk of chunks) {
        const event = /event: ([^\n]+)/.exec(chunk)?.[1];
        const dataLine = /data: (.+)/s.exec(chunk)?.[1];
        if (!event || !dataLine) continue;
        const payload = JSON.parse(dataLine) as { percent?: number; phase?: string; message?: string; error?: string; messageText?: string; statusCode?: number };
        if (event === 'progress') {
          buildProgress.value = payload.percent || 0;
          buildPhase.value = payload.message || payload.phase || '';
        } else if (event === 'done') {
          buildProgress.value = 100;
          buildPhase.value = '快照已发布';
          await refreshSpace();
          await loadPreview();
          notice.value = `发布完成：${(payload as { snapshotId?: string }).snapshotId}`;
        } else if (event === 'error') {
          throw new Error(payload.error || '构建失败');
        }
      }
    }
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = '';
  }
}

async function loadPreview(pageSlug = previewPage.value): Promise<void> {
  if (!active.value) return;
  try {
    const query = pageSlug ? `?pageSlug=${encodeURIComponent(pageSlug)}` : '';
    const response = await apiFetch(`${API_BASE}/publish/spaces/${active.value.id}/preview${query}`);
    if (!response.ok) throw new Error('预览不可用');
    previewHtml.value = await response.text();
    if (currentSnapshot.value) {
      const manifest = await api<{ manifest: { pages: Array<{ slug: string; title: string; path: string }> } }>(`/spaces/${active.value.id}/snapshots/${currentSnapshot.value.snapshotId}`);
      previewPages.value = manifest.manifest.pages;
      if (!pageSlug) previewPage.value = previewPages.value[0]?.slug || '';
    }
  } catch { previewHtml.value = ''; }
}

function switchPreviewPage(slug: string): void {
  previewPage.value = slug;
  void loadPreview(slug);
}

async function loadSnapshots(): Promise<void> {
  if (!active.value) return;
  const data = await api<{ snapshots: Snapshot[] }>(`/spaces/${active.value.id}/snapshots`);
  snapshots.value = data.snapshots;
  const receiptsData = await api<{ receipts: BuildReceipt[] }>(`/spaces/${active.value.id}/receipts`);
  receipts.value = receiptsData.receipts;
}

async function rollback(snapshot: Snapshot): Promise<void> {
  if (!active.value) return;
  if (!window.confirm(`确认回滚到 ${snapshot.snapshotId}？当前发布指针会切换，旧快照不会删除。`)) return;
  busy.value = 'rollback';
  try {
    await api(`/spaces/${active.value.id}/rollback`, { method: 'POST', body: JSON.stringify({ snapshotId: snapshot.snapshotId }) });
    await loadSnapshots();
    await loadPreview();
    notice.value = `已回滚到 ${snapshot.snapshotId}`;
  } catch (e) { error.value = errorText(e); } finally { busy.value = ''; }
}

async function loadDiff(): Promise<void> {
  if (!active.value || !currentSnapshot.value || !compareAgainst.value) return;
  try {
    const data = await api<{ diff: DiffResult }>(`/spaces/${active.value.id}/snapshots/${currentSnapshot.value.snapshotId}/diff?against=${encodeURIComponent(compareAgainst.value)}`);
    diff.value = data.diff;
  } catch (e) { error.value = errorText(e); }
}

async function createToken(): Promise<void> {
  if (!active.value) return;
  busy.value = 'token';
  try {
    const data = await api<{ token: string; record: ShareToken }>(`/spaces/${active.value.id}/share-tokens`, {
      method: 'POST',
      body: JSON.stringify({ ttlMinutes: tokenTtl.value, maxUses: tokenMaxUses.value }),
    });
    issuedToken.value = data.token;
    issuedTokenExpiry.value = data.record.expiresAt;
    await loadTokens();
    notice.value = 'Token 已签发；关闭后无法再次查看明文。';
  } catch (e) { error.value = errorText(e); } finally { busy.value = ''; }
}

async function revokeToken(token: ShareToken): Promise<void> {
  if (!active.value || !window.confirm('撤销后该链接立即失效，确认？')) return;
  try {
    await api(`/spaces/${active.value.id}/share-tokens/${token.id}`, { method: 'DELETE' });
    await loadTokens();
  } catch (e) { error.value = errorText(e); }
}

function copyText(text: string): void {
  if (!text) return;
  navigator.clipboard?.writeText(text).then(() => { notice.value = '已复制到剪贴板。'; }).catch(() => { notice.value = '复制失败，请手动选择文本。'; });
}

function openPublic(): void {
  if (!publicUrl.value) return;
  window.open(publicUrl.value, '_blank', 'noopener');
}

function openPage(path: string): void {
  if (!path) return;
  globalThis.dispatchEvent(new CustomEvent('karpathy:jump-vault', { detail: { path } }));
}

function downloadReceipt(receipt: BuildReceipt): void {
  const blob = new Blob([JSON.stringify(receipt, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${receipt.buildId}.json`;
  link.click();
  URL.revokeObjectURL(url);
}

function openTokenPanel(): void {
  showTokenPanel.value = true;
  void loadTokens();
}

function closeTokenPanel(): void {
  showTokenPanel.value = false;
  issuedToken.value = '';
  issuedTokenExpiry.value = '';
}

function levelLabel(level: CheckItem['level']): string {
  return level === 'block' ? '阻断' : level === 'warn' ? '警告' : '通过';
}

function formatTime(value?: string): string {
  if (!value) return '—';
  return new Date(value).toLocaleString();
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

onMounted(async () => {
  await loadSpaces();
  if (!active.value) await loadPages();
});
</script>

<template>
  <div class="publish-page">
    <aside class="space-rail" aria-label="发布空间列表">
      <div class="rail-head">
        <div>
          <p class="eyebrow">Publishing</p>
          <h1>发布空间</h1>
        </div>
        <button class="primary-btn" type="button" @click="showCreate = true">新建</button>
      </div>
      <StateBlock v-if="loading" state="loading" loading-text="正在加载发布空间…" compact />
      <StateBlock
        v-else-if="!spaces.length"
        state="empty"
        empty-title="还没有发布空间"
        empty-desc="空间只保存选页和发布配置，正文仍在本地 vault。"
        compact
      />
      <button
        v-for="space in spaces"
        :key="space.id"
        type="button"
        class="space-card"
        :class="{ active: active?.id === space.id }"
        @click="selectSpace(space.id)"
      >
        <span class="space-icon"><NavIcons name="globe" :size="20" /></span>
        <span class="space-main">
          <strong>{{ space.name }}</strong>
          <span class="space-meta">{{ space.visibility === 'public' ? '公开' : space.visibility === 'unlisted' ? '受限链接' : '未发布' }} · {{ space.state.snapshotCount }} 个快照</span>
        </span>
        <span class="dot" :class="space.visibility" />
      </button>
    </aside>

    <main class="publish-main">
      <div v-if="error" class="banner error" role="alert">{{ error }}<button type="button" @click="error = ''">关闭</button></div>
      <div v-if="notice" class="banner success" role="status">{{ notice }}<button type="button" @click="notice = ''">关闭</button></div>

      <StateBlock
        v-if="!active"
        state="empty"
        class="publish-empty"
        empty-title="从一个发布空间开始"
        empty-desc="选择要公开的页面，运行链接、密钥与隐私检查，然后生成可回滚、可审计的只读快照。"
      >
        <template #action>
          <button class="primary-btn" type="button" @click="showCreate = true">新建发布空间</button>
        </template>
      </StateBlock>

      <section v-else class="workspace">
        <header class="workspace-head">
          <div>
            <div class="title-line"><h2>{{ active.name }}</h2><span class="badge" :class="active.visibility">{{ active.visibility }}</span></div>
            <p class="url-line"><code>{{ publicUrl }}</code><button type="button" class="link-btn" @click="copyText(publicUrl)">复制</button><button type="button" class="link-btn" @click="openPublic">打开</button></p>
          </div>
          <div class="head-actions">
            <button type="button" class="ghost-btn" :disabled="!active.state.currentSnapshotId" @click="loadPreview()">预览</button>
            <button type="button" class="ghost-btn" @click="openTokenPanel">访问 Token</button>
            <button type="button" class="primary-btn" :disabled="buildDisabled" @click="buildSnapshot()">
              {{ busy === 'build' ? '发布中…' : '发布快照' }}
            </button>
          </div>
        </header>

        <nav class="tabs" aria-label="发布工作台分区">
          <button type="button" :class="{ active: tab === 'pages' }" @click="tab = 'pages'">选页 <span class="count">{{ selectedPaths.length }}</span></button>
          <button type="button" :class="{ active: tab === 'checks' }" @click="tab = 'checks'">发布检查 <span class="count" :class="{ warn: report?.status === 'warn', block: report?.status === 'block' }">{{ report ? report.counts.warn + report.counts.block : '—' }}</span></button>
          <button type="button" :class="{ active: tab === 'snapshots' }" @click="tab = 'snapshots'; loadSnapshots()">快照 <span class="count">{{ active.state.snapshotCount }}</span></button>
          <button type="button" :class="{ active: tab === 'settings' }" @click="tab = 'settings'">设置</button>
        </nav>

        <section v-if="tab === 'pages'" class="panel split-panel">
          <div class="picker">
            <div class="panel-head">
              <div><p class="eyebrow">Allowlist</p><h3>选择发布页面</h3><p class="muted">只发布勾选页；私密页会在检查时被阻断。空选不会发布任何内容。</p><p class="selection-stats">已选 <b>{{ selectedStats.count }}</b> 页 · <b>{{ selectedStats.words.toLocaleString() }}</b> 字 · <b>{{ formatBytes(selectedStats.bytes) }}</b></p></div>
              <button type="button" class="primary-btn small" :disabled="busy === 'save-pages'" @click="savePages">{{ busy === 'save-pages' ? '保存中…' : '保存选页' }}</button>
            </div>
            <label class="search-box"><span>搜索</span><input v-model="fileSearch" type="search" placeholder="标题或路径" /></label>
            <div v-if="!pages.length" class="empty-inline">没有可发布的正式页面；请先在知识库编译页面。</div>
            <div v-for="group in groupedPages" :key="group.dir" class="page-group">
              <div class="group-title"><span>{{ group.dir }}</span><span>{{ group.items.length }}</span></div>
              <label v-for="page in group.items" :key="page.path" class="page-row" :class="{ 'is-private': page.private }">
                <input type="checkbox" :checked="selectedPaths.includes(page.path)" :disabled="page.private" @change="togglePage(page.path)" />
                <span class="page-copy"><strong>{{ page.title }}</strong><small>{{ page.path }} · {{ formatBytes(page.bytes) }} · {{ (page.words || 0).toLocaleString() }} 字</small></span>
                  <span v-if="page.private || page.frontmatter?.private === true || page.frontmatter?.visibility === 'private'" class="pill danger">私密·禁选</span>
              </label>
            </div>
          </div>
          <aside class="preview-panel">
            <div class="preview-head">
              <div><p class="eyebrow">Preview</p><h3>页面预览</h3></div>
              <div class="segmented" role="group" aria-label="预览宽度">
                <button type="button" :class="{ active: previewWidth === 'desktop' }" @click="previewWidth = 'desktop'">桌面</button>
                <button type="button" :class="{ active: previewWidth === 'mobile' }" @click="previewWidth = 'mobile'">375</button>
              </div>
            </div>
            <label v-if="currentSnapshot" class="select-line"><span>预览页</span><select :value="previewPage" @change="switchPreviewPage(($event.target as HTMLSelectElement).value)"><option value="">首页</option><option v-for="page in previewPages" :key="page.slug" :value="page.slug">{{ page.title }}</option></select></label>
            <div class="preview-frame" :class="previewWidth">
              <iframe v-if="previewHtml" :srcdoc="previewHtml" title="发布页面预览" sandbox="allow-scripts" />
              <div v-else class="empty-inline">发布后这里显示当前快照页面；也可以直接打开公开站点。</div>
            </div>
            <p class="hint">预览来自只读快照，不是编辑器中的实时正文。</p>
          </aside>
        </section>

        <section v-else-if="tab === 'checks'" class="panel">
          <div class="panel-head">
            <div><p class="eyebrow">Preflight</p><h3>发布检查</h3><p class="muted">检查链接、密钥、隐私、AI 标记、摘要与资源体积；外链检查默认关闭，开启后会做 SSRF 防护探测。</p></div>
            <div class="check-actions"><label class="toggle"><input v-model="externalLinks" type="checkbox" /> 探测外链</label><button type="button" class="primary-btn" :disabled="busy === 'check'" @click="runCheck">{{ busy === 'check' ? '检查中…' : '运行检查' }}</button></div>
          </div>
          <div v-if="report" class="report-summary" :class="report.status">
            <span class="report-dot" />
            <strong>{{ report.status === 'pass' ? '检查通过' : report.status === 'warn' ? '有警告，可确认发布' : '存在阻断项' }}</strong>
            <span>通过 {{ report.counts.pass }} · 警告 {{ report.counts.warn }} · 阻断 {{ report.counts.block }}</span>
            <span class="muted">生成于 {{ formatTime(report.generatedAt) }}</span>
          </div>
          <div v-if="report" class="check-list">
            <div v-for="item in report.items" :key="item.id + item.message" class="check-item" :class="item.level">
              <span class="level-pill">{{ levelLabel(item.level) }}</span>
              <div><strong>{{ item.title }}</strong><p>{{ item.message }}</p><small v-if="item.pagePath">{{ item.pagePath }}</small><small v-if="item.fixHint" class="fix">{{ item.fixHint }}</small><button v-if="item.pagePath" type="button" class="link-btn fix-link" @click="openPage(item.pagePath)">打开页面修复</button></div>
            </div>
          </div>
          <div v-else class="empty-inline">还没有检查结果。先保存选页，再运行检查。</div>
          <div class="review-block">
            <div class="panel-head"><div><p class="eyebrow">Review gate</p><h3>审阅队列</h3><p class="muted">严格模式要求每个选中页都有与当前内容 hash 匹配的批准；普通模式下 pending 页会被排除。</p></div><div class="check-actions"><span class="counts">待审 {{ reviewCounts.pending }} · 已批 {{ reviewCounts.approved }} · 退回 {{ reviewCounts.rejected }}</span><button type="button" class="ghost-btn" @click="submitReviews">提交选中页审阅</button></div></div>
            <div v-if="selectedReviewIds.length" class="review-batch">
              <span>已选 {{ selectedReviewIds.length }} 条</span>
              <button type="button" class="ghost-btn small" @click="batchDecide('approved')">批量批准</button>
              <button type="button" class="danger-link" @click="batchDecide('rejected')">批量退回</button>
            </div>
            <div v-if="!reviews.length" class="empty-inline">没有审阅记录。提交后由空间审阅人批准。</div>
            <div v-for="record in reviews" :key="record.id" class="review-row">
              <label class="review-check"><input type="checkbox" :checked="selectedReviewIds.includes(record.id)" @change="toggleReviewSelection(record.id)" /><span class="sr-only">选择 {{ record.path }}</span></label>
              <div class="review-main">
                <div class="review-title"><strong>{{ record.path }}</strong><small>{{ record.contentHash.slice(0, 18) }}… · {{ formatTime(record.submittedAt) }}<span v-if="record.reviewerName"> · {{ record.reviewerName }}</span></small></div>
                <div v-if="record.aiGenerated" class="ai-line">
                  <span class="badge warn">AI 生成</span>
                  <span v-if="record.aiConfirmedHash === record.contentHash" class="ok-text">已确认{{ record.aiConfirmedByName ? ` · ${record.aiConfirmedByName}` : '' }}</span>
                  <button v-else type="button" class="ghost-btn small" @click="confirmAiMark(record, true)">确认 AI 标记</button>
                  <button v-if="record.aiConfirmedHash === record.contentHash" type="button" class="link-btn" @click="confirmAiMark(record, false)">取消确认</button>
                </div>
                <div v-if="record.comments?.length" class="comment-list">
                  <p v-for="comment in record.comments" :key="comment.id"><strong>{{ comment.authorName }}</strong> {{ comment.body }} <small>{{ formatTime(comment.createdAt) }}</small></p>
                </div>
                <div class="comment-add">
                  <input v-model="commentDrafts[record.id]" type="text" placeholder="添加审阅评论…" @keyup.enter="addReviewComment(record)" />
                  <button type="button" class="ghost-btn small" @click="addReviewComment(record)">评论</button>
                </div>
              </div>
              <span class="status-pill" :class="record.status">{{ record.status === 'approved' ? '已批准' : record.status === 'rejected' ? '已退回' : '待审' }}</span>
              <div v-if="record.status === 'pending'" class="row-actions">
                <button type="button" class="ghost-btn small" @click="decideReview(record, 'approved')">批准</button>
                <button type="button" class="danger-link" @click="decideReview(record, 'rejected')">退回</button>
              </div>
            </div>
          </div>

          <div class="notification-block">
            <div class="panel-head"><div><p class="eyebrow">Inbox</p><h3>审阅通知</h3><p class="muted">提交、评论、AI 确认与审阅结果会写入站内通知。</p></div><button v-if="notificationUnread" type="button" class="ghost-btn small" @click="markNotificationsRead">全部已读 {{ notificationUnread }}</button></div>
            <div v-if="!notifications.length" class="empty-inline">暂无通知。</div>
            <div v-for="notification in notifications" :key="notification.id" class="notification-row" :class="{ unread: !notification.readAt }">
              <span class="notification-dot" />
              <div><p>{{ notification.message }}</p><small>{{ notification.actorName }} · {{ formatTime(notification.createdAt) }}<span v-if="notification.path"> · {{ notification.path }}</span></small></div>
            </div>
          </div>
        </section>

        <section v-else-if="tab === 'snapshots'" class="panel">
          <div v-if="busy === 'build' || buildProgress > 0" class="build-progress" aria-live="polite">
            <div class="progress-meta"><strong>{{ buildPhase || '构建中' }}</strong><span>{{ buildProgress }}%</span></div>
            <div class="progress-track"><span :style="{ width: `${buildProgress}%` }"></span></div>
            <p class="muted">构建在服务器锁内完成：冻结输入 → 渲染 → 原子封存 → 切换 current。失败不会产生新快照。</p>
          </div>
          <div class="panel-head">
            <div><p class="eyebrow">Snapshots</p><h3>快照历史</h3><p class="muted">快照只读、不可原地编辑；回滚只切换 current，不删除历史。</p></div>
            <button type="button" class="ghost-btn" @click="loadSnapshots">刷新</button>
          </div>
          <div v-if="!snapshots.length" class="empty-inline">还没有快照。保存选页并运行检查后发布第一条。</div>
          <div v-else class="snapshot-list">
            <article v-for="snapshot in snapshots" :key="snapshot.snapshotId" class="snapshot-row" :class="{ current: snapshot.isCurrent }">
              <div class="snap-main">
                <strong>{{ snapshot.snapshotId }}</strong>
                <span class="badge" :class="{ current: snapshot.isCurrent }">{{ snapshot.isCurrent ? 'current' : '历史' }}</span>
                <small>{{ snapshot.pageCount }} 页 · {{ formatTime(snapshot.createdAt) }}</small>
                <code>{{ snapshot.inputHash }}</code>
              </div>
              <div class="row-actions">
                <button type="button" class="ghost-btn small" @click="compareAgainst = snapshot.snapshotId; loadDiff()">与当前对比</button>
                <button type="button" class="ghost-btn small" :disabled="busy === `git-export-${snapshot.snapshotId}`" @click="exportGit(snapshot)">{{ busy === `git-export-${snapshot.snapshotId}` ? '导出中…' : '导出 Git' }}</button>
                <button v-if="!snapshot.isCurrent" type="button" class="ghost-btn small" @click="rollback(snapshot)">回滚到此</button>
              </div>
              <div v-if="gitExports[snapshot.snapshotId]" class="git-export-line">
                <small>Git：{{ gitExports[snapshot.snapshotId].branch }} @ {{ gitExports[snapshot.snapshotId].commit.slice(0, 8) }} · {{ gitExports[snapshot.snapshotId].fileCount }} 文件</small>
                <code>{{ gitExports[snapshot.snapshotId].repoPath }}</code>
              </div>
            </article>
          </div>
          <div v-if="diff" class="diff-box">
            <div class="panel-head"><div><strong>差异 {{ diff.from }} → {{ diff.to }}</strong><p class="muted">页面变更只按内容 hash 判断。</p></div><button type="button" class="link-btn" @click="diff = null">收起</button></div>
            <div class="diff-grid">
              <div><span>新增页</span><b>{{ diff.pagesAdded.length }}</b><small v-for="p in diff.pagesAdded" :key="p">{{ p }}</small></div>
              <div><span>删除页</span><b>{{ diff.pagesRemoved.length }}</b><small v-for="p in diff.pagesRemoved" :key="p">{{ p }}</small></div>
              <div><span>内容变更</span><b>{{ diff.pagesChanged.length }}</b><small v-for="p in diff.pagesChanged" :key="p">{{ p }}</small></div>
              <div><span>文件变更</span><b>{{ diff.filesChanged.length }}</b></div>
            </div>
          </div>
          <div class="receipt-block">
            <div class="panel-head"><div><p class="eyebrow">Build receipt</p><h3>构建回执</h3></div></div>
            <div v-if="!receipts.length" class="empty-inline">还没有构建回执。</div>
            <div v-for="receipt in receipts.slice(0, 6)" :key="receipt.buildId" class="receipt-row">
              <span class="status-pill" :class="receipt.error ? 'rejected' : 'approved'">{{ receipt.error ? '失败' : '成功' }}</span>
              <div><strong>{{ receipt.buildId }}</strong><small>{{ formatTime(receipt.startedAt) }} · {{ receipt.durationMs }} ms · {{ receipt.pageCount }} 页<span v-if="receipt.incremental"> · 复用 {{ receipt.incremental.reused }}/{{ receipt.incremental.total }}</span></small><p v-if="receipt.error" class="error-text">{{ receipt.error }}</p></div>
              <button type="button" class="ghost-btn small" @click="downloadReceipt(receipt)">下载 JSON</button>
            </div>
          </div>
        </section>

        <section v-else class="panel settings-panel">
          <div class="panel-head"><div><p class="eyebrow">Space settings</p><h3>空间设置</h3><p class="muted">修改可见性/主题后需要重新发布快照才会生效。</p></div><button type="button" class="primary-btn" :disabled="busy === 'save-settings'" @click="saveSettings">{{ busy === 'save-settings' ? '保存中…' : '保存设置' }}</button></div>
          <div class="settings-grid">
            <label><span>可见性</span><select v-model="draftVisibility"><option value="private">private · 不对外</option><option value="unlisted">unlisted · Token 访问</option><option value="public">public · 公开可读</option></select><small>private 空间不生成可访问站点；unlisted 需要分享 Token 才能打开。</small></label>
            <label><span>主题</span><select v-model="draftTheme"><option value="auto">auto · 跟随读者</option><option value="light">light</option><option value="dark">dark</option></select><small>主题写入快照，读者本地切换不改变快照。</small></label>
            <label class="check-label"><input v-model="draftStrictReview" type="checkbox" /><span>严格审阅（strictReview）</span><small>开启后任选中页未批准即阻断构建；关闭时 pending 页会被排除。</small></label>
            <label><span>审阅人 ID</span><input v-model="draftReviewers" type="text" placeholder="user-id, user-id2" /><small>管理员不受列表限制；普通用户需在此配置才能批准。</small></label>
            <label><span>公开站点根地址</span><input v-model="draftBaseUrl" type="url" placeholder="https://wiki.example.com" /><small>用于 sitemap.xml 的绝对 URL；留空则使用根相对路径。</small></label>
          </div>
          <div class="danger-zone" v-if="canManage">
            <strong>删除空间</strong>
            <p class="muted">删除后空间从列表消失，但快照和审计日志在 data/publish 保留，便于追溯。</p>
            <button type="button" class="danger-btn" @click="showDelete = true">删除此空间</button>
          </div>
        </section>
      </section>
    </main>

    <div v-if="showCreate" class="modal-backdrop" @click.self="showCreate = false">
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="create-title">
        <div class="modal-head"><div><p class="eyebrow">New space</p><h2 id="create-title">新建发布空间</h2></div><button type="button" class="link-btn" aria-label="关闭" @click="showCreate = false">关闭</button></div>
        <label><span>名称</span><input v-model="createForm.name" type="text" placeholder="例如：KarpathyWiki 公开页面" /></label>
        <label><span>slug</span><input v-model="createForm.slug" type="text" placeholder="karpathy-notes" /><small>2-64 位小写字母/数字/连字符，会成为 /p/&lt;slug&gt;/。</small></label>
        <div class="two-col">
          <label><span>可见性</span><select v-model="createForm.visibility"><option value="private">private</option><option value="unlisted">unlisted</option><option value="public">public</option></select></label>
          <label><span>主题</span><select v-model="createForm.theme"><option value="auto">auto</option><option value="light">light</option><option value="dark">dark</option></select></label>
        </div>
        <label class="check-label"><input v-model="createForm.strictReview" type="checkbox" /><span>严格审阅</span></label>
        <div class="modal-actions"><button type="button" class="ghost-btn" @click="showCreate = false">取消</button><button type="button" class="primary-btn" @click="createSpace">创建</button></div>
      </div>
    </div>

    <div v-if="showDelete" class="modal-backdrop" @click.self="showDelete = false">
      <div class="modal danger-modal" role="dialog" aria-modal="true" aria-labelledby="delete-title">
        <h2 id="delete-title">删除「{{ active?.name }}」？</h2>
        <p>空间会从列表移除；已发布快照与审计记录保留。此操作不可在 UI 恢复。</p>
        <div class="modal-actions"><button type="button" class="ghost-btn" @click="showDelete = false">取消</button><button type="button" class="danger-btn" @click="deleteSpace">确认删除</button></div>
      </div>
    </div>

    <div v-if="showTokenPanel" class="modal-backdrop" @click.self="showTokenPanel = false">
      <div class="modal wide" role="dialog" aria-modal="true" aria-labelledby="token-title">
        <div class="modal-head"><div><p class="eyebrow">Access token</p><h2 id="token-title">受限访问 Token</h2></div><button type="button" class="link-btn" @click="closeTokenPanel">关闭</button></div>
        <p class="muted">Token 只以摘要落库；明文只在这里显示一次。让访客打开 /p/&lt;slug&gt;/ 后粘贴，Token 不会进入 URL 或 history。使用次数为 1 时即一次性口令；兑换成功后签发短期会话 Cookie。</p>
        <div class="token-create">
          <label><span>有效期（分钟）</span><input v-model.number="tokenTtl" type="number" min="5" max="43200" /></label>
          <label><span>使用次数</span><input v-model.number="tokenMaxUses" type="number" min="0" max="1000" /><small>0 表示不限次数</small></label>
          <button type="button" class="primary-btn" :disabled="busy === 'token'" @click="createToken">{{ busy === 'token' ? '签发中…' : '签发' }}</button>
        </div>
        <div v-if="issuedToken" class="issued-token"><strong>只显示一次</strong><textarea readonly :value="issuedToken" /><div class="row-actions"><button type="button" class="ghost-btn small" @click="copyText(issuedToken)">复制 Token</button><small>过期：{{ formatTime(issuedTokenExpiry) }}</small></div></div>
        <div class="token-list">
          <div v-for="token in tokens" :key="token.id" class="token-row"><div><strong>{{ token.id.slice(0, 12) }}…</strong><small>{{ formatTime(token.createdAt) }} → {{ formatTime(token.expiresAt) }}<span v-if="token.lastUsedAt"> · 最近使用 {{ formatTime(token.lastUsedAt) }}</span><span> · 已用 {{ token.usedCount }}/{{ token.maxUses ?? '不限' }}</span></small></div><span class="status-pill" :class="token.active ? 'approved' : 'rejected'">{{ token.active ? '有效' : token.exhausted ? '已用尽' : token.revokedAt ? '已撤销' : '已过期' }}</span><button v-if="token.active" type="button" class="danger-link" @click="revokeToken(token)">撤销</button></div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.publish-page { display: grid; grid-template-columns: 288px minmax(0, 1fr); min-height: calc(100vh - 64px); color: var(--tk-text); background: var(--tk-base); }
.space-rail { border-right: 1px solid var(--tk-border); background: var(--tk-surface); padding: 22px 14px 32px; position: sticky; top: 0; height: calc(100vh - 64px); overflow: auto; }
.rail-head { display: flex; justify-content: space-between; gap: 12px; align-items: flex-start; padding: 0 8px 16px; }
.eyebrow { font-size: 12px; letter-spacing: .12em; text-transform: uppercase; color: var(--tk-text-2); margin: 0 0 4px; }
.rail-head h1 { font-size: 20px; margin: 0; }
.space-card { width: 100%; display: flex; gap: 10px; align-items: center; text-align: left; border: 1px solid transparent; background: transparent; color: var(--tk-text); border-radius: 12px; padding: 11px 10px; cursor: pointer; margin: 3px 0; }
.space-card:hover { background: var(--tk-surface-2); }
.space-card.active { background: var(--tk-surface-2); border-color: var(--tk-border); }
.space-icon { width: 32px; height: 32px; display: grid; place-items: center; border-radius: 9px; background: var(--tk-base); color: var(--tk-accent); flex: none; }
.space-main { display: flex; flex-direction: column; min-width: 0; flex: 1; }
.space-main strong { font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.space-meta { color: var(--tk-text-2); font-size: 11px; margin-top: 2px; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--tk-text-2); flex: none; }
.dot.public { background: #2f9e44; } .dot.unlisted { background: #d29922; } .dot.private { background: #8b949e; }
.rail-empty { padding: 20px 10px; color: var(--tk-text-2); font-size: 13px; }
.publish-main { padding: 26px clamp(16px, 3vw, 40px) 56px; min-width: 0; }
.banner { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 10px 14px; border-radius: 10px; margin-bottom: 14px; font-size: 13px; }
.banner.error { color: var(--on-badge-red-fg); background: var(--on-badge-red-bg); border: 1px solid var(--on-badge-red-fg); }
.banner.success { color: var(--on-badge-green-fg); background: var(--on-badge-green-bg); border: 1px solid var(--on-badge-green-fg); }
.banner button { border: 0; background: transparent; color: inherit; cursor: pointer; }
.workspace { max-width: 1320px; }
.workspace-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; padding-bottom: 20px; border-bottom: 1px solid var(--tk-border); }
.title-line { display: flex; align-items: center; gap: 10px; }
.title-line h2 { margin: 0; font-size: clamp(24px, 3vw, 34px); }
.url-line { display: flex; gap: 10px; align-items: center; margin: 8px 0 0; flex-wrap: wrap; }
.url-line code { font-size: 12px; color: var(--tk-text-2); background: var(--tk-surface); padding: 5px 8px; border-radius: 7px; }
.head-actions { display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
.tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--tk-border); margin: 18px 0; overflow: auto; }
.tabs button { border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--tk-text-2); padding: 11px 14px; cursor: pointer; white-space: nowrap; }
.tabs button.active { color: var(--tk-text); border-bottom-color: var(--tk-accent); font-weight: 650; }
.count { display: inline-grid; place-items: center; min-width: 20px; height: 20px; padding: 0 5px; margin-left: 4px; border-radius: 999px; background: var(--tk-surface-2); font-size: 11px; }
.count.warn { color: var(--on-badge-amber-fg); background: var(--on-badge-amber-bg); } .count.block { color: var(--on-badge-red-fg); background: var(--on-badge-red-bg); }
.panel { background: var(--tk-surface); border: 1px solid var(--tk-border); border-radius: 16px; padding: clamp(16px, 2.5vw, 24px); }
.panel-head { display: flex; justify-content: space-between; gap: 16px; align-items: flex-start; margin-bottom: 16px; }
.panel-head h3 { margin: 0 0 4px; font-size: 18px; }
.muted { color: var(--tk-text-2); font-size: 13px; line-height: 1.6; margin: 0; }
.split-panel { display: grid; grid-template-columns: minmax(0, 1.25fr) minmax(320px, .9fr); gap: 24px; }
.picker { min-width: 0; }
.search-box { display: flex; align-items: center; gap: 8px; border: 1px solid var(--tk-border); border-radius: 10px; padding: 0 10px; margin-bottom: 12px; }
.search-box span { font-size: 12px; color: var(--tk-text-2); }
.search-box input { border: 0; outline: 0; background: transparent; color: var(--tk-text); min-height: 40px; flex: 1; }
.selection-stats { margin: 10px 0 0; font-size: 12px; color: var(--tk-text-2); }
.selection-stats b { color: var(--tk-text); }
.page-row.is-private { opacity: .62; }
.page-group { margin: 14px 0; }
.group-title { display: flex; justify-content: space-between; padding: 8px 4px; color: var(--tk-text-2); font-size: 12px; border-bottom: 1px solid var(--tk-border); }
.page-row { display: flex; align-items: center; gap: 10px; padding: 9px 6px; border-radius: 8px; cursor: pointer; }
.page-row:hover { background: var(--tk-surface-2); }
.page-row input { width: 18px; height: 18px; accent-color: var(--tk-accent); }
.page-copy { display: flex; flex-direction: column; min-width: 0; flex: 1; }
.page-copy strong { font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.page-copy small { color: var(--tk-text-2); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pill { font-size: 10px; padding: 2px 6px; border-radius: 999px; background: var(--tk-surface-2); color: var(--tk-text-2); }
.pill.danger { color: var(--on-badge-red-fg); background: var(--on-badge-red-bg); }
.preview-panel { min-width: 0; border-left: 1px solid var(--tk-border); padding-left: 24px; }
.preview-head { display: flex; justify-content: space-between; gap: 12px; align-items: flex-start; margin-bottom: 12px; }
.preview-head h3 { margin: 0; font-size: 18px; }
.segmented { display: flex; border: 1px solid var(--tk-border); border-radius: 9px; overflow: hidden; }
.segmented button { border: 0; background: transparent; color: var(--tk-text-2); padding: 7px 10px; cursor: pointer; font-size: 12px; }
.segmented button.active { background: var(--on-cool-bg); color: var(--on-cool-fg); }
.select-line { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--tk-text-2); margin-bottom: 10px; }
.select-line select { min-height: 38px; border: 1px solid var(--tk-border); border-radius: 8px; background: var(--tk-base); color: var(--tk-text); padding: 6px 8px; }
.preview-frame { border: 1px solid var(--tk-border); border-radius: 12px; overflow: hidden; background: #fff; margin: 0 auto; transition: width .2s; }
.preview-frame.desktop { width: 100%; height: 520px; }
.preview-frame.mobile { width: 375px; max-width: 100%; height: 520px; }
.preview-frame iframe { width: 100%; height: 100%; border: 0; display: block; background: #fff; }
.empty-inline { color: var(--tk-text-2); font-size: 13px; padding: 22px 0; }
.hint { color: var(--tk-text-2); font-size: 11px; margin-top: 8px; }
.check-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; justify-content: flex-end; }
.toggle { display: flex; gap: 6px; align-items: center; font-size: 12px; color: var(--tk-text-2); }
.report-summary { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 12px 14px; border-radius: 10px; margin: 12px 0 16px; background: var(--tk-surface-2); font-size: 13px; }
.report-summary.pass { border-left: 4px solid var(--on-badge-green-fg); background: var(--on-badge-green-bg); } .report-summary.warn { border-left: 4px solid var(--on-badge-amber-fg); background: var(--on-badge-amber-bg); } .report-summary.block { border-left: 4px solid var(--on-badge-red-fg); background: var(--on-badge-red-bg); }
.report-dot { width: 9px; height: 9px; border-radius: 50%; background: #2f9e44; }
.report-summary.warn .report-dot { background: #d29922; } .report-summary.block .report-dot { background: #b42318; }
.check-list { display: grid; gap: 8px; max-height: 440px; overflow: auto; padding-right: 4px; }
.check-item { display: flex; gap: 10px; padding: 10px; border: 1px solid var(--tk-border); border-radius: 10px; background: var(--tk-base); }
.level-pill { flex: none; align-self: flex-start; font-size: 10px; padding: 3px 7px; border-radius: 999px; background: var(--on-badge-green-bg); color: var(--on-badge-green-fg); }
.check-item.warn .level-pill { background: var(--on-badge-amber-bg); color: var(--on-badge-amber-fg); } .check-item.block .level-pill { background: var(--on-badge-red-bg); color: var(--on-badge-red-fg); }
.check-item strong { font-size: 13px; } .check-item p { font-size: 12px; color: var(--tk-text-2); margin: 4px 0; line-height: 1.5; }
.check-item small { color: var(--tk-text-2); font-size: 11px; display: block; } .fix { margin-top: 3px; color: var(--tk-accent) !important; }
.fix-link { padding-left: 0; margin-top: 4px; }
.review-block, .receipt-block, .notification-block { margin-top: 28px; padding-top: 20px; border-top: 1px solid var(--tk-border); }
.notification-block { margin-top: 20px; }
.counts { font-size: 12px; color: var(--tk-text-2); }
.review-batch { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 8px 10px; margin-bottom: 6px; border-radius: 8px; background: var(--tk-surface-2); font-size: 12px; }
.review-row { display: flex; align-items: flex-start; gap: 10px; padding: 12px 0; border-bottom: 1px solid var(--tk-border); }
.review-check { flex: none; padding-top: 3px; }
.review-check input { width: 18px; height: 18px; accent-color: var(--tk-accent); }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.review-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.review-title { display: flex; flex-direction: column; gap: 2px; }
.review-title strong { font-size: 13px; } .review-main small { color: var(--tk-text-2); font-size: 11px; }
.ai-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 6px 8px; border-radius: 7px; background: var(--tk-surface-2); }
.ok-text { color: var(--on-badge-green-fg); background: var(--on-badge-green-bg); font-size: 11px; padding: 2px 6px; border-radius: 999px; }
.comment-list { display: grid; gap: 4px; padding-left: 2px; }
.comment-list p { margin: 0; font-size: 12px; line-height: 1.55; color: var(--tk-text); }
.comment-list p strong { color: var(--tk-accent); margin-right: 5px; }
.comment-add { display: flex; gap: 6px; align-items: center; }
.comment-add input { flex: 1; min-width: 0; min-height: 32px; border: 1px solid var(--tk-border); border-radius: 7px; background: var(--tk-base); color: var(--tk-text); padding: 5px 8px; font-size: 12px; }
.notification-row { display: flex; gap: 9px; align-items: flex-start; padding: 8px 0; border-bottom: 1px solid var(--tk-border); }
.notification-row p { margin: 0 0 2px; font-size: 12px; }
.notification-row small { color: var(--tk-text-2); font-size: 11px; }
.notification-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--tk-border); margin-top: 6px; flex: none; }
.notification-row.unread .notification-dot { background: var(--tk-accent); }
.status-pill { font-size: 11px; padding: 3px 8px; border-radius: 999px; background: var(--tk-surface-2); color: var(--tk-text-2); white-space: nowrap; }
.status-pill.approved { color: var(--on-badge-green-fg); background: var(--on-badge-green-bg); } .status-pill.rejected { color: var(--on-badge-red-fg); background: var(--on-badge-red-bg); } .status-pill.pending { color: var(--on-badge-amber-fg); background: var(--on-badge-amber-bg); }
.row-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.build-progress { padding: 14px; border: 1px solid var(--tk-border); border-radius: 12px; margin-bottom: 18px; background: var(--tk-base); }
.progress-meta { display: flex; justify-content: space-between; font-size: 13px; }
.progress-track { height: 7px; background: var(--tk-surface-2); border-radius: 99px; overflow: hidden; margin: 8px 0; }
.progress-track span { display: block; height: 100%; background: var(--tk-accent); transition: width .2s; }
.snapshot-list { display: grid; gap: 10px; }
.snapshot-row { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 14px; align-items: center; border: 1px solid var(--tk-border); border-radius: 12px; padding: 14px; background: var(--tk-base); }
.git-export-line { flex-basis: 100%; display: flex; flex-direction: column; gap: 2px; padding-top: 6px; border-top: 1px dashed var(--tk-border); }
.git-export-line code { font-size: 10px; color: var(--tk-text-2); word-break: break-all; }
.snapshot-row.current { border-color: var(--tk-accent); background: color-mix(in srgb, var(--tk-accent) 5%, var(--tk-base)); }
.snap-main { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.snap-main strong { font-family: var(--font-mono); font-size: 13px; } .snap-main small { color: var(--tk-text-2); font-size: 11px; }
.snap-main code { font-size: 10px; color: var(--tk-text-2); overflow: hidden; text-overflow: ellipsis; }
.badge { font-size: 10px; padding: 3px 7px; border-radius: 999px; background: var(--tk-surface-2); color: var(--tk-text-2); align-self: flex-start; }
.badge.public { color: var(--on-badge-green-fg); background: var(--on-badge-green-bg); } .badge.unlisted { color: var(--on-badge-amber-fg); background: var(--on-badge-amber-bg); } .badge.current { color: var(--on-cool-fg); background: var(--on-cool-bg); }
.diff-box { margin-top: 18px; border: 1px solid var(--tk-border); border-radius: 12px; padding: 14px; }
.diff-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; }
.diff-grid > div { display: flex; flex-direction: column; gap: 3px; padding: 10px; background: var(--tk-base); border-radius: 9px; }
.diff-grid span { font-size: 11px; color: var(--tk-text-2); } .diff-grid b { font-size: 20px; } .diff-grid small { font-size: 10px; color: var(--tk-text-2); word-break: break-all; }
.receipt-row { display: flex; gap: 12px; align-items: flex-start; padding: 10px 0; border-bottom: 1px solid var(--tk-border); }
.receipt-row > div { display: flex; flex-direction: column; gap: 2px; }
.receipt-row strong { font-family: var(--font-mono); font-size: 12px; } .receipt-row small { color: var(--tk-text-2); font-size: 11px; } .error-text { color: var(--danger-readable); font-size: 12px; }
.settings-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px; }
.settings-grid label, .modal label { display: flex; flex-direction: column; gap: 6px; font-size: 13px; }
.settings-grid label span, .modal label span { font-weight: 600; }
.settings-grid input, .settings-grid select, .modal input, .modal select { min-height: 42px; border: 1px solid var(--tk-border); border-radius: 9px; background: var(--tk-base); color: var(--tk-text); padding: 8px 10px; }
.settings-grid small, .modal small { color: var(--tk-text-2); font-size: 11px; line-height: 1.5; }
.settings-grid .check-label { flex-direction: row; align-items: flex-start; gap: 8px; padding-top: 28px; }
.check-label input { width: 18px; height: 18px; min-height: 18px; accent-color: var(--tk-accent); }
.danger-zone { margin-top: 28px; padding-top: 20px; border-top: 1px solid var(--tk-border); }
.danger-zone p { margin: 6px 0 12px; }
.primary-btn, .ghost-btn, .danger-btn { min-height: 40px; border-radius: 9px; border: 1px solid transparent; padding: 0 14px; font-size: 13px; cursor: pointer; }
.primary-btn { background: var(--on-cool-bg); color: var(--on-cool-fg); }
.primary-btn:disabled, .ghost-btn:disabled { opacity: .5; cursor: not-allowed; }
.ghost-btn { background: var(--tk-surface); border-color: var(--tk-border); color: var(--tk-text); }
.danger-btn { background: var(--on-danger-bg); color: var(--on-danger-fg); }
.small { min-height: 32px; padding: 0 10px; font-size: 12px; }
.link-btn, .danger-link { border: 0; background: transparent; color: var(--tk-accent); cursor: pointer; padding: 2px 4px; font-size: 12px; }
.danger-link { color: var(--danger-readable); }
.publish-empty { max-width: 640px; margin: 12vh auto; text-align: center; }
.publish-empty .state-title { font-size: 30px; margin: 8px 0; }
.publish-empty .state-desc { font-size: 14px; max-width: 580px; }
.modal-backdrop { position: fixed; inset: 0; z-index: 40; background: rgba(13, 17, 23, .55); display: grid; place-items: center; padding: 20px; }
.modal { width: min(560px, 100%); background: var(--tk-surface); border: 1px solid var(--tk-border); border-radius: 16px; padding: 22px; color: var(--tk-text); box-shadow: 0 24px 70px rgba(0,0,0,.28); }
.modal.wide { width: min(720px, 100%); max-height: 86vh; overflow: auto; }
.modal-head { display: flex; justify-content: space-between; gap: 16px; align-items: flex-start; margin-bottom: 14px; }
.modal-head h2 { margin: 0; font-size: 20px; }
.modal label { margin-bottom: 12px; }
.two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.modal-actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 18px; }
.danger-modal h2 { font-size: 22px; }
.token-create { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px; margin: 16px 0; }
.token-create label { flex: 1; min-width: 120px; margin: 0; }
.issued-token { padding: 12px; border: 1px solid var(--tk-accent); border-radius: 10px; background: color-mix(in srgb, var(--tk-accent) 6%, var(--tk-surface)); margin-bottom: 14px; }
.issued-token textarea { width: 100%; min-height: 64px; margin: 8px 0; background: var(--tk-base); color: var(--tk-text); border: 1px solid var(--tk-border); border-radius: 8px; padding: 8px; font-family: var(--font-mono); font-size: 11px; }
.token-list { display: grid; gap: 8px; }
.token-row { display: flex; gap: 10px; align-items: center; border-top: 1px solid var(--tk-border); padding-top: 9px; }
.token-row > div { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.token-row strong { font-family: var(--font-mono); font-size: 12px; } .token-row small { color: var(--tk-text-2); font-size: 11px; }
:deep(.nav-icon) { color: inherit; }
@media (max-width: 1100px) { .publish-page { grid-template-columns: 240px minmax(0,1fr); } .split-panel { grid-template-columns: 1fr; } .preview-panel { border-left: 0; padding-left: 0; border-top: 1px solid var(--tk-border); padding-top: 18px; } .settings-grid { grid-template-columns: 1fr; } }
@media (max-width: 900px) { .publish-page { display: block; } .space-rail { position: static; height: auto; border-right: 0; border-bottom: 1px solid var(--tk-border); } .space-card { display: inline-flex; width: auto; margin-right: 4px; } .publish-main { padding: 18px 14px 40px; } .workspace-head { flex-direction: column; } .head-actions { justify-content: flex-start; } .snapshot-row { flex-direction: column; align-items: flex-start; } .diff-grid { grid-template-columns: repeat(2, 1fr); } .two-col { grid-template-columns: 1fr; } }
</style>
