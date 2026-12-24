# PR #2 Walkthrough：曲线 CSV 导入/导出与单枪故障注入

**分支**：`feat/pr1-curve-csv-and-connector-fault`（基于 `main`）

## 完成的改动

### 1. 充电曲线 CSV 导入与导出
- **[vehicle-models.ts](../app/simulation/vehicle-models.ts)**：新增 `parseChargingCurveCsv` 与 `serializeChargingCurveCsv`。
  - 支持 UTF-8 BOM、表头自动跳过、`#` 注释行、`,` / `，` / `;` / `\t` 分隔符及 `%` / `kW` 后缀。
  - 校验数值范围（SOC `0–100`、功率 `0–1500 kW`）、点数限制（`2–101`）与重复 SOC，返回精确到行号的中文错误，解析后按 SOC 升序排序并通过 `isValidCurve` 兜底校验。
- **[Dashboard.tsx](../app/components/Dashboard.tsx)**：在 `模型 · 车型与曲线` 工具栏新增 `导入 CSV` 与 `导出 CSV` 按钮及隐藏文件选择器。

### 2. 手动单枪故障注入与恢复
- **[types.ts](../app/simulation/types.ts)**：在 `SimulationEventType` 中新增 `connector_faulted` 与 `connector_restored`。
- **[engine.ts](../app/simulation/engine.ts)**：
  - 新增不可变操作函数 `setConnectorEnabled(state, connectorId, enabled, config)`：停用枪口时清零功率与周转倒计时；若枪口正在充电/进位/握手，保留已充 SOC 与原始 `queuedAtSec`，安全释放枪口并将车辆回插队头后立即触发 `dispatchVehicles`（如 B 枪故障时闪充车可自动转至空闲 A 枪）；恢复后立即重新调度。
  - 修正 `allocateCharging`（显式检查 `target.enabled`）与 `updateIncompatibleIdle`（B 枪故障期间不误计 `incompatibleIdleSec`）。
  - 增强 `estimateVehicleWaitTime`：无可用兼容枪口时直接返回明确中文原因。
- **[Dashboard.tsx](../app/components/Dashboard.tsx)** & **[globals.css](../app/globals.css)**：
  - 在 A/B 枪卡片（`ConnectorBay`）增加 `注入故障` / `恢复枪口` 开关及 `.faulted` / `.state-dot.fault` 警示样式。
  - 顶部状态标签与站点诊断横幅优先提示单枪/双枪故障影响。

### 3. 文档同步
- **[README.md](../README.md)**：补充曲线 CSV 导入/导出与单枪故障注入说明，并同步修正曲线编辑器已支持柱体拖拽的现状描述。

---

## 验证结果

### 自动化测试与构建
- **`npm run typecheck`**（`tsc --noEmit`）：通过，0 错误。
- **单元测试**（`npx tsc -p tsconfig.test.json && node --test work/test-dist/*.test.js`）：**27 个套件 / 158 项测试全部通过**（新增 5 项曲线 CSV 测试、4 项单枪故障注入与不变量测试）。
  > 注：WSL Node v22.19.0 不识别 `package.json` 原有的 `--test-isolation=none` 参数，直接用 `node --test` 运行全部 158 项测试通过。
- **`npm run build`**（`vinext build`）：通过，RSC / Client / SSR 全部构建完成。
- **`npm run lint`**：本次新增代码未引入新错误（11 处 error 均为 `main` 分支原有存量）。

### 浏览器端到端验证与发现的修复
在本地 `http://127.0.0.1:3005`（`1440×900`）完成了交互与视觉检查：
1. B 枪与 A 枪的 `注入故障` / `恢复枪口` 状态切换、警示样式、诊断文案与 toast 均正常工作，控制台零报错。
2. `模型 · 车型与曲线` 标签页中的 `导入 CSV` / `导出 CSV` 按钮排布无溢出；导入 5 点测试 CSV 后柱体与数值表同步更新，导出 CSV 正常触发下载。
3. **实测捕获并修复的边界 Bug**：浏览器验证中发现，充电中车辆因枪口故障被退回队列时，`setConnectorEnabled` 原先覆盖了 `vehicle.queuedAtSec = state.timeSec`，导致 `Dashboard` 统计平均等待时出现负值。已修复为保留原 `queuedAtSec`、在 `Dashboard.tsx` 对等待时长做 `Math.max(0, ...)` 防御性夹紧，并在 [engine.test.ts](../app/simulation/engine.test.ts) 补充回归断言后重新跑通全部 158 项测试与构建。

![PR #2 浏览器验证截图](./screenshots/pr-2-browser-verification.png)
