"use client";

import { useEffect, useRef, useState } from "react";
import {
  buildSeedList,
  buildSweepValues,
  serializeAbComparisonCsv,
  serializeSensitivityCsv,
  sweepParameterMeta,
  sweepParameters,
  type AbComparisonResult,
  type SensitivitySweepResult,
  type SweepParameter,
} from "../simulation/batch-runner";
import { cloneConfigV3, getScenarioConfigV3 } from "../simulation/config-persistence";
import { scenarioPresets } from "../simulation/presets";
import {
  createDefaultTariffConfig,
  storageStrategyLabels,
  type StorageStrategy,
} from "../simulation/tariff";
import type { SimulationConfig, SimulationConfigV3 } from "../simulation/types";
import {
  startAbComparisonTask,
  startSensitivitySweepTask,
  type AnalysisTaskHandle,
} from "./analysis-client";

const stationPolicyLabels: Record<SimulationConfig["stationPowerPolicy"], string> = {
  equal_max_min: "水填充公平",
  proportional_to_request: "按需比例",
  dedicated_first_station: "全站 B 枪优先",
  urgency_weighted: "紧迫度权重",
};

const pilePolicyLabels: Record<SimulationConfig["pilePolicy"], string> = {
  dedicated_first: "闪充专枪优先",
  equal_max_min: "公平分配",
  proportional_to_request: "按请求比例",
  universal_first: "通用枪优先",
  custom_weighted: "自定义权重",
};

type AnalysisMode = "ab" | "sweep";
type AbCurveMetric = "chargingPowerKw" | "storageSocPercent" | "queueLength";

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const min = Math.floor(total / 60);
  const sec = total % 60;
  return min > 0 ? `${min}m ${String(sec).padStart(2, "0")}s` : `${sec}s`;
}

