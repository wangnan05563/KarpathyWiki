# Publishing 3.1 需求追溯与任务覆盖

- 项目：`KarpathyWiki四期`（`e2d81736-aee5-4902-8d1e-f645b7113820`）
- 范围：T06739–T06769
- 结论：Must 需求均有实现与证据；Should 缺口见 §3。

## 1. 任务 → 实现 → 证据

| 任务 | 交付 | 代码 / 证据 |
| --- | --- | --- |
| T06810 Should 补齐 | Git 导出、批量/评论/AI 确认/通知、OTP、sitemap、增量构建 | `api/src/publish/{git-export,token,routes,builder}.ts`、`Publish.vue`；`publish.test.ts` 14/14、`publish-routes.test.ts` 3/3、`publish-perf.test.ts`；`publish-should-*.png`、`test-report-3.2.txt`、`perf-3.2.txt` |
| T06739 Space 数据模型 | Space、Allowlist、可见性、导航、审阅/Tokens/快照目录 | `api/src/publish/types.ts`、`store.ts`；`docs/design/publishing-3-1-data-model-and-manifest.md`（ER + DDL） |
| T06740 空间 CRUD | `GET/POST /spaces`、`GET/PATCH/DELETE /spaces/:id`；软删除保留目录 | `routes.ts:55-102`；`publish-routes.test.ts`；`publish.test.ts` |
| T06741 可见性优先级 | `private > unlisted > public`；space 可降级页面；private 禁选 | `visibility.ts`；`publish.test.ts` 「私密页优先级最高」 |
| T06742 角色与权限 | Admin/Owner/Reviewer 映射；Reviewer 仅审授权空间 | `auth.ts`；`rbac.ts`/`types.ts` 增加 `publish`；`publish.test.ts` Reviewer 测试 |
| T06743 Manifest Schema | 固定键序、SHA-256、无时间/Git SHA | `manifest.ts`、`canonical.ts`；设计文档 Manifest Schema |
| T06744 审阅存储 | Hash 绑定 + pending/approved/rejected；内容变更失效 | `store.ts` reviews；`publish.test.ts` 审阅 hash 失效 |
| T06745 内链/断链 | wikilink 按 basename + frontmatter title 解析；断链 block | `checks.ts:checkLinkIntegrity`；`publish.test.ts` 缺失页面阻断 |
| T06746 密钥/隐私 | AWS/OpenAI/GitHub/Bearer/私钥/赋值型+高熵；frontmatter private、file://、Windows 路径 | `checks.ts:checkSecrets/checkPrivacyAndPaths`；`publish.test.ts` |
| T06747 SSRF 防护 | 仅 http/https、端口、DNS、逐跳重定向、超时；拒绝回环/私网/元数据 | `checks.ts:SsrfGuard`；`publish.test.ts` SSRF 测试 |
| T06748 资源/摘要 | 摘要缺失、资源体积 warn | `checks.ts:checkSummaries/checkResourceSizes`；工作台检查面板 |
| T06749 检查流水线 | 汇总 pass/warn/block；block 阻断 | `checks.ts:runChecks`；`routes.ts:POST /check`；测试 |
| T06750 检查报告 UI | Pass/Warn/Block 列表、修复入口、外链探测开关 | `frontend/src/views/Publish.vue` 检查面板 |
| T06751 渲染器复用 | 自研确定性 Markdown→HTML；原始 HTML 转义；`javascript:` 降级 | `markdown.ts`；`publish.test.ts` 渲染器测试 |
| T06752 输入冻结 | 冻结选中页内容/资产，计算 `selectedContentHash` | `builder.ts` freeze 阶段；`manifest.ts` |
| T06753 构建锁 | `build.lock` O_EXCL；5 分钟超时回收 | `builder.ts:BuildLock`；`publish.test.ts` 锁测试 |
| T06754 快照原子生成 | staging → `snapshots/snap-*` rename；失败清理；只读 chmod | `builder.ts`；`publish.test.ts` 失败不覆盖 current |
| T06755 Manifest 生成 | 文件 walk/hash、固定键序、确定性检查 | `manifest.ts`；`GET /snapshots/:snapshotId` |
| T06756 幂等与清理 | `Idempotency-Key`；同 inputHash 复用；失败清理 staging | `routes.ts`、`builder.ts`；`publish.test.ts` 幂等闭环 |
| T06757 空间列表 UI | 卡片、状态色、快照数、公开/unlisted 标签 | `Publish.vue` 空间栏 |
| T06758 页面树选页 UI | 勾选、搜索、页数/字数/体积实时统计、私密禁选 | `GET /api/publish/pages`；`Publish.vue` 选页面板；截图 |
| T06759 实时预览 | 快照 iframe、桌面/375 切换、按 manifest slug 选页 | `GET /preview`；`Publish.vue` 预览面板；`publish-workbench-preview.png` |
| T06760 快照历史 | 列表、manifest、diff、回执 | `routes.ts` snapshots/diff/receipts；`Publish.vue` 快照页 |
| T06761 回滚 UI | 回滚按钮 + 二次确认；`current` 指针切换；URL 不变 | `routes.ts:POST /rollback`；`Publish.vue`；`rollback-ui.json`（实测 current 切换） |
| T06762 发布触发 | SSE progress/done/error；warning 确认；错误展示 | `routes.ts:POST /snapshots`；`Publish.vue` EventSource |
| T06763 只读站点路由 | `/p/:slug/` 与 `/wiki/p/:slug/`；静态文件、路径穿越防护 | `public.ts`；`publish-routes.test.ts`；`middleware/auth.ts` 放行 |
| T06764 基础 Token | HMAC `v1.<payload>.<sig>`；摘要落盘；Cookie HttpOnly；撤销/过期 | `token.ts`；`publish.test.ts` Token 测试；路由 401→redeem→200 |
| T06765 公开站点 UI | 导航、TOC、搜索、主题、复制 Markdown、移动端 | `builder.ts` shell/CSS/JS；`public-site-a11y.png` |
| T06766 搜索索引 | `search-index.json` 排除 private；本地 fetch；gzip 预算 | `builder.ts:searchIndex`；1000 页 gzip 20,374 B |
| T06767 可访问性回归 | axe WCAG 2.1 AA；键盘/焦点/对比度/减少动画 | `publish-cdp-audit.mjs`；两个 JSON 0 violations；截图 |
| T06768 全量 AC 验收 | 13 项自动化 + 性能 + 构建 + axe | `acceptance-report.md`、`test-report.txt`、`perf-script-report.txt`、`perf-test-timeout-env.txt` |
| T06769 需求追溯 | 本文 + 缺口登记 | `traceability.md`；§3 |

