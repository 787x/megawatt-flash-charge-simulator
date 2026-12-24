"use client";

import {
  aggregateMetrics,
  applySweepParameter,
  buildAbComparisonResult,
  buildSensitivitySweepResult,
  runSingleBatch,
  type AbComparisonOptions,
  type AbComparisonResult,
  type BatchRunMetrics,
  type SensitivityPoint,
  type SensitivitySweepOptions,
  type SensitivitySweepResult,
} from "../simulation/batch-runner";
import { cloneStateForReplay, forecastStationWaitTimes, type HighPrecisionForecastOptions } from "../simulation/prediction";
import type { SimulationConfigV3, SimulationState, StationForecast } from "../simulation/types";
import type { AnalysisWorkerRequest, AnalysisWorkerResponse } from "../workers/analysis.worker";

export interface AnalysisTaskHandle<T> {
  promise: Promise<T>;
  cancel: () => void;
}

type ProgressCallback = (completedRuns: number, totalRuns: number) => void;

let nextRequestId = 1;

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

function runWorkerTask<T>(
  request: AnalysisWorkerRequest,
  expectedResultType: "result_ab" | "result_sweep",
  onProgress?: ProgressCallback,
): AnalysisTaskHandle<T> | null {
  if (typeof Worker === "undefined") return null;
  let worker: Worker;
  try {
    worker = new Worker(new URL("../workers/analysis.worker.ts", import.meta.url), { type: "module" });
  } catch {
    return null;
  }

  let settled = false;
  let rejectFn: ((reason?: unknown) => void) | null = null;

  const promise = new Promise<T>((resolve, reject) => {
    rejectFn = reject;
    worker.onmessage = (event: MessageEvent<AnalysisWorkerResponse>) => {
      const msg = event.data;
      if (msg.requestId !== request.requestId) return;
      if (msg.type === "progress") {
        onProgress?.(msg.completedRuns, msg.totalRuns);
        return;
      }
      if (msg.type === expectedResultType) {
        settled = true;
        worker.terminate();
        resolve(msg.result as unknown as T);
        return;
      }
      if (msg.type === "error") {
        settled = true;
        worker.terminate();
        reject(new Error(msg.message));
      }
    };
    worker.onerror = () => {
      if (settled) return;
      settled = true;
      worker.terminate();
      reject(new Error("WORKER_FALLBACK"));
    };
    worker.postMessage(request);
  });

  return {
    promise,
    cancel: () => {
      if (settled) return;
      settled = true;
      worker.terminate();
      rejectFn?.(new Error("CANCELLED"));
    },
  };
}