function downloadCsv(filename: string, content: string) {
  const blob = new Blob([content], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function buildPolyline(points: { x: number; y: number }[]): string {
  return points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
}

function AbOverlayChart({
  result,
  metric,
}: {
  result: AbComparisonResult;
  metric: AbCurveMetric;
}) {
  const width = 680;
  const height = 210;
  const pad = { top: 18, right: 16, bottom: 28, left: 52 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const seriesA = result.metricsA.timeline;
  const seriesB = result.metricsB.timeline;
  const maxTime = Math.max(60, result.durationSec);
  const values = [
    ...seriesA.map((p) => p[metric]),
    ...seriesB.map((p) => p[metric]),
  ];
  const rawMax = Math.max(1, ...values);
  const maxY = metric === "storageSocPercent" ? 100 : Math.ceil(rawMax * 1.15);

  const mapPoint = (timeSec: number, val: number) => ({
    x: pad.left + (timeSec / maxTime) * plotW,
    y: pad.top + plotH - (Math.min(maxY, Math.max(0, val)) / maxY) * plotH,
  });

  const ptsA = seriesA.map((p) => mapPoint(p.timeSec, p[metric]));
  const ptsB = seriesB.map((p) => mapPoint(p.timeSec, p[metric]));
  const unit = metric === "chargingPowerKw" ? "kW" : metric === "storageSocPercent" ? "%" : "辆";
  const yTicks = [0, 0.25, 0.5, 0.75, 1];
  const xTicks = [0, 0.25, 0.5, 0.75, 1];

  return (
    <svg className="analysis-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="方案 A 与方案 B 趋势对比曲线">
      {yTicks.map((ratio) => {
        const y = pad.top + plotH * (1 - ratio);
        const val = Math.round(maxY * ratio);
        return (
          <g key={ratio}>
            <line x1={pad.left} y1={y} x2={width - pad.right} y2={y} className="chart-grid-line" />
            <text x={pad.left - 6} y={y + 3} textAnchor="end" className="chart-axis-text">
              {val}{unit}
            </text>
          </g>
        );
      })}
      {xTicks.map((ratio) => {
        const x = pad.left + plotW * ratio;
        const mins = Math.round((maxTime * ratio) / 60);
        return (
          <text key={ratio} x={x} y={height - 8} textAnchor="middle" className="chart-axis-text">
            {mins}m
          </text>
        );
      })}
      {ptsA.length > 1 && <polyline fill="none" stroke="var(--blue)" strokeWidth="2" points={buildPolyline(ptsA)} />}
      {ptsB.length > 1 && <polyline fill="none" stroke="var(--cyan)" strokeWidth="2.2" strokeDasharray="5 3" points={buildPolyline(ptsB)} />}
    </svg>
  );
}

function SensitivityChart({ result }: { result: SensitivitySweepResult }) {
  const width = 680;
  const height = 224;
  const pad = { top: 18, right: 48, bottom: 32, left: 52 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const meta = sweepParameterMeta[result.parameter];
  const points = result.points;
  const maxWaitMin = Math.max(
    5,
    Math.ceil(
      (Math.max(
        0,
        ...points.map((p) => Math.max(p.metrics.p90WaitSec, p.metrics.standardP90WaitSec, p.metrics.p50WaitSec)),
      ) / 60) * 1.15,
    ),
  );
  const maxAbandon = Math.max(
    10,
    Math.ceil(Math.max(result.abandonThresholdPercent, ...points.map((p) => p.metrics.abandonRatePercent)) * 1.15),
  );

  const mapX = (idx: number) =>
    points.length <= 1 ? pad.left + plotW / 2 : pad.left + (idx / (points.length - 1)) * plotW;
  const mapWaitY = (sec: number) => pad.top + plotH - (Math.min(maxWaitMin, sec / 60) / maxWaitMin) * plotH;
  const mapAbandonY = (pct: number) => pad.top + plotH - (Math.min(maxAbandon, pct) / maxAbandon) * plotH;

  const p90Line = points.map((p, i) => ({ x: mapX(i), y: mapWaitY(p.metrics.p90WaitSec) }));
  const stdP90Line = points.map((p, i) => ({ x: mapX(i), y: mapWaitY(p.metrics.standardP90WaitSec) }));
  const p50Line = points.map((p, i) => ({ x: mapX(i), y: mapWaitY(p.metrics.p50WaitSec) }));
  const abandonLine = points.map((p, i) => ({ x: mapX(i), y: mapAbandonY(p.metrics.abandonRatePercent) }));
  const thresholdY = mapAbandonY(result.abandonThresholdPercent);

  return (
    <svg className="analysis-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${meta.label} P90 等待与弃队率敏感性曲线`}>
      {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
        const y = pad.top + plotH * (1 - ratio);
        return (
          <g key={ratio}>
            <line x1={pad.left} y1={y} x2={width - pad.right} y2={y} className="chart-grid-line" />
            <text x={pad.left - 6} y={y + 3} textAnchor="end" className="chart-axis-text">
              {Math.round(maxWaitMin * ratio)}m
            </text>
            <text x={width - pad.right + 6} y={y + 3} textAnchor="start" className="chart-axis-text">
              {Math.round(maxAbandon * ratio)}%
            </text>
          </g>
        );
      })}
      <line
        x1={pad.left}
        y1={thresholdY}
        x2={width - pad.right}
        y2={thresholdY}
        stroke="var(--red)"
        strokeWidth="1"
        strokeDasharray="4 4"
        opacity="0.7"
      />
      {points.map((p, i) => (
        <text key={p.parameterValue} x={mapX(i)} y={height - 10} textAnchor="middle" className="chart-axis-text">
          {p.parameterValue}{meta.unit === "%" ? "%" : ""}
        </text>
      ))}
      {p50Line.length > 1 && <polyline fill="none" stroke="var(--blue)" strokeWidth="1.8" points={buildPolyline(p50Line)} />}
      {p90Line.length > 1 && <polyline fill="none" stroke="var(--amber)" strokeWidth="2.2" points={buildPolyline(p90Line)} />}
      {stdP90Line.length > 1 && <polyline fill="none" stroke="var(--orange)" strokeWidth="1.6" strokeDasharray="4 3" points={buildPolyline(stdP90Line)} />}
      {abandonLine.length > 1 && <polyline fill="none" stroke="var(--red)" strokeWidth="2.2" points={buildPolyline(abandonLine)} />}
      {points.map((p, i) => {
        const isTipping = result.tippingPoint?.parameterValue === p.parameterValue;
        return (
          <g key={`dot-${p.parameterValue}`}>
            <circle cx={p90Line[i].x} cy={p90Line[i].y} r={isTipping ? 4.5 : 3} fill="var(--amber)" />
            <circle cx={abandonLine[i].x} cy={abandonLine[i].y} r={isTipping ? 5 : 3} fill="var(--red)" />
          </g>
        );
      })}
    </svg>
  );
}

export function AnalysisPanel({
  config,
  onToast,
}: {
  config: SimulationConfigV3;
  onToast: (message: string) => void;
}) {
  const [mode, setMode] = useState<AnalysisMode>("ab");
  const [durationHours, setDurationHours] = useState(4);
  const [seedCount, setSeedCount] = useState(3);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number }>({ done: 0, total: 0 });
  const taskRef = useRef<AnalysisTaskHandle<unknown> | null>(null);

  // A/B comparison state
  const [configB, setConfigB] = useState<SimulationConfigV3>(() => {
    const next = cloneConfigV3(config);
    next.scenarioName = "对比方案 B";
    next.pileCount = Math.min(8, Math.max(2, config.pileCount + 1));
    next.tariff = { ...(next.tariff ?? createDefaultTariffConfig()), storageStrategy: "tou_arbitrage_and_shaving" };
    return next;
  });
  const [abCurveMetric, setAbCurveMetric] = useState<AbCurveMetric>("chargingPowerKw");
  const [abResult, setAbResult] = useState<AbComparisonResult | null>(null);

  // Sensitivity sweep state
  const [sweepParam, setSweepParam] = useState<SweepParameter>("arrivalRatePerHour");
  const [sweepMin, setSweepMin] = useState(sweepParameterMeta.arrivalRatePerHour.defaultMin);
  const [sweepMax, setSweepMax] = useState(sweepParameterMeta.arrivalRatePerHour.defaultMax);
  const [sweepSteps, setSweepSteps] = useState(sweepParameterMeta.arrivalRatePerHour.defaultSteps);
  const [abandonThreshold, setAbandonThreshold] = useState(5);
  const [sweepResult, setSweepResult] = useState<SensitivitySweepResult | null>(null);

  useEffect(() => {
    return () => {
      taskRef.current?.cancel();
    };
  }, []);

  const syncBFromCurrent = () => {
    const next = cloneConfigV3(config);
    next.scenarioName = `${config.scenarioName}（对照 B）`;
    setConfigB(next);
    onToast("已将当前站点配置复制到方案 B");
  };

  const applyPresetToB = (presetName: string) => {
    const next = getScenarioConfigV3(presetName, scenarioPresets[presetName]);
    setConfigB(next);
  };

  const handleSweepParamChange = (param: SweepParameter) => {
    setSweepParam(param);
    const meta = sweepParameterMeta[param];
    setSweepMin(meta.defaultMin);
    setSweepMax(meta.defaultMax);
    setSweepSteps(meta.defaultSteps);
  };

  const handleCancel = () => {
    taskRef.current?.cancel();
    taskRef.current = null;
    setRunning(false);
    onToast("已取消离线分析任务");
  };

  const handleRunAb = async () => {
    taskRef.current?.cancel();
    const seeds = buildSeedList(config.randomSeed, seedCount);
    const durationSec = durationHours * 3600;
    setRunning(true);
    setProgress({ done: 0, total: seeds.length * 2 });
    const handle = startAbComparisonTask(
      cloneConfigV3(config),
      cloneConfigV3(configB),
      {
        durationSec,
        seeds,
        labelA: `方案 A · ${config.scenarioName}`,
        labelB: `方案 B · ${configB.scenarioName}`,
      },
      (done, total) => setProgress({ done, total }),
    );
    taskRef.current = handle as AnalysisTaskHandle<unknown>;
    try {
      const result = await handle.promise;
      setAbResult(result);
      onToast(`A/B 对比完成（${durationHours}h × ${seeds.length} 种子）`);
    } catch (error) {
      if (!(error instanceof Error && error.message === "CANCELLED")) {
        onToast(`A/B 对比失败：${error instanceof Error ? error.message : "未知错误"}`);
      }
    } finally {
      setRunning(false);
      taskRef.current = null;
    }
  };

  const handleRunSweep = async () => {
    taskRef.current?.cancel();
    const seeds = buildSeedList(config.randomSeed, seedCount);
    const values = buildSweepValues(sweepParam, sweepMin, sweepMax, sweepSteps);
    const durationSec = durationHours * 3600;
    setRunning(true);
    setProgress({ done: 0, total: values.length * seeds.length });
    const handle = startSensitivitySweepTask(
      cloneConfigV3(config),
      {
        parameter: sweepParam,
        values,
        durationSec,
        seeds,
        abandonThresholdPercent: abandonThreshold,
      },
      (done, total) => setProgress({ done, total }),
    );
    taskRef.current = handle as AnalysisTaskHandle<unknown>;
    try {
      const result = await handle.promise;
      setSweepResult(result);
      onToast(`敏感性扫描完成（${values.length} 点 × ${seeds.length} 种子）`);
    } catch (error) {
      if (!(error instanceof Error && error.message === "CANCELLED")) {
        onToast(`敏感性扫描失败：${error instanceof Error ? error.message : "未知错误"}`);
      }
    } finally {
      setRunning(false);
      taskRef.current = null;
    }
  };

  const tariffB = configB.tariff ?? createDefaultTariffConfig();

  const renderDelta = (value: number, unit: string, lowerIsBetter: boolean, digits = 1) => {
    const sign = value > 0 ? "+" : "";
    const isGood = lowerIsBetter ? value < -0.05 : value > 0.05;
    const isBad = lowerIsBetter ? value > 0.05 : value < -0.05;
    const cls = isGood ? "delta-good" : isBad ? "delta-bad" : "delta-neutral";
    return <span className={cls}>{sign}{value.toFixed(digits)}{unit}</span>;
  };

  return (
    <div className="tab-content analysis-panel">
      <div className="analysis-toolbar">
        <div className="analysis-mode-switch" role="tablist" aria-label="离线分析模式">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "ab"}
            className={mode === "ab" ? "active" : ""}
            onClick={() => setMode("ab")}
          >
            场景 A/B 对比
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "sweep"}
            className={mode === "sweep" ? "active" : ""}
            onClick={() => setMode("sweep")}
          >
            P90 / 弃队敏感性扫描
          </button>
        </div>

        <div className="analysis-run-controls">
          <label>
            <span>仿真时长</span>
            <select value={durationHours} onChange={(e) => setDurationHours(Number(e.target.value))} disabled={running}>
              <option value={2}>2 小时</option>
              <option value={4}>4 小时</option>
              <option value={8}>8 小时</option>
            </select>
          </label>
          <label>
            <span>随机种子</span>
            <select value={seedCount} onChange={(e) => setSeedCount(Number(e.target.value))} disabled={running}>
              <option value={1}>1 组</option>
              <option value={3}>3 组均值</option>
              <option value={5}>5 组均值</option>
            </select>
          </label>
          {running ? (
            <button type="button" className="danger-action" onClick={handleCancel}>
              取消（{progress.done}/{progress.total}）
            </button>
          ) : (
            <button
              type="button"
              className="primary-action"
              onClick={mode === "ab" ? handleRunAb : handleRunSweep}
            >
              {mode === "ab" ? "开始 A/B 对比" : "开始敏感性扫描"}
            </button>
          )}
        </div>
      </div>

      {running && progress.total > 0 && (
        <div className="analysis-progress" role="progressbar" aria-valuenow={progress.done} aria-valuemax={progress.total}>
          <i style={{ width: `${Math.min(100, (progress.done / progress.total) * 100)}%` }} />
          <span>后台仿真计算中 {progress.done} / {progress.total} 批次…</span>
        </div>
      )}

      {mode === "ab" ? (
        <div className="analysis-body">
          <div className="ab-setup-grid">
            <section className="ab-card">
              <header>
                <strong>方案 A（当前站点配置）</strong>
                <button type="button" className="model-tool-btn" onClick={syncBFromCurrent}>复制到 B</button>
              </header>
              <p className="ab-summary">
                {config.pileCount} 桩 · 电网 {config.gridMaxPowerKw}kW · 储能 {config.storageCapacityKWh}kWh ·{" "}
                {stationPolicyLabels[config.stationPowerPolicy]} · {pilePolicyLabels[config.pilePolicy]} ·{" "}
                {storageStrategyLabels[(config.tariff ?? createDefaultTariffConfig()).storageStrategy]}
              </p>
            </section>

            <section className="ab-card">
              <header>
                <strong>方案 B（对照方案）</strong>
                <label className="ab-preset-select">
                  <span>载入预设</span>
                  <select
                    value=""
                    onChange={(e) => {
                      if (e.target.value) applyPresetToB(e.target.value);
                    }}
                  >
                    <option value="">选择预设…</option>
                    {Object.keys(scenarioPresets).map((name) => (
                      <option key={name} value={name}>{name}</option>
                    ))}
                  </select>
                </label>
              </header>
              <div className="ab-b-controls">
                <label>
                  <span>桩数</span>
                  <select
                    value={configB.pileCount}
                    onChange={(e) => setConfigB((c) => ({ ...c, pileCount: Number(e.target.value) }))}
                  >
                    {Array.from({ length: 8 }, (_, i) => (
                      <option key={i} value={i + 1}>{i + 1} 桩</option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>站级策略</span>
                  <select
                    value={configB.stationPowerPolicy}
                    onChange={(e) => setConfigB((c) => ({ ...c, stationPowerPolicy: e.target.value as SimulationConfig["stationPowerPolicy"] }))}
                  >
                    {Object.entries(stationPolicyLabels).map(([k, v]) => (
                      <option key={k} value={k}>{v}</option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>桩内策略</span>
                  <select
                    value={configB.pilePolicy}
                    onChange={(e) => setConfigB((c) => ({ ...c, pilePolicy: e.target.value as SimulationConfig["pilePolicy"] }))}
                  >
                    {Object.entries(pilePolicyLabels).map(([k, v]) => (
                      <option key={k} value={k}>{v}</option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>储能容量(kWh)</span>
                  <input
                    type="number"
                    min={100}
                    max={4000}
                    step={50}
                    value={configB.storageCapacityKWh}
                    onChange={(e) => setConfigB((c) => ({ ...c, storageCapacityKWh: Math.max(100, Number(e.target.value) || 100) }))}
                  />
                </label>
                <label>
                  <span>储能电价策略</span>
                  <select
                    value={tariffB.storageStrategy}
                    onChange={(e) =>
                      setConfigB((c) => ({
                        ...c,
                        tariff: { ...(c.tariff ?? createDefaultTariffConfig()), storageStrategy: e.target.value as StorageStrategy },
                      }))
                    }
                  >
                    {Object.entries(storageStrategyLabels).map(([k, v]) => (
                      <option key={k} value={k}>{v}</option>
                    ))}
                  </select>
                </label>
                <label className="ab-check">
                  <input
                    type="checkbox"
                    checked={configB.universalPolicyCapKw !== undefined}
                    onChange={(e) => setConfigB((c) => ({ ...c, universalPolicyCapKw: e.target.checked ? 480 : undefined }))}
                  />
                  <span>A 枪限 480kW</span>
                </label>
              </div>
            </section>
          </div>

          {abResult ? (
            <div className="analysis-results">
              <div className="analysis-result-head">
                <div>
                  <h3>A/B 量化对比结果</h3>
                  <small>同种子对比 {abResult.seeds.length} 组 · 窗口 {Math.round(abResult.durationSec / 3600)} 小时</small>
                </div>
                <button
                  type="button"
                  className="model-tool-btn"
                  onClick={() => {
                    downloadCsv("场景AB对比结果.csv", serializeAbComparisonCsv(abResult));
                    onToast("已导出 A/B 对比 CSV");
                  }}
                >
                  导出对比 CSV
                </button>
              </div>

              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>指标</th>
                      <th className="table-number">方案 A</th>
                      <th className="table-number">方案 B</th>
                      <th className="table-number">差值 (B − A)</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>完成车辆 / 到站</td>
                      <td className="table-number">{abResult.metricsA.completedCount.toFixed(1)} / {abResult.metricsA.totalArrivals.toFixed(1)}</td>
                      <td className="table-number">{abResult.metricsB.completedCount.toFixed(1)} / {abResult.metricsB.totalArrivals.toFixed(1)}</td>
                      <td className="table-number">{renderDelta(abResult.deltas.completedCount, " 辆", false)}</td>
                    </tr>
                    <tr>
                      <td>弃队率</td>
                      <td className="table-number">{abResult.metricsA.abandonRatePercent.toFixed(1)}%</td>
                      <td className="table-number">{abResult.metricsB.abandonRatePercent.toFixed(1)}%</td>
                      <td className="table-number">{renderDelta(abResult.deltas.abandonRatePercent, "%", true)}</td>
                    </tr>
                    <tr>
                      <td>全车平均 / P90 等待</td>
                      <td className="table-number">{formatDuration(abResult.metricsA.avgWaitSec)} / {formatDuration(abResult.metricsA.p90WaitSec)}</td>
                      <td className="table-number">{formatDuration(abResult.metricsB.avgWaitSec)} / {formatDuration(abResult.metricsB.p90WaitSec)}</td>
                      <td className="table-number">{renderDelta(abResult.deltas.p90WaitSec / 60, " min (P90)", true)}</td>
                    </tr>
                    <tr>
                      <td>普通车 P90 等待</td>
                      <td className="table-number">{formatDuration(abResult.metricsA.standardP90WaitSec)}</td>
                      <td className="table-number">{formatDuration(abResult.metricsB.standardP90WaitSec)}</td>
                      <td className="table-number">{renderDelta(abResult.deltas.standardP90WaitSec / 60, " min", true)}</td>
                    </tr>
                    <tr>
                      <td>受限减少电量</td>
                      <td className="table-number">{abResult.metricsA.curtailedEnergyKWh.toFixed(1)} kWh</td>
                      <td className="table-number">{abResult.metricsB.curtailedEnergyKWh.toFixed(1)} kWh</td>
                      <td className="table-number">{renderDelta(abResult.deltas.curtailedEnergyKWh, " kWh", true)}</td>
                    </tr>
                    <tr>
                      <td>总购电成本 / 度电成本</td>
                      <td className="table-number">¥{abResult.metricsA.gridCostYuan.toFixed(1)} ({abResult.metricsA.costPerDeliveredKWh.toFixed(2)} 元/kWh)</td>
                      <td className="table-number">¥{abResult.metricsB.gridCostYuan.toFixed(1)} ({abResult.metricsB.costPerDeliveredKWh.toFixed(2)} 元/kWh)</td>
                      <td className="table-number">{renderDelta(abResult.deltas.gridCostYuan, " 元", true)}</td>
                    </tr>
                    <tr>
                      <td>储能净节省电费（按谷价折算余量）</td>
                      <td className="table-number">¥{abResult.metricsA.storageSavingsYuan.toFixed(1)}</td>
                      <td className="table-number">¥{abResult.metricsB.storageSavingsYuan.toFixed(1)}</td>
                      <td className="table-number">{renderDelta(abResult.deltas.storageSavingsYuan, " 元", false)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>

              <div className="analysis-chart-block">
                <div className="analysis-chart-head">
                  <div className="chart-legend">
                    <span><i style={{ background: "var(--blue)" }} />方案 A</span>
                    <span><i style={{ background: "var(--cyan)" }} />方案 B（虚线）</span>
                  </div>
                  <div className="chart-metric-switch">
                    <button type="button" className={abCurveMetric === "chargingPowerKw" ? "active" : ""} onClick={() => setAbCurveMetric("chargingPowerKw")}>充电功率</button>
                    <button type="button" className={abCurveMetric === "storageSocPercent" ? "active" : ""} onClick={() => setAbCurveMetric("storageSocPercent")}>储能 SOC</button>
                    <button type="button" className={abCurveMetric === "queueLength" ? "active" : ""} onClick={() => setAbCurveMetric("queueLength")}>排队长度</button>
                  </div>
                </div>
                <AbOverlayChart result={abResult} metric={abCurveMetric} />
              </div>
            </div>
          ) : (
            <p className="empty-state">配置方案 B 后点击「开始 A/B 对比」，将在后台使用相同随机种子运行对照实验。</p>
          )}
        </div>
      ) : (
        <div className="analysis-body">
          <div className="sweep-setup-row">
            <label>
              <span>扫描参数</span>
              <select value={sweepParam} onChange={(e) => handleSweepParamChange(e.target.value as SweepParameter)}>
                {sweepParameters.map((param) => (
                  <option key={param} value={param}>{sweepParameterMeta[param].label}</option>
                ))}
              </select>
            </label>
            <label>
              <span>起点 ({sweepParameterMeta[sweepParam].unit})</span>
              <input type="number" value={sweepMin} onChange={(e) => setSweepMin(Number(e.target.value))} />
            </label>
            <label>
              <span>终点 ({sweepParameterMeta[sweepParam].unit})</span>
              <input type="number" value={sweepMax} onChange={(e) => setSweepMax(Number(e.target.value))} />
            </label>
            <label>
              <span>采样点数</span>
              <input type="number" min={2} max={12} value={sweepSteps} onChange={(e) => setSweepSteps(Number(e.target.value))} />
            </label>
            <label>
              <span>弃队拐点阈值 (%)</span>
              <input type="number" min={1} max={50} value={abandonThreshold} onChange={(e) => setAbandonThreshold(Number(e.target.value))} />
            </label>
          </div>

          {sweepResult ? (
            <div className="analysis-results">
              <div className="analysis-result-head">
                <div>
                  <h3>{sweepParameterMeta[sweepResult.parameter].label}敏感性曲线</h3>
                  <small>
                    {sweepResult.tippingPointKind === "exceeds_threshold" && sweepResult.tippingPoint
                      ? `预警拐点：当 ${sweepParameterMeta[sweepResult.parameter].label} = ${sweepResult.tippingPoint.parameterValue}${sweepParameterMeta[sweepResult.parameter].unit} 时，弃队率达到 ${sweepResult.tippingPoint.metrics.abandonRatePercent.toFixed(1)}%（≥ ${sweepResult.abandonThresholdPercent}%）`
                      : sweepResult.tippingPointKind === "meets_threshold" && sweepResult.tippingPoint
                        ? `达标拐点：当 ${sweepParameterMeta[sweepResult.parameter].label} 提升至 ${sweepResult.tippingPoint.parameterValue}${sweepParameterMeta[sweepResult.parameter].unit} 时，弃队率首次降至 ${sweepResult.tippingPoint.metrics.abandonRatePercent.toFixed(1)}%（< ${sweepResult.abandonThresholdPercent}%）`
                        : sweepResult.tippingPointKind === "all_above_threshold"
                          ? `当前扫描区间内，弃队率均 ≥ ${sweepResult.abandonThresholdPercent}% 阈值，建议进一步扩大容量`
                          : `当前扫描区间内，弃队率均低于 ${sweepResult.abandonThresholdPercent}% 阈值`}
                  </small>
                </div>
                <button
                  type="button"
                  className="model-tool-btn"
                  onClick={() => {
                    downloadCsv("P90弃队敏感性扫描.csv", serializeSensitivityCsv(sweepResult));
                    onToast("已导出敏感性扫描 CSV");
                  }}
                >
                  导出扫描 CSV
                </button>
              </div>

              <div className="analysis-chart-block">
                <div className="analysis-chart-head">
                  <div className="chart-legend">
                    <span><i style={{ background: "var(--blue)" }} />全车 P50 等待</span>
                    <span><i style={{ background: "var(--amber)" }} />全车 P90 等待</span>
                    <span><i style={{ background: "var(--orange)" }} />普通车 P90（虚线）</span>
                    <span><i style={{ background: "var(--red)" }} />弃队率（右轴）</span>
                  </div>
                </div>
                <SensitivityChart result={sweepResult} />
              </div>

              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>{sweepParameterMeta[sweepResult.parameter].label} ({sweepParameterMeta[sweepResult.parameter].unit})</th>
                      <th className="table-number">完成 / 到站</th>
                      <th className="table-number">弃队率</th>
                      <th className="table-number">全车 P50</th>
                      <th className="table-number">全车 P90</th>
                      <th className="table-number">普通车 P90</th>
                      <th className="table-number">购电成本</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sweepResult.points.map(({ parameterValue, metrics }) => {
                      const isTipping = sweepResult.tippingPoint?.parameterValue === parameterValue;
                      return (
                        <tr key={parameterValue} className={isTipping ? "tipping-row" : ""}>
                          <td><strong>{parameterValue}</strong>{isTipping && <small className="tipping-tag">{sweepResult.tippingPointKind === "meets_threshold" ? "达标拐点" : "预警拐点"}</small>}</td>
                          <td className="table-number">{metrics.completedCount.toFixed(1)} / {metrics.totalArrivals.toFixed(1)}</td>
                          <td className="table-number">{metrics.abandonRatePercent.toFixed(1)}%</td>
                          <td className="table-number">{formatDuration(metrics.p50WaitSec)}</td>
                          <td className="table-number">{formatDuration(metrics.p90WaitSec)}</td>
                          <td className="table-number">{formatDuration(metrics.standardP90WaitSec)}</td>
                          <td className="table-number">¥{metrics.gridCostYuan.toFixed(1)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            <p className="empty-state">选择扫描变量与区间后点击「开始敏感性扫描」，将在后台批量计算 P50/P90 等待时间与弃队率拐点。</p>
          )}
        </div>
      )}
    </div>
  );
}
