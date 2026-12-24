import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildSeedList,
  buildSweepValues,
  findTippingPoint,
  percentile,
  runAbComparison,
  runSensitivitySweep,
  runSingleBatch,
  serializeAbComparisonCsv,
  serializeSensitivityCsv,
  type BatchRunMetrics,
} from "./batch-runner.js";
import { cloneConfigV3, getBaseConfigV3 } from "./config-persistence.js";
import { createInitialState, stepSimulation } from "./engine.js";

describe("离线批量仿真、A/B 对比与 P90/弃队敏感性扫描", () => {
  it("分位数计算覆盖空数组、单值与线性插值", () => {
    assert.equal(percentile([], 90), 0);
    assert.equal(percentile([42], 90), 42);
    assert.equal(percentile([10, 20, 30, 40, 50], 50), 30);
    assert.equal(percentile([0, 100], 90), 90);
    assert.equal(percentile([30, 10, 20, 40], 50), 25);
  });

  it("runSingleBatch 原地步进与逐秒 stepSimulation 结果完全一致", () => {
    const config = cloneConfigV3(getBaseConfigV3());
    config.randomSeed = 123456;
    const durationSec = 600;

    const batchMetrics = runSingleBatch(config, { durationSec, seed: config.randomSeed, timelineSampleSec: 60 });

    let liveState = createInitialState(config);
    for (let s = 0; s < durationSec; s += 1) {
      liveState = stepSimulation(liveState, config, 1);
    }

    assert.equal(batchMetrics.durationSec, liveState.timeSec);
    assert.equal(batchMetrics.totalArrivals, liveState.totalArrivals);
    assert.ok(Math.abs(batchMetrics.storageDischargeKWh - liveState.storage.cumulativeDischargeKWh) < 1e-6);
    assert.ok(Math.abs(batchMetrics.gridCostYuan - liveState.cumulativeGridCostYuan) < 1e-6);
    assert.ok(Math.abs(batchMetrics.deliveredEnergyKWh - liveState.cumulativeDeliveredEnergyKWh) < 1e-6);
    assert.equal(batchMetrics.timeline.length, 11);
  });

  it("场景 A/B 对比在同一随机种子下可量化多桩扩容收益并导出 CSV", () => {
    const configA = cloneConfigV3(getBaseConfigV3());
    configA.pileCount = 1;
    configA.arrivalRatePerHour = 36;
    configA.scenarioName = "单桩基线";

    const configB = cloneConfigV3(configA);
    configB.pileCount = 3;
    configB.gridMaxPowerKw = 3000;
    configB.stationBusMaxPowerKw = 4800;
    configB.scenarioName = "三桩扩容";

    const progressEvents: [number, number][] = [];
    const result = runAbComparison(
      configA,
      configB,
      { durationSec: 3600, seeds: buildSeedList(20260723, 2) },
      { onProgress: (done, total) => progressEvents.push([done, total]) },
    );

    assert.equal(progressEvents.length, 4);
    assert.deepEqual(progressEvents[progressEvents.length - 1], [4, 4]);
    assert.ok(result.metricsB.completedCount >= result.metricsA.completedCount);
    assert.ok(result.metricsB.p90WaitSec <= result.metricsA.p90WaitSec);

    const csv = serializeAbComparisonCsv(result);
    assert.ok(csv.startsWith("\ufeff指标,方案A(单桩基线),方案B(三桩扩容),差值(B-A)"));
    assert.ok(csv.includes("全车 P90 等待(秒)"));
    assert.ok(csv.includes("总购电成本(元)"));
  });

  it("敏感性扫描随到达率升高体现排队/弃队恶化并识别拐点与导出 CSV", () => {
    const config = cloneConfigV3(getBaseConfigV3());
    config.pileCount = 1;
    config.maxAcceptableWaitSec = 10 * 60;

    const values = buildSweepValues("arrivalRatePerHour", 8, 48, 3);
    assert.deepEqual(values, [8, 28, 48]);

    const result = runSensitivitySweep(config, {
      parameter: "arrivalRatePerHour",
      values,
      durationSec: 3600,
      seeds: [20260723],
      abandonThresholdPercent: 5,
    });

    assert.equal(result.points.length, 3);
    assert.ok(result.points[2].metrics.p90WaitSec >= result.points[0].metrics.p90WaitSec);
    assert.ok(result.points[2].metrics.abandonRatePercent >= result.points[0].metrics.abandonRatePercent);

    const csv = serializeSensitivityCsv(result);
    assert.ok(csv.startsWith("\ufeff平均到达率(辆/h),"));
    assert.equal(csv.trim().split("\n").length, 4);
  });

  it("高到达率 8 小时批量仿真不会被 500 辆车截断，且拐点判定区分参数方向与 CSV 转义", () => {
    const config = cloneConfigV3(getBaseConfigV3());
    config.pileCount = 4;
    config.gridMaxPowerKw = 3600;
    config.stationBusMaxPowerKw = 6000;
    config.arrivalRatePerHour = 90;

    const metrics = runSingleBatch(config, { durationSec: 8 * 3600, seed: 20260723, timelineSampleSec: 600 });
    assert.ok(metrics.totalArrivals > 550, `8 小时 90 辆/h 到达总数应超过 550，实际为 ${metrics.totalArrivals}`);

    const makePoint = (parameterValue: number, abandonRatePercent: number) => ({
      parameterValue,
      metrics: { abandonRatePercent } as BatchRunMetrics,
    });

    // 容量类参数（越高越好）：应标出首个弃队率降到阈值以下的“达标拐点”
    const pileTip = findTippingPoint("pileCount", [makePoint(1, 35), makePoint(2, 12), makePoint(3, 3), makePoint(4, 0)], 5);
    assert.equal(pileTip.tippingPointKind, "meets_threshold");
    assert.equal(pileTip.tippingPoint?.parameterValue, 3);

    // 容量类全区间均超阈值
    const allHigh = findTippingPoint("gridMaxPowerKw", [makePoint(600, 20), makePoint(1000, 10)], 5);
    assert.equal(allHigh.tippingPointKind, "all_above_threshold");
    assert.equal(allHigh.tippingPoint, null);

    // 负荷类参数（越高越差）：应标出首个超阈值的“预警拐点”
    const arrivalTip = findTippingPoint("arrivalRatePerHour", [makePoint(10, 1), makePoint(20, 4), makePoint(30, 8)], 5);
    assert.equal(arrivalTip.tippingPointKind, "exceeds_threshold");
    assert.equal(arrivalTip.tippingPoint?.parameterValue, 30);

    // CSV 含逗号与引号的方案名应正确双引号转义
    const csv = serializeAbComparisonCsv({
      labelA: '基线, "A"',
      labelB: "对比B",
      durationSec: 3600,
      seeds: [1],
      metricsA: metrics,
      metricsB: metrics,
      deltas: {
        completedCount: 0,
        abandonRatePercent: 0,
        avgWaitSec: 0,
        p90WaitSec: 0,
        standardP90WaitSec: 0,
        curtailedEnergyKWh: 0,
        gridCostYuan: 0,
        storageSavingsYuan: 0,
      },
    });
    assert.ok(csv.startsWith('\ufeff指标,"方案A(基线, ""A"")",方案B(对比B),差值(B-A)\n'));
  });
});
