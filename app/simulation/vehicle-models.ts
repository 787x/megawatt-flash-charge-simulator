import { flashCurve, standardCurve } from "./presets.js";
import type {
  ChargingCurvePoint,
  SimulationConfig,
  SimulationConfigV3,
  VehicleChargingClass,
  VehicleModel,
} from "./types.js";

export const DEFAULT_FLASH_MODEL_ID = "default-flash";
export const DEFAULT_STANDARD_MODEL_ID = "default-standard";

export const DEFAULT_FLASH_CAPACITY_KWH = 112;
export const DEFAULT_STANDARD_CAPACITY_KWH = 76;

export const CAPACITY_MIN_KWH = 20;
export const CAPACITY_MAX_KWH = 2000;
export const MODEL_NAME_MAX_LENGTH = 40;
export const CURVE_MAX_POWER_KW = 1500;
export const CURVE_MIN_POINTS = 2;
export const CURVE_MAX_POINTS = 101;

let idCounter = 0;

export function createVehicleModelId(): string {
  idCounter += 1;
  return `vm-${Date.now().toString(36)}-${idCounter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function cloneChargingCurve(points: ChargingCurvePoint[]): ChargingCurvePoint[] {
  return points.map((point) => ({ ...point }));
}

export function cloneDefaultChargingCurve(chargingClass: VehicleChargingClass): ChargingCurvePoint[] {
  return chargingClass === "flash_capable"
    ? cloneChargingCurve(flashCurve)
    : cloneChargingCurve(standardCurve);
}

export function cloneVehicleModel(model: VehicleModel): VehicleModel {
  return {
    ...model,
    chargingCurve: cloneChargingCurve(model.chargingCurve),
  };
}

export function cloneVehicleModels(models: VehicleModel[]): VehicleModel[] {
  return models.map(cloneVehicleModel);
}

export const defaultVehicleModels: VehicleModel[] = [
  {
    id: DEFAULT_FLASH_MODEL_ID,
    name: "兆瓦闪充车辆",
    chargingClass: "flash_capable",
    usableBatteryCapacityKWh: DEFAULT_FLASH_CAPACITY_KWH,
    chargingCurve: cloneDefaultChargingCurve("flash_capable"),
  },
  {
    id: DEFAULT_STANDARD_MODEL_ID,
    name: "普通直流快充车辆",
    chargingClass: "standard_dc",
    usableBatteryCapacityKWh: DEFAULT_STANDARD_CAPACITY_KWH,
    chargingCurve: cloneDefaultChargingCurve("standard_dc"),
  },
];

function isValidCurve(points: ChargingCurvePoint[]): boolean {
  if (!Array.isArray(points) || points.length < 2) return false;
  for (const point of points) {
    if (typeof point.soc !== "number" || !Number.isFinite(point.soc)) return false;
    if (typeof point.powerKw !== "number" || !Number.isFinite(point.powerKw)) return false;
    if (point.soc < 0 || point.soc > 100) return false;
    if (point.powerKw < 0) return false;
  }
  for (let i = 1; i < points.length; i++) {
    if (points[i].soc <= points[i - 1].soc) return false;
  }
  return true;
}

export interface VehicleModelValidationError {
  type:
    | "missing_flash_model"
    | "missing_standard_model"
    | "duplicate_id"
    | "duplicate_name"
    | "empty_name"
    | "name_too_long"
    | "invalid_capacity"
    | "invalid_curve";
  message: string;
  modelId?: string;
}

export function validateVehicleModels(models: VehicleModel[]): VehicleModelValidationError[] {
  const errors: VehicleModelValidationError[] = [];

  if (!Array.isArray(models) || models.length === 0) {
    errors.push({ type: "missing_flash_model", message: "车型目录为空" });
    errors.push({ type: "missing_standard_model", message: "车型目录为空" });
    return errors;
  }

  const hasFlash = models.some((m) => m.chargingClass === "flash_capable");
  const hasStandard = models.some((m) => m.chargingClass === "standard_dc");
  if (!hasFlash) errors.push({ type: "missing_flash_model", message: "车型目录缺少闪充车型" });
  if (!hasStandard) errors.push({ type: "missing_standard_model", message: "车型目录缺少普通车型" });

  const idSet = new Set<string>();
  const nameSet = new Set<string>();

  for (const model of models) {
    if (!model.id || typeof model.id !== "string" || model.id.trim() === "") {
      errors.push({ type: "duplicate_id", message: `车型 ID 为空`, modelId: model.id });
    } else if (idSet.has(model.id)) {
      errors.push({ type: "duplicate_id", message: `车型 ID 重复: ${model.id}`, modelId: model.id });
    } else {
      idSet.add(model.id);
    }

    const trimmedName = typeof model.name === "string" ? model.name.trim() : "";
    if (trimmedName === "") {
      errors.push({ type: "empty_name", message: `车型名称为空`, modelId: model.id });
    } else if (trimmedName.length > MODEL_NAME_MAX_LENGTH) {
      errors.push({ type: "name_too_long", message: `车型名称超过 ${MODEL_NAME_MAX_LENGTH} 字符: ${model.name}`, modelId: model.id });
    } else {
      const lowerName = trimmedName.toLowerCase();
      if (nameSet.has(lowerName)) {
        errors.push({ type: "duplicate_name", message: `车型名称重复: ${model.name}`, modelId: model.id });
      } else {
        nameSet.add(lowerName);
      }
    }

    if (typeof model.usableBatteryCapacityKWh !== "number" ||
        !Number.isFinite(model.usableBatteryCapacityKWh) ||
        model.usableBatteryCapacityKWh < CAPACITY_MIN_KWH ||
        model.usableBatteryCapacityKWh > CAPACITY_MAX_KWH) {
      errors.push({
        type: "invalid_capacity",
        message: `车型容量 ${model.usableBatteryCapacityKWh}kWh 不在 ${CAPACITY_MIN_KWH}–${CAPACITY_MAX_KWH} 范围内`,
        modelId: model.id,
      });
    }

    if (!isValidCurve(model.chargingCurve)) {
      errors.push({ type: "invalid_curve", message: `车型充电曲线不合法`, modelId: model.id });
    }
  }

  return errors;
}

export type SimulationRuntimeConfig = SimulationConfig | SimulationConfigV3;

export function resolveVehicleModels(config: SimulationRuntimeConfig): VehicleModel[] {
  if (config.schemaVersion === 3) {
    return cloneVehicleModels(config.vehicleModels);
  }
  return [
    {
      id: DEFAULT_FLASH_MODEL_ID,
      name: "兆瓦闪充车辆",
      chargingClass: "flash_capable",
      usableBatteryCapacityKWh: DEFAULT_FLASH_CAPACITY_KWH,
      chargingCurve: cloneChargingCurve(config.flashChargingCurve),
    },
    {
      id: DEFAULT_STANDARD_MODEL_ID,
      name: "普通直流快充车辆",
      chargingClass: "standard_dc",
      usableBatteryCapacityKWh: DEFAULT_STANDARD_CAPACITY_KWH,
      chargingCurve: cloneChargingCurve(config.standardChargingCurve),
    },
  ];
}

export function migrateConfigV2ToV3(v2: SimulationConfig): { schemaVersion: 3; vehicleModels: VehicleModel[] } {
  const flashCurveSource = Array.isArray(v2.flashChargingCurve) && v2.flashChargingCurve.length >= 2
    ? v2.flashChargingCurve
    : flashCurve;
  const standardCurveSource = Array.isArray(v2.standardChargingCurve) && v2.standardChargingCurve.length >= 2
    ? v2.standardChargingCurve
    : standardCurve;

  return {
    schemaVersion: 3,
    vehicleModels: [
      {
        id: DEFAULT_FLASH_MODEL_ID,
        name: "兆瓦闪充车辆",
        chargingClass: "flash_capable",
        usableBatteryCapacityKWh: DEFAULT_FLASH_CAPACITY_KWH,
        chargingCurve: cloneChargingCurve(flashCurveSource),
      },
      {
        id: DEFAULT_STANDARD_MODEL_ID,
        name: "普通直流快充车辆",
        chargingClass: "standard_dc",
        usableBatteryCapacityKWh: DEFAULT_STANDARD_CAPACITY_KWH,
        chargingCurve: cloneChargingCurve(standardCurveSource),
      },
    ],
  };
}

export function isModelNameValid(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && trimmed.length <= MODEL_NAME_MAX_LENGTH;
}

export function isModelNameUnique(models: VehicleModel[], name: string, excludeId?: string): boolean {
  const lower = name.trim().toLowerCase();
  return !models.some((m) => m.id !== excludeId && m.name.trim().toLowerCase() === lower);
}

export function createVehicleModel(
  name: string,
  chargingClass: VehicleChargingClass,
  capacityKWh: number,
): { ok: true; model: VehicleModel } | { ok: false; error: string } {
  const trimmedName = name.trim();
  if (!isModelNameValid(trimmedName)) {
    return { ok: false, error: trimmedName.length === 0 ? "车型名称不能为空" : `车型名称超过 ${MODEL_NAME_MAX_LENGTH} 字符` };
  }
  if (!Number.isFinite(capacityKWh) || capacityKWh < CAPACITY_MIN_KWH || capacityKWh > CAPACITY_MAX_KWH) {
    return { ok: false, error: `容量必须在 ${CAPACITY_MIN_KWH}–${CAPACITY_MAX_KWH} kWh 之间` };
  }
  return {
    ok: true,
    model: {
      id: createVehicleModelId(),
      name: trimmedName,
      chargingClass,
      usableBatteryCapacityKWh: capacityKWh,
      chargingCurve: cloneDefaultChargingCurve(chargingClass),
    },
  };
}

export function renameVehicleModel(
  models: VehicleModel[],
  modelId: string,
  newName: string,
): { ok: true; models: VehicleModel[] } | { ok: false; error: string } {
  const trimmedName = newName.trim();
  if (!isModelNameValid(trimmedName)) {
    return { ok: false, error: trimmedName.length === 0 ? "车型名称不能为空" : `车型名称超过 ${MODEL_NAME_MAX_LENGTH} 字符` };
  }
  if (!isModelNameUnique(models, trimmedName, modelId)) {
    return { ok: false, error: `名称"${trimmedName}"已被使用` };
  }
  return {
    ok: true,
    models: models.map((m) => m.id === modelId ? { ...m, name: trimmedName } : m),
  };
}

export function canChangeModelClass(models: VehicleModel[], modelId: string, newClass: VehicleChargingClass): boolean {
  const model = models.find((m) => m.id === modelId);
  if (!model || model.chargingClass === newClass) return false;
  const otherClassCount = models.filter((m) => m.chargingClass === model.chargingClass && m.id !== modelId).length;
  return otherClassCount >= 1;
}

export function changeModelClass(model: VehicleModel, newClass: VehicleChargingClass): VehicleModel {
  return { ...model, chargingClass: newClass };
}

export function restoreDefaultCurve(model: VehicleModel): VehicleModel {
  return { ...model, chargingCurve: cloneDefaultChargingCurve(model.chargingClass) };
}

export function resolveVehicleModelId(models: VehicleModel[], preferredId?: string): string {
  if (preferredId && models.some((m) => m.id === preferredId)) return preferredId;
  const defaultFlash = models.find((m) => m.id === DEFAULT_FLASH_MODEL_ID);
  if (defaultFlash) return defaultFlash.id;
  return models[0]?.id ?? "";
}

export function isDefaultVehicleModel(model: VehicleModel): boolean {
  return model.id === DEFAULT_FLASH_MODEL_ID || model.id === DEFAULT_STANDARD_MODEL_ID;
}

export function canDeleteVehicleModel(models: VehicleModel[], modelId: string): { ok: boolean; error?: string } {
  const model = models.find((m) => m.id === modelId);
  if (!model) return { ok: false, error: "车型不存在" };
  if (isDefaultVehicleModel(model)) return { ok: false, error: "系统默认车型不能删除" };
  const remaining = models.filter((m) => m.id !== modelId);
  const hasFlash = remaining.some((m) => m.chargingClass === "flash_capable");
  const hasStandard = remaining.some((m) => m.chargingClass === "standard_dc");
  if (!hasFlash || !hasStandard) return { ok: false, error: "至少需要保留一个闪充车型和一个普通车型" };
  return { ok: true };
}

export function deleteVehicleModel(models: VehicleModel[], modelId: string): { ok: true; models: VehicleModel[] } | { ok: false; error: string } {
  const check = canDeleteVehicleModel(models, modelId);
  if (!check.ok) return { ok: false, error: check.error! };
  return { ok: true, models: models.filter((m) => m.id !== modelId) };
}

export type ParseCurveCsvResult =
  | { ok: true; points: ChargingCurvePoint[] }
  | { ok: false; error: string };

function parseCsvNumber(raw: string, suffixPattern: RegExp): number {
  const cleaned = raw.trim().replace(/^["']|["']$/g, "").trim().replace(suffixPattern, "").trim();
  if (cleaned === "") return Number.NaN;
  return Number(cleaned);
}

export function parseChargingCurveCsv(csvText: string): ParseCurveCsvResult {
  const normalized = csvText.replace(/^\uFEFF/, "");
  const rawLines = normalized.split(/\r?\n/);

  const parsedEntries: { lineNumber: number; soc: number; powerKw: number }[] = [];
  let sawFirstDataLine = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNumber = i + 1;
    const trimmed = rawLines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const cells = trimmed.split(/[,，;\t]/).map((cell) => cell.trim());
    if (cells.length < 2) {
      if (!sawFirstDataLine) {
        sawFirstDataLine = true;
        continue;
      }
      return { ok: false, error: `第 ${lineNumber} 行格式无效：需要至少两列（SOC, 功率kW）` };
    }

    const soc = parseCsvNumber(cells[0], /%$/i);
    const powerKw = parseCsvNumber(cells[1], /\s*kw$/i);

    if (!sawFirstDataLine && (!Number.isFinite(soc) || !Number.isFinite(powerKw))) {
      sawFirstDataLine = true;
      continue;
    }
    sawFirstDataLine = true;

    if (!Number.isFinite(soc)) {
      return { ok: false, error: `第 ${lineNumber} 行 SOC 数值无效：“${cells[0]}”` };
    }
    if (!Number.isFinite(powerKw)) {
      return { ok: false, error: `第 ${lineNumber} 行功率数值无效：“${cells[1]}”` };
    }
    if (soc < 0 || soc > 100) {
      return { ok: false, error: `第 ${lineNumber} 行 SOC（${soc}）超出 0–100 范围` };
    }
    if (powerKw < 0 || powerKw > CURVE_MAX_POWER_KW) {
      return { ok: false, error: `第 ${lineNumber} 行功率（${powerKw} kW）超出 0–${CURVE_MAX_POWER_KW} kW 范围` };
    }

    parsedEntries.push({
      lineNumber,
      soc: Math.round(soc * 100) / 100,
      powerKw: Math.round(powerKw * 10) / 10,
    });
  }

  if (parsedEntries.length < CURVE_MIN_POINTS) {
    return { ok: false, error: `充电曲线至少需要 ${CURVE_MIN_POINTS} 个有效控制点（当前 ${parsedEntries.length} 个）` };
  }
  if (parsedEntries.length > CURVE_MAX_POINTS) {
    return { ok: false, error: `充电曲线最多支持 ${CURVE_MAX_POINTS} 个控制点（当前 ${parsedEntries.length} 个）` };
  }

  const seenSoc = new Map<number, number>();
  for (const entry of parsedEntries) {
    const prevLine = seenSoc.get(entry.soc);
    if (prevLine !== undefined) {
      return { ok: false, error: `第 ${entry.lineNumber} 行与第 ${prevLine} 行存在重复 SOC（${entry.soc}%）` };
    }
    seenSoc.set(entry.soc, entry.lineNumber);
  }

  const points: ChargingCurvePoint[] = parsedEntries
    .map(({ soc, powerKw }) => ({ soc, powerKw }))
    .sort((a, b) => a.soc - b.soc);

  if (!isValidCurve(points)) {
    return { ok: false, error: "充电曲线校验未通过，请检查 SOC 递增与数值合法性" };
  }

  return { ok: true, points };
}

export function serializeChargingCurveCsv(points: ChargingCurvePoint[]): string {
  const sorted = [...points].sort((a, b) => a.soc - b.soc);
  const rows = sorted.map((point) => `${point.soc},${point.powerKw}`).join("\n");
  return `\uFEFFsoc,powerKw\n${rows}\n`;
}
