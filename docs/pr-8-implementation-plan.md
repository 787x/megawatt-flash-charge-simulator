# PR #8 实施计划：可选的高精度预测模式（完整前向蒙特卡洛仿真回放）

## 目标与背景

现有等待预测（`estimateVehicleWaitTime`）采用静态近似模型：冻结当前在充车辆的功率分配比例，仅对当前队列中已有车辆做确定性空位推演，无法反映未来随机到达车辆插队、储能耗尽引发的功率骤降、前车超时弃队以及动态功率竞争对等待时长的影响。

本 PR 在**完整保留现有标准预测模式及其默认行为**的前提下，新增可选的**高精度预测模式（`high_precision`）**，通过多路径完整前向蒙特卡洛仿真回放生成预测结果，并提供分位数与事件发生概率。

---

## 关键设计原则

1. **默认零开销、完全兼容**：
   - `predictionMode` 默认 `"standard"`，`predictionSampleCount` 默认 `24`（有效范围 `1–500`）。
   - 未开启高精度模式时，不触发任何蒙特卡洛采样或 Worker 计算，原有行为与单测 100% 保持不变。
   - `schemaVersion` 维持 `3`，新增字段均为可选；导入旧版 v2/v3 JSON 时自动回填默认值。
2. **复用主仿真引擎，杜绝规则重复**：
   - 抽出 `stepSimulationReplayInPlace`，直接复用主仿真单步管线（阶段推进、自动到达、兼容调度、站/桩功率分配、储能充放、分时电价、弃队判定），仅跳过纯 UI 展示用的 `events`、`history`、`timeline` 与冗余不变量检查，确保逐秒物理演化与主仿真完全一致。
3. **严格状态隔离、无未来信息泄露与可复现**：
   - 通过轻量 `cloneStateForReplay` 拷贝可变仿真状态，主仿真与各蒙特卡洛样本之间完全隔离。
   - 预测根种子由 `config.randomSeed` 与当前可观测快照元数据派生（或由调用方显式指定 `seed`），**绝不读取**主仿真内部 `state.randomState` 或预抽样的 `state.nextAutoArrivalSec`；每个样本使用独立随机种子并按相同指数到达模型重新抽样下一次到达间隔。
   - 内置递归守卫（`isInsideForecastReplay`）并强制回放配置使用 `"standard"` 模式，防止回放过程中意外递归触发高精度预测。
4. **面向实时交互的性能优化**：
   - 浏览器端在既有分析 Web Worker 中执行全站合并预测（单次前向蒙特卡洛同时覆盖全部排队与在充车辆），传输前剥离历史/事件负载，并通过请求合并避免高倍速播放时的任务积压与主线程卡顿；不支持 Worker 时自动降级至主线程异步执行。
   - 每个样本在目标车辆全部收敛（接驳、完成或弃队）后立即提前终止，避免无效步进。

---

## 模块改动概览

### 1. 配置与类型（`types.ts`、`presets.ts`、`config-persistence.ts`）
- 新增 `PredictionMode = "standard" | "high_precision"` 与可选配置字段 `predictionMode`、`predictionSampleCount`。
- 扩展 `WaitEstimate`，增加可选的 `mode`、`sampleCount`、`quantiles`（`p10Sec` / `p50Sec` / `p90Sec`）、`abandonProbability`、`servedProbability`、`expectedRemainingChargeSec`、`remainingChargeQuantiles`、`seed`。
- 新增全站聚合结构 `StationForecast` 与 `StationForecastMetrics`（峰值队列 P90、储能最低 SOC P10、储能触底概率、弃队事件概率、限功率概率）。
- 在 `parseSimulationConfig` 中加入严格校验与向后兼容默认值填充。

### 2. 前向蒙特卡洛回放引擎（`engine.ts`、`prediction.ts`）
- `engine.ts`：
  - 导出 `stepSimulationReplayInPlace`、`sampleNextAutoArrivalInterval` 与 `estimateVehicleWaitTimeStandard`；
  - `interpolateCurve` 增加已排序曲线快速路径，减少每 tick 数组拷贝；
  - `estimateVehicleWaitTime` 按 `config.predictionMode` 自动分发。
- `prediction.ts`（新增）：
  - `cloneStateForReplay`：轻量状态隔离深拷贝；
  - `deriveForecastRootSeed` / `deriveSampleSeed`：无未来泄露的确定性种子派生；
  - `runSingleForecastReplay`：单样本完整前向仿真回放；
  - `aggregateReplaySamples`：均值、线性插值分位数、众数枪口、接驳/弃队概率与站点风险聚合；
  - `forecastStationWaitTimes` / `estimateVehicleWaitTimeHighPrecision`：全站与单车预测入口。

### 3. Web Worker 与驾驶舱 UI（`analysis.worker.ts`、`analysis-client.ts`、`Dashboard.tsx`、`globals.css`）
- `analysis.worker.ts` 新增 `run_forecast` 请求处理；`analysis-client.ts` 新增持久化 `createForecastWorkerClient`，并在 `dispose()` 时主动 reject 所有挂起中的请求以避免调用方 Promise 悬空。
- `Dashboard.tsx`：
  - 左侧「高级 → 模型与调度 → 预测引擎」新增「预测模式」切换与「蒙特卡洛样本数」滑块/数值输入（有效范围与持久化校验统一为 `1–500`），并展示回放引擎与实时计算耗时；
  - 使用组件级生命周期与会话纪元（epoch / runId）控制 Worker 请求合并：播放或连续调参期间在途预测不会因状态刷新丢失最新待执行任务，同时在关闭高精度模式、重置仿真或切换预设场景时立即清空并失效旧预测缓存，避免跨场景复用车辆 ID 时展示过期预测；
  - 等候队列区展示高精度模式标识与「蒙特卡洛前向风险」摘要行；
  - 车位卡、等候队列、桌面/移动车辆表统一消费共享全站预测结果；当排队车辆在高精度模式下的超时弃队概率 ≥ 50% 时，队列与车辆列表明确标示「弃队风险 XX%」，详情抽屉同步标注「高弃队风险」，避免将预期离队时长误读为等待接驳时长；
  - 车辆详情抽屉新增「等待分位 P10/P50/P90」、「接驳 / 弃队概率」与蒙特卡洛回放说明。

### 4. 验证与测试（`prediction.test.ts`、`package.json`）
- 新增 `app/simulation/prediction.test.ts`（11 项测试），覆盖回放一致性、动态演化（储能耗尽、闪充插队、前车弃队）、小规模确定性样本统计聚合、状态与随机数隔离、无未来泄露、固定种子可复现、配置兼容性与性能基准，并接入 `npm test`。
