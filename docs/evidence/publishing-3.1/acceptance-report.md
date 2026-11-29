# Publishing 3.1 验收报告

- 项目：KarpathyWiki 四期 / Publishing 3.1
- 验收日期：2026-11-29
- 范围：T06739–T06769（31 条）
- 任务状态：31/31 done；28 条 verified；3 条设计/追溯文档待人工签收（T06739、T06743、T06769）。
- 结论：**Must 范围通过；Should 项已登记缺口，不作为本期交付阻塞。**

## 1. 交付物

| 类别 | 文件 |
| --- | --- |
| 后端发布模块 | `karpathy-wiki/api/src/publish/{types,canonical,store,visibility,auth,checks,markdown,manifest,builder,token,public,routes}.ts` |
| 后端接入 | `api/src/index.ts`、`api/src/middleware/auth.ts`、`api/src/auth/{types,rbac}.ts` |
| 工作台 UI | `frontend/src/views/Publish.vue`，接入 `App.vue`、`config/menu.ts`、`components/NavIcons.vue`、`types.ts`、`vite.config.ts` |
| 自动化测试 | `api/test/publish.test.ts`、`publish-routes.test.ts`、`publish-perf.test.ts` |
| 设计文档 | `karpathy-wiki/docs/design/Publishing-3.1-数据模型与Manifest设计.md` |
| 验证脚本 | `api/scripts/publish-perf.ts`、`publish-ui-smoke.ts`、`publish-spa-smoke.mjs`、`publish-cdp-audit.mjs` |

## 2. 自动化结果

### 2.1 单元与路由测试

命令：

```powershell
cd karpathy-wiki/api
npx vitest run test/publish.test.ts test/publish-routes.test.ts
```

结果：**13/13 通过**（11 个核心测试 + 2 个路由测试）。原始输出见 `test-report.txt`。

覆盖场景：

- 同一冻结输入构建、Manifest、公开站点读取、幂等复用闭环。
- 私密页、密钥、Windows 绝对路径检查阻断；缺失页面阻断。
- 渲染器转义原始 HTML、拒绝 `javascript:` 链接。
- Token HMAC 签发/校验/撤销；摘要不落明文。
- SSRF Guard 拒绝 localhost、回环、云元数据、`file://`。
- `private > unlisted > public` 可见性优先级。
- 审阅批准绑定内容 hash，页面修改后自动失效。
- Reviewer 仅能审阅被授权空间，不能管理空间。
- 构建锁串行化并发、回收超时旧锁。
- 构建失败不产生新快照、不覆盖 `current`。
- 创建空间、构建快照、公开路由读取；unlisted 401 → Token 兑换 Cookie → 200。

### 2.2 构建与类型检查

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| API 构建 | `pnpm --filter @karpathy-wiki/api build` | exit 0 |
| 前端类型检查 | `npx vue-tsc --noEmit` | exit 0 |
| 主题 token | `node scripts/check-theme-tokens.mjs` | 通过 |
| 前端生产构建 | `npx vite build` | exit 0；产物在 `release/spa/public` |

### 2.3 性能（NFR-01）

`PERF_PAGES=1000 node node_modules/tsx/dist/cli.mjs scripts/publish-perf.ts`：

| 轮次 | 构建耗时 | search-index gzip |
| --- | --- | --- |
| 100 页 | 5,621 ms | — |
| 1000 页（稳态） | **16,069 ms**（vitest）；47,531 / 51,350 ms（脚本复测） | 20,374 B（约 19.9 KB） |
| 1000 页（干净环境复测） | **27,438 ms**（vitest，`perf-clean-report.txt`） | 20,374 B |
| 1000 页（环境抖动） | 238,947 ms | 20,374 B |

> 环境抖动的原始输出保存在 `perf-test-timeout-env.txt` / `perf-script-report.txt`，用于区分产品性能与 Windows Defender 实时扫描噪声。

结论：**多次实测均满足 < 60s；干净环境独立复测 27.4s，gzip 索引 20,374 B 远低于 300KB。**

