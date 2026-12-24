import { baseConfig, scenarioPresets } from "./presets.js";
import { cloneTariffConfig, createDefaultTariffConfig, validateTariffConfig } from "./tariff.js";
import { stationPolicies, type SimulationConfig, type SimulationConfigV3 } from "./types.js";
import {
  cloneVehicleModels,
  migrateConfigV2ToV3,
  validateVehicleModels,
  type VehicleModelValidationError,
} from "./vehicle-models.js";

let _baseConfigV3: SimulationConfigV3 | null = null;

export function getBaseConfigV3(): SimulationConfigV3 {
  if (!_baseConfigV3) {
    const v3Partial = migrateConfigV2ToV3(baseConfig);
    const { flashChargingCurve: _fc, standardChargingCurve: _sc, schemaVersion: _sv, tariff: _t, ...rest } = baseConfig;
    _baseConfigV3 = {
      ...rest,
      schemaVersion: 3,
      vehicleModels: v3Partial.vehicleModels,
      tariff: createDefaultTariffConfig(),
    } as SimulationConfigV3;
  }
  return _baseConfigV3;
}

export type ParseConfigResult =
  | { ok: true; config: SimulationConfigV3 }
  | { ok: false; error: string };

export function parseSimulationConfig(input: unknown): ParseConfigResult {
  if (input == null || typeof input !== "object") {
    return { ok: false, error: "输入不是合法 JSON 对象" };
  }

  const obj = input as Record<string, unknown>;

  if ("pileCount" in obj && (typeof obj.pileCount !== "number" || !Number.isInteger(obj.pileCount) || obj.pileCount < 1 || obj.pileCount > 8)) {
    return { ok: false, error: "充电桩数量必须是 1–8 的整数" };
  }
  if ("stationPowerPolicy" in obj && !stationPolicies.some((policy) => policy === obj.stationPowerPolicy)) {
    return { ok: false, error: "未知站级功率策略" };
  }
  const tariffResult = validateTariffConfig(obj.tariff);
  if (!tariffResult.ok) {
    return { ok: false, error: tariffResult.error };
  }

  if (obj.schemaVersion === 3) {
    const v3 = obj as unknown as SimulationConfigV3;
    if (!Array.isArray(v3.vehicleModels)) {
      return { ok: false, error: "v3 配置缺少 vehicleModels 数组" };
    }
    const errors: VehicleModelValidationError[] = validateVehicleModels(v3.vehicleModels);
    if (errors.length > 0) {
      return { ok: false, error: `车型目录不合法：${errors.map((e) => e.message).join("；")}` };
    }
    const { vehicleModels: _ignored, tariff: _ignoredTariff, ...rest } = v3;
    return {
      ok: true,
      config: {
        ...rest,
        pileCount: rest.pileCount ?? baseConfig.pileCount,
        stationPowerPolicy: rest.stationPowerPolicy ?? baseConfig.stationPowerPolicy,
        schemaVersion: 3,
        vehicleModels: cloneVehicleModels(v3.vehicleModels),
        tariff: tariffResult.tariff,
      } as SimulationConfigV3,
    };
  }

  if (obj.schemaVersion === 2 || obj.schemaVersion === undefined) {
    const merged = { ...baseConfig, ...obj } as SimulationConfig;
    merged.schemaVersion = 2;
    const v3Partial = migrateConfigV2ToV3(merged);
    const errors = validateVehicleModels(v3Partial.vehicleModels);
    if (errors.length > 0) {
      return { ok: false, error: `v2 迁移后车型目录不合法：${errors.map((e) => e.message).join("；")}` };
    }
    const { flashChargingCurve: _fc, standardChargingCurve: _sc, schemaVersion: _sv, tariff: _ignoredTariff, ...rest } = merged;
    return {
      ok: true,
      config: {
        ...rest,
        schemaVersion: 3,
        vehicleModels: v3Partial.vehicleModels,
        tariff: tariffResult.tariff,
      } as SimulationConfigV3,
    };
  }

  return { ok: false, error: `不支持的 schemaVersion: ${String(obj.schemaVersion)}` };
}

export function normalizeSimulationConfig(input: unknown): SimulationConfigV3 {
  const result = parseSimulationConfig(input);
  if (result.ok) return result.config;
  return cloneConfigV3(getBaseConfigV3());
}

export function cloneConfigV3(config: SimulationConfigV3): SimulationConfigV3 {
  const { vehicleModels, tariff, ...rest } = config;
  return {
    ...rest,
    vehicleModels: cloneVehicleModels(vehicleModels),
    tariff: cloneTariffConfig(tariff),
  } as SimulationConfigV3;
}

export function getScenarioConfigV3(name: string, partial: Partial<SimulationConfig>): SimulationConfigV3 {
  const base = cloneConfigV3(getBaseConfigV3());
  const { flashChargingCurve: _fc, standardChargingCurve: _sc, schemaVersion: _sv, vehicleModels: _vm, tariff, ...scalarOverrides } = partial as Partial<Omit<SimulationConfig, "schemaVersion">> & { schemaVersion?: number; vehicleModels?: SimulationConfigV3["vehicleModels"] };
  return {
    ...base,
    ...scalarOverrides,
    tariff: tariff ? cloneTariffConfig(tariff) : base.tariff,
    scenarioName: name,
  } as SimulationConfigV3;
}
