# T06811 · SEA 首装无配置落默认配置验证（2026-12-13）

## 结论

`v0.1.202612131` 已修复并真机验证：当安装目录与用户数据目录都不存在 `config.json` 时，SEA 打包版首次启动会生成默认配置，并打印“未找到任何既有配置，已生成默认配置”。

## 代码与版本

- 修复提交：`80abc93 fix(config): SEA 首装无配置时落默认配置并留日志 (T06811)`
- 版本：`0.1.202612131`
- 安装包：`KarpathyWiki-Setup-v0.1.202612131.exe`
- 安装包大小：32,141,578 bytes
- 安装包 SHA256：`EDDDC4B8F037687472D62812C6419FAE674E2920A56653C0F5D5AFC9D296333C`

## 隔离验证

- 测试根目录：`%TEMP%\kw4-legacy-test-g10`（验证后已卸载并删除）
- 安装方式：`/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /TASKS="" /DIR=<临时 app 目录>`
- 安装退出码：`0`
- 启动环境：隔离 `LOCALAPPDATA`，目录为空，安装目录内也无 `config.json`

关键输出：

```text
[配置] 未找到任何既有配置，已生成默认配置：...\L1\KarpathyWiki\config.json
[启动] Karpathy-Wiki 打包模式，清理残留端口...
{"level":30,... "msg":"Server listening at http://127.0.0.1:3000"}
```

落盘结果：

- `L1\KarpathyWiki\config.json` 存在，5,728 bytes
- SHA256：`1F0A28D8BD50F975B43645E0CFE97DAF58D9C46B6C10E1E832B87F3B7DC4BA4B`

## 关联验证

- API `tsc --noEmit` 通过
- `config-path-anchoring.test.ts` 的 F（读盘失败可观测）与 G（legacy 迁移）两组共 6 条通过
- 全量该测试文件中的 E 组依赖真实 vault 页面，当前机器 vault 为空，仍会因 `expected 0 to be greater than 0` 失败；与本次配置落盘修复无关

## 发布

- 一键发布脚本退出码：`0`
- 部署目录：`release\spa\public_live_1797105494102`
- 健康检查：`http://localhost:3000/health -> ok`
- SPA：`http://localhost:3000/wiki/ -> 200`
- GitHub Release：https://github.com/wangnan05563/KarpathyWiki/releases/tag/0.1.202612131
