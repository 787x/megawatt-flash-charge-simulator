import { cloneConfigV3 } from "./config-persistence.js";
import {
  createEmptyState,
  createInitialState,
  getGridRatedCapacityUtilizationPercent,
  stepSimulationInPlace,
} from "./engine.js";
import { calculateNetStorageSavingsYuan } from "./tariff.js";
import type { SimulationConfigV3, SimulationState } from "./types.js";

export interface BatchTimelinePoint {
  timeSec: number;
  chargingPowerKw: number;
  gridPowerKw: number;
  storageSocPercent: number;
  queueLength: number;
}

export interface BatchRunMetrics {
  durationSec: number;
  totalArrivals: number;
  completedCount: number;
  abandonedCount: number;
  completionRatePercent: number;
  abandonRatePercent: number;
  deliveredEnergyKWh: number;
  avgWaitSec: number;
  p50WaitSec: number;
  p90WaitSec: number;
  maxWaitSec: number;
  flashAvgWaitSec: number;
  flashP90WaitSec: number;
  standardAvgWaitSec: number;
  standardP90WaitSec: number;
  universalUtilizationPercent: number;
  dedicatedUtilizationPercent: number;
  curtailedEnergyKWh: number;
  gridRatedUtilizationPercent: number;
  storageDischargeKWh: number;
  storageEquivalentCycles: number;
  gridCostYuan: number;
  costPerDeliveredKWh: number;
  storageSavingsYuan: number;
  timeline: BatchTimelinePoint[];
}

export interface BatchHooks {
  onProgress?: (completedRuns: number, totalRuns: number) => void;
  shouldCancel?: () => boolean;
}

export interface SingleBatchOptions {
  durationSec: number;
  seed?: number;
  startEmpty?: boolean;
  timelineSampleSec?: number;
}

export interface AbComparisonOptions {
  durationSec: number;
  seeds: number[];
  labelA?: string;
  labelB?: string;
  startEmpty?: boolean;
}

export interface AbComparisonDeltas {
  completedCount: number;
  abandonRatePercent: number;
  avgWaitSec: number;
  p90WaitSec: number;
  standardP90WaitSec: number;
  curtailedEnergyKWh: number;
  gridCostYuan: number;
  storageSavingsYuan: number;
}

export interface AbComparisonResult {
  labelA: string;
  labelB: string;
  durationSec: number;
  seeds: number[];
  metricsA: BatchRunMetrics;
  metricsB: BatchRunMetrics;
  deltas: AbComparisonDeltas;
}

export const sweepParameters = [
  "arrivalRatePerHour",
  "flashShare",
  "gridMaxPowerKw",
  "storageCapacityKWh",
  "pileCount",
] as const;
export type SweepParameter = typeof sweepParameters[number];

export type SweepDirection = "higher_worse" | "higher_better";

export const sweepParameterMeta: Record<SweepParameter, { label: string; unit: string; defaultMin: number; defaultMax: number; defaultSteps: number; direction: SweepDirection }> = {
  arrivalRatePerHour: { label: "平均到达率", unit: "辆/h", defaultMin: 10, defaultMax: 60, defaultSteps: 6, direction: "higher_worse" },
  flashShare: { label: "闪充车辆占比", unit: "%", defaultMin: 10, defaultMax: 90, defaultSteps: 5, direction: "higher_better" },
  gridMaxPowerKw: { label: "电网最大有功功率", unit: "kW", defaultMin: 600, defaultMax: 3000, defaultSteps: 6, direction: "higher_better" },
  storageCapacityKWh: { label: "储能额定容量", unit: "kWh", defaultMin: 100, defaultMax: 1200, defaultSteps: 6, direction: "higher_better" },
  pileCount: { label: "双枪桩数量", unit: "桩", defaultMin: 1, defaultMax: 6, defaultSteps: 6, direction: "higher_better" },
};

export interface SensitivitySweepOptions {
  parameter: SweepParameter;
  values: number[];
  durationSec: number;
  seeds: number[];
  abandonThresholdPercent?: number;
  startEmpty?: boolean;
}

export interface SensitivityPoint {
  parameterValue: number;
  metrics: BatchRunMetrics;
}

export type TippingPointKind =
  | "exceeds_threshold"
  | "meets_threshold"
  | "all_above_threshold"
  | "all_below_threshold";

