# 四期 UI 审计第三轮：T07569 / T08718 缓存失效回归

- 日期：2026-12-10
- 环境：隔离副本 `D:\code\kw_ui_fix_20261210`（API 3100 + Vite 5174），样例 vault 仅两页：`entities/mcp.md`（对照页）、`entities/audit-temp.md`（待删除页）
- 被测行为：页面质量清洗「AI 分析 → 批量删除 → 自动刷新」

## 缺陷链路

`POST /api/data-clean/delete` → `deleteFiles()` 用 `fs.unlink` 直接改盘，不推进 `VaultService` 版本号 → 页面签名仍按旧 revision 复用 → 紧随其后的 `GET /api/data-clean/pages` 命中旧扫描缓存，界面短暂显示已删除的页面，需等 chokidar 补版本号才恢复。

补丁：`api/src/data-clean/quality-scanner.ts` 新增 `invalidateSnapshotAfterDiskMutation()`，在 `archiveFiles` / `deleteFiles` / `renameFile` 成功改盘后调用 `resetPageSnapshot()`。

## UI 实测结果（真实点击，headless Chromium）

`T07569-r3-result.json`：

- 删除前页面总数 `2`
- AI 分析结果徽标 `批量删除 (1)`（只命中 `entities/audit-temp.md`）
- 确认弹窗点击「永久删除」→ `DELETE /api/data-clean/delete` 返回 `200`
- 删除后**首次** `GET /api/data-clean/pages?fields=lean` 立即只返回 `["entities/mcp.md"]`
- 页面总数自动变为 `1`，表格中不再出现 `audit-temp.md`

截图：

- `T07569-r3-before.png`：删除前两页
- `T07569-r3-ai-result.png`：AI 分析出「冗余 1」，批量删除按钮出现
- `T07569-r3-confirm.png`：永久删除确认框
- `T07569-r3-after-delete.png`：删除后总数 1、仅剩 `mcp.md`，提示「已永久删除 1 个文件」

## 自动化回归

- `pnpm exec vitest run test/quality-scanner.test.ts`：6/6 通过（新增「删除后立即扫描」「归档后立即扫描」两条）
- 反向验证：临时把 `deleteFiles` 的失效调用短路为 `if (false && ...)`，删除用例按预期失败，证明用例能捕获该缺陷；随后已还原
- `pnpm exec tsc --noEmit`：无报错
