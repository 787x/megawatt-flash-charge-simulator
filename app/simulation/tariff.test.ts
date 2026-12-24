import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cloneConfigV3, getBaseConfigV3, parseSimulationConfig } from "./config-persistence.js";
import { createEmptyState, stepSimulation } from "./engine.js";
import {
  calculateNetStorageSavingsYuan,
  createDefaultTariffConfig,
  getTariffAtTime,
  validateTariffConfig,
} from "./tariff.js";

describe("分时电价（TOU）与储能套利模型", () => {
  it("正确映射跨天 24 小时电价时段", () => {
    const tariff = createDefaultTariffConfig();
    assert.deepEqual(getTariffAtTime(0, tariff), { hour: 8, tier: "flat", priceYuanPerKWh: 0.78 });
    assert.deepEqual(getTariffAtTime(2 * 3600, tariff), { hour: 10, tier: "peak", priceYuanPerKWh: 1.28 });
    assert.deepEqual(getTariffAtTime(15 * 3600, tariff), { hour: 23, tier: "valley", priceYuanPerKWh: 0.35 });
    assert.deepEqual(getTariffAtTime(16 * 3600, tariff), { hour: 0, tier: "valley", priceYuanPerKWh: 0.35 });
  });

  it("峰谷套利策略在谷段主动补能、峰段优先放电替代高价电网电", () => {
    const valleyConfig = cloneConfigV3(getBaseConfigV3());
    valleyConfig.autoArrivalEnabled = false;
    valleyConfig.storageInitialSocPercent = 40;
    valleyConfig.tariff = {
      ...createDefaultTariffConfig(),
      startHour: 23,
      storageStrategy: "tou_arbitrage_and_shaving",
      arbitrageChargeMaxSocPercent: 90,
      arbitrageDischargeMinSocPercent: 30,
    };

    const valleyState = stepSimulation(createEmptyState(valleyConfig), valleyConfig, 60);
    assert.ok(valleyState.storage.powerKw < 0, "谷段应主动从电网给储能充电");
    assert.ok(valleyState.storage.cumulativeChargeKWh > 0);

    const peakConfig = cloneConfigV3(getBaseConfigV3());
    peakConfig.autoArrivalEnabled = false;
    peakConfig.baseLoadKw = 100;
    peakConfig.storageInitialSocPercent = 80;
    peakConfig.tariff = {
      ...createDefaultTariffConfig(),
      startHour: 10,
      storageStrategy: "tou_arbitrage_and_shaving",
      arbitrageChargeMaxSocPercent: 90,
      arbitrageDischargeMinSocPercent: 30,
    };

    const peakState = stepSimulation(createEmptyState(peakConfig), peakConfig, 60);
    assert.ok(peakState.storage.powerKw > 0, "峰段应优先由储能放电覆盖站内负荷");
    assert.ok(peakState.gridPowerKw < 1, "峰段负荷未超储能可放功率时，电网取电应接近 0");
    assert.ok(peakState.cumulativeGridCostYuan < peakState.cumulativeBaselineNoStorageCostYuan);
  });

  it("仅削峰策略在负荷未超电网限额时不主动在峰段放电", () => {
    const peakConfig = cloneConfigV3(getBaseConfigV3());
    peakConfig.autoArrivalEnabled = false;
    peakConfig.baseLoadKw = 100;
    peakConfig.storageInitialSocPercent = 80;
    peakConfig.tariff = {
      ...createDefaultTariffConfig(),
      startHour: 10,
      storageStrategy: "peak_shaving_only",
    };

    const peakState = stepSimulation(createEmptyState(peakConfig), peakConfig, 60);
    assert.ok(peakState.storage.powerKw <= 0, "仅削峰模式在负荷低于电网限额时不放电");
    assert.ok(peakState.gridPowerKw >= 100);
  });

  it("校验合法与非法分时电价配置，并兼容旧版 JSON 缺省回填", () => {
    assert.equal(validateTariffConfig(undefined).ok, true);
    assert.equal(validateTariffConfig({ startHour: 24 }).ok, false);
    assert.equal(validateTariffConfig({ peakPriceYuanPerKWh: -1 }).ok, false);
    assert.equal(validateTariffConfig({ storageStrategy: "invalid" }).ok, false);
    assert.equal(validateTariffConfig({ arbitrageDischargeMinSocPercent: 85, arbitrageChargeMaxSocPercent: 80 }).ok, false);
    assert.equal(validateTariffConfig({ hourlyTiers: ["peak"] }).ok, false);

    const legacyV3 = parseSimulationConfig({
      ...getBaseConfigV3(),
      tariff: undefined,
    });
    assert.equal(legacyV3.ok, true);
    if (legacyV3.ok) {
      assert.equal(legacyV3.config.tariff?.storageStrategy, "peak_shaving_only");
      assert.equal(legacyV3.config.tariff?.hourlyTiers.length, 24);
    }
  });

  it("储能净节省电费按谷价折算余量变化，避免谷充虚亏或初始放空虚盈", () => {
    const tariff = createDefaultTariffConfig();
    // 谷段从电网充电 10 kWh（电池侧充入 9.5 kWh），净节省应约为 0
    const valleyChargeSavings = calculateNetStorageSavingsYuan(
      {
        cumulativeGridCostYuan: 10 * tariff.valleyPriceYuanPerKWh,
        cumulativeBaselineNoStorageCostYuan: 0,
        cumulativeChargeKWh: 9.5,
        cumulativeDischargeKWh: 0,
        chargeEfficiency: 0.95,
      },
      tariff,
    );
    assert.ok(Math.abs(valleyChargeSavings) < 1e-6);

    // 峰段放电替代 10 kWh 负荷（电池侧放出 10 / 0.94 kWh），应扣除谷价补能成本
    const dischargedBatteryKWh = 10 / 0.94;
    const peakDischargeSavings = calculateNetStorageSavingsYuan(
      {
        cumulativeGridCostYuan: 0,
        cumulativeBaselineNoStorageCostYuan: 10 * tariff.peakPriceYuanPerKWh,
        cumulativeChargeKWh: 0,
        cumulativeDischargeKWh: dischargedBatteryKWh,
        chargeEfficiency: 0.95,
      },
      tariff,
    );
    const expectedNet = 10 * tariff.peakPriceYuanPerKWh - (dischargedBatteryKWh / 0.95) * tariff.valleyPriceYuanPerKWh;
    assert.ok(Math.abs(peakDischargeSavings - expectedNet) < 1e-6);
    assert.ok(peakDischargeSavings > 0 && peakDischargeSavings < 10 * tariff.peakPriceYuanPerKWh);
  });
});
