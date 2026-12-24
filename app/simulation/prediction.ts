import {
  DEFAULT_PREDICTION_MODE,
  DEFAULT_PREDICTION_SAMPLE_COUNT,
  MAX_PREDICTION_SAMPLE_COUNT,
  MIN_PREDICTION_SAMPLE_COUNT,
} from "./config-persistence.js";
import {
  estimateRemainingChargeTime,
  estimateVehicleWaitTimeStandard,
  isVehicleEligibleForConnector,
  sampleNextAutoArrivalInterval,
  stepSimulationReplayInPlace,
} from "./engine.js";
import { baseConfig } from "./presets.js";
import type {
  PredictionMode,
  SimulationState,
  StationForecast,
  StationForecastMetrics,
  Vehicle,
  VehicleStatus,
  WaitEstimate,
  WaitEstimateQuantiles,
} from "./types.js";
import type { SimulationRuntimeConfig } from "./vehicle-models.js";

const EPSILON = 0.001;
const DEFAULT_MIN_HORIZON_SEC = 3600;
const DEFAULT_MAX_HORIZON_SEC = 4 * 3600;
const ACTIVE_STATUSES = new Set<VehicleStatus>(["moving_to_bay", "connecting", "charging"]);

let activeReplayDepth = 0;

export function isInsideForecastReplay(): boolean {
  return activeReplayDepth > 0;
}

export interface SingleReplayOptions {
  seed?: number;
  /**
   * When true, preserves `state.randomState` and `state.nextAutoArrivalSec` verbatim.
   * Intended for verifying exact replay consistency against the main simulation loop.
   */
  preserveStateRandomness?: boolean;
  horizonSec?: number;
  trackedVehicleIds?: string[];
  stopWhenTrackedResolved?: boolean;
}

export interface VehicleReplaySample {
  vehicleId: string;
  initialStatus: VehicleStatus;
  waitSec: number;
  served: boolean;
  abandoned: boolean;
  assignedConnectorId?: string;
  remainingChargeSec?: number;
  completed: boolean;
}

export interface SingleReplayOutcome {
  seed: number;
  baseTimeSec: number;
  endTimeSec: number;
  stepsExecuted: number;
  vehicles: Record<string, VehicleReplaySample>;
  peakQueueLength: number;
  minStorageSocPercent: number;
  storageDepleted: boolean;
  anyAbandoned: boolean;
  anyPowerCurtailed: boolean;
}

export interface HighPrecisionForecastOptions {
  sampleCount?: number;
  seed?: number;
  horizonSec?: number;
  trackedVehicleIds?: string[];
  stopWhenTrackedResolved?: boolean;
  forceHighPrecision?: boolean;
}

function mixSeed32(seed: number): number {
  let x = seed >>> 0;
  x = (x + 0x9e3779b9) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  return ((x ^ (x >>> 16)) >>> 0) || 1;
}

export function deriveForecastRootSeed(
  state: SimulationState,
  config: SimulationRuntimeConfig,
  explicitSeed?: number,
): number {
  if (explicitSeed !== undefined && Number.isFinite(explicitSeed)) {
    return (Math.trunc(explicitSeed) >>> 0) || 1;
  }
  // Never read state.randomState or state.nextAutoArrivalSec to avoid leaking future main-sim randomness.
  let hash = (config.randomSeed || 1) >>> 0;
  hash = mixSeed32(hash ^ (state.timeSec >>> 0));
  hash = mixSeed32(hash ^ (state.totalArrivals >>> 0));
  hash = mixSeed32(hash ^ (state.queue.length >>> 0));
  return hash;
}

export function deriveSampleSeed(rootSeed: number, sampleIndex: number): number {
  return mixSeed32((rootSeed >>> 0) ^ Math.imul((sampleIndex + 1) >>> 0, 0x9e3779b1));
}

