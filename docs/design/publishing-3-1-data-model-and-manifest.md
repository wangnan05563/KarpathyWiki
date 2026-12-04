# Publishing 3.1 数据模型与 Manifest 设计

> 四期任务：T06739（Space 数据模型 / ER 图与 DDL）、T06743（Manifest Schema）、T06755（Manifest 生成）。
> 实现位置：`karpathy-wiki/api/src/publish/types.ts`、`store.ts`、`manifest.ts`、`builder.ts`。
> 存储形态：本地优先（local-first），JSON 文件 + 目录约定；不引入数据库进程。下列 DDL 为未来迁移关系库时的等价 schema。

## 1. 实体关系

```mermaid
erDiagram
  SPACE ||--o{ SNAPSHOT : "冻结生成"
  SPACE ||--|| CURRENT : "当前指针"
  SPACE ||--o{ REVIEW : "审阅记录"
  SPACE ||--o{ SHARE_TOKEN : "分享凭据"
  SPACE ||--o{ BUILD_RECEIPT : "构建回执"
  SNAPSHOT ||--|| MANIFEST : "确定性清单"
  SNAPSHOT ||--o{ SITE_FILE : "只读站点"
  SPACE {
    string id PK
    string slug UK
    string name
    string visibility
    string theme
    string[] pageAllowlist
    boolean strictReview
    string ownerId
    string[] reviewerIds
  }
  SNAPSHOT {
    string snapshotId PK
    string inputHash
    string manifestHash
    int pageCount
    string createdAt
  }
  REVIEW {
    string id PK
    string path
    string contentHash
    string status
    string submittedBy
  }
  SHARE_TOKEN {
    string id PK
    string tokenDigest UK
    string expiresAt
    string revokedAt
  }
  BUILD_RECEIPT {
    string buildId PK
    string snapshotId
    int durationMs
    int pageCount
    int sizeBytes
  }
  CURRENT {
    string snapshotId FK
    string switchedAt
    string operatorId
  }
```

关键约束：

- 一个 Space 只有一个 `current.json` 指针；回滚只改指针，不复制或改写快照。
- `snapshotId = snap-<inputHash 前 20 位>`；同 `inputHash` 构建复用已有快照，不重复封存。
- Review 的 `contentHash` 必须与当前页面归一化内容 hash 匹配；页面改动后旧批准自动失效。
- ShareToken 只落库 `tokenDigest`，明文仅签发响应返回一次；撤销/过期通过 `revokedAt/expiresAt` 判定。
- 快照目录和 `current` 分离；构建失败不触碰 `current` 与旧快照。

## 2. 本地存储布局

```text
<dataDir>/publish/
  spaces/<sp-id>/space.json
  spaces/<sp-id>/reviews.json
  spaces/<sp-id>/share-tokens.json
  spaces/<sp-id>/current.json
  spaces/<sp-id>/snapshots/<snap-id>/
    manifest.json
    site/{index.html,pages/*.html,assets/*,search-index.json}
  spaces/<sp-id>/receipts/builds/<build-id>.json
  spaces/<sp-id>/build.lock
  receipts/idempotency.json
  audit.log
  token-secret.key
```

空间软删除保留目录、快照和审计，只从列表隐藏；不物理删除历史证据。

## 3. 关系库等价 DDL

```sql
CREATE TABLE publish_space (
  id              VARCHAR(64) PRIMARY KEY,
  slug            VARCHAR(64) NOT NULL UNIQUE,
  name            VARCHAR(80) NOT NULL,
  visibility      VARCHAR(16) NOT NULL CHECK (visibility IN ('public','unlisted','private')),
  theme           VARCHAR(16) NOT NULL CHECK (theme IN ('auto','light','dark')),
  page_allowlist  JSON NOT NULL,
  strict_review   BOOLEAN NOT NULL DEFAULT TRUE,
  owner_id        VARCHAR(64) NOT NULL,
  owner_name      VARCHAR(120) NOT NULL,
  reviewer_ids    JSON NOT NULL,
  created_at      TIMESTAMP NOT NULL,
  updated_at      TIMESTAMP NOT NULL,
  deleted_at      TIMESTAMP NULL
);

CREATE TABLE publish_snapshot (
  snapshot_id     VARCHAR(64) PRIMARY KEY,
  space_id        VARCHAR(64) NOT NULL REFERENCES publish_space(id),
  input_hash      CHAR(64) NOT NULL,
  manifest_hash   CHAR(64) NOT NULL,
  page_count      INTEGER NOT NULL,
  size_bytes      BIGINT NOT NULL,
  created_at      TIMESTAMP NOT NULL,
  UNIQUE (space_id, input_hash)
);

CREATE TABLE publish_review (
  id              VARCHAR(64) PRIMARY KEY,
  space_id        VARCHAR(64) NOT NULL REFERENCES publish_space(id),
  path            VARCHAR(512) NOT NULL,
  content_hash    CHAR(64) NOT NULL,
  status          VARCHAR(16) NOT NULL CHECK (status IN ('pending','approved','rejected')),
  submitted_by    VARCHAR(64) NOT NULL,
  reviewer_id     VARCHAR(64) NULL,
  comment         TEXT NULL,
  submitted_at    TIMESTAMP NOT NULL,
  decided_at      TIMESTAMP NULL
);
CREATE INDEX idx_review_space_path_hash ON publish_review(space_id, path, content_hash);

CREATE TABLE publish_share_token (
  id              VARCHAR(64) PRIMARY KEY,
  space_id        VARCHAR(64) NOT NULL REFERENCES publish_space(id),
  token_digest    CHAR(64) NOT NULL UNIQUE,
  created_by      VARCHAR(64) NOT NULL,
  created_at      TIMESTAMP NOT NULL,
  expires_at      TIMESTAMP NOT NULL,
  revoked_at      TIMESTAMP NULL,
  last_used_at    TIMESTAMP NULL
);

CREATE TABLE publish_current (
  space_id        VARCHAR(64) PRIMARY KEY REFERENCES publish_space(id),
  snapshot_id     VARCHAR(64) NOT NULL REFERENCES publish_snapshot(snapshot_id),
  switched_at     TIMESTAMP NOT NULL,
  operator_id     VARCHAR(64) NOT NULL
);

CREATE TABLE publish_build_receipt (
  build_id        VARCHAR(64) PRIMARY KEY,
  space_id        VARCHAR(64) NOT NULL REFERENCES publish_space(id),
  snapshot_id     VARCHAR(64) NOT NULL,
  input_hash      CHAR(64) NOT NULL,
  operator_id     VARCHAR(64) NOT NULL,
  started_at      TIMESTAMP NOT NULL,
  finished_at     TIMESTAMP NOT NULL,
  duration_ms     INTEGER NOT NULL,
  page_count      INTEGER NOT NULL,
  size_bytes      BIGINT NOT NULL,
  warning_confirmed BOOLEAN NOT NULL,
  external_checks JSON NOT NULL,
  log             JSON NOT NULL,
  error           TEXT NULL
);
```