export interface SensitivitySweepResult {
  parameter: SweepParameter;
  durationSec: number;
  seeds: number[];
  abandonThresholdPercent: number;
  points: SensitivityPoint[];
  tippingPoint: SensitivityPoint | null;
  tippingPointKind: TippingPointKind;
}

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const clamped = Math.max(0, Math.min(100, p));
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const rank = (clamped / 100) * (sorted.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (rank - lower);
}

function mean(values: number[]): number {
  if (!values.length) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function buildSeedList(baseSeed: number, count: number): number[] {
  const safeCount = Math.max(1, Math.min(10, Math.round(count)));
  const start = Number.isFinite(baseSeed) && baseSeed > 0 ? Math.round(baseSeed) : 20260723;
  return Array.from({ length: safeCount }, (_, index) => start + index * 9973);
}

export function buildSweepValues(parameter: SweepParameter, minVal: number, maxVal: number, steps: number): number[] {
  const count = Math.max(2, Math.min(12, Math.round(steps)));
  const lo = Math.min(minVal, maxVal);
  const hi = Math.max(minVal, maxVal);
  if (parameter === "pileCount") {
    const start = Math.max(1, Math.min(8, Math.round(lo)));
    const end = Math.max(start, Math.min(8, Math.round(hi)));
    const raw: number[] = [];
    for (let i = 0; i < count; i += 1) {
      const val = Math.round(start + (end - start) * (i / (count - 1)));
      if (!raw.includes(val)) raw.push(val);
    }
    return raw;
  }
  const values: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const v = lo + (hi - lo) * (i / (count - 1));
    values.push(Math.round(v * 100) / 100);
  }
  return values;
}

export function applySweepParameter(baseConfig: SimulationConfigV3, parameter: SweepParameter, displayValue: number): SimulationConfigV3 {
  const next = cloneConfigV3(baseConfig);
  if (parameter === "arrivalRatePerHour") {
    next.arrivalRatePerHour = Math.max(0, Math.min(200, displayValue));
  } else if (parameter === "flashShare") {
    next.flashShare = Math.max(0, Math.min(1, displayValue > 1 ? displayValue / 100 : displayValue));
  } else if (parameter === "gridMaxPowerKw") {
    next.gridMaxPowerKw = Math.max(100, displayValue);
  } else if (parameter === "storageCapacityKWh") {
    next.storageCapacityKWh = Math.max(50, displayValue);
  } else if (parameter === "pileCount") {
    next.pileCount = Math.max(1, Math.min(8, Math.round(displayValue)));
  }
  return next;
}

