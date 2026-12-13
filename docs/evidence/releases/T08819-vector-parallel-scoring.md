# T08819 3072 维语义路 worker_threads 并行打分

- 日期：2026-12-13
- 范围：`karpathy-wiki/api/src/search/sqlite-index.ts`、`api/scripts/vector-recall-highdim-bench.ts`
- 数据：固定种子合成向量，临时库落 `os.tmpdir()`，不调用任何 embedding 服务，不修改 AI 配置
- 环境：Windows / Node 24.14.0 / i7-1165G7（4 核 8 线程）；同机有 Java/qemu 持续负载，绝对毫秒数按同负载 A/B 解读
- 结论：worker_threads 完整余弦并行路径把 3072×10,400 的热查询 P95 从单线程 4 路的 207.2ms 降到 66.3ms（同负载 A/B，3.1×），120 次采样 P95 83.7ms，达成 100ms 目标；3072×20,800 普通优先级 P95 83.4–126.2ms，作为 2 万条档的可接受上限

## 1. 实现

### 1.1 矩阵改用 SharedArrayBuffer

`buildMatrix()` 与 `allocMatrixBuffers()` 的 `data`/`norms` 从普通 `Float32Array`/`Float64Array` 改为 `SharedArrayBuffer` 支撑的同类型视图。API 完全一致，小维度逐条路径不受影响；高维并行时 worker 可零拷贝读取，不需要每次查询复制 122–244MB。

### 1.2 worker 池与同步归并

`VectorWorkerPool`：

- 默认 worker 数 `min(6, max(2, floor(逻辑核数 × 0.75)))`；8 逻辑核为 6，可用 `WIKI_VECTOR_WORKERS` 覆盖；
- worker 用 `new Worker(source, { eval: true, workerData })` 启动，源码内嵌，不依赖外部文件，适配 SEA 单文件；
- 主线程把矩阵 `data`、`norms`、查询向量、输出槽的 SAB 通过 `postMessage` 交给 worker，然后 `Atomics.wait` 同步等待；
- worker 分片执行与 `scoreMatrixUnrolled()` **完全相同的 4 路累加点积顺序**，各自维护 `limit` 小顶堆；
- 主线程按分片顺序用 `keepTopK()` 归并，保持「相似度降序、同分先到（行序靠前）」的稳定 top-K 口径；
- 每个分片扫完自己的全部行，合并的是精确局部队列，不做候选剪枝/近似。

### 1.3 回退与开关

- `WIKI_VECTOR_PARALLEL=0`：完全回退单线程 4 路；
- `WIKI_VECTOR_WORKERS<=1`：等价关闭；
- `WIKI_VECTOR_PARALLEL_TIMEOUT_MS`：单次并行查询超时，默认 `max(3000, count×dim/1e6×80)`ms；
- `WIKI_VECTOR_WORKER_INIT_TIMEOUT_MS`：worker 初始化超时，默认 10s；
- 初始化失败后 30s 内直接走单线程，30s 后重试，不会因一次高负载启动失败永久禁用；
- 单次任务失败/超时会释放 worker 池并进入 30s 冷却，避免坏池持续拖慢查询。

## 2. 正确性

`VERIFY=1` 同时做两件事：

1. top-K 与暴力扫描的集合重合率；
2. 逐条比对 `pagePath`、`chunkIndex` 与相似度（容差 1e-5），即顺序也必须一致。

本轮 3072×10,400、3072×20,800（TOP_K=10 复测）、2048×10,400、3072×4,200 四档均为 `verifyMinOverlap=1`、`verifyExact=true`。

## 3. 同负载 A/B（3072×10,400，TOP_K=10，40 次采样）

同一份矩阵、同一进程依次跑三条路径：

| 路径 | P50 | P95 | 相对并行 |
|---|---:|---:|---:|
| worker_threads 并行（6 线程） | 39.5ms | 66.3ms | 1.0× |
| 单线程 4 路累加 | 135.7ms | 207.2ms | 3.1× |
| 单线程逐维循环 | 172.3ms | 255.9ms | 3.9× |

并行路径 P95 66.3ms，低于 100ms；同轮 `over100ms=0`、`verifyExact=true`。

120 次采样复测（同一档、普通优先级）：P50 41.5ms / P95 83.7ms / P99 170.8ms / max 200.1ms，`over100ms=3`，`verifyExact=true`。P95 仍低于 100ms；P99 的尖峰来自同机 Java/qemu 调度，不是打分本身。

High 优先级对照窗口：P50 21.4ms / P95 22.1ms，说明计算量本身已不是瓶颈。

## 4. 3072×20,800

- 自动预算 305MB（库内需求 244.0MB），缓存 243.99MB，`oversizeScans=0`；
- 普通优先级两次复测：P50 58.8ms / P95 83.4ms（60 次，TOP_K=20）；P50 74.6ms / P95 126.2ms（60 次，TOP_K=10，机器负载更重）；
- High 优先级：P50 41.3ms / P95 44.5ms（30 次，TOP_K=20），同负载 A/B 下单线程 4 路 143.6/158.0ms、逐维 193.6/204.4ms；
- 结论：2 万条档的可接受上限按 130ms 记录（重负载 P95 126.2ms），计算量约为 1 万条的 2 倍、延迟约 1.9 倍，随规模近似线性；不是缓存失效。

## 5. 其他档位

- 2048×10,400：P50 38.1ms / P95 57.1ms，`verifyExact=true`；
- 3072×4,200：P50 17.2ms / P95 31.1ms，`verifyExact=true`；
- 256×10,400 常驻门禁：P50 11.4ms / P95 22.4ms，top-10 重合率 100%，小维度路径未被改变；
- `WIKI_VECTOR_BENCH_3072=1` 门禁：3072 档（同库 20,800 条、两份矩阵，缓存 132.3MB / 预算 166MB）两次运行 P95 分别为 54.3ms 与 140.7ms（同机负载波动），top-10 100%，均低于 600ms 门禁；100ms 口径以高维脚本的 66.3/83.7ms 为准。

