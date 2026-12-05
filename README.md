# database-table-sample-consistency-validator

验证表采样、偏差和统计一致性。针对 reservoir 与 block 采样混合、副本迟到且结果不同的场景，
拒绝“按样本数直接拼接”的合并方式，改用入样概率加权的可合并统计。

运行环境：Node.js >= 24（在 24.16.0 上验证），零运行时依赖，仅使用 `node:test`。

## 为什么不能按样本数合并

- reservoir 抽样是等概率入样，block 抽样以整页为单位，行与行之间不独立。
- 同一设计的迟到副本（相同 `seed`）会带回完全相同的行，直接拼接会把这些行重复计数。
- 不同设计（不同 `seed` / 不同方法）捕获同一行时，该行的入样概率是各捕获组的并集概率，
  而不是被重复观测两次。
- block 采样的页内相关性会放大方差，需要用设计效应（DEFF）折算有效样本量，否则
  skew、均值和置信区间都会系统性偏乐观。

## 输入

调用 `computeMergeableStats(input)`（见 `index.js`），字段：

| 字段 | 说明 |
| --- | --- |
| `relation` | 表/关系名 |
| `method` | 声明的默认采样方法（`reservoir` / `block` / `mixed`），副本级方法仍单独校验 |
| `sampleCount` | 声明的每次采样行数（可选） |
| `strata` | 分层元数据数组：`stratumId`、`size`、可选 `pageSize` |
| `histogram` | 直方图配置：`binCount` 或显式 `binEdges` |
| `samples` | 副本报告数组，见下 |
| `version` | 载荷/模式版本 |
| `options` | `confidence`、`relativeError`、`tolerance` |

每个 `samples` 元素：

```json
{
  "replicaId": "r2",
  "stratumId": "hot",
  "method": "block",
  "seed": 202,
  "blockSize": 20,
  "sampleCount": 40,
  "rows": [{ "key": "hot-21", "value": 98.1, "pageId": "hot-page-1" }],
  "histogram": [{ "binStart": 0, "binEnd": 25, "count": 36 }]
}
```

捕获组由 `(stratumId, method, seed, blockSize)` 标识；同组的重复副本只保留一次样本量。

## 估计方法

- **去重与入样概率**：行 `key` 去重；每个捕获组按 `n/N`（reservoir）或
  `ceil(n/blockSize) * blockSize / N`（block）计算 π，多组命中时取
  `π = 1 - Π(1 - π_g)`，权重 `w = 1/π`。
- **总量与均值**：用已知分层规模做比率（ratio）校准，避免 π 不均时纯 HT 总量漂移。
- **设计效应**：block 组在原始页面上做单因素 ANOVA，并以页面间方差占比兜底估计 ICC，
  `DEFF = 1 + (平均簇大小 - 1) * ICC`。
- **有效样本量**：Kish 有效样本量再除以 DEFF，并应用有限总体校正（FPC）。
- **置信区间**：均值/总量按有效自由度用 Student-t（Cornish-Fisher 展开）计算；
  直方图分箱比例使用正态近似区间。
- **页面偏斜**：输出页面均值偏度、最热页面权重占比与页面覆盖率。

## 输出

- `combined` / `strata`：加权总量、均值、方差、偏度、标准误、均值与总量置信区间。
- `conflicts`：`METHOD_MIXING`、`DUPLICATE_ROWS`、`CROSS_METHOD_OVERLAP`、
  `SAMPLE_COUNT_MISMATCH`、`HISTOGRAM_DRIFT`、`PAGE_SKEW`、`SKEW_ESTIMATE_BIAS`、
  `REPLICA_CI_DISJOINT`，含严重级别汇总。
- `errorEstimates`：总体与分层的相对标准误、FPC、DEFF、置信区间。
- `resample`：达到目标相对误差所需样本量、每分层 `additionalSamples.min/max` 重采范围、
  推荐的重采方法及原因。
- `replicaStats` / `declaredSampleChecks`：各副本的朴素统计与声明计数核对。

## 运行

```bash
node --test
node cli.js examples/input.example.json
```

## 目录

- `index.js`：入口、输入校验与流程编排
- `lib/dedup.js`：捕获组、去重、入样概率与有效样本量
- `lib/strata.js`：分层矩估计、直方图、页面偏斜
- `lib/conflicts.js`：冲突检测与副本朴素统计
- `lib/resample.js`：误差估算与重采范围
- `lib/math.js`：分位数、加权矩、ICC/DEFF 等数值工具
- `test/`：`node:test` 覆盖方法混用、重复样本、偏斜、直方图与边界条件
