# PR #2 实施计划：曲线 CSV 导入/导出与单枪故障注入

## Goal Description

本 PR 基于 `main` 分支（分支 `feat/pr1-curve-csv-and-connector-fault`），完成 3 项高实用、低风险的增强，不改变现有 JSON v2/v3 持久化格式，不破坏 ChatGPT Sites / Cloudflare Worker 构建兼容：

1. **充电曲线 CSV 导入 / 导出**：允许将外部实测或拟合的 `soc,powerKw` CSV 曲线直接导入当前选中车型，并支持导出当前车型曲线 CSV 形成闭环（保留现有柱体拖拽与数值表编辑）。
2. **手动单枪故障注入 / 恢复**：允许在运行中手动将 A 通用枪或 B 闪充专用枪置为“故障停用”或“恢复可用”，安全处理在充车辆中断与重新调度，演练“B 枪故障 → 闪充车回落 A 枪”及“A 枪故障 → 普通车阻塞”等站点韧性场景。
3. **文档同步**：更新 [README.md](../README.md) 中已实现的柱体拖拽、曲线 CSV 与单枪故障注入说明。

---

## Key Design Decisions

### 单枪故障时在充车辆的处理策略
[engine.ts](../app/simulation/engine.ts) 的 `assertSimulationInvariants` 会校验占用枪口的车辆必须满足 `isVehicleEligibleForConnector(vehicle, target)`，而该函数要求 `connector.enabled === true`。因此停用正在工作的枪口时，必须同步释放当前车辆：

- 若该车处于 `disconnecting`（已充满正在拔枪）：直接释放枪口并转为 `departing`。
- 若该车处于 `moving_to_bay` / `connecting` / `charging`：保留当前已充 SOC、电量与原始 `queuedAtSec`，中断本次会话并释放枪口，将车辆插回全局等待队列**队头**（状态变为 `queued`，记录时间线），随即执行一次 `dispatchVehicles`（例如 B 枪故障时，闪充车若见 A 枪空闲会立即自动转至 A 枪继续充电）。

---

## Proposed Changes

### 1. 充电曲线 CSV 解析与序列化

#### [MODIFY] [vehicle-models.ts](../app/simulation/vehicle-models.ts)

新增纯 TypeScript 工具函数（无 DOM 依赖，便于单测复用）：

- `parseChargingCurveCsv(csvText: string): ParseCurveCsvResult`
  - 去除 UTF-8 BOM（`\uFEFF`），按行拆分，忽略空行与 `#` 注释行。
  - 支持 `,`、`，`、`;`、`\t` 分隔符；自动跳过无法解析为数值的首行表头（如 `soc,powerKw` 或 `SOC(%),功率(kW)`）。
  - 兼容常见单位后缀（如 `20%`、`1500kW`），校验每行至少 2 列且均为有限数、`soc ∈ [0, 100]`、`powerKw ∈ [0, 1500]`、不允许重复 `soc`、点数在 `2–101` 之间，按 `soc` 升序排序并通过现有 `isValidCurve` 最终校验。
  - 返回 `{ ok: true, points }` 或 `{ ok: false, error }`（精确到行号的中文提示）。
- `serializeChargingCurveCsv(points: ChargingCurvePoint[]): string`
  - 按 `soc` 升序输出带 UTF-8 BOM 的标准两列 CSV。

---

### 2. 单枪故障注入与恢复（仿真引擎）

#### [MODIFY] [types.ts](../app/simulation/types.ts)
- 在 `SimulationEventType` 中新增 `connector_faulted` 与 `connector_restored`。

#### [MODIFY] [engine.ts](../app/simulation/engine.ts)
```mermaid
flowchart LR
  A["setConnectorEnabled(state, id, false)"] --> B{"枪口是否占用车辆?"}
  B -- "否" --> C["enabled=false, 清零功率与周转倒计时"]
  B -- "disconnecting" --> D["释放枪口, 车辆转 departing"]
  B -- "charging / connecting / moving" --> E["释放枪口, 车辆回队列队头 (queued)"]
  E --> F["dispatchVehicles (若有空闲兼容枪则自动接管)"]
  C --> G["记录 connector_faulted 事件"]
  D --> G
  F --> G
```

1. 新增不可变函数 `setConnectorEnabled(input, connectorId, enabled, config)`。
2. `allocateCharging` 计算请求功率时显式判断 `target.enabled`。
3. `updateIncompatibleIdle` 仅对 `target.enabled` 的 B 枪累计 `incompatibleIdleSec`。
4. `estimateVehicleWaitTime` 在 `compatible.length === 0` 时返回明确中文无兼容枪口提示。

---

### 3. UI 交互与样式

#### [MODIFY] [Dashboard.tsx](../app/components/Dashboard.tsx)
- 在 `模型 · 车型与曲线` 工具栏新增 `导入 CSV` 与 `导出 CSV` 按钮及隐藏文件选择器。
- `ConnectorBay` 新增 `onToggleEnabled` 回调、`.faulted` 警示态与 `注入故障` / `恢复枪口` 按钮。
- 顶部状态标签与站点诊断横幅优先提示单枪/双枪故障影响。

#### [MODIFY] [globals.css](../app/globals.css)
- 为 `.connector-bay.faulted`、`.state-dot.fault`、`.connector-fault-btn` 与 `.connector-note.danger` 补充样式。

---

### 4. 文档更新

#### [MODIFY] [README.md](../README.md)
- 在“页面与功能”补充曲线 CSV 导入/导出与单枪故障注入能力。
- 更新“已知限制与后续建议”中曲线编辑器描述。

---

## Verification Plan

### Automated Tests
```bash
npm run typecheck
npm run test
npm run lint
npm run build
```

新增单元测试覆盖：
- [vehicle-models.test.ts](../app/simulation/vehicle-models.test.ts)：合法/非法 CSV、带表头/BOM/中文逗号/单位后缀、重复 SOC、越界值、点数边界、序列化往返一致。
- [engine.test.ts](../app/simulation/engine.test.ts)：B 枪充电中故障中断并改派 A 枪、A 枪故障时普通车不误派 B 枪且等待预测明确提示、B 枪故障不累计 `incompatibleIdleSec`、双枪故障功率归零与不变量校验。

### Manual Verification
启动本地开发服务器并在浏览器验证单枪故障注入/恢复、诊断横幅联动、曲线 CSV 导入/导出与页面排版。