async function runAbFallback(
  configA: SimulationConfigV3,
  configB: SimulationConfigV3,
  options: AbComparisonOptions,
  isCancelled: () => boolean,
  onProgress?: ProgressCallback,
): Promise<AbComparisonResult> {
  const seeds = options.seeds.length ? options.seeds : [configA.randomSeed || 20260723];
  const totalRuns = seeds.length * 2;
  let completedRuns = 0;
  const runsA: BatchRunMetrics[] = [];
  const runsB: BatchRunMetrics[] = [];

  for (const seed of seeds) {
    if (isCancelled()) throw new Error("CANCELLED");
    runsA.push(runSingleBatch(configA, { durationSec: options.durationSec, seed, startEmpty: options.startEmpty }));
    completedRuns += 1;
    onProgress?.(completedRuns, totalRuns);
    await yieldToMainThread();

    if (isCancelled()) throw new Error("CANCELLED");
    runsB.push(runSingleBatch(configB, { durationSec: options.durationSec, seed, startEmpty: options.startEmpty }));
    completedRuns += 1;
    onProgress?.(completedRuns, totalRuns);
    await yieldToMainThread();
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

async function runSweepFallback(
  baseConfig: SimulationConfigV3,
  options: SensitivitySweepOptions,
  isCancelled: () => boolean,
  onProgress?: ProgressCallback,
): Promise<SensitivitySweepResult> {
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
      if (isCancelled()) throw new Error("CANCELLED");
      runs.push(runSingleBatch(pointConfig, { durationSec: options.durationSec, seed, startEmpty: options.startEmpty }));
      completedRuns += 1;
      onProgress?.(completedRuns, totalRuns);
      await yieldToMainThread();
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

export function startAbComparisonTask(
  configA: SimulationConfigV3,
  configB: SimulationConfigV3,
  options: AbComparisonOptions,
  onProgress?: ProgressCallback,
): AnalysisTaskHandle<AbComparisonResult> {
  let cancelled = false;
  const requestId = nextRequestId++;
  const workerTask = runWorkerTask<AbComparisonResult>(
    { type: "run_ab", requestId, configA, configB, options },
    "result_ab",
    onProgress,
  );

  if (!workerTask) {
    return {
      promise: runAbFallback(configA, configB, options, () => cancelled, onProgress),
      cancel: () => {
        cancelled = true;
      },
    };
  }

  const promise = workerTask.promise.catch((error) => {
    if (error instanceof Error && error.message === "WORKER_FALLBACK" && !cancelled) {
      return runAbFallback(configA, configB, options, () => cancelled, onProgress);
    }
    throw error;
  });

  return {
    promise,
    cancel: () => {
      cancelled = true;
      workerTask.cancel();
    },
  };
}

export function startSensitivitySweepTask(
  baseConfig: SimulationConfigV3,
  options: SensitivitySweepOptions,
  onProgress?: ProgressCallback,
): AnalysisTaskHandle<SensitivitySweepResult> {
  let cancelled = false;
  const requestId = nextRequestId++;
  const workerTask = runWorkerTask<SensitivitySweepResult>(
    { type: "run_sweep", requestId, baseConfig, options },
    "result_sweep",
    onProgress,
  );

  if (!workerTask) {
    return {
      promise: runSweepFallback(baseConfig, options, () => cancelled, onProgress),
      cancel: () => {
        cancelled = true;
      },
    };
  }

  const promise = workerTask.promise.catch((error) => {
    if (error instanceof Error && error.message === "WORKER_FALLBACK" && !cancelled) {
      return runSweepFallback(baseConfig, options, () => cancelled, onProgress);
    }
    throw error;
  });

  return {
    promise,
    cancel: () => {
      cancelled = true;
      workerTask.cancel();
    },
  };
}

export interface ForecastWorkerClient {
  runForecast: (
    state: SimulationState,
    config: SimulationConfigV3,
    options?: HighPrecisionForecastOptions,
  ) => Promise<StationForecast>;
  dispose: () => void;
}

export function createForecastWorkerClient(): ForecastWorkerClient {
  let worker: Worker | null = null;
  let workerDisabled = typeof Worker === "undefined";
  const pending = new Map<number, { resolve: (value: StationForecast) => void; reject: (reason?: unknown) => void }>();

  const ensureWorker = (): Worker | null => {
    if (workerDisabled) return null;
    if (worker) return worker;
    try {
      worker = new Worker(new URL("../workers/analysis.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (event: MessageEvent<AnalysisWorkerResponse>) => {
        const msg = event.data;
        const entry = pending.get(msg.requestId);
        if (!entry) return;
        if (msg.type === "result_forecast") {
          pending.delete(msg.requestId);
          entry.resolve(msg.result);
        } else if (msg.type === "error") {
          pending.delete(msg.requestId);
          entry.reject(new Error(msg.message));
        }
      };
      worker.onerror = () => {
        workerDisabled = true;
        worker?.terminate();
        worker = null;
        for (const [, entry] of pending) {
          entry.reject(new Error("WORKER_FALLBACK"));
        }
        pending.clear();
      };
      return worker;
    } catch {
      workerDisabled = true;
      return null;
    }
  };

  return {
    runForecast: async (state, config, options) => {
      const compactState = cloneStateForReplay(state);
      const activeWorker = ensureWorker();
      if (!activeWorker) {
        await yieldToMainThread();
        return forecastStationWaitTimes(compactState, config, options);
      }
      const requestId = nextRequestId++;
      try {
        return await new Promise<StationForecast>((resolve, reject) => {
          pending.set(requestId, { resolve, reject });
          const request: AnalysisWorkerRequest = {
            type: "run_forecast",
            requestId,
            state: compactState,
            config,
            options,
          };
          activeWorker.postMessage(request);
        });
      } catch (error) {
        if (error instanceof Error && error.message === "WORKER_FALLBACK") {
          await yieldToMainThread();
          return forecastStationWaitTimes(compactState, config, options);
        }
        throw error;
      }
    },
    dispose: () => {
      if (worker) {
        worker.terminate();
        worker = null;
      }
      for (const [, entry] of pending) {
        entry.reject(new Error("FORECAST_DISPOSED"));
      }
      pending.clear();
    },
  };
}