## 4. Manifest Schema

Manifest 是快照内容的确定性清单。**不包含时间、buildId、操作者、Git SHA 或外链观测结果**；这些只在 build receipt。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "KarpathyWiki Publish Manifest v1",
  "type": "object",
  "required": ["schemaVersion", "snapshotId", "spaceId", "inputHash", "compiler", "source", "pages", "checks", "files"],
  "properties": {
    "schemaVersion": { "const": 1 },
    "snapshotId": { "type": "string", "pattern": "^snap-[a-f0-9]{20}$" },
    "spaceId": { "type": "string" },
    "inputHash": { "type": "string", "pattern": "^[a-f0-9]{64}$" },
    "compiler": {
      "type": "object",
      "required": ["name", "version", "configHash"],
      "properties": {
        "name": { "const": "karpathy-publish-markdown-v1" },
        "version": { "type": "string" },
        "configHash": { "type": "string" }
      }
    },
    "source": {
      "type": "object",
      "required": ["selectedContentHash", "pageCount"],
      "properties": {
        "selectedContentHash": { "type": "string" },
        "pageCount": { "type": "integer", "minimum": 1 }
      }
    },
    "pages": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["path", "slug", "title", "hash", "visibility", "bytes", "words"],
        "properties": {
          "path": { "type": "string" },
          "slug": { "type": "string" },
          "title": { "type": "string" },
          "hash": { "type": "string" },
          "visibility": { "enum": ["public", "unlisted"] },
          "bytes": { "type": "integer" },
          "words": { "type": "integer" }
        }
      }
    },
    "checks": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["id", "status", "count"],
        "properties": {
          "id": { "type": "string" },
          "status": { "enum": ["pass", "warn", "block"] },
          "count": { "type": "integer" }
        }
      }
    },
    "files": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["path", "hash", "bytes"],
        "properties": {
          "path": { "type": "string" },
          "hash": { "type": "string" },
          "bytes": { "type": "integer" }
        }
      }
    }
  }
}
```

### 4.1 哈希与确定性规则

1. **canonical JSON**：对象键递归按字典序排列，无多余空格；数组顺序保留。
2. **Markdown 归一化**：UTF-8、换行统一 `\n`、行尾空白清理；页面 hash 基于归一化内容。
3. **冻结输入**：`spaceId/slug/name/visibility/theme + 页面(path,slug,title,hash,visibility,bytes,words) + assets + compilerConfigHash + renderer` 组成的 canonical JSON 计算 `inputHash`。
4. **文件 hash**：对 `site/` 下每个文件按路径排序，逐个计算 SHA-256；manifest 自身不进入 `files`。
5. **检查摘要**：只纳入确定性检查（`deterministic: true`）；外链探测与时间性观测只写 receipt。
6. **复现实验**：同一 inputHash + 同一编译器版本两次构建，manifest 与 site 全部文件 SHA-256 必须一致（见 `test/publish.test.ts`）。

## 5. 与任务对应

| 任务 | 落点 |
| --- | --- |
| T06739 | 本文 ER 图、存储布局、DDL |
| T06743 | 本文 Manifest Schema、哈希规则 |
| T06752 | `builder.ts::freezePages` + `canonical.ts` |
| T06754 | `builder.ts` staging → rename、`makeReadonly` |
| T06755 | `manifest.ts::buildManifest` + `builder.ts` 落盘 |
| T06756 | `store.ts` idempotency + builder `finally` 清理 staging |