export function summarizeSimulationState(
  state: SimulationState,
  config: SimulationConfigV3,
  timeline: BatchTimelinePoint[] = [],
): BatchRunMetrics {
  const completedCount = state.vehicles.filter((v) => ["disconnecting", "departing", "departed"].includes(v.status)).length;
  const abandonedCount = state.vehicles.filter((v) => v.status === "abandoned").length;
  const totalArrivals = state.totalArrivals;

  const startedVehicles = state.vehicles.filter((v) => v.chargingStartedAtSec !== undefined);
  const waitOf = (v: typeof startedVehicles[number]) => Math.max(0, v.chargingStartedAtSec! - (v.queuedAtSec ?? v.arrivalTimeSec));
  const allWaits = startedVehicles.map(waitOf);
  const flashWaits = startedVehicles.filter((v) => v.chargingClass === "flash_capable").map(waitOf);
  const standardWaits = startedVehicles.filter((v) => v.chargingClass === "standard_dc").map(waitOf);

  const universalConnectors = state.piles.flatMap((p) => p.connectors).filter((c) => c.role === "universal");
  const dedicatedConnectors = state.piles.flatMap((p) => p.connectors).filter((c) => c.role === "flash_dedicated");
  const universalUtilizationPercent = state.timeSec > 0 && universalConnectors.length > 0
    ? (universalConnectors.reduce((sum, c) => sum + c.busySec, 0) / (state.timeSec * universalConnectors.length)) * 100
    : 0;
  const dedicatedUtilizationPercent = state.timeSec > 0 && dedicatedConnectors.length > 0
    ? (dedicatedConnectors.reduce((sum, c) => sum + c.busySec, 0) / (state.timeSec * dedicatedConnectors.length)) * 100
    : 0;

  const curtailedEnergyKWh = state.piles.reduce((sum, p) => sum + p.curtailedEnergyKWh, 0);
  const gridRatedUtilizationPercent = getGridRatedCapacityUtilizationPercent(state) ?? 0;
  const storageDischargeKWh = state.storage.cumulativeDischargeKWh;
  const storageEquivalentCycles = state.storage.capacityKWh > 0 ? storageDischargeKWh / state.storage.capacityKWh : 0;
  const deliveredEnergyKWh = state.cumulativeDeliveredEnergyKWh ?? state.vehicles.reduce((sum, v) => sum + v.deliveredEnergyKWh, 0);
  const gridCostYuan = state.cumulativeGridCostYuan ?? 0;
  const baselineCostYuan = state.cumulativeBaselineNoStorageCostYuan ?? gridCostYuan;
  const storageSavingsYuan = calculateNetStorageSavingsYuan(
    {
      cumulativeGridCostYuan: gridCostYuan,
      cumulativeBaselineNoStorageCostYuan: baselineCostYuan,
      cumulativeChargeKWh: state.storage.cumulativeChargeKWh,
      cumulativeDischargeKWh: state.storage.cumulativeDischargeKWh,
      chargeEfficiency: state.storage.chargeEfficiency,
    },
    config.tariff,
  );
  const costPerDeliveredKWh = deliveredEnergyKWh > 0.001 ? gridCostYuan / deliveredEnergyKWh : 0;

  return {
    durationSec: state.timeSec,
    totalArrivals,
    completedCount,
    abandonedCount,
    completionRatePercent: totalArrivals > 0 ? (completedCount / totalArrivals) * 100 : 0,
    abandonRatePercent: totalArrivals > 0 ? (abandonedCount / totalArrivals) * 100 : 0,
    deliveredEnergyKWh,
    avgWaitSec: mean(allWaits),
    p50WaitSec: percentile(allWaits, 50),
    p90WaitSec: percentile(allWaits, 90),
    maxWaitSec: allWaits.length ? Math.max(...allWaits) : 0,
    flashAvgWaitSec: mean(flashWaits),
    flashP90WaitSec: percentile(flashWaits, 90),
    standardAvgWaitSec: mean(standardWaits),
    standardP90WaitSec: percentile(standardWaits, 90),
    universalUtilizationPercent,
    dedicatedUtilizationPercent,
    curtailedEnergyKWh,
    gridRatedUtilizationPercent,
    storageDischargeKWh,
    storageEquivalentCycles,
    gridCostYuan,
    costPerDeliveredKWh,
    storageSavingsYuan,
    timeline,
  };
}

export function runSingleBatch(config: SimulationConfigV3, options: SingleBatchOptions): BatchRunMetrics {
  const durationSec = Math.max(60, Math.round(options.durationSec));
  const sampleSec = Math.max(15, Math.round(options.timelineSampleSec ?? 60));
  const runConfig = cloneConfigV3(config);
  if (options.seed !== undefined) {
    runConfig.randomSeed = options.seed;
  }
  const state = options.startEmpty ? createEmptyState(runConfig) : createInitialState(runConfig);
  const timeline: BatchTimelinePoint[] = [];

  const capturePoint = () => {
    timeline.push({
      timeSec: state.timeSec,
      chargingPowerKw: state.chargingPowerKw,
      gridPowerKw: state.gridPowerKw,
      storageSocPercent: state.storage.capacityKWh > 0 ? (state.storage.energyKWh / state.storage.capacityKWh) * 100 : 0,
      queueLength: state.queue.length,
    });
  };

  capturePoint();
  let remaining = durationSec;
  while (remaining > 0) {
    const chunk = Math.min(sampleSec, remaining);
    stepSimulationInPlace(state, runConfig, chunk);
    remaining -= chunk;
    capturePoint();
  }

  return summarizeSimulationState(state, runConfig, timeline);
}