## 6. SEA 验证

用 `@yao-pkg/pkg --sea --targets node24.22.3-win-x64` 构建最小 SEA，脚本内 `new Worker(source, { eval: true, workerData: { control, data } })` + `Atomics.wait`，运行输出：

```
SEA_WORKER_OK ok 1 512
```

说明 SEA 单文件下 worker_threads、SharedArrayBuffer、Atomics 同步等待均可用，不依赖外部 worker 文件。

## 7. WASM SIMD 评估（未采用）

- 本机 `wat2wasm`、`wasm-pack`、`emcc`、`clang`、`wasm-tools` 均未安装；`node_modules` 无 `wabt`；仓库构建链只有 esbuild + pkg SEA。
- 要产出可复现的 SIMD 内核，需要新增 WAT/WASM 工具链或 npm 编译依赖，并提交生成的 `.wasm` 资产；这超出本机现有离线构建能力，且与「不引入运行时下载」冲突。
- 即使工具链可用，SIMD 内核要避免每查询复制 122–244MB，矩阵必须从分配之初就放在 `WebAssembly.Memory` 中；这会改动缓存分配、增量 reshape、内存记账与多模型矩阵布局，收益（单线程再快约 2–4×）与 worker 路径（3.1×、已达标）重叠。
- 本轮结论：WASM SIMD 记录为工具链/架构成本否决，不进入默认路径；worker_threads 已满足 10,400 档 100ms 目标。

## 8. 验证命令与结果

```powershell
cd D:\code\KarpathyWiki\karpathy-wiki\api

# 类型与构建
node ..\node_modules\typescript\bin\tsc --noEmit
node ..\node_modules\typescript\bin\tsc -p tsconfig.test.json --noEmit
pnpm --filter @karpathy-wiki/api build

# 向量回归
pnpm exec vitest run test/vector-recall-cache.test.ts test/vector-recall-incremental.test.ts
# 28 passed

pnpm exec vitest run test/hybrid-search.test.ts test/vector-recall-model-filter.test.ts
# 19 passed

# 3072 常驻门禁
$env:WIKI_VECTOR_BENCH_3072='1'; pnpm exec vitest run test/vector-recall-bench.test.ts
# 3 passed / 3 skipped；dim3072 P95 54.3ms，top-10 100%

# 三路径 A/B
$env:DIM='3072'; $env:VECTORS='10400'; $env:TOP_K='10'; $env:SAMPLES='40'; $env:WARMUP='10'; $env:VERIFY='1'; $env:AB='1'; $env:WIKI_VECTOR_WORKERS='6'
pnpm exec tsx scripts/vector-recall-highdim-bench.ts
```

## 9. 已知边界

- 主线程仍用 `Atomics.wait` 同步等待，查询期间会阻塞 Node 事件循环；这与现有同步召回接口一致，不是本次新增的并发模型。若后续要并发处理多个搜索请求，需要把召回改成异步接口或独立工作进程。
- worker 池是进程级固定 6 线程；多实例/多用户同时查询会争抢 CPU，延迟上限取决于机器核数与负载。
- 高负载下 worker 初始化可能超过 10s；已加 30s 重试，但首次查询仍可能走一次单线程回退。
- 2 万条档的 P95 在重负载下可到 126ms，未承诺 100ms；1 万条档的 100ms 目标已达成。

## 10. 复审修订（2026-12-14）

> 本节记录本文件结论之后的一轮代码复审与全量修复；第 1~9 节保留为当时实测记录，数据未改写。

- **H1 初始化不再阻塞请求**：`VectorWorkerPool` 改为三态（initializing/ready/failed），就绪在后台 20ms 轮询；
  首个高维查询直接走单线程 4 路，不再在请求线程里 `Atomics.wait` 最多 10s；失败仍 30s 冷却重试。
- **H2 峰值口径**：矩阵新增 `capacity`（尾部 12.5% + 64 行预留），增量追加大多就地写、零分配；
  必须重分配时按「旧矩阵 + 新矩阵同时存活」校验预算，不再只比增量差（3072×20,800 档原峰值约 488MB）。
- **H3 超时上限**：单次并行等待默认 `min(1500, max(200, 8ms/百万点积))`，env 覆盖最高 5s；
  原公式在 2048 维 × 6.5 万条可给到 10.7s 的同步阻塞。
- **M1 三态返回**：`score()` 用 ok/unsupported/failed 区分「参数不适合并行」与「池坏了」，
  limit > 64 不再每 30s 误杀一次线程池。
- **M2/M3 SEA 首装**：bootstrap 成功后统一回读配置（走 `anchorConfigPaths` 定根），
  不再返回未定根的内存默认值；`exists` 分支也不再缓存默认值 5 分钟。
- **M4 预算按目录**：缓存准入与增量校验改用 `dir.bytes`，多 vault 不再互相挤压。
- **M5 可测试性**：`WIKI_VECTOR_UNROLL_MIN_DIM/COUNT` 可注入，新增 4 维小矩阵并行用例（含同分并列、limit > 64）。
- **M6/M7**：语义路失败按原因告警一次；`WIKI_VECTOR_CACHE_MAX_MB` 夹到 0 或 1~2048MB。
- **其它**：`unrolledDot4` 由主线程与 worker 共用同一份源码；worker 消息显式传 byteOffset/length；
  预算告警记录随目录释放清理；压测脚本 A/B 改为三路径交替采样，输出字段 `verifyExact` 更名
  `verifyConsistent`（语义为 1e-5 容差内逐条一致）。
