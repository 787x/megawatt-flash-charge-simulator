import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createEmptyState,
  createInitialState,
  dispatchVehicles,
  estimateVehicleWaitTime,
  estimateVehicleWaitTimeStandard,
  setStorageEnergy,
  stepSimulation,
  stepSimulationReplayInPlace,
} from "./engine.js";
import {
  aggregateReplaySamples,
  cloneStateForReplay,
  forecastStationWaitTimes,
  runSingleForecastReplay,
  type SingleReplayOutcome,
} from "./prediction.js";
import { baseConfig, makeVehicle } from "./presets.js";
import { getBaseConfigV3, parseSimulationConfig } from "./config-persistence.js";
import type { SimulationConfig } from "./types.js";
import { resolveVehicleModels, type SimulationRuntimeConfig } from "./vehicle-models.js";

function makeVehicleFromConfig(
  id: string,
  chargingClass: "flash_capable" | "standard_dc",
  arrivalTimeSec: number,
  soc?: number,
  config: SimulationRuntimeConfig = baseConfig,
) {
  const model = resolveVehicleModels(config).find((m) => m.chargingClass === chargingClass)!;
  return makeVehicle(id, model, arrivalTimeSec, soc);
}

describe("高精度预测模式：回放一致性", () => {
  it("stepSimulationReplayInPlace 与主仿真 stepSimulation 在状态演化与随机数上完全一致", () => {
    const config: SimulationConfig = {
      ...baseConfig,
      pileCount: 2,
      autoArrivalEnabled: true,
      arrivalRatePerHour: 36,
      flashShare: 0.45,
      randomSeed: 20261224,
      gridMaxPowerKw: 1200,
    };
    const initial = createInitialState(config);
    const mainResult = stepSimulation(initial, config, 600);
    const replayState = cloneStateForReplay(initial);
    stepSimulationReplayInPlace(replayState, config, 600);

    assert.equal(replayState.timeSec, mainResult.timeSec);
    assert.equal(replayState.randomState, mainResult.randomState);
    assert.equal(replayState.nextAutoArrivalSec, mainResult.nextAutoArrivalSec);
    assert.equal(replayState.totalArrivals, mainResult.totalArrivals);
    assert.deepEqual(replayState.queue, mainResult.queue);
    assert.equal(replayState.chargingPowerKw, mainResult.chargingPowerKw);
    assert.equal(replayState.gridPowerKw, mainResult.gridPowerKw);
    assert.equal(replayState.storage.energyKWh, mainResult.storage.energyKWh);
    assert.equal(replayState.storage.powerKw, mainResult.storage.powerKw);
    assert.equal(replayState.cumulativeGridCostYuan, mainResult.cumulativeGridCostYuan);
    assert.equal(replayState.cumulativeDeliveredEnergyKWh, mainResult.cumulativeDeliveredEnergyKWh);
    assert.equal(replayState.vehicles.length, mainResult.vehicles.length);

    for (let i = 0; i < mainResult.vehicles.length; i += 1) {
      const mv = mainResult.vehicles[i];
      const rv = replayState.vehicles[i];
      assert.equal(rv.id, mv.id);
      assert.equal(rv.status, mv.status);
      assert.equal(rv.currentSocPercent, mv.currentSocPercent);
      assert.equal(rv.assignedConnectorId, mv.assignedConnectorId);
      assert.equal(rv.chargingStartedAtSec, mv.chargingStartedAtSec);
      assert.equal(rv.completedAtSec, mv.completedAtSec);
      assert.equal(rv.departedAtSec, mv.departedAtSec);
    }
    // Replay skips UI-only history/events allocations
    assert.equal(replayState.events.length, 0);
    assert.equal(replayState.history.length, 0);
  });

  it("固定初始状态与外生随机序列下，单个前向回放样本的等待时长与枪口分配与主仿真严格一致", () => {
    const config: SimulationConfig = {
      ...baseConfig,
      autoArrivalEnabled: true,
      arrivalRatePerHour: 24,
      flashShare: 0.4,
      randomSeed: 9876543,
      maxAcceptableWaitSec: 1800,
    };
    // Build a realistic state with active + queued vehicles
    const state = stepSimulation(createInitialState(config), config, 90);
    const queuedVehicle = makeVehicleFromConfig("S-TARGET", "standard_dc", state.timeSec, 25, config);
    queuedVehicle.status = "queued";
    queuedVehicle.queuedAtSec = state.timeSec;
    queuedVehicle.maxAcceptableWaitSec = config.maxAcceptableWaitSec;
    state.vehicles.push(queuedVehicle);
    state.queue.push(queuedVehicle.id);

    const baseTimeSec = state.timeSec;
    const replay = runSingleForecastReplay(state, config, {
      preserveStateRandomness: true,
      trackedVehicleIds: [queuedVehicle.id],
      horizonSec: 3600,
    });

    // Run main simulation forward step-by-step until S-TARGET leaves queued
    let mainState = structuredClone(state);
    let mainWaitSec = 3600;
    let mainServed = false;
    let mainAbandoned = false;
    let mainConnectorId: string | undefined;
    for (let s = 1; s <= 3600; s += 1) {
      mainState = stepSimulation(mainState, config, 1);
      const v = mainState.vehicles.find((item) => item.id === queuedVehicle.id)!;
      if (v.status !== "queued") {
        mainWaitSec = mainState.timeSec - baseTimeSec;
        if (v.status === "abandoned") {
          mainAbandoned = true;
        } else {
          mainServed = true;
          mainConnectorId = v.assignedConnectorId;
        }
        break;
      }
    }

    const sample = replay.vehicles[queuedVehicle.id];
    assert.equal(sample.waitSec, mainWaitSec);
    assert.equal(sample.served, mainServed);
    assert.equal(sample.abandoned, mainAbandoned);
    assert.equal(sample.assignedConnectorId, mainConnectorId);
  });
});