export function cloneStateForReplay(state: SimulationState): SimulationState {
  return {
    timeSec: state.timeSec,
    vehicles: state.vehicles.map((vehicle) => ({
      ...vehicle,
      limitReasons: [...vehicle.limitReasons],
      timeline: [],
    })),
    queue: [...state.queue],
    piles: state.piles.map((pile) => ({
      ...pile,
      connectors: pile.connectors.map((connector) => ({ ...connector })),
    })),
    storage: { ...state.storage },
    gridControl: { ...state.gridControl },
    gridPowerKw: state.gridPowerKw,
    chargingPowerKw: state.chargingPowerKw,
    cumulativeGridImportEnergyKWh: state.cumulativeGridImportEnergyKWh,
    cumulativeRatedGridCapacityEnergyKWh: state.cumulativeRatedGridCapacityEnergyKWh,
    cumulativeAvailableGridCapacityEnergyKWh: state.cumulativeAvailableGridCapacityEnergyKWh,
    cumulativeGridCostYuan: state.cumulativeGridCostYuan,
    cumulativeBaselineNoStorageCostYuan: state.cumulativeBaselineNoStorageCostYuan,
    cumulativeDeliveredEnergyKWh: state.cumulativeDeliveredEnergyKWh,
    hasGridDisturbanceOccurred: state.hasGridDisturbanceOccurred,
    randomState: state.randomState,
    nextAutoArrivalSec: state.nextAutoArrivalSec,
    events: [],
    history: [],
    totalArrivals: state.totalArrivals,
    invariantErrors: [],
  };
}

export function computePercentile(values: number[], p: number): number {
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
  let total = 0;
  for (let i = 0; i < values.length; i += 1) total += values[i];
  return total / values.length;
}

function computeQuantiles(values: number[]): WaitEstimateQuantiles {
  return {
    p10Sec: computePercentile(values, 10),
    p50Sec: computePercentile(values, 50),
    p90Sec: computePercentile(values, 90),
  };
}

