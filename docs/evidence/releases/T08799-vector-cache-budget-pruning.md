# T08799 向量缓存预算自适应与 3072 维打分优化

- 日期：2026-12-13
- 范围：`karpathy-wiki/api/src/search/sqlite-index.ts`、`api/test/vector-recall-cache.test.ts`、`api/test/vector-recall-bench.test.ts`、`api/scripts/vector-recall-highdim-bench.ts`
- 数据：全部为固定种子合成向量，临时库落 `os.tmpdir()`，不调用任何 embedding 服务
- 环境：Windows / Node 24.14.0；压测进程固定单核（亲和性 128）并设为 High。同机有 Java/qemu 持续负载，绝对毫秒数只能同负载 A/B 比较

## 1. 预算悬崖的修复

原实现只认 `WIKI_VECTOR_CACHE_MAX_MB`，未设置时固定 128MB。3072 维每条缓存占用 12,300 bytes，128MiB 只够约 10,912 条；20,800 条会整目录不缓存、逐行扫，P50 从百毫秒级退化到 1.8 秒。

现在未显式设置环境变量时：

1. 用 `SELECT dim, COUNT(*) FROM chunk_vecs GROUP BY dim` 估算库内全部向量常驻所需字节（单条 `dim*4 + 12`，含范数/分块号/路径摊销）；
2. 需求不超过 128MB 时保持 128MB；
3. 超过时按 `需求 × 1.25` 向上取整到 MB，最高 512MB；
4. 同一目录/同一预算只告警一次，例如 `[vector-cache] 自动预算 305MB（库内需求 244.0MB，默认 128MB）`；
5. `WIKI_VECTOR_CACHE_MAX_MB=0` 或任意显式值仍然完全优先，显式 0 继续强制不缓存。

预算在目录创建或 `vec_gen` 换代时重算，查询热路径不重复做聚合查询；`applyPendingVecOps` 的增量预算也走同一口径。

## 2. 默认值评估：固定 128 / 固定 256 / 自适应

| 策略 | 3072×10,400（122MB） | 3072×20,800（244MB） | 代价 |
|---|---|---|---|
| 固定 128MB | 命中，余量约 6MB | 不缓存，流式扫 P50≈1.8s | 小库省内存，大库无感退化 |
| 固定 256MB | 命中 | 命中但只剩约 12MB，路径/临时分配容易顶穿 | 所有用户常驻 256MB，小库浪费一倍 |
| 自适应 128MB 起、25% 余量、512MB 上限 | 128MB | 305MB | 小库不变，大库按需提升；超过 512MB 仍告警并流式退化 |

结论：采用自适应。固定 256MB 既不能覆盖 20,800 条的 244MB 需求（加上路径/临时分配仍可能超），又让只有几百条向量的个人库多占一倍内存；自适应是唯一同时照顾两端的策略。512MB 上限是产品取舍：再高就把个人机内存当向量库用，超出部分宁可流式扫描并明确告警。

## 3. 3072 维打分优化

默认路径仍走完整余弦，不做 ANN/候选剪枝：

- 2048 维以下保持原逐维循环，小规模逐条测试的精确相等口径不变；
- 2048 维且向量数 ≥4096 时走 `scoreMatrixUnrolled()`：4 路累加拆开点积依赖链，并按 `limit` 维护小顶堆，不再给 `count` 条候选各建一个对象；
- 浮点求和顺序与逐维循环不同，但仍是完整维度、完整余弦；bench 的 top-10 与暴力扫描重合率实测 100%；
- `WIKI_VECTOR_UNROLL=0` 可强制回逐维循环，仅用于同负载 A/B。

同负载 A/B（同一份 3072×10,400 矩阵，先后跑两条路径，各 60 次采样）：

| 路径 | P50 | P95 |
|---|---:|---:|
| 4 路累加 + 小顶堆 | 132.2ms | 193.7ms |
| 逐维循环 + keepTopK | 260.8ms | 418.7ms |

约 2.0× 提升。机器负载较高，绝对值高于安静窗口；T06812 在较安静窗口测得逐维循环 P50 114.5ms / P95 120.4ms，按同比例推算 4 路路径有希望进入 100ms 内，但本轮没有在真正空闲的机器上复现，因此不写成已达标。

## 4. 候选剪枝评估（未采用）

评估过「前 512 维粗排留 8192/9216 条 → 前 1024 维重排留 4096 条 → 完整 3072 维精排」：

- 合成随机向量 top-10 与暴力扫描最低重合率只有 90%，刚好踩验收线；真实向量若在前缀维高度并列，风险更高；
- 加速不稳定：负载高时精排 4096×3072 仍要 12.6M 次乘法，实测 P50 133ms，并不比 4 路完整打分稳定更快。