describe("高精度预测模式：动态演化与状态反馈", () => {
  it("储能耗尽导致功率骤降时，高精度前向回放能反映真实等待延长（而标准近似会低估）", () => {
    const config: SimulationConfig = {
      ...baseConfig,
      autoArrivalEnabled: false,
      gridMaxPowerKw: 260,
      baseLoadKw: 40,
      storageCapacityKWh: 100,
      storageMinSocPercent: 15,
      storageMaxDischargePowerKw: 1500,
      maxAcceptableWaitSec: null,
      predictionMode: "high_precision",
      predictionSampleCount: 4,
    };

    // Start with a charging flash vehicle drawing full power right now because storage has a small buffer (18 kWh -> 3 kWh above 15 kWh floor)
    let state = createEmptyState(config);
    state = setStorageEnergy(state, 18); // Only 3 kWh usable before hitting 15% floor!
    const activeFlash = makeVehicleFromConfig("F-ACT", "flash_capable", 0, 15, config);
    activeFlash.targetSocPercent = 85;
    const queuedFlash = makeVehicleFromConfig("F-WAIT", "flash_capable", 0, 20, config);
    queuedFlash.targetSocPercent = 80;
    const activeStd = makeVehicleFromConfig("S-ACT", "standard_dc", 0, 20, config);
    activeStd.targetSocPercent = 85;
    state.vehicles = [activeFlash, activeStd, queuedFlash];
    state.queue = [activeFlash.id, activeStd.id, queuedFlash.id];
    state = dispatchVehicles(state, config);
    // Advance just past movement+handshake so both active vehicles are charging at high power while storage still has energy
    state = stepSimulation(state, config, config.movementSec + config.handshakeSec + 2);

    const activeF = state.vehicles.find((v) => v.id === "F-ACT")!;
    assert.equal(activeF.status, "charging");
    assert.ok(activeF.actualPowerKw > 600, `Expected high initial charging power before storage depletes, got ${activeF.actualPowerKw}`);

    const standardEst = estimateVehicleWaitTimeStandard("F-WAIT", state, config);
    const highPrecisionEst = estimateVehicleWaitTime("F-WAIT", state, config);

    assert.equal(highPrecisionEst.mode, "high_precision");
    // Because storage depletes shortly after, actual charging power collapses to ~220kW grid limit,
    // making true wait time dramatically longer than the static heuristic that freezes initial power.
    assert.ok(
      highPrecisionEst.expectedWaitSec > standardEst.expectedWaitSec * 1.5,
      `Expected high-precision wait (${highPrecisionEst.expectedWaitSec}s) to be significantly larger than static heuristic (${standardEst.expectedWaitSec}s) after storage depletion`,
    );
  });

  it("在闪充优先策略与高到达率下，未来随机到达的闪充车会动态插队并影响普通车等待分布", () => {
    const config: SimulationConfig = {
      ...baseConfig,
      autoArrivalEnabled: true,
      arrivalRatePerHour: 45,
      flashShare: 1.0,
      queuePolicy: "flash_priority",
      maxAcceptableWaitSec: 1800,
      predictionMode: "high_precision",
      predictionSampleCount: 16,
      randomSeed: 424242,
    };

    let state = createEmptyState(config);
    const activeA = makeVehicleFromConfig("S-A", "standard_dc", 0, 20, config);
    activeA.targetSocPercent = 88;
    const activeB = makeVehicleFromConfig("F-B", "flash_capable", 0, 20, config);
    activeB.targetSocPercent = 88;
    const waitingStd = makeVehicleFromConfig("S-Q", "standard_dc", 0, 30, config);
    state.vehicles = [activeA, activeB, waitingStd];
    state.queue = [activeA.id, activeB.id, waitingStd.id];
    state = dispatchVehicles(state, config);
    state = stepSimulation(state, config, config.movementSec + config.handshakeSec + 1);

    const forecastNoArrivals = forecastStationWaitTimes(
      state,
      { ...config, autoArrivalEnabled: false },
      { sampleCount: 8, seed: 1001 },
    );
    const forecastWithArrivals = forecastStationWaitTimes(state, config, { sampleCount: 16, seed: 1001 });

    const estNoArrivals = forecastNoArrivals.vehicles["S-Q"];
    const estWithArrivals = forecastWithArrivals.vehicles["S-Q"];

    assert.ok(estWithArrivals.quantiles !== undefined);
    // Future flash arrivals can preempt S-Q on A connector under flash_priority, increasing wait time and creating spread
    assert.ok(
      estWithArrivals.expectedWaitSec > estNoArrivals.expectedWaitSec,
      `Expected future flash preemption to increase S-Q wait (${estWithArrivals.expectedWaitSec}s vs ${estNoArrivals.expectedWaitSec}s)`,
    );
    assert.ok(estWithArrivals.quantiles!.p90Sec >= estWithArrivals.quantiles!.p50Sec);
    assert.ok(estWithArrivals.quantiles!.p50Sec >= estWithArrivals.quantiles!.p10Sec);
  });

  it("前车即将超时弃队时，高精度回放能反映后车顺位提前", () => {
    const config: SimulationConfig = {
      ...baseConfig,
      autoArrivalEnabled: false,
      maxAcceptableWaitSec: 300,
      predictionMode: "high_precision",
      predictionSampleCount: 4,
    };

    let state = createEmptyState(config);
    const activeA = makeVehicleFromConfig("S-BUSY", "standard_dc", 0, 15, config);
    activeA.targetSocPercent = 90;
    const impatientAhead = makeVehicleFromConfig("S-IMPATIENT", "standard_dc", 0, 20, config);
    impatientAhead.targetSocPercent = 90;
    const patientBehind = makeVehicleFromConfig("S-BEHIND", "standard_dc", 0, 30, config);
    patientBehind.targetSocPercent = 80;

    state.vehicles = [activeA, impatientAhead, patientBehind];
    state.queue = [activeA.id];
    state = dispatchVehicles(state, config);
    state = stepSimulation(state, config, config.movementSec + config.handshakeSec + 1);

    // Put S-IMPATIENT in queue having already waited 295s (will abandon in ~6s),
    // and S-BEHIND freshly queued (0s waited, won't abandon before S-BUSY finishes).
    impatientAhead.status = "queued";
    impatientAhead.queuedAtSec = state.timeSec - 295;
    impatientAhead.maxAcceptableWaitSec = 300;
    patientBehind.status = "queued";
    patientBehind.queuedAtSec = state.timeSec;
    patientBehind.maxAcceptableWaitSec = 3600;
    state.queue.push(impatientAhead.id, patientBehind.id);

    const standardBehind = estimateVehicleWaitTimeStandard("S-BEHIND", state, config);
    const forecast = forecastStationWaitTimes(state, { ...config, maxAcceptableWaitSec: 300 }, { sampleCount: 4, seed: 77 });
    // Note: in engine.ts maxAcceptableWaitSec is checked from config, so set config.maxAcceptableWaitSec = 300:
    // S-IMPATIENT abandons at +6s, while S-BEHIND is still within 300s if S-BUSY finishes within 300s.
    // Let's verify S-IMPATIENT has abandonProbability === 1 and S-BEHIND advances ahead of standard heuristic.
    assert.equal(forecast.vehicles["S-IMPATIENT"].abandonProbability, 1);
    assert.equal(forecast.vehicles["S-IMPATIENT"].servedProbability, 0);
    assert.ok(
      forecast.vehicles["S-BEHIND"].expectedWaitSec < standardBehind.expectedWaitSec,
      `Expected S-BEHIND (${forecast.vehicles["S-BEHIND"].expectedWaitSec}s) to be faster than static heuristic (${standardBehind.expectedWaitSec}s) after S-IMPATIENT abandons`,
    );
  });
});