export function aggregateMetrics(runs: BatchRunMetrics[]): BatchRunMetrics {
  if (!runs.length) {
    throw new Error("无法聚合空批次结果");
  }
  if (runs.length === 1) return runs[0];

  const avgField = (selector: (m: BatchRunMetrics) => number) => mean(runs.map(selector));
  const pointCount = Math.min(...runs.map((r) => r.timeline.length));
  const timeline: BatchTimelinePoint[] = Array.from({ length: pointCount }, (_, idx) => ({
    timeSec: runs[0].timeline[idx].timeSec,
    chargingPowerKw: mean(runs.map((r) => r.timeline[idx].chargingPowerKw)),
    gridPowerKw: mean(runs.map((r) => r.timeline[idx].gridPowerKw)),
    storageSocPercent: mean(runs.map((r) => r.timeline[idx].storageSocPercent)),
    queueLength: mean(runs.map((r) => r.timeline[idx].queueLength)),
  }));

  const deliveredEnergyKWh = avgField((r) => r.deliveredEnergyKWh);
  const gridCostYuan = avgField((r) => r.gridCostYuan);

  return {
    durationSec: runs[0].durationSec,
    totalArrivals: avgField((r) => r.totalArrivals),
    completedCount: avgField((r) => r.completedCount),
    abandonedCount: avgField((r) => r.abandonedCount),
    completionRatePercent: avgField((r) => r.completionRatePercent),
    abandonRatePercent: avgField((r) => r.abandonRatePercent),
    deliveredEnergyKWh,
    avgWaitSec: avgField((r) => r.avgWaitSec),
    p50WaitSec: avgField((r) => r.p50WaitSec),
    p90WaitSec: avgField((r) => r.p90WaitSec),
    maxWaitSec: avgField((r) => r.maxWaitSec),
    flashAvgWaitSec: avgField((r) => r.flashAvgWaitSec),
    flashP90WaitSec: avgField((r) => r.flashP90WaitSec),
    standardAvgWaitSec: avgField((r) => r.standardAvgWaitSec),
    standardP90WaitSec: avgField((r) => r.standardP90WaitSec),
    universalUtilizationPercent: avgField((r) => r.universalUtilizationPercent),
    dedicatedUtilizationPercent: avgField((r) => r.dedicatedUtilizationPercent),
    curtailedEnergyKWh: avgField((r) => r.curtailedEnergyKWh),
    gridRatedUtilizationPercent: avgField((r) => r.gridRatedUtilizationPercent),
    storageDischargeKWh: avgField((r) => r.storageDischargeKWh),
    storageEquivalentCycles: avgField((r) => r.storageEquivalentCycles),
    gridCostYuan,
    costPerDeliveredKWh: deliveredEnergyKWh > 0.001 ? gridCostYuan / deliveredEnergyKWh : 0,
    storageSavingsYuan: avgField((r) => r.storageSavingsYuan),
    timeline,
  };
}

export function buildAbComparisonResult(
  labelA: string,
  labelB: string,
  durationSec: number,
  seeds: number[],
  runsA: BatchRunMetrics[],
  runsB: BatchRunMetrics[],
): AbComparisonResult {
  const metricsA = aggregateMetrics(runsA);
  const metricsB = aggregateMetrics(runsB);

  return {
    labelA,
    labelB,
    durationSec,
    seeds: [...seeds],
    metricsA,
    metricsB,
    deltas: {
      completedCount: metricsB.completedCount - metricsA.completedCount,
      abandonRatePercent: metricsB.abandonRatePercent - metricsA.abandonRatePercent,
      avgWaitSec: metricsB.avgWaitSec - metricsA.avgWaitSec,
      p90WaitSec: metricsB.p90WaitSec - metricsA.p90WaitSec,
      standardP90WaitSec: metricsB.standardP90WaitSec - metricsA.standardP90WaitSec,
      curtailedEnergyKWh: metricsB.curtailedEnergyKWh - metricsA.curtailedEnergyKWh,
      gridCostYuan: metricsB.gridCostYuan - metricsA.gridCostYuan,
      storageSavingsYuan: metricsB.storageSavingsYuan - metricsA.storageSavingsYuan,
    },
  };
}

export function runAbComparison(
  configA: SimulationConfigV3,
  configB: SimulationConfigV3,
  options: AbComparisonOptions,
  hooks?: BatchHooks,
): AbComparisonResult {
  const seeds = options.seeds.length ? options.seeds : [configA.randomSeed || 20260723];
  const totalRuns = seeds.length * 2;
  let completedRuns = 0;

  const runsA: BatchRunMetrics[] = [];
  const runsB: BatchRunMetrics[] = [];

  for (const seed of seeds) {
    if (hooks?.shouldCancel?.()) throw new Error("CANCELLED");
    runsA.push(runSingleBatch(configA, { durationSec: options.durationSec, seed, startEmpty: options.startEmpty }));
    completedRuns += 1;
    hooks?.onProgress?.(completedRuns, totalRuns);

    if (hooks?.shouldCancel?.()) throw new Error("CANCELLED");
    runsB.push(runSingleBatch(configB, { durationSec: options.durationSec, seed, startEmpty: options.startEmpty }));
    completedRuns += 1;
    hooks?.onProgress?.(completedRuns, totalRuns);
  }

  return buildAbComparisonResult(
    options.labelA ?? configA.scenarioName,
    options.labelB ?? configB.scenarioName,
    options.durationSec,
    seeds,
    runsA,
    runsB,
  );
}