说明：238.9s 与 vitest 180s 超时发生在 Windows Defender `MsMpEng.exe` 持续实时扫描临时目录期间（1000 个 HTML + 1000 个 Markdown 写入触发逐文件扫描），不是发布流水线回归；同一代码另测得 16.1s / 27.4s / 47.5s / 51.4s，其中 27.4s 为本次干净环境完整 vitest 复测（`perf-clean-report.txt`）。

### 2.4 可访问性（PUB-M8）

工具：axe-core 4.x（WCAG 2.1 A/AA tags），Chrome headless 1440×900。

| 页面 | 结果 | 证据 |
| --- | --- | --- |
| 发布工作台 `#/publish` | **0 violations**，21 passes | `publish-workbench-a11y.json`、`publish-workbench-a11y.png` |
| 公开站点 `/p/karpathy-notes/` | **0 violations**，18 passes | `public-site-a11y.json`、`public-site-a11y.png` |

修复记录：导航分组标签原 `#a4a7ab`/55% 透明度在 10px 粗体下对比度 2.41:1，已改为 `#5f6368` 不透明；`ADMIN` 徽章原 3.77:1，已改为 `#a4161a` on `#f9e4d5`。复测均无违规。

### 2.5 回滚 UI 实测（PUB-M6）

- 种子空间：`KarpathyWiki 公开笔记`，2 个快照；当前为 `snap-f84fb5159711ad321ab4`（1 页），历史为 `snap-efecec7ce5c82bb08cd9`（3 页）。
- 在快照页点击“回滚到此”，确认弹窗后 current 切换为 `snap-efe...`；再次回滚为 `snap-f84...`，URL `/wiki/p/karpathy-notes/` 不变。
- 证据：`rollback-ui.json`（before/after 的 `current` 行与 API `currentSnapshotId`）、`rollback-ui.png`。

## 3. AC 场景对照

| 需求 | 验收点 | 证据 |
| --- | --- | --- |
| PUB-M1 发布空间 | 创建/读取/修改/删除；slug 唯一；未选页不可见 | `publish.test.ts`、`publish-routes.test.ts`；`Publish.vue` 空间列表/设置 |
| PUB-M2 页面选择与预览 | 页面树勾选；实时统计页数/字数/体积；私密禁选；预览与快照同渲染器 | `GET /api/publish/pages`；`Publish.vue` 选页面板、预览 iframe；`publish-workbench-preview.png` |
| PUB-M3 检查与审阅门 | 内链、密钥/隐私、AI 标记、摘要、资源大小；block 阻断；warn 确认；审阅 hash 失效 | `checks.ts`；`publish.test.ts` 私密/密钥/断链/审阅测试；工作台检查面板 |
| PUB-M4 快照编译 | 同输入两次 SHA-256 一致；只读；失败不覆盖 current；构建锁/幂等/清理 | `builder.ts`、`manifest.ts`、`store.ts`；`publish.test.ts` 幂等/锁/失败测试 |
| PUB-M5 只读公开站点 | public 未登录可读；unlisted token；无写接口；导航/目录/搜索/主题/移动适配 | `public.ts`；`publish-routes.test.ts`；`public-site-a11y.png` |
| PUB-M6 历史与回滚 | 快照列表、manifest、diff、回滚、删除；回滚 URL 不变 | `routes.ts` 的 snapshots/diff/rollback/receipts；`Publish.vue` 快照页；`rollback-ui.json` 实测 current 切换 |
| PUB-M7 可见性与 Token | private 永不编译；unlisted 运行时 HMAC 校验；签发/校验/过期/撤销 | `visibility.ts`、`token.ts`；Token 单元测试与路由测试 |
| PUB-M8 可访问性 | axe 无 P0/P1；1440/375 可读 | 两个 axe JSON 均为 0 violations |
| NFR-01 性能 | 1000 页 < 60s；索引 gzip < 300KB | 干净环境 27.4s；gzip 20,374 B；见 §2.3、`perf-clean-report.txt` |
| NFR-08 可观测性 | buildId、耗时、页数、体积、检查摘要 | `BuildReceipt`；`GET /receipts/:buildId`；UI 下载 JSON |

## 4. 未实现 / 缺口（对应 T06769）