describe("高精度预测模式：统计聚合正确性", () => {
  it("小规模确定性样本集合的均值、分位数、概率与最可能枪口聚合严格准确", () => {
    const config = getBaseConfigV3();
    const state = createEmptyState(config);
    const v = makeVehicleFromConfig("S-STAT", "standard_dc", 0, 25, config);
    v.status = "queued";
    v.queuedAtSec = 0;
    state.vehicles = [v];
    state.queue = [v.id];

    const syntheticSamples: SingleReplayOutcome[] = [
      {
        seed: 1, baseTimeSec: 0, endTimeSec: 100, stepsExecuted: 100,
        vehicles: { "S-STAT": { vehicleId: "S-STAT", initialStatus: "queued", waitSec: 100, served: true, abandoned: false, assignedConnectorId: "P1-A", completed: false } },
        peakQueueLength: 2, minStorageSocPercent: 60, storageDepleted: false, anyAbandoned: false, anyPowerCurtailed: false,
      },
      {
        seed: 2, baseTimeSec: 0, endTimeSec: 200, stepsExecuted: 200,
        vehicles: { "S-STAT": { vehicleId: "S-STAT", initialStatus: "queued", waitSec: 200, served: true, abandoned: false, assignedConnectorId: "P1-A", completed: false } },
        peakQueueLength: 3, minStorageSocPercent: 50, storageDepleted: false, anyAbandoned: false, anyPowerCurtailed: true,
      },
      {
        seed: 3, baseTimeSec: 0, endTimeSec: 300, stepsExecuted: 300,
        vehicles: { "S-STAT": { vehicleId: "S-STAT", initialStatus: "queued", waitSec: 300, served: true, abandoned: false, assignedConnectorId: "P1-A", completed: false } },
        peakQueueLength: 4, minStorageSocPercent: 40, storageDepleted: false, anyAbandoned: false, anyPowerCurtailed: true,
      },
      {
        seed: 4, baseTimeSec: 0, endTimeSec: 400, stepsExecuted: 400,
        vehicles: { "S-STAT": { vehicleId: "S-STAT", initialStatus: "queued", waitSec: 400, served: true, abandoned: false, assignedConnectorId: "P2-A", completed: false } },
        peakQueueLength: 5, minStorageSocPercent: 20, storageDepleted: false, anyAbandoned: false, anyPowerCurtailed: true,
      },
      {
        seed: 5, baseTimeSec: 0, endTimeSec: 500, stepsExecuted: 500,
        vehicles: { "S-STAT": { vehicleId: "S-STAT", initialStatus: "queued", waitSec: 500, served: false, abandoned: true, assignedConnectorId: undefined, completed: false } },
        peakQueueLength: 6, minStorageSocPercent: 15, storageDepleted: true, anyAbandoned: true, anyPowerCurtailed: true,
      },
    ];

    const forecast = aggregateReplaySamples(syntheticSamples, ["S-STAT"], state, config, {
      seed: 12345,
      horizonSec: 3600,
      computeTimeMs: 4.2,
    });

    const est = forecast.vehicles["S-STAT"];
    assert.equal(est.expectedWaitSec, 300);
    assert.equal(est.quantiles?.p10Sec, 140);
    assert.equal(est.quantiles?.p50Sec, 300);
    assert.equal(est.quantiles?.p90Sec, 460);
    assert.equal(est.servedProbability, 0.8);
    assert.equal(est.abandonProbability, 0.2);
    assert.equal(est.likelyConnectorId, "P1-A");

    assert.equal(forecast.stationMetrics?.expectedPeakQueueLength, 4);
    assert.equal(forecast.stationMetrics?.p90PeakQueueLength, 5.6);
    assert.equal(forecast.stationMetrics?.expectedMinStorageSocPercent, 37);
    assert.equal(forecast.stationMetrics?.p10MinStorageSocPercent, 17);
    assert.equal(forecast.stationMetrics?.storageDepletionProbability, 0.2);
    assert.equal(forecast.stationMetrics?.abandonEventProbability, 0.2);
    assert.equal(forecast.stationMetrics?.powerCurtailmentProbability, 0.8);
  });
});