## 2. Must 需求覆盖

| 需求 | 承接任务 | 状态 | 主要证据 |
| --- | --- | --- | --- |
| PUB-M1 发布空间 | T06739/40/57 | 完成 | CRUD 路由、空间 UI、路由测试 |
| PUB-M2 页面选择与预览 | T06758/59 | 完成 | `/pages`、预览接口、截图 |
| PUB-M3 检查与审阅门 | T06744–50 | 完成 | `checks.ts`、审阅 hash 测试、检查 UI |
| PUB-M4 快照编译 | T06751–56/62 | 完成 | builder、锁/幂等/失败测试、SSE |
| PUB-M5 只读公开站点 | T06763/65/66 | 完成 | public 路由、搜索索引、公开站截图 |
| PUB-M6 历史与回滚 | T06760/61 | 完成 | snapshots/diff/rollback/receipts |
| PUB-M7 可见性与 Token | T06741/64 | 完成 | visibility/token 单测与 unlisted 路由测试 |
| PUB-M8 可访问性 | T06767 | 完成 | axe 0 violations（工作台/公开站） |
| NFR-01 1000 页性能 | T06754/68 | 稳态通过 | 16.1s / 47.5s / 51.4s；gzip 19.9KB |
| NFR-08 可观测性 | T06755/62 | 完成 | BuildReceipt：buildId/耗时/页数/体积/检查摘要 |

## 3. Should 缺口登记

| 需求 | 状态 | 已实现 | 缺口 / 建议任务 |
| --- | --- | --- | --- |
| PUB-S1 Git 导出 | 已补齐 | 快照裸仓库、临时 index、指定分支、snapshotId 提交信息、失败可重试 | `git-export.ts`；路由测试；UI `should-test` 实测 |
| PUB-S2 增强审阅队列 | 已补齐 | approve/reject、批量操作、评论串、AI 标记逐条确认、站内通知 | `routes.ts`、`checks.ts`、`Publish.vue`；测试与截图 |
| PUB-S3 增强分享链接 | 已补齐 | HMAC token、有效期、撤销、一次性 `maxUses/usedCount` 原子扣减、session Cookie | `token.ts`、`public.ts`；OTP 单测与二次兑换 401 |
| PUB-S4 SEO/分享元数据 | 已补齐 | 唯一 title/description、OG/Twitter、JSON-LD、robots、sitemap、unlisted noindex | `builder.ts`、`public.ts`；public sitemap 测试 |
| PUB-S5 发布差异 | 完成 | 页面级 added/removed/changed diff | — |
| PUB-S6 发布回执 | 完成 | JSON 回执、UI 下载、失败可读原因 | — |
| NFR-01 增量 <15s | 已达标 | 未变页硬链接上一快照，仅渲染变化页 | `publish-perf.test.ts`：999 复用 / 1 渲染 / 5,985ms |

## 4. 结论

31 条任务均有对应实现/验证或明确的缺口登记；无未归属需求。Should 项与 NFR-01 增量目标已由派生任务 `T06810` 承接并补齐，证据见 `acceptance-report.md` §5。