结论：不把近似剪枝作为默认路径发布；相关实验代码已移除，只在本文保留评估结论。后续若要做 ANN，应走独立索引/量化方案，而不是在前缀上赌召回。

## 5. 复测数据

### 3072 维 × 10,400 条

- 缓存：121.99MB，预算 128MB，`oversizeScans=0`，`hits=140`，`rebuilds=1`
- 4 路路径：P50 132.2ms / P95 193.7ms（同负载 A/B）
- 逐维对照：P50 260.8ms / P95 418.7ms（同负载 A/B）
- top-10 重合率：100%（`VERIFY=1`，3 条查询对暴力扫描）

### 3072 维 × 20,800 条

- 自动预算：305MB（库内需求 244.0MB，默认 128MB，25% 余量）
- 缓存：243.99MB，`oversizeScans=0`，`hits=80`，`rebuilds=1`
- 4 路路径：P50 315.8ms / P95 576.1ms（同机高负载）
- 对照 T06812 旧口径（128MB、流式退路）：P50 1,785ms / P95 1,860.5ms
- 结论：预算自适应消除了流式悬崖；3072 维 2 万条的计算量仍超 100ms，属于已知上限，不是缓存失效。

### 其他档位/门禁

- 256 维 × 10,400：安静窗口 P50 8.7ms / P95 17.1ms，top-10 重合率 100%
- 2048 维 × 10,400：高负载 P50 122.5ms / P95 298.0ms，`oversizeScans=0`，top-10 重合率 100%
- 1536/2048/3072 已加入 `vector-recall-bench.test.ts` 的可选档，分别由 `WIKI_VECTOR_BENCH_1536/2048/3072=1` 开启；可选档上限放宽到 400/600ms，只用于咬住流式退化，绝对 100ms 口径用高维脚本人工复核
- `pnpm exec tsc --noEmit`、`tsc -p tsconfig.test.json --noEmit` 通过
- `vector-recall-cache.test.ts` 19 条通过；`vector-recall-incremental.test.ts` 9 条通过
- `vector-recall-bench.test.ts` 默认 256 档通过（固定单核 P95 17.1ms）

## 6. 复现命令

```powershell
cd D:\code\KarpathyWiki\karpathy-wiki\api
$env:DIM='3072'; $env:VECTORS='10400'; $env:SAMPLES='60'; $env:AB='1'
pnpm exec tsx scripts/vector-recall-highdim-bench.ts

$env:DIM='3072'; $env:VECTORS='20800'; $env:SAMPLES='60'; Remove-Item Env:\AB
pnpm exec tsx scripts/vector-recall-highdim-bench.ts
```

`AB=1` 在同一份矩阵上先后跑 4 路与逐维两条路径；`VERIFY=1` 额外用暴力扫描核对 top-K 重合率。

## 7. 已知上限与后续

- 3072 维 × 10,400 条在负载较高的本机 P95 仍高于 100ms；4 路累加相对逐维约 2×，但单线程 JS 的 32M 次乘加仍是瓶颈。
- 2 万条档位即使缓存命中，P95 仍为数百毫秒；预算自适应只消除 1.8 秒级流式悬崖，不改变打分计算量。
- 后续应评估 worker 并行（SharedArrayBuffer + 同步等待）或 WASM SIMD；两者都能保持完整余弦，不需要牺牲召回率。已建派生子任务承接。
- 本轮未改 AI 配置、未调用真实 embedding；真实分布下的 top-K 并列与 tie-break 仍依赖 T06812 的真实 key/vault。

## 8. 后续进展（T08819，2026-12-13）

T08819 已落地 worker_threads + SharedArrayBuffer 完整余弦并行路径，仍不做近似剪枝：

- 矩阵 `data`/`norms` 改为 SharedArrayBuffer，6 个 worker 分片执行与 4 路展开相同的点积顺序，主线程 `Atomics.wait` 同步等待并归并各分片精确 top-K；
- 3072×10,400 同负载 A/B：并行 P50 39.5ms / P95 66.3ms，单线程 4 路 135.7/207.2ms，逐维 172.3/255.9ms；120 次采样 P95 83.7ms，top-10 逐条一致；
- 3072×20,800 普通优先级 P95 83.4–126.2ms（重负载取上限），High 优先级 44.5ms；2 万条档按 130ms 可接受上限记录；
- `WIKI_VECTOR_PARALLEL=0` 可完全回退单线程 4 路；worker 初始化失败 30s 后重试；
- WASM SIMD 因本机无 WAT/WASM 工具链、且需把矩阵迁入 WebAssembly.Memory 的架构成本，本轮记录为否决，不进入默认路径。

详见 `docs/evidence/releases/T08819-vector-parallel-scoring.md`。