export function findTippingPoint(
  parameter: SweepParameter,
  points: SensitivityPoint[],
  abandonThresholdPercent: number,
): { tippingPoint: SensitivityPoint | null; tippingPointKind: TippingPointKind } {
  if (!points.length) {
    return { tippingPoint: null, tippingPointKind: "all_below_threshold" };
  }
  const direction = sweepParameterMeta[parameter].direction;
  if (direction === "higher_worse") {
    const firstExceed = points.find((point) => point.metrics.abandonRatePercent >= abandonThresholdPercent) ?? null;
    if (!firstExceed) {
      return { tippingPoint: null, tippingPointKind: "all_below_threshold" };
    }
    return { tippingPoint: firstExceed, tippingPointKind: "exceeds_threshold" };
  }

  const anyAbove = points.some((point) => point.metrics.abandonRatePercent >= abandonThresholdPercent);
  if (!anyAbove) {
    return { tippingPoint: null, tippingPointKind: "all_below_threshold" };
  }
  const firstBelow = points.find((point) => point.metrics.abandonRatePercent < abandonThresholdPercent) ?? null;
  if (!firstBelow) {
    return { tippingPoint: null, tippingPointKind: "all_above_threshold" };
  }
  return { tippingPoint: firstBelow, tippingPointKind: "meets_threshold" };
}

export function buildSensitivitySweepResult(
  parameter: SweepParameter,
  durationSec: number,
  seeds: number[],
  abandonThresholdPercent: number,
  points: SensitivityPoint[],
): SensitivitySweepResult {
  const { tippingPoint, tippingPointKind } = findTippingPoint(parameter, points, abandonThresholdPercent);
  return {
    parameter,
    durationSec,
    seeds: [...seeds],
    abandonThresholdPercent,
    points,
    tippingPoint,
    tippingPointKind,
  };
}

export function runSensitivitySweep(
  baseConfig: SimulationConfigV3,
  options: SensitivitySweepOptions,
  hooks?: BatchHooks,
): SensitivitySweepResult {
  const seeds = options.seeds.length ? options.seeds : [baseConfig.randomSeed || 20260723];
  const values = options.values.length ? options.values : [baseConfig.arrivalRatePerHour];
  const abandonThresholdPercent = options.abandonThresholdPercent ?? 5;
  const totalRuns = values.length * seeds.length;
  let completedRuns = 0;

  const points: SensitivityPoint[] = [];
  for (const value of values) {
    const pointConfig = applySweepParameter(baseConfig, options.parameter, value);
    const runs: BatchRunMetrics[] = [];
    for (const seed of seeds) {
      if (hooks?.shouldCancel?.()) throw new Error("CANCELLED");
      runs.push(runSingleBatch(pointConfig, { durationSec: options.durationSec, seed, startEmpty: options.startEmpty }));
      completedRuns += 1;
      hooks?.onProgress?.(completedRuns, totalRuns);
    }
    points.push({ parameterValue: value, metrics: aggregateMetrics(runs) });
  }

  return buildSensitivitySweepResult(
    options.parameter,
    options.durationSec,
    seeds,
    abandonThresholdPercent,
    points,
  );
}

function escapeCsvCell(value: string | number): string {
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, "\"\"")}"`;
  }
  return str;
}

function formatCsvRow(cells: (string | number)[]): string {
  return cells.map(escapeCsvCell).join(",");
}

