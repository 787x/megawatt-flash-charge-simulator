export const tariffTiers = ["valley", "flat", "peak"] as const;
export type TariffTier = typeof tariffTiers[number];

export const storageStrategies = ["peak_shaving_only", "tou_arbitrage_and_shaving"] as const;
export type StorageStrategy = typeof storageStrategies[number];

export interface TouTariffConfig {
  startHour: number;
  valleyPriceYuanPerKWh: number;
  flatPriceYuanPerKWh: number;
  peakPriceYuanPerKWh: number;
  hourlyTiers: TariffTier[];
  storageStrategy: StorageStrategy;
  arbitrageChargeMaxSocPercent: number;
  arbitrageDischargeMinSocPercent: number;
}

export interface TariffSnapshot {
  hour: number;
  tier: TariffTier;
  priceYuanPerKWh: number;
}

export const tariffTierLabels: Record<TariffTier, string> = {
  valley: "谷段",
  flat: "平段",
  peak: "峰段",
};

export const storageStrategyLabels: Record<StorageStrategy, string> = {
  peak_shaving_only: "仅削峰（默认）",
  tou_arbitrage_and_shaving: "峰谷套利 + 削峰",
};

const DEFAULT_HOURLY_TIERS: readonly TariffTier[] = [
  "valley", "valley", "valley", "valley", "valley", "valley", "valley", "valley", // 00-07 谷
  "flat", "flat",                                                                 // 08-09 平
  "peak", "peak", "peak",                                                         // 10-12 峰
  "flat", "flat", "flat", "flat", "flat",                                         // 13-17 平
  "peak", "peak", "peak", "peak",                                                 // 18-21 峰
  "flat",                                                                         // 22 平
  "valley",                                                                       // 23 谷
];

export function createDefaultTariffConfig(): TouTariffConfig {
  return {
    startHour: 8,
    valleyPriceYuanPerKWh: 0.35,
    flatPriceYuanPerKWh: 0.78,
    peakPriceYuanPerKWh: 1.28,
    hourlyTiers: [...DEFAULT_HOURLY_TIERS],
    storageStrategy: "peak_shaving_only",
    arbitrageChargeMaxSocPercent: 90,
    arbitrageDischargeMinSocPercent: 30,
  };
}

export function cloneTariffConfig(tariff?: TouTariffConfig): TouTariffConfig {
  if (!tariff) return createDefaultTariffConfig();
  return {
    ...tariff,
    hourlyTiers: [...tariff.hourlyTiers],
  };
}

export function getTariffAtTime(timeSec: number, tariff?: TouTariffConfig): TariffSnapshot {
  const effective = tariff ?? createDefaultTariffConfig();
  const rawHour = Math.floor(effective.startHour + Math.max(0, timeSec) / 3600);
  const hour = ((rawHour % 24) + 24) % 24;
  const tier = effective.hourlyTiers[hour] ?? "flat";
  const priceYuanPerKWh =
    tier === "valley"
      ? effective.valleyPriceYuanPerKWh
      : tier === "peak"
        ? effective.peakPriceYuanPerKWh
        : effective.flatPriceYuanPerKWh;
  return { hour, tier, priceYuanPerKWh };
}

export function calculateNetStorageSavingsYuan(
  params: {
    cumulativeGridCostYuan: number;
    cumulativeBaselineNoStorageCostYuan: number;
    cumulativeChargeKWh: number;
    cumulativeDischargeKWh: number;
    chargeEfficiency: number;
  },
  tariff?: TouTariffConfig,
): number {
  const effective = tariff ?? createDefaultTariffConfig();
  const efficiency = Math.max(0.1, params.chargeEfficiency);
  const netBatteryEnergyDeltaKWh = params.cumulativeChargeKWh - params.cumulativeDischargeKWh;
  const inventoryAdjustmentYuan = (netBatteryEnergyDeltaKWh / efficiency) * effective.valleyPriceYuanPerKWh;
  return (params.cumulativeBaselineNoStorageCostYuan - params.cumulativeGridCostYuan) + inventoryAdjustmentYuan;
}

export type ParseTariffResult =
  | { ok: true; tariff: TouTariffConfig }
  | { ok: false; error: string };

function isValidPrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 20;
}

