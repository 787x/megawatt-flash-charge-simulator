# 定向修复实施计划（3 项 UI 问题）

## Goal Description

仅修复以下 3 项界面布局问题，**不改动任何其他功能、文案、仿真逻辑或无关样式**：

1. **移动端（390×844）顶部栏过高**：压缩移动端 `.topbar` 垂直占用（由约 270px 降至约 155–165px），同时保留全部操作按钮直接可见。
2. **移动端（390×844）数据视图标签栏横向溢出**：消除 390px 下 `.tabs` 的横向滚动条与标签遮挡，让 5 个标签和「导出车辆 CSV」自然换行展示。
3. **车辆详情抽屉覆盖顶栏**：桌面端打开车辆详情抽屉时从顶栏下方展开并附带柔和遮罩，不再遮挡顶部导航栏（且保持顶栏播放/倍速控制可操作）；移动端因顶栏为静态流式布局，抽屉仍保持全高覆盖以避免顶部出现空隙。

---

## User Review Required

> [!NOTE]
> - 抽屉新增的遮罩层（`.drawer-backdrop`）支持点击左侧空白遮罩关闭抽屉；抽屉内部内容、文案及 `Esc` 行为按「其他不动」原则保持现状。

---

## Proposed Changes

### 1. 移动端顶部栏与数据视图标签栏（纯 CSS 响应式调整）

仅调整 `@media (max-width: 560px)` 规则，桌面端（`> 900px`）与平板端（`561px–900px`）样式完全不受影响。

#### [MODIFY] [globals.css](../app/globals.css)

1. **移动端顶部栏（`.topbar`）改为紧凑 4 行 Grid**：
   - 将 `.product-context` 设为 `display: contents`，把品牌标题与「浅色 / 帮助」合入第 1 行；
   - 第 2 行左侧放场景选择器，右侧紧贴紧凑版运行状态与仿真时间（隐藏窄屏下的「仿真时间」小标题，直接展示 `已暂停 08:45:20`）；
   - 第 3 行放仿真控制（`继续/暂停`、`单步`、`速度`）；
   - 第 4 行将 `保存 / 导入 / 导出 / 重置` 排为 4 列等宽单行；
   - 移动端顶部按钮与下拉框最小高度由 `40px` 调整为 `34px`。

```css
@media (max-width: 560px) {
  .topbar {
    min-height: 0;
    padding: 8px 10px;
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas:
      "brand utility"
      "scenario status"
      "transport transport"
      "actions actions";
    gap: 6px 8px;
    align-items: center;
  }
  .product-context { display: contents; }
  .brand-block { grid-area: brand; }
  .brand-block h1 { font-size: 15px; line-height: 1.2; white-space: nowrap; }
  .utility-actions { grid-area: utility; padding-left: 0; border-left: 0; justify-content: flex-end; }
  .scenario-select { grid-area: scenario; width: 100%; }
  .simulation-status { grid-area: status; border: 0; padding: 0; gap: 6px; justify-content: flex-end; flex-wrap: nowrap; }
  .clock-block { min-width: 0; }
  .clock-block span { display: none; }
  .clock-block strong { margin-top: 0; font-size: 13px; }
  .transport-controls { grid-area: transport; display: grid; grid-template-columns: auto auto minmax(0, 1fr); gap: 6px; }
  .scenario-actions { grid-area: actions; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 5px; padding-left: 0; border-left: 0; }
  .topbar button, .topbar select { min-height: 34px; padding: 5px 8px; }
  .scenario-select select { max-width: none; flex: 1; }
}
```

2. **移动端数据视图标签栏（`.tabs`）改为自然换行**：
   - 在 `@media (max-width: 560px)` 中移除横向滚动溢出，改为 `flex-wrap: wrap` + 紧凑内边距，避免出现灰色横向滚动条并让全部 5 个标签和「导出车辆 CSV」直接可见。

