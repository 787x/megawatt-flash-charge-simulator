# 兆瓦闪充站运营模拟器

一个面向技术演示、站点方案比较和排队研究的单页 Web 应用。它模拟电网、储能、双枪充电桩、车辆队列、SOC—功率曲线与运营指标，并特别处理 A 通用枪和 B 闪充专用枪不同的车辆兼容角色。

> 本项目为非官方仿真工具。部分预设参数根据公开资料整理或拟合，仅用于技术演示，不代表厂商实际控制策略或设备性能承诺。

## 多桩仿真

在「场景参数 → 双枪充电设施」选择 1–8 桩。**变更桩数会在确认后清空车辆、队列、事件和指标，并暂停仿真。** 仅切换站级功率策略可保留当前会话，下一步生效。

单桩直接显示 A/B 枪详情。多桩网格显示每桩总功率、两枪状态和受限原因。点击任意桩查看请求、实发功率和故障控制，点击「返回全站」回到网格。

参阅 [8 桩限功率实测与截图](docs/pr-3-walkthrough.md) 和 [配置、算法与验收规则](docs/pr-3-implementation-plan.md)。

## 页面与功能

- 一屏式运营驾驶舱：左侧参数、中央站场、右侧实时指标、底部数据区。
- 离散时间仿真：暂停、继续、单步、1×–300×、固定随机种子重置。
- 电网与储能协同：基础负荷、电网容量、储能削峰、SOC 边界和充放电效率。
- 双枪角色感知调度：每桩固定一个 A 通用枪和一个 B 闪充专用枪。
- 五种桩内功率策略：专枪优先、公平分配、按请求比例、通用枪优先、自定义权重。
- 全局权威等待队列、兼容性诊断、分类等待时间和枪口利用率。
- 手动添加车辆、自动泊松到达、闪充/普通车辆比例与多种场景预设。
- 车辆详情、状态时间线、SOC—功率曲线编辑（拖拽、数值编辑与 CSV 导入/导出）、单枪故障注入/恢复、事件日志与运营分析。
- 场景自动保存、命名保存、JSON 导入/导出、车辆 CSV 导出。
- 深浅主题、响应式移动布局、减少动态效果支持。

## 技术栈

- React 19、TypeScript、Next App Router
- vinext、Vite、Cloudflare Worker 兼容构建
- Tailwind CSS 4（全局样式入口）
- Vitest
- Canvas 趋势图；核心算法不依赖 React 或 DOM

## 安装与运行

```bash
npm install
npm run dev
```

验证：

```bash
npm run lint
npm run typecheck
npm run test
npm run build
npm run test:e2e
npm run build:static
npm run test:static
```

## 部署方式

本项目共用同一套前端业务代码（`app/`）与静态资源（`public/`），通过不同入口和构建配置适配以下部署平台：

### 1. GitHub Pages（推荐公开访问）

- **在线地址**：https://787x.github.io/megawatt-flash-charge-simulator/
- **自动部署**：仓库已配置 `.github/workflows/deploy-pages.yml`。每次推送到 `main` 分支（或在 Actions 页面手动触发 `Deploy to GitHub Pages`）时，工作流会自动读取 `actions/configure-pages` 提供的 `base_path`，通过 `STATIC_BASE` 执行 `npm run build:static` 与 `npm run test:static`，并将 `dist-static/` 发布至 GitHub Pages。
- **仓库设置要求**：在 GitHub 仓库 `Settings → Pages → Build and deployment → Source` 中选择 **GitHub Actions**。

### 2. 通用静态托管（Nginx / Caddy / Cloudflare Pages / Vercel / OSS 等）

纯静态构建入口为 `static-entry/`，配置文件为 `vite.static.config.ts`，输出目录为 `dist-static/`：

```bash
# 默认使用相对路径 base="./"，同一份 dist-static/ 可直接部署在根路径（/）或任意子路径（如 /sim/）
npm run build:static
npm run test:static

# 如需显式指定固定根路径或子路径（例如用于特定 CDN 或社交卡片元标签）
STATIC_BASE=/ npm run build:static
STATIC_BASE=/megawatt-flash-charge-simulator/ npm run build:static
```

将 `dist-static/` 上传至任意静态文件服务器或对象存储即可运行，不依赖 Node.js 后端、GitHub Pages 或 ChatGPT Sites 运行时（离线分析 Web Worker 也会随静态资源自动打包并按当前路径加载）。

### 3. ChatGPT Sites / Cloudflare Worker（原 SSR 兼容方式）

保留原有 `vinext` + `@cloudflare/vite-plugin` + `build/sites-vite-plugin.ts` 构建与运行入口：

```bash
npm run build
npm run start
```

如需检查服务端渲染兼容性，可运行 `npm run test:e2e`。`.openai/` 本地配置目录继续由 `.gitignore` 忽略，不受静态与 GitHub Pages 部署影响。

## 车辆兼容模型

车辆使用明确的 `chargingClass`：

- `flash_capable`：可使用 A 通用枪或 B 闪充专用枪。
- `standard_dc`：只能使用 A 通用枪。

所有 UI、调度和状态机均调用 `isVehicleEligibleForConnector`，不使用品牌名或“高电压”等模糊字段判断兼容性。每个等待车辆从唯一的 `queue: VehicleId[]` 派生可服务枪口；不存在 A/B 两个可重复车辆的真实队列。

