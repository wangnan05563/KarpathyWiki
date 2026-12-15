# T06812 高维向量召回补测（真维度、合成向量）

- 日期：2026-12-13
- 机器：DESKTOP-G10O4NL（Windows，Node 24.14.0）
- 结论：1024/1536/2048 维万级命中缓存且 P95 <100ms；3072 维 × 10,400 条虽命中缓存，P95 仍为 120.4ms；3072 维 × 20,800 条超出 128MB 预算，退化为逐行扫，P50 1,785ms。

## 方法

- 使用 `karpathy-wiki/api/scripts/vector-recall-highdim-bench.ts`，在 `os.tmpdir()` 建独立 `wiki-index.db`。
- 每页 4 个 chunk，2,600 页 = 10,400 条向量；固定种子 `mulberry32(20261213)`，随机向量，不调用任何 embedding 服务。
- 每档 20 次预热 + 120 次热查询；另做 3072 维 × 20,800 条超预算档（2 次预热 + 5 次采样）。
- 为排除本机 qemu/Java 持续负载造成的调度尖峰，压测进程固定到单个逻辑 CPU（亲和性 128）并设为 High 优先级；同机生产服务未停。
- 临时库在脚本结束时删除；未改生产库、未改 AI 配置、未发起 embedding 调用。

## 复现命令

```powershell
cd D:\Code\KarpathyWiki\karpathy-wiki\api
$env:DIM='3072'; $env:VECTORS='10400'; $env:SAMPLES='120'; $env:WARMUP='20'; $env:TOP_K='20'
pnpm exec tsx scripts/vector-recall-highdim-bench.ts
```

需要可比的绝对值时，用 `Start-Process` 启动 `node --import tsx` 后设置 `ProcessorAffinity` 与 `PriorityClass='High'`，避免把机器负载当成算法退化。

## 实测

| 维度 | 向量数 | 缓存占用 | 预算 | oversizeScans | 热查询 P50 | 热查询 P95 | RSS |
|---|---:|---:|---:|---:|---:|---:|---:|
| 1024 | 10,400 | 40.74MB | 128MB | 0 | 33.7ms | 36.9ms | 168MB |
| 1536 | 10,400 | 61.06MB | 128MB | 0 | 48.2ms | 53.3ms | 209MB |
| 2048 | 10,400 | 81.37MB | 128MB | 0 | 66.8ms | 71.4ms | 251MB |
| 3072 | 10,400 | 121.99MB | 128MB | 0 | 114.5ms | 120.4ms | 344MB |
| 3072 | 20,800 | 0 | 128MB | 8 | 1,785ms | 1,860.5ms | 130MB |

原始 JSON 关键字段：

```json
{"dim":1024,"vectorsInDb":10400,"warmP50":33.7,"warmP95":36.9,"cacheMB":40.74,"oversizeScans":0}
{"dim":1536,"vectorsInDb":10400,"warmP50":48.2,"warmP95":53.3,"cacheMB":61.06,"oversizeScans":0}
{"dim":2048,"vectorsInDb":10400,"warmP50":66.8,"warmP95":71.4,"cacheMB":81.37,"oversizeScans":0}
{"dim":3072,"vectorsInDb":10400,"warmP50":114.5,"warmP95":120.4,"cacheMB":121.99,"oversizeScans":0}
{"dim":3072,"vectorsInDb":20800,"warmP50":1785,"warmP95":1860.5,"cacheMB":0,"oversizeScans":8}
```

## 判断

1. **缓存预算临界**：`bytesPerVector(3072) = 3072×4 + 8 + 4 = 12,300` bytes；128MiB 预算只能容纳约 `134,217,728 / 12,300 ≈ 10,912` 条。10,400 条刚好命中（余量约 6MB），20,800 条必然触发 `oversizeScans`，退化为每次查询读全表 BLOB。
2. **3072 维计算量**：即使缓存命中，3072 维 × 10,400 条的点积量是 1024 维档的 3 倍，P50 114.5ms、P95 120.4ms，超过 100ms 目标；这不是缓存失效，而是单线程 JS 打分吞吐不足。
3. **默认 128MB 的风险**：3072 维用户只要向量数超过约 1.09 万条，就会无感退化为 1.8 秒级查询；若产品要支持 3072 维 × 2 万条，仅缓存就需约 256MB（20,800×12,300≈255.8MB），且缓存后 P95 仍会高于 100ms。
4. **建议**：默认预算改为按库内 `dim×count` 自适应（并提示用户），同时为 3072 维单独评估降维、量化、SIMD/WASM 或候选剪枝；已建派生单 T08799 跟踪。

## 后续进展（T08799，2026-12-13）

- 预算自适应已落地：未显式设置 `WIKI_VECTOR_CACHE_MAX_MB` 时按 `dim×count` 估算，128MB 起、25% 余量、512MB 上限；3072×20,800 自动预算 305MB，`oversizeScans=0`，不再退化为 1.8 秒级流式扫。
- 3072 维默认路径改为 4 路累加 + limit 小顶堆，同负载 A/B 相对逐维循环约 2.0×；top-10 与暴力扫描重合率 100%。
- 前缀候选剪枝评估后未采用：合成随机向量 top-10 最低 90%，加速不稳定。详见 `T08799-vector-cache-budget-pruning.md`。
- 3072×10,400 在高负载本机 P95 仍高于 100ms；worker/SIMD 优化留给后续派生单，不在本文件伪标达标。

## 仍未覆盖

- 本文件的向量是固定种子随机向量，不是真实 embedding 输出；真实向量的聚集分布、top-K 并列与 tie-break 稳定性仍未验证。
- 用户提供的百炼 key 做单条 `text-embedding-v4` 探测返回 `401 invalid_api_key`，未获得真实向量；未继续批量调用，也未改配置。
- 生产库 `D:\UserData\Data_KarpathyWiki\data\wiki-index.db` 仍为 `chunks=0`、`chunk_vecs=0`，没有万级真实 vault 语料。
- 因此 T06812 仍保持 `todo + 【缺环境】`，不把本次合成补测当作验收完成。