```css
@media (max-width: 560px) {
  .tabs { min-height: 0; flex-wrap: wrap; overflow-x: visible; border-bottom: 0; }
  .tabs button { padding: 8px 10px; border-bottom: 1px solid var(--line); }
  .tabs .tab-result, .tabs .tab-model, .tabs .tab-reference { border-left: 0; }
  .tabs .export-csv { margin-left: auto; border-right: 0; }
}
```

---

### 2. 车辆详情抽屉定位与顶栏层级

让桌面端抽屉从顶栏实际高度下方展开，避免任何分辨率/缩放下的覆盖或留缝。

#### [MODIFY] [Dashboard.tsx](../app/components/Dashboard.tsx)

1. 复用组件内已有的 `ResizeObserver` 模式（同 `stationCollapsedHeight`），新增 `topbarRef` 与 `topbarHeight` 状态，动态测量 `<header className="topbar">` 高度并通过 `--topbar-height` 注入 `.app-shell` 行内样式（默认 `68px`）。
2. 为 `selectedLiveVehicle` 渲染的 `<aside className="vehicle-drawer">` 外层包裹 `.drawer-backdrop`，点击遮罩区域关闭抽屉，抽屉内部阻止事件冒泡。

```tsx
{selectedLiveVehicle && (
  <div className="drawer-backdrop" role="presentation" onMouseDown={() => setSelectedVehicle(null)}>
    <aside
      className="vehicle-drawer"
      role="dialog"
      aria-modal="true"
      aria-label={`${selectedLiveVehicle.id} 车辆详情`}
      onMouseDown={(event) => event.stopPropagation()}
    >
      {/* 抽屉原有内容保持不变 */}
    </aside>
  </div>
)}
```

#### [MODIFY] [globals.css](../app/globals.css)

1. 新增 `.drawer-backdrop` 并调整 `.vehicle-drawer` 的 `top` 与 `z-index`（位于 `.topbar` 的 `z-index: 30` 之下）：

```css
.drawer-backdrop {
  position: fixed;
  top: var(--topbar-height, 68px);
  right: 0;
  bottom: 0;
  left: 0;
  z-index: 25;
  background: rgba(3, 8, 11, .38);
}
.vehicle-drawer {
  position: fixed;
  top: var(--topbar-height, 68px);
  right: 0;
  bottom: 0;
  z-index: 26;
  width: min(390px, 100%);
  overflow: auto;
  padding: 24px;
  border-left: 1px solid var(--line-strong);
  background: var(--panel);
  box-shadow: -25px 0 70px rgba(0,0,0,.35);
  animation: drawer-in .25s ease-out;
}
```

2. 在 `@media (max-width: 900px)` 中恢复抽屉全高定位（此时 `.topbar` 为 `position: static`，滚动页面后顶部无需留出顶栏偏移）：

```css
@media (max-width: 900px) {
  .drawer-backdrop { top: 0; z-index: 69; }
  .vehicle-drawer { top: 0; z-index: 70; }
}
```

---

## Verification Plan

### Automated Tests
在 WSL 中运行以下检查确认无类型、单元测试或构建回归：
```bash
npm run typecheck
npm run test
npm run build
```

### Manual Verification
在浏览器中打开 `http://localhost:3000/` 实测并截图对比：
1. **桌面端（1440×900 & 1280×800）**：点击车辆行打开车辆详情抽屉，确认顶栏完整可见、无任何按钮被遮挡，点击顶栏「暂停/继续」可正常操作，点击左侧遮罩可关闭抽屉。
2. **移动端（390×844）**：
   - 检查顶部栏总高度显著降低（目标 ~160px）且所有控件对齐、无溢出；
   - 滚动至「数据视图」，确认 5 个标签与「导出车辆 CSV」自然换行、无横向滚动条；
   - 点击车辆打开详情抽屉，确认抽屉全高贴顶显示正常、无顶部空隙。
