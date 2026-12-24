# 定向修复总结（Walkthrough）

仅修改以下 2 个源码文件（共 `+39 / -8` 行），严格限定在要求的 3 项 UI 问题内，其余功能、样式与文案均未改动：

- [Dashboard.tsx](../app/components/Dashboard.tsx)
- [globals.css](../app/globals.css)

---

## 改动摘要

1. **车辆详情抽屉不再覆盖顶栏**
   - 在 [Dashboard.tsx](../app/components/Dashboard.tsx) 中通过 `topbarRef` + `ResizeObserver` 动态测量 `<header className="topbar">` 高度，以 `--topbar-height` 注入 `.app-shell`，并为 `.vehicle-drawer` 包裹 `.drawer-backdrop` 遮罩层（点击左侧遮罩可关闭抽屉）。
   - 在 [globals.css](../app/globals.css) 中将桌面端 `.drawer-backdrop` 与 `.vehicle-drawer` 定位于 `top: var(--topbar-height, 68px)` 且置于顶栏层级（`z-index: 30`）之下；移动端（`<= 900px`）顶栏为静态流式布局，抽屉保持 `top: 0` 全高贴顶。

2. **移动端（390×844）顶部栏压缩**
   - 在 [globals.css](../app/globals.css) 的 `@media (max-width: 560px)` 中将 `.topbar` 调整为紧凑 4 行 Grid（标题 + 浅色/帮助、场景 + 状态/时间、播放控制、4 列等宽场景操作按钮），按钮高度由 `40px` 调整为 `34px`，顶部栏高度由 **`270.2px` 降至 `173.3px`**（释放近 `100px` 首屏空间，双实时曲线均可在首屏完整展示）。

3. **移动端（390×844）数据视图标签栏消除横向溢出**
   - 在 [globals.css](../app/globals.css) 的 `@media (max-width: 560px)` 中将 `.tabs` 改为 `flex-wrap: wrap; overflow-x: visible`，5 个标签与「导出车辆 CSV」自然折为 2 行，彻底消除表头上方的横向滚动条。

---

## 验证结果

### 自动化验证
- `npm run typecheck`：通过（0 错误）
- 单元测试（`engine.test.js` / `vehicle-models.test.js` / `config-persistence.test.js`）：**149 / 149 全部通过**
- `npm run build`（`vinext build`）：构建成功

### 浏览器实测（`http://localhost:3000/`，0 控制台错误）

#### 1. 桌面端（1440×900）车辆详情抽屉
- 顶栏 `bottom = 68px`，抽屉 `top = 68px`，顶栏全部按钮完整可见且可在抽屉打开时直接点击「暂停/继续」；点击左侧遮罩可关闭抽屉。

| 修复前 | 修复后 |
| --- | --- |
| ![修复前：抽屉覆盖顶栏右侧控制区](./screenshots/pr-1-issue-1-drawer-overlap.png) | ![修复后：抽屉从顶栏下方展开，顶栏完整可用且左侧有柔和遮罩](./screenshots/pr-1-after-1-desktop-drawer.png) |

#### 2. 移动端（390×844）顶部栏
- 顶部栏高度从 `270.2px` 降至 `173.3px`，无横向溢出，首屏可见完整双曲线。

| 修复前 | 修复后 |
| --- | --- |
| ![修复前：移动端顶部栏高度 270px，挤占首屏](./screenshots/pr-1-issue-6-mobile-header.png) | ![修复后：移动端顶部栏紧凑 4 行（173px），双曲线首屏可见](./screenshots/pr-1-after-2-mobile-header.png) |

#### 3. 移动端（390×844）数据视图标签栏
- 全部 5 个标签与「导出车辆 CSV」整齐排布为 2 行，无横向滚动条；移动端点击车辆打开抽屉仍保持 `top: 0` 全高贴顶。

| 修复前 | 修复后 |
| --- | --- |
| ![修复前：移动端标签栏横向溢出出现灰色滚动条](./screenshots/pr-1-issue-7-mobile-queue-tabs.png) | ![修复后：移动端标签栏自然折成 2 行，无横向滚动条](./screenshots/pr-1-after-3-mobile-tabs.png) |