## A/B 枪分配与去重

默认 `role_aware_fcfs` 调度是一次原子操作：

1. 获取全部空闲枪和等待车辆。
2. 先为 B 选择队列中最早的闪充兼容车辆并临时保留。
3. 再为 A 从剩余车辆中选择最早的兼容车辆。
4. 使用 `Set<VehicleId>` 确认一车最多分配一次，再一次性提交。
5. 提交前再次调用统一兼容函数；失败则取消，不污染队列和枪口状态。

已进入充电会话的车辆不会因其他枪释放而被抢占或迁移。

## 功率层级与硬约束

功率依次经过：车辆曲线与电压电流限制 → 枪口铭牌/策略限制 → 每桩共享限制 → 站级母线 → 电网与储能可用功率。

- 默认每枪硬上限：`1500kW`。
- 默认每桩 A+B 合计硬上限：`2100kW`。
- 先收集全站请求，按整桩上限截断各桩需求，再分配站级配额，最后执行桩内分配。默认采用水填充公平，也可选择按需比例、全站 B 枪优先或紧迫度加权。
- 每步运行 `assertSimulationInvariants`，检查兼容、重复分配、双向引用、功率、SOC 与队列一致性。

双枪同时请求 1500kW、整桩可用 2100kW 时：

| 策略 | A 通用枪 | B 专用枪 |
| --- | ---: | ---: |
| 闪充专枪优先 | 600kW | 1500kW |
| 公平分配 | 1050kW | 1050kW |
| 按请求比例 | 1050kW | 1050kW |
| 通用枪优先 | 1500kW | 600kW |

如果其中一枪只请求 300kW，公平算法会把剩余功率重新分给另一枪，不会固定二等分。

## SOC、储能与符号约定

车辆每步能量：

```text
deltaEnergyKWh = actualPowerKw × efficiency × deltaTimeSec / 3600
newSoc = oldSoc + deltaEnergyKWh / usableBatteryCapacityKWh × 100
```

SOC 不得下降，也不能超过目标 SOC。储能放电功率为正、充电功率为负；电网向站内供电为正。储能接近上下限时会在当前步预先限制功率。

## 参数来源分类

- 官方公开参数 / `official_public`
- 公开站点案例 / `public_case`
- 公开测试拟合 / `public_test_fit`
- 模型默认假设 / `model_assumption`
- 用户自定义 / `user_defined`

单枪 1500kW、双枪可同时工作等是公开能力描述；整桩 2100kW 作为可修改的公开案例参数。`dedicated_first` 等具体调度与功率分配算法属于模型假设，不代表厂商站控算法。A 枪 480kW 仅是可选案例策略上限，不修改 1500kW 铭牌硬上限。

## 场景 JSON

导出文件包含 `schemaVersion: 2`、场景名、电网、储能、设备、车辆比例、队列策略、功率策略和随机种子等配置。导入会校验版本、关键数值与比例范围；非法文件以中文提示并安全回退。

## CSV 导出

“导出 CSV”生成车辆明细，包含编号、类别、状态、SOC、当前功率、等待时间、充入电量和分配枪口。后续可以按同一工具函数扩展时间序列、日志和汇总分表。

## 目录结构

```text
app/
  components/       驾驶舱、Canvas 趋势图与离线分析面板
  simulation/       类型、预设、分时电价、纯 TS 引擎、批量分析器与单元测试
  workers/          浏览器端 Web Worker 离线跑批入口
  globals.css       主题和响应式布局
  layout.tsx        元数据
  page.tsx          页面入口
static-entry/       纯静态与 GitHub Pages 入口（index.html / main.tsx）
.github/workflows/  CI 检查与 GitHub Pages 自动部署工作流
tests/              SSR 与纯静态构建冒烟测试
public/og.png       社交预览卡
```

## 已覆盖测试

- 曲线分段线性插值。
- 普通车不能使用 B，闪充车可使用 A/B。
- F1/S1 与 F1/F2 同时到达的角色感知分流。
- B 空闲但只有普通车等待、禁止自动迁移、防重复分配。
- 单枪 1500kW、整桩 2100kW、站级不足与多桩约束。
- 专枪优先、公平、按比例、通用枪优先和余量再分配。
- 普通车等待预测只考虑 A 枪。
- SOC 单调性、目标上限、不变量和 A/B 分类服务统计。
- 分时电价（TOU）跨天时段映射、储能峰谷套利与仅削峰对比及配置校验。
- 离线批量仿真一致性、P50/P90 分位数、场景 A/B 对比、敏感性扫描拐点识别与 CSV 导出。
- 构建后页面标题、A/B 角色标签和 2100kW 文案冒烟测试。

## 已知限制与后续建议

- 同站各桩共用硬件上限和桩内策略，暂不支持逐桩配置不同型号。
- 单车实时等待时间采用兼容感知的启发式预测（离线分析已支持多种子 P50/P90 与弃队敏感性扫描）。
- 电池/枪线温升和随机故障采用确定性的简化模型（已支持手动单枪故障注入与分时电价/峰谷套利策略）。
- 充电曲线编辑器已支持柱体上下拖拽、数值编辑、控制点增删与独立 CSV 曲线导入/导出，尚未实现 2D 折线画布拖拽。