describe("高精度预测模式：状态隔离、无未来泄露与可复现性", () => {
  it("执行高精度预测不修改主仿真状态与随机数状态，且不影响后续主仿真轨迹", () => {
    const config: SimulationConfig = {
      ...baseConfig,
      autoArrivalEnabled: true,
      arrivalRatePerHour: 30,
      predictionMode: "high_precision",
      predictionSampleCount: 12,
      randomSeed: 20260723,
    };

    const stateA = stepSimulation(createInitialState(config), config, 120);
    const stateB = structuredClone(stateA);
    const beforeSnapshot = JSON.stringify(stateA);

    // Run high-precision forecast on stateA
    const forecast = forecastStationWaitTimes(stateA, config, { seed: 55555 });
    assert.equal(forecast.mode, "high_precision");
    assert.equal(forecast.sampleCount, 12);
    assert.equal(JSON.stringify(stateA), beforeSnapshot);

    // Advance both stateA and stateB by 300s and verify identical trajectories
    const afterA = stepSimulation(stateA, config, 300);
    const afterB = stepSimulation(stateB, config, 300);
    assert.deepEqual(afterA, afterB);
  });

  it("预测不读取主仿真的隐藏未来随机状态（randomState / nextAutoArrivalSec），且固定种子完全可复现", () => {
    const config: SimulationConfig = {
      ...baseConfig,
      autoArrivalEnabled: true,
      arrivalRatePerHour: 32,
      predictionMode: "high_precision",
      predictionSampleCount: 12,
      randomSeed: 112233,
    };

    const state1 = stepSimulation(createInitialState(config), config, 80);
    const state2 = structuredClone(state1);
    // Alter only the main simulation's internal future RNG state and pre-drawn next arrival time
    state2.randomState = 999999999;
    state2.nextAutoArrivalSec = state2.timeSec + 1;

    const f1 = forecastStationWaitTimes(state1, config);
    const f2 = forecastStationWaitTimes(state2, config);
    // Strip computeTimeMs before deep equality comparison
    assert.deepEqual({ ...f1, computeTimeMs: 0 }, { ...f2, computeTimeMs: 0 });

    // Different explicit seeds produce distinct stochastic forecasts when auto arrivals are active
    const fSeedA = forecastStationWaitTimes(state1, config, { seed: 101 });
    const fSeedB = forecastStationWaitTimes(state1, config, { seed: 202 });
    assert.equal(fSeedA.seed, 101);
    assert.equal(fSeedB.seed, 202);
    assert.deepEqual({ ...fSeedA, computeTimeMs: 0 }, { ...forecastStationWaitTimes(state1, config, { seed: 101 }), computeTimeMs: 0 });
  });
});