export function validateTariffConfig(input: unknown): ParseTariffResult {
  if (input === undefined) {
    return { ok: true, tariff: createDefaultTariffConfig() };
  }
  if (input === null || typeof input !== "object") {
    return { ok: false, error: "分时电价配置必须是对象" };
  }

  const obj = input as Record<string, unknown>;
  const defaults = createDefaultTariffConfig();

  const startHour = obj.startHour === undefined ? defaults.startHour : obj.startHour;
  if (typeof startHour !== "number" || !Number.isInteger(startHour) || startHour < 0 || startHour > 23) {
    return { ok: false, error: "分时电价起始小时必须是 0–23 的整数" };
  }

  const valleyPriceYuanPerKWh = obj.valleyPriceYuanPerKWh === undefined ? defaults.valleyPriceYuanPerKWh : obj.valleyPriceYuanPerKWh;
  const flatPriceYuanPerKWh = obj.flatPriceYuanPerKWh === undefined ? defaults.flatPriceYuanPerKWh : obj.flatPriceYuanPerKWh;
  const peakPriceYuanPerKWh = obj.peakPriceYuanPerKWh === undefined ? defaults.peakPriceYuanPerKWh : obj.peakPriceYuanPerKWh;
  if (!isValidPrice(valleyPriceYuanPerKWh) || !isValidPrice(flatPriceYuanPerKWh) || !isValidPrice(peakPriceYuanPerKWh)) {
    return { ok: false, error: "峰/平/谷电价必须是 0–20 元/kWh 之间的有效数字" };
  }

  const storageStrategy = obj.storageStrategy === undefined ? defaults.storageStrategy : obj.storageStrategy;
  if (!storageStrategies.some((item) => item === storageStrategy)) {
    return { ok: false, error: "未知储能电价策略" };
  }

  const arbitrageChargeMaxSocPercent =
    obj.arbitrageChargeMaxSocPercent === undefined ? defaults.arbitrageChargeMaxSocPercent : obj.arbitrageChargeMaxSocPercent;
  const arbitrageDischargeMinSocPercent =
    obj.arbitrageDischargeMinSocPercent === undefined ? defaults.arbitrageDischargeMinSocPercent : obj.arbitrageDischargeMinSocPercent;
  if (
    typeof arbitrageChargeMaxSocPercent !== "number" ||
    !Number.isFinite(arbitrageChargeMaxSocPercent) ||
    arbitrageChargeMaxSocPercent < 20 ||
    arbitrageChargeMaxSocPercent > 95
  ) {
    return { ok: false, error: "套利充电目标上限 SOC 必须在 20%–95% 之间" };
  }
  if (
    typeof arbitrageDischargeMinSocPercent !== "number" ||
    !Number.isFinite(arbitrageDischargeMinSocPercent) ||
    arbitrageDischargeMinSocPercent < 5 ||
    arbitrageDischargeMinSocPercent > 90
  ) {
    return { ok: false, error: "套利放电下限 SOC 必须在 5%–90% 之间" };
  }
  if (arbitrageDischargeMinSocPercent >= arbitrageChargeMaxSocPercent) {
    return { ok: false, error: "套利放电下限 SOC 必须低于充电目标上限 SOC" };
  }

  let hourlyTiers: TariffTier[];
  if (obj.hourlyTiers === undefined) {
    hourlyTiers = [...defaults.hourlyTiers];
  } else {
    if (!Array.isArray(obj.hourlyTiers) || obj.hourlyTiers.length !== 24) {
      return { ok: false, error: "分时时段表必须是长度为 24 的数组" };
    }
    if (!obj.hourlyTiers.every((item) => tariffTiers.some((tier) => tier === item))) {
      return { ok: false, error: "分时时段表包含未知时段类型" };
    }
    hourlyTiers = [...(obj.hourlyTiers as TariffTier[])];
  }

  return {
    ok: true,
    tariff: {
      startHour,
      valleyPriceYuanPerKWh,
      flatPriceYuanPerKWh,
      peakPriceYuanPerKWh,
      hourlyTiers,
      storageStrategy: storageStrategy as StorageStrategy,
      arbitrageChargeMaxSocPercent,
      arbitrageDischargeMinSocPercent,
    },
  };
}