export function serializeAbComparisonCsv(result: AbComparisonResult): string {
  const rows: [string, string, string, string][] = [
    ["累计到站(辆)", result.metricsA.totalArrivals.toFixed(1), result.metricsB.totalArrivals.toFixed(1), (result.metricsB.totalArrivals - result.metricsA.totalArrivals).toFixed(1)],
    ["完成车辆(辆)", result.metricsA.completedCount.toFixed(1), result.metricsB.completedCount.toFixed(1), result.deltas.completedCount.toFixed(1)],
    ["弃队率(%)", result.metricsA.abandonRatePercent.toFixed(2), result.metricsB.abandonRatePercent.toFixed(2), result.deltas.abandonRatePercent.toFixed(2)],
    ["全车平均等待(秒)", result.metricsA.avgWaitSec.toFixed(1), result.metricsB.avgWaitSec.toFixed(1), result.deltas.avgWaitSec.toFixed(1)],
    ["全车 P50 等待(秒)", result.metricsA.p50WaitSec.toFixed(1), result.metricsB.p50WaitSec.toFixed(1), (result.metricsB.p50WaitSec - result.metricsA.p50WaitSec).toFixed(1)],
    ["全车 P90 等待(秒)", result.metricsA.p90WaitSec.toFixed(1), result.metricsB.p90WaitSec.toFixed(1), result.deltas.p90WaitSec.toFixed(1)],
    ["普通车 P90 等待(秒)", result.metricsA.standardP90WaitSec.toFixed(1), result.metricsB.standardP90WaitSec.toFixed(1), result.deltas.standardP90WaitSec.toFixed(1)],
    ["闪充车 P90 等待(秒)", result.metricsA.flashP90WaitSec.toFixed(1), result.metricsB.flashP90WaitSec.toFixed(1), (result.metricsB.flashP90WaitSec - result.metricsA.flashP90WaitSec).toFixed(1)],
    ["A 通用枪利用率(%)", result.metricsA.universalUtilizationPercent.toFixed(1), result.metricsB.universalUtilizationPercent.toFixed(1), (result.metricsB.universalUtilizationPercent - result.metricsA.universalUtilizationPercent).toFixed(1)],
    ["B 专用枪利用率(%)", result.metricsA.dedicatedUtilizationPercent.toFixed(1), result.metricsB.dedicatedUtilizationPercent.toFixed(1), (result.metricsB.dedicatedUtilizationPercent - result.metricsA.dedicatedUtilizationPercent).toFixed(1)],
    ["受限减少电量(kWh)", result.metricsA.curtailedEnergyKWh.toFixed(2), result.metricsB.curtailedEnergyKWh.toFixed(2), result.deltas.curtailedEnergyKWh.toFixed(2)],
    ["交付电量(kWh)", result.metricsA.deliveredEnergyKWh.toFixed(2), result.metricsB.deliveredEnergyKWh.toFixed(2), (result.metricsB.deliveredEnergyKWh - result.metricsA.deliveredEnergyKWh).toFixed(2)],
    ["总购电成本(元)", result.metricsA.gridCostYuan.toFixed(2), result.metricsB.gridCostYuan.toFixed(2), result.deltas.gridCostYuan.toFixed(2)],
    ["度电购电成本(元/kWh)", result.metricsA.costPerDeliveredKWh.toFixed(3), result.metricsB.costPerDeliveredKWh.toFixed(3), (result.metricsB.costPerDeliveredKWh - result.metricsA.costPerDeliveredKWh).toFixed(3)],
    ["储能净节省电费(元)", result.metricsA.storageSavingsYuan.toFixed(2), result.metricsB.storageSavingsYuan.toFixed(2), result.deltas.storageSavingsYuan.toFixed(2)],
  ];
  const header = formatCsvRow(["指标", `方案A(${result.labelA})`, `方案B(${result.labelB})`, "差值(B-A)"]);
  return `\ufeff${header}\n${rows.map((row) => formatCsvRow(row)).join("\n")}`;
}

export function serializeSensitivityCsv(result: SensitivitySweepResult): string {
  const meta = sweepParameterMeta[result.parameter];
  const header = formatCsvRow([
    `${meta.label}(${meta.unit})`,
    "累计到站",
    "完成车辆",
    "弃队率(%)",
    "全车P50等待(秒)",
    "全车P90等待(秒)",
    "普通车P90等待(秒)",
    "闪充车P90等待(秒)",
    "受限电量(kWh)",
    "总购电成本(元)",
    "储能净节省(元)",
  ]);
  const rows = result.points.map(({ parameterValue, metrics }) => formatCsvRow([
    parameterValue,
    metrics.totalArrivals.toFixed(1),
    metrics.completedCount.toFixed(1),
    metrics.abandonRatePercent.toFixed(2),
    metrics.p50WaitSec.toFixed(1),
    metrics.p90WaitSec.toFixed(1),
    metrics.standardP90WaitSec.toFixed(1),
    metrics.flashP90WaitSec.toFixed(1),
    metrics.curtailedEnergyKWh.toFixed(2),
    metrics.gridCostYuan.toFixed(2),
    metrics.storageSavingsYuan.toFixed(2),
  ])).join("\n");
  return `\ufeff${header}\n${rows}`;
}