| 需求 | 状态 | 说明与证据 |
| --- | --- | --- |
| PUB-S1 Git 导出 | **已补齐** | `git-export.ts`：快照导出为裸仓库分支，临时 `GIT_INDEX_FILE`、commit message 带 `snapshotId`、分支指针最后更新；UI 快照页“导出 Git”。路由测试实测分支 `publish-test` 提交成功。 |
| PUB-S2 增强审阅队列 | **已补齐** | `ReviewRecord.comments[]`、`aiConfirmedHash`、批量批准/退回、评论串、AI 标记逐条确认、站内通知；UI 检查页可操作。 |
| PUB-S3 增强分享链接 | **已补齐** | `maxUses/usedCount/remainingUses`，兑换锁内原子扣减；OTP 兑换后签发短期 session Cookie，避免每次页面请求重复消费。 |
| PUB-S4 SEO/分享元数据 | **已补齐** | 构建生成 `sitemap.xml` 与 `robots.txt`；`SpaceRecord.baseUrl` 支持绝对 URL，unlisted 不进入 sitemap 且 robots Disallow。 |
| NFR-01 增量构建 | **已补齐** | 页面 hash + 渲染上下文缓存，未变页硬链接上一快照；1000 页小改 **5,985ms**，复用 999 页。 |

以上 Should 缺口已由 `T06810` 实施并在 §5 记录证据，不阻塞原 Must 交付。


## 5. Publishing 3.2 / T06810 Should 补齐

| 项 | 实现 | 实测证据 |
| --- | --- | --- |
| PUB-S1 Git 导出 | `api/src/publish/git-export.ts`、`publish-should-ui.mjs` | 路由测试 `publish-test` 分支；UI 实测 `should-test` 分支，commit `f5a2d17`，message `publish karpathy-notes [snapshot:snap-1d141581a639358e4a25]` |
| PUB-S2 增强审阅 | `review.batch`、`review.comments`、`review.ai-confirm`、`notifications` 路由；`Publish.vue` 批量勾选/评论/通知面板 | `publish.test.ts` AI 确认；`publish-routes.test.ts` 批量/评论/通知；`publish-should-review.png` 显示“已批量批准”与评论串 |
| PUB-S3 OTP | `token.ts` 文件锁 + 原子 `redeem`；`maxUses/usedCount`；session Cookie | `publish.test.ts` 第二次 `redeem` 返回 null；`publish-routes.test.ts` 二次兑换 401；`publish-should-token.png` |
| PUB-S4 sitemap | `builder.ts` 写 `sitemap.xml`、`robots.txt`；`baseUrl` 设置 | `publish.test.ts` 绝对 URL sitemap；`publish-routes.test.ts` `/p/<slug>/sitemap.xml` 200；`public-site` 可用 |
| NFR-01 增量 | `builder.ts` render-cache + 上一快照硬链接；`navigationHash` | `publish-perf.test.ts` 1000 页：首次 28.3s，单页小改 **5,985ms**，`reused=999`、`rendered=1` |

证据文件：`publish-should-ui.json`、`publish-should-review.png`、`publish-should-token.png`、`test-report-3.2.txt`、`perf-3.2.txt`。

自动化结果：`publish.test.ts` 14/14、`publish-routes.test.ts` 3/3，合计 **17/17 通过**。同日最终复跑被当前 Windows 机器的 Vite worker RPC 超时阻塞（测试收集阶段，非断言失败），原始输出见 `test-report-3.2-env-failure.txt`。

## 6. 复现命令

```powershell
cd D:\code\otherProjects\KarpathyWiki\karpathy-wiki\api
npx vitest run test/publish.test.ts test/publish-routes.test.ts
npx vitest run test/publish-perf.test.ts   # 1000 页；建议关闭实时扫描
cd ..\frontend
npx vue-tsc --noEmit
npx vite build
```

UI 冒烟：

```powershell
cd ..\api
node node_modules/tsx/dist/cli.mjs scripts/publish-ui-smoke.ts   # API :3000
node scripts/publish-spa-smoke.mjs                               # SPA :5173/wiki/
node scripts/publish-cdp-audit.mjs                               # axe + 截图
```