function formatDurationShort(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}秒`;
  const min = Math.floor(s / 60);
  const rem = s % 60;
  return rem === 0 ? `${min}分` : `${min}分${rem}秒`;
}

function resolveForecastHorizon(config: SimulationRuntimeConfig, explicitHorizonSec?: number): number {
  if (explicitHorizonSec !== undefined && Number.isFinite(explicitHorizonSec)) {
    return Math.max(1, Math.round(explicitHorizonSec));
  }
  if (config.maxAcceptableWaitSec !== null) {
    return Math.min(24 * 3600, Math.max(DEFAULT_MIN_HORIZON_SEC, Math.round(config.maxAcceptableWaitSec + 1800)));
  }
  return DEFAULT_MAX_HORIZON_SEC;
}

function resolveSampleCount(config: SimulationRuntimeConfig, explicitSampleCount?: number): number {
  const raw = explicitSampleCount ?? config.predictionSampleCount ?? DEFAULT_PREDICTION_SAMPLE_COUNT;
  if (!Number.isFinite(raw)) return DEFAULT_PREDICTION_SAMPLE_COUNT;
  return Math.max(MIN_PREDICTION_SAMPLE_COUNT, Math.min(MAX_PREDICTION_SAMPLE_COUNT, Math.round(raw)));
}

function getDefaultTrackedVehicleIds(state: SimulationState): string[] {
  const ids: string[] = [];
  for (const vehicle of state.vehicles) {
    if (vehicle.status === "queued" || ACTIVE_STATUSES.has(vehicle.status)) {
      ids.push(vehicle.id);
    }
  }
  return ids;
}

export function runSingleForecastReplay(
  state: SimulationState,
  config: SimulationRuntimeConfig = baseConfig,
  options: SingleReplayOptions = {},
): SingleReplayOutcome {
  const baseTimeSec = state.timeSec;
  const horizonSec = resolveForecastHorizon(config, options.horizonSec);
  const stopWhenTrackedResolved = options.stopWhenTrackedResolved ?? true;
  const replayState = cloneStateForReplay(state);
  // Ensure replay config can never recursively trigger high-precision prediction.
  const replayConfig: SimulationRuntimeConfig = {
    ...config,
    predictionMode: "standard",
  };

  let effectiveSeed: number;
  if (options.preserveStateRandomness) {
    effectiveSeed = replayState.randomState;
  } else {
    effectiveSeed = options.seed !== undefined && Number.isFinite(options.seed)
      ? ((Math.trunc(options.seed) >>> 0) || 1)
      : 1;
    replayState.randomState = effectiveSeed;
    if (replayConfig.autoArrivalEnabled) {
      replayState.nextAutoArrivalSec = replayState.timeSec + sampleNextAutoArrivalInterval(replayState, replayConfig);
    } else {
      replayState.nextAutoArrivalSec = Number.POSITIVE_INFINITY;
    }
  }

  const trackedIds = options.trackedVehicleIds ?? getDefaultTrackedVehicleIds(replayState);
  const trackedVehicles = new Map<string, Vehicle>();
  const samples = new Map<string, VehicleReplaySample>();
  const resolved = new Set<string>();

  for (const id of trackedIds) {
    const vehicle = replayState.vehicles.find((item) => item.id === id);
    if (!vehicle) continue;
    trackedVehicles.set(id, vehicle);
    const isQueued = vehicle.status === "queued";
    const isActive = ACTIVE_STATUSES.has(vehicle.status);
    samples.set(id, {
      vehicleId: id,
      initialStatus: vehicle.status,
      waitSec: 0,
      served: !isQueued && vehicle.status !== "abandoned",
      abandoned: vehicle.status === "abandoned",
      assignedConnectorId: vehicle.assignedConnectorId,
      remainingChargeSec: isActive ? 0 : undefined,
      completed: !isQueued && !isActive && vehicle.status !== "abandoned",
    });
    if (!isQueued && !isActive) {
      resolved.add(id);
    }
  }

  const enabledConnectors = replayState.piles.flatMap((pile) => (pile.enabled ? pile.connectors.filter((c) => c.enabled) : []));
  const initialAbandonedCount = replayState.vehicles.reduce((count, v) => count + (v.status === "abandoned" ? 1 : 0), 0);
  const initialCurtailedEnergy = replayState.piles.reduce((sum, p) => sum + p.curtailedEnergyKWh, 0);

  let peakQueueLength = replayState.queue.length;
  let minStorageSocPercent = replayState.storage.capacityKWh > 0
    ? (replayState.storage.energyKWh / replayState.storage.capacityKWh) * 100
    : 0;
  let storageDepleted = minStorageSocPercent <= replayState.storage.minSocPercent + 0.05;
  let anyAbandoned = false;
  let anyPowerCurtailed = false;
  let stepsExecuted = 0;

  const canTerminateEarly = (): boolean => {
    if (!stopWhenTrackedResolved) return false;
    if (resolved.size >= trackedVehicles.size) return true;
    // If no tracked vehicle is active, and no unresolved queued vehicle has any compatible enabled connector
    // while infinite wait is enabled, they can never resolve within the horizon.
    if (replayConfig.maxAcceptableWaitSec === null) {
      let anyPossibleProgress = false;
      for (const [id, vehicle] of trackedVehicles) {
        if (resolved.has(id)) continue;
        if (ACTIVE_STATUSES.has(vehicle.status)) {
          anyPossibleProgress = true;
          break;
        }
        if (vehicle.status === "queued" && enabledConnectors.some((c) => isVehicleEligibleForConnector(vehicle, c))) {
          anyPossibleProgress = true;
          break;
        }
      }
      if (!anyPossibleProgress) return true;
    }
    return false;
  };

  activeReplayDepth += 1;
  try {
    for (let step = 0; step < horizonSec; step += 1) {
      if (canTerminateEarly()) break;
      stepSimulationReplayInPlace(replayState, replayConfig, 1);
      stepsExecuted += 1;

      const elapsed = replayState.timeSec - baseTimeSec;
      for (const [id, vehicle] of trackedVehicles) {
        if (resolved.has(id)) continue;
        const record = samples.get(id)!;
        if (record.initialStatus === "queued") {
          if (vehicle.status === "abandoned") {
            record.abandoned = true;
            record.served = false;
            record.waitSec = elapsed;
            resolved.add(id);
          } else if (vehicle.status !== "queued") {
            record.served = true;
            record.abandoned = false;
            record.waitSec = elapsed;
            record.assignedConnectorId = vehicle.assignedConnectorId;
            resolved.add(id);
          }
        } else if (ACTIVE_STATUSES.has(record.initialStatus)) {
          if (
            vehicle.completedAtSec !== undefined ||
            vehicle.status === "disconnecting" ||
            vehicle.status === "departing" ||
            vehicle.status === "departed"
          ) {
            record.completed = true;
            record.remainingChargeSec = elapsed;
            resolved.add(id);
          } else if (vehicle.status === "abandoned" || vehicle.status === "faulted") {
            record.abandoned = vehicle.status === "abandoned";
            record.completed = false;
            record.remainingChargeSec = elapsed;
            resolved.add(id);
          }
        }
      }

      if (replayState.queue.length > peakQueueLength) {
        peakQueueLength = replayState.queue.length;
      }
      const soc = replayState.storage.capacityKWh > 0
        ? (replayState.storage.energyKWh / replayState.storage.capacityKWh) * 100
        : 0;
      if (soc < minStorageSocPercent) {
        minStorageSocPercent = soc;
      }
      if (!storageDepleted && soc <= replayState.storage.minSocPercent + 0.05) {
        storageDepleted = true;
      }
      if (!anyPowerCurtailed) {
        const currentCurtailed = replayState.piles.reduce((sum, p) => sum + p.curtailedEnergyKWh, 0);
        if (currentCurtailed > initialCurtailedEnergy + EPSILON) {
          anyPowerCurtailed = true;
        } else {
          for (const pile of replayState.piles) {
            for (const c of pile.connectors) {
              if (c.requestedPowerKw > EPSILON && c.actualPowerKw + EPSILON < c.requestedPowerKw) {
                anyPowerCurtailed = true;
                break;
              }
            }
            if (anyPowerCurtailed) break;
          }
        }
      }
    }
  } finally {
    activeReplayDepth -= 1;
  }

  const finalAbandonedCount = replayState.vehicles.reduce((count, v) => count + (v.status === "abandoned" ? 1 : 0), 0);
  if (finalAbandonedCount > initialAbandonedCount) {
    anyAbandoned = true;
  }

  const vehiclesResult: Record<string, VehicleReplaySample> = {};
  for (const [id, record] of samples) {
    if (!resolved.has(id)) {
      if (record.initialStatus === "queued") {
        record.waitSec = horizonSec;
        record.served = false;
      } else if (ACTIVE_STATUSES.has(record.initialStatus)) {
        record.remainingChargeSec = horizonSec;
        record.completed = false;
      }
    }
    vehiclesResult[id] = record;
  }

  return {
    seed: effectiveSeed,
    baseTimeSec,
    endTimeSec: replayState.timeSec,
    stepsExecuted,
    vehicles: vehiclesResult,
    peakQueueLength,
    minStorageSocPercent,
    storageDepleted,
    anyAbandoned,
    anyPowerCurtailed,
  };
}

export function aggregateReplaySamples(
  samples: SingleReplayOutcome[],
  vehicleIds: string[],
  state: SimulationState,
  config: SimulationRuntimeConfig,
  meta: { seed: number; horizonSec: number; computeTimeMs?: number },
): StationForecast {
  const sampleCount = samples.length;
  if (sampleCount === 0) {
    throw new Error("无法聚合空的蒙特卡洛样本集合");
  }

  const vehicles: Record<string, WaitEstimate> = {};
  const allEnabledConnectors = state.piles.flatMap((pile) => (pile.enabled ? pile.connectors.filter((c) => c.enabled) : []));

  for (const vehicleId of vehicleIds) {
    const vehicle = state.vehicles.find((item) => item.id === vehicleId);
    if (!vehicle) {
      vehicles[vehicleId] = {
        expectedWaitSec: 0,
        confidence: "low",
        explanation: ["车辆不存在"],
        mode: "high_precision",
        sampleCount,
        seed: meta.seed,
      };
      continue;
    }

    const vehicleSamples = samples
      .map((sample) => sample.vehicles[vehicleId])
      .filter((item): item is VehicleReplaySample => Boolean(item));

    if (vehicle.status !== "queued") {
      const remainingValues = vehicleSamples
        .map((s) => s.remainingChargeSec)
        .filter((v): v is number => v !== undefined);
      const remainingQuantiles = remainingValues.length ? computeQuantiles(remainingValues) : undefined;
      const expectedRemainingChargeSec = remainingValues.length ? mean(remainingValues) : undefined;
      vehicles[vehicleId] = {
        expectedWaitSec: 0,
        likelyConnectorId: vehicle.assignedConnectorId,
        confidence: "high",
        explanation: [
          vehicle.status === "charging"
            ? `车辆已开始充电。高精度回放（${sampleCount} 次样本）预计剩余充电 ${formatDurationShort(expectedRemainingChargeSec ?? estimateRemainingChargeTime(vehicle))}。`
            : "车辆当前不在等待队列。",
        ],
        mode: "high_precision",
        sampleCount,
        expectedRemainingChargeSec,
        remainingChargeQuantiles: remainingQuantiles,
        seed: meta.seed,
      };
      continue;
    }

    const compatible = allEnabledConnectors.filter((c) => isVehicleEligibleForConnector(vehicle, c));
    const waitValues = vehicleSamples.map((s) => s.waitSec);
    const quantiles = computeQuantiles(waitValues);
    const expectedWaitSec = mean(waitValues);
    const servedCount = vehicleSamples.filter((s) => s.served).length;
    const abandonedCount = vehicleSamples.filter((s) => s.abandoned).length;
    const servedProbability = servedCount / sampleCount;
    const abandonProbability = abandonedCount / sampleCount;

    const connectorCounts = new Map<string, number>();
    for (const s of vehicleSamples) {
      if (s.assignedConnectorId) {
        connectorCounts.set(s.assignedConnectorId, (connectorCounts.get(s.assignedConnectorId) ?? 0) + 1);
      }
    }
    let likelyConnectorId: string | undefined;
    let bestCount = 0;
    for (const [connectorId, count] of connectorCounts) {
      if (count > bestCount) {
        bestCount = count;
        likelyConnectorId = connectorId;
      }
    }
    if (!likelyConnectorId && compatible.length > 0) {
      likelyConnectorId = compatible[0].id;
    }

    const spreadRatio = (quantiles.p90Sec - quantiles.p10Sec) / Math.max(60, quantiles.p50Sec);
    const confidence: WaitEstimate["confidence"] =
      compatible.length === 0 || servedProbability < 0.5 || sampleCount < 4
        ? "low"
        : sampleCount >= 12 && spreadRatio <= 0.35 && servedProbability >= 0.8
          ? "high"
          : "medium";

    const explanation: string[] = [];
    if (compatible.length === 0) {
      explanation.push(
        vehicle.chargingClass === "standard_dc"
          ? "普通车辆仅可使用 A 通用枪，当前 A 通用枪已故障停用，需等待恢复后才能服务。"
          : "当前所有兼容枪口均已故障停用，需等待枪口恢复后才能服务。",
      );
    } else {
      explanation.push(`高精度蒙特卡洛前向仿真（${sampleCount} 次独立样本，种子 ${meta.seed}），计入未来随机到达、功率共享与储能动态约束。`);
      explanation.push(`等待分布：P10 ${formatDurationShort(quantiles.p10Sec)} / P50 ${formatDurationShort(quantiles.p50Sec)} / P90 ${formatDurationShort(quantiles.p90Sec)}。`);
      if (abandonProbability > 0 || servedProbability < 1) {
        explanation.push(`接驳概率 ${(servedProbability * 100).toFixed(0)}%，超时弃队概率 ${(abandonProbability * 100).toFixed(0)}%。`);
      }
      if (vehicle.chargingClass === "standard_dc") {
        explanation.push("普通车辆仅可使用 A 通用枪，B 专用枪即使空闲也不计入本车服务能力。");
      }
    }

    vehicles[vehicleId] = {
      expectedWaitSec: Math.max(0, expectedWaitSec),
      likelyConnectorId,
      confidence,
      explanation,
      mode: "high_precision",
      sampleCount,
      quantiles,
      abandonProbability,
      servedProbability,
      seed: meta.seed,
    };
  }

  const peakQueues = samples.map((s) => s.peakQueueLength);
  const minSocs = samples.map((s) => s.minStorageSocPercent);
  const stationMetrics: StationForecastMetrics = {
    expectedPeakQueueLength: mean(peakQueues),
    p90PeakQueueLength: computePercentile(peakQueues, 90),
    expectedMinStorageSocPercent: mean(minSocs),
    p10MinStorageSocPercent: computePercentile(minSocs, 10),
    storageDepletionProbability: samples.filter((s) => s.storageDepleted).length / sampleCount,
    abandonEventProbability: samples.filter((s) => s.anyAbandoned).length / sampleCount,
    powerCurtailmentProbability: samples.filter((s) => s.anyPowerCurtailed).length / sampleCount,
  };

  return {
    mode: "high_precision",
    baseTimeSec: state.timeSec,
    sampleCount,
    seed: meta.seed,
    horizonSec: meta.horizonSec,
    computeTimeMs: meta.computeTimeMs ?? 0,
    vehicles,
    stationMetrics,
  };
}

export function forecastStationWaitTimes(
  state: SimulationState,
  config: SimulationRuntimeConfig = baseConfig,
  options: HighPrecisionForecastOptions = {},
): StationForecast {
  const mode: PredictionMode = options.forceHighPrecision
    ? "high_precision"
    : (config.predictionMode ?? DEFAULT_PREDICTION_MODE);
  const trackedIds = options.trackedVehicleIds ?? getDefaultTrackedVehicleIds(state);
  const horizonSec = resolveForecastHorizon(config, options.horizonSec);
  const rootSeed = deriveForecastRootSeed(state, config, options.seed);

  // Never recursively trigger high-precision Monte Carlo replay, and incur zero MC cost in standard mode.
  if (mode !== "high_precision" || isInsideForecastReplay()) {
    const startMs = performance.now();
    const vehicles: Record<string, WaitEstimate> = {};
    for (const id of trackedIds) {
      const est = estimateVehicleWaitTimeStandard(id, state, config);
      const vehicle = state.vehicles.find((item) => item.id === id);
      vehicles[id] = {
        ...est,
        mode: "standard",
        expectedRemainingChargeSec: vehicle && ACTIVE_STATUSES.has(vehicle.status)
          ? estimateRemainingChargeTime(vehicle)
          : undefined,
      };
    }
    return {
      mode: "standard",
      baseTimeSec: state.timeSec,
      sampleCount: 0,
      seed: rootSeed,
      horizonSec,
      computeTimeMs: performance.now() - startMs,
      vehicles,
    };
  }

  const sampleCount = resolveSampleCount(config, options.sampleCount);
  const startMs = performance.now();
  const samples: SingleReplayOutcome[] = new Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    const sampleSeed = deriveSampleSeed(rootSeed, i);
    samples[i] = runSingleForecastReplay(state, config, {
      seed: sampleSeed,
      horizonSec,
      trackedVehicleIds: trackedIds,
      stopWhenTrackedResolved: options.stopWhenTrackedResolved ?? true,
    });
  }
  const computeTimeMs = performance.now() - startMs;

  return aggregateReplaySamples(samples, trackedIds, state, config, {
    seed: rootSeed,
    horizonSec,
    computeTimeMs,
  });
}

export function estimateVehicleWaitTimeHighPrecision(
  vehicleId: string,
  state: SimulationState,
  config: SimulationRuntimeConfig = baseConfig,
  options: Omit<HighPrecisionForecastOptions, "trackedVehicleIds"> = {},
): WaitEstimate {
  const vehicle = state.vehicles.find((item) => item.id === vehicleId);
  if (!vehicle) {
    return {
      expectedWaitSec: 0,
      confidence: "low",
      explanation: ["车辆不存在"],
      mode: "high_precision",
    };
  }
  if (vehicle.status !== "queued") {
    return {
      expectedWaitSec: 0,
      likelyConnectorId: vehicle.assignedConnectorId,
      confidence: "high",
      explanation: [vehicle.status === "charging" ? "车辆已开始充电。" : "车辆当前不在等待队列。"],
      mode: "high_precision",
    };
  }
  const forecast = forecastStationWaitTimes(state, config, {
    ...options,
    trackedVehicleIds: [vehicleId],
    forceHighPrecision: true,
  });
  return forecast.vehicles[vehicleId];
}
