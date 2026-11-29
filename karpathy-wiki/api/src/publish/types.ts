// 发布子系统公共类型（四期 PUB-M1 ~ PUB-M8 的实现契约）
// 为什么独立文件：后端构建器、检查器、路由与前端类型都引用同一组字段，避免散落字符串。

export type PublishVisibility = 'public' | 'unlisted' | 'private';

/** 发布空间：只保存元数据与 allowlist，不复制页面正文。 */
export interface SpaceRecord {
  schemaVersion: 1;
  id: string;
  name: string;
  slug: string;
  visibility: PublishVisibility;
  /** 站点主题；auto 表示跟随读者系统主题。 */
  theme: 'auto' | 'light' | 'dark';
  /** vault 相对路径，例如 concepts/llm-wiki.md；空数组表示“未选即不发布”。 */
  pageAllowlist: string[];
  /** true 时任一选中页未批准/已失效都会阻断构建；false 时未批准页被排除。 */
  strictReview: boolean;
  /** 创建者；鉴权关闭时为 local-system。 */
  ownerId: string;
  ownerName: string;
  /** 允许审阅的成员 id；admin 不受此列表限制。 */
  reviewerIds: string[];
  /** 公开站点绝对根地址，例如 https://wiki.example.com；用于 sitemap 绝对 URL。 */
  baseUrl?: string;
  createdAt: string;
  updatedAt: string;
  /** 软删除时间；目录保留用于审计。 */
  deletedAt?: string;
}

export interface ReviewComment {
  id: string;
  authorId: string;
  authorName: string;
  body: string;
  createdAt: string;
}

export interface ReviewRecord {
  id: string;
  path: string;
  contentHash: string;
  status: 'pending' | 'approved' | 'rejected';
  submittedBy: string;
  submittedByName: string;
  submittedAt: string;
  reviewerId?: string;
  reviewerName?: string;
  decidedAt?: string;
  comment?: string;
  /** 提交时页面是否声明 ai_generated，用于工作台逐条确认。 */
  aiGenerated?: boolean;
  /** 已人工确认的 AI 标记内容 hash；内容变更后自动失效。 */
  aiConfirmedHash?: string;
  aiConfirmedBy?: string;
  aiConfirmedByName?: string;
  aiConfirmedAt?: string;
  comments?: ReviewComment[];
}

export interface ReviewStoreFile {
  schemaVersion: 1;
  records: ReviewRecord[];
}

export type CheckLevel = 'pass' | 'warn' | 'block';

export interface CheckItem {
  id: string;
  level: CheckLevel;
  pagePath?: string;
  title: string;
  message: string;
  fixHint?: string;
  /** 检查项是否参与确定性 manifest；外链观测不参与。 */
  deterministic: boolean;
}

export interface CheckReport {
  schemaVersion: 1;
  spaceId: string;
  generatedAt: string;
  status: CheckLevel;
  items: CheckItem[];
  counts: { pass: number; warn: number; block: number };
}

export interface ManifestPage {
  path: string;
  slug: string;
  title: string;
  hash: string;
  visibility: PublishVisibility;
  bytes: number;
  words: number;
}

export interface ManifestFile {
  path: string;
  hash: string;
  bytes: number;
}

export interface PublishManifest {
  schemaVersion: 1;
  snapshotId: string;
  spaceId: string;
  inputHash: string;
  compiler: { name: string; version: string; configHash: string };
  source: { selectedContentHash: string; pageCount: number };
  navigationHash?: string;
  pages: ManifestPage[];
  checks: Array<{ id: string; status: CheckLevel; count: number }>;
  files: ManifestFile[];
}

export interface SnapshotSummary {
  snapshotId: string;
  spaceId: string;
  inputHash: string;
  pageCount: number;
  createdAt: string;
  manifestHash: string;
  isCurrent: boolean;
}

export interface BuildReceipt {
  schemaVersion: 1;
  buildId: string;
  spaceId: string;
  snapshotId: string;
  inputHash: string;
  operatorId: string;
  operatorName: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  pageCount: number;
  sizeBytes: number;
  warningConfirmed: boolean;
  externalChecks: CheckItem[];
  incremental?: { rendered: number; reused: number; total: number };
  log: string[];
  error?: string;
}

export interface CurrentPointer {
  schemaVersion: 1;
  snapshotId: string;
  switchedAt: string;
  operatorId: string;
  operatorName: string;
}

export interface ShareTokenRecord {
  id: string;
  spaceId: string;
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
  createdBy: string;
  createdByName: string;
  /** 0/undefined 表示不限次数；1 表示一次性口令。 */
  maxUses?: number;
  usedCount: number;
  usedAt?: string;
  lastUsedAt?: string;
}

export interface ShareTokenStoreFile {
  schemaVersion: 1;
  records: ShareTokenRecord[];
}

export type PublishNotificationType = 'review-submitted' | 'review-decided' | 'review-comment' | 'ai-confirmed';

export interface PublishNotification {
  id: string;
  spaceId: string;
  type: PublishNotificationType;
  recipientId: string;
  actorId: string;
  actorName: string;
  reviewId?: string;
  path?: string;
  message: string;
  createdAt: string;
  readAt?: string;
}

export interface PublishNotificationStoreFile {
  schemaVersion: 1;
  records: PublishNotification[];
}

export interface GitExportResult {
  repoPath: string;
  branch: string;
  commit: string;
  snapshotId: string;
  fileCount: number;
  message: string;
  reused: boolean;
}

export interface PublishActor {
  id: string;
  name: string;
  role: 'admin' | 'space_owner' | 'reviewer' | 'operator' | 'reader';
}
