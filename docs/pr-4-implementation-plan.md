# PR #4 实施计划：离线分析套件（A/B 对比、P90/弃队敏感性扫描与分时电价）

## 目标与背景

在 PR #2（曲线 CSV 导入导出 + 单枪故障注入）与 PR #3（多桩支持 + 两阶段站级功率分配）合并后，本 PR 将模拟器从“实时动态演示工具”升级为“站点规划与量化决策工具”，交付以下核心能力：

1. **分时电价（TOU）与储能峰谷套利模型**：引入可配置的峰/平/谷电价与储能运行策略（「仅削峰（默认）」 vs 「峰谷套利 + 削峰」），实时统计总购电成本、度电成本与相对无储能的节省电费。
2. **原地步进加速与纯 TS 离线批量仿真引擎**：消除 `stepSimulation` 每秒重复 `structuredClone` 的性能瓶颈，封装确定性批量跑数、P50/P90 等待分位数统计、场景 A/B 对比与单参数敏感性扫描。
3. **Web Worker 异步分析 + 优雅降级**：在浏览器端通过 Web Worker 后台执行批量仿真，支持进度条与取消，不阻塞主线程 UI；在不支持 Worker 的环境下自动降级为分片异步执行，确保 Sites / Cloudflare Worker 构建兼容。
4. **独立离线分析面板（`AnalysisPanel.tsx`）**：在底部数据区新增「离线分析」Tab，提供场景 A/B 对比表 + 双曲线叠加图、P90/弃队敏感性扫描折线图 + 拐点标注，并支持 CSV 导出。

---

## 关键设计原则

- **默认行为零回归**：`tariff.storageStrategy` 默认为 `"peak_shaving_only"`（仅削峰），保持默认场景下的物理充放电行为与既有单测 100% 一致；`schemaVersion` 保持为 `3`，新增的 `tariff` 为可选字段，旧版 v2/v3 JSON 导入时自动回填默认工商业分时电价模板。
- **原地步进加速**：`stepSimulation` 在入口仅 `structuredClone` 一次，循环内执行 `stepOneInPlace`（对外保持不可变契约），使离线跑批提速约 50×，且与逐秒步进结果逐秒完全一致。
- **等待时间分位数口径**：服务等待分位数（平均 / P50 / P90）统计窗口内已开始充电车辆的实际等待时长（按全车、闪充车、普通车分别统计），并与弃队率（`abandonedCount / totalArrivals × 100%`）并列展示。

---

## 模块改动概览

### 1. 分时电价与储能策略
- `app/simulation/tariff.ts`（新增）：定义 `TariffTier`、`StorageStrategy`、`TouTariffConfig`，提供 24 小时默认工商业峰/平/谷模板、跨天时钟映射 `getTariffAtTime`、按谷段电价与充电效率校正储能存量净变化的 `calculateNetStorageSavingsYuan` 及严格校验 `validateTariffConfig`。
- `app/simulation/types.ts`、`app/simulation/config-persistence.ts`：扩展可选 `tariff` 配置及 `SimulationState` 经济性累计字段（`cumulativeGridCostYuan`、`cumulativeBaselineNoStorageCostYuan`、`cumulativeDeliveredEnergyKWh`）。
- `app/simulation/engine.ts`：
  - 在 `updateEnergy` 中实现 `tou_arbitrage_and_shaving` 策略（谷段补能至目标上限、峰段优先放电替代高价电并保留突发削峰 SOC 缓冲、平段仅削峰）；
  - 在 `updateGridEnergyStatistics` 中每秒累加购电成本与无储能对照电费；
  - 抽出内部 `dispatchVehiclesInPlace` / `stepOneInPlace`，导出 `stepSimulationInPlace`，并将自动生成车辆上限放宽至 `MAX_AUTO_VEHICLES = 5000` 以支持 8 小时高到达率离线仿真。

### 2. 离线批量引擎与 Web Worker
- `app/simulation/batch-runner.ts`（新增）：纯 TS 实现 `percentile`、`runSingleBatch`、`aggregateMetrics`、`buildAbComparisonResult`、`runAbComparison`、`findTippingPoint`（按参数方向区分「预警拐点」与「达标拐点」）、`buildSensitivitySweepResult`、`runSensitivitySweep`（支持到达率、闪充占比、电网容量、储能容量、双枪桩数 5 个扫描自变量）与带标准引号转义的 CSV 导出。
- `app/workers/analysis.worker.ts`（新增）：独立于 `tsconfig.test.json` 的 Web Worker 入口，处理 `run_ab` / `run_sweep` 并实时回传进度。
- `app/components/analysis-client.ts`（新增）：客户端调度封装，优先使用 Web Worker，异常时透明回退为分片异步执行。

### 3. 驾驶舱与离线分析 UI
- `app/components/AnalysisPanel.tsx`（新增）：底部数据区「离线分析」Tab，集成「场景 A/B 对比」与「P90 / 弃队敏感性扫描」两套完整交互、SVG 图表与 CSV 导出。
- `app/components/Dashboard.tsx`、`app/globals.css`：左侧新增 `04 分时电价与储能策略` 折叠参数块（含 24h 时段色条）；「运营结果」新增购电成本、度电成本与相对无储能节省卡片。

### 4. 测试与文档
- 新增 `app/simulation/tariff.test.ts` 与 `app/simulation/batch-runner.test.ts`，并更新 `package.json` 的 `test` 脚本与 `README.md`。