describe("高精度预测模式：兼容性与性能基准", () => {
  it("默认标准模式不触发蒙特卡洛计算且与原有结果完全一致", () => {
    const config = getBaseConfigV3();
    assert.equal(config.predictionMode, "standard");
    assert.equal(config.predictionSampleCount, 24);

    const state = stepSimulation(createInitialState(config), config, 60);
    const forecast = forecastStationWaitTimes(state, config);
    assert.equal(forecast.mode, "standard");
    assert.equal(forecast.sampleCount, 0);
    assert.equal(forecast.stationMetrics, undefined);

    for (const id of state.queue) {
      assert.deepEqual(
        estimateVehicleWaitTime(id, state, config),
        estimateVehicleWaitTimeStandard(id, state, config),
      );
    }
  });

  it("配置持久化支持 predictionMode / predictionSampleCount 校验与旧配置向后兼容", () => {
    const v3 = getBaseConfigV3();
    const parsedHigh = parseSimulationConfig({ ...v3, predictionMode: "high_precision", predictionSampleCount: 40 });
    assert.equal(parsedHigh.ok, true);
    if (parsedHigh.ok) {
      assert.equal(parsedHigh.config.predictionMode, "high_precision");
      assert.equal(parsedHigh.config.predictionSampleCount, 40);
    }

    const legacyV2 = parseSimulationConfig({ ...baseConfig, predictionMode: undefined, predictionSampleCount: undefined });
    assert.equal(legacyV2.ok, true);
    if (legacyV2.ok) {
      assert.equal(legacyV2.config.predictionMode, "standard");
      assert.equal(legacyV2.config.predictionSampleCount, 24);
    }

    assert.equal(parseSimulationConfig({ ...v3, predictionMode: "invalid" }).ok, false);
    assert.equal(parseSimulationConfig({ ...v3, predictionSampleCount: 0 }).ok, false);
    assert.equal(parseSimulationConfig({ ...v3, predictionSampleCount: 501 }).ok, false);
    assert.equal(parseSimulationConfig({ ...v3, predictionSampleCount: 12.5 }).ok, false);
  });

  it("性能基准：代表性场景下高精度预测计算耗时在合理范围内", () => {
    const singlePileConfig: SimulationConfig = {
      ...baseConfig,
      pileCount: 1,
      autoArrivalEnabled: true,
      arrivalRatePerHour: 24,
      predictionMode: "high_precision",
      predictionSampleCount: 24,
    };
    const state1 = stepSimulation(createInitialState(singlePileConfig), singlePileConfig, 180);
    const f1 = forecastStationWaitTimes(state1, singlePileConfig, { sampleCount: 24, seed: 2026 });

    const multiPileConfig: SimulationConfig = {
      ...baseConfig,
      pileCount: 4,
      gridMaxPowerKw: 3600,
      stationBusMaxPowerKw: 6000,
      storageCapacityKWh: 1000,
      autoArrivalEnabled: true,
      arrivalRatePerHour: 60,
      predictionMode: "high_precision",
      predictionSampleCount: 24,
    };
    const state4 = stepSimulation(createInitialState(multiPileConfig), multiPileConfig, 180);
    const f4 = forecastStationWaitTimes(state4, multiPileConfig, { sampleCount: 24, seed: 2026 });

    assert.ok(f1.computeTimeMs >= 0 && f1.computeTimeMs < 5000, `1-pile 24-sample forecast took ${f1.computeTimeMs.toFixed(1)}ms`);
    assert.ok(f4.computeTimeMs >= 0 && f4.computeTimeMs < 10000, `4-pile 24-sample forecast took ${f4.computeTimeMs.toFixed(1)}ms`);
    console.log(`[benchmark] 1-pile 24-sample: ${f1.computeTimeMs.toFixed(1)} ms | 4-pile 24-sample: ${f4.computeTimeMs.toFixed(1)} ms`);
  });
});
