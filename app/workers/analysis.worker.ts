import {
  runAbComparison,
  runSensitivitySweep,
  type AbComparisonOptions,
  type AbComparisonResult,
  type SensitivitySweepOptions,
  type SensitivitySweepResult,
} from "../simulation/batch-runner";
import { forecastStationWaitTimes, type HighPrecisionForecastOptions } from "../simulation/prediction";
import type { SimulationConfigV3, SimulationState, StationForecast } from "../simulation/types";

export type AnalysisWorkerRequest =
  | {
      type: "run_ab";
      requestId: number;
      configA: SimulationConfigV3;
      configB: SimulationConfigV3;
      options: AbComparisonOptions;
    }
  | {
      type: "run_sweep";
      requestId: number;
      baseConfig: SimulationConfigV3;
      options: SensitivitySweepOptions;
    }
  | {
      type: "run_forecast";
      requestId: number;
      state: SimulationState;
      config: SimulationConfigV3;
      options?: HighPrecisionForecastOptions;
    };

export type AnalysisWorkerResponse =
  | { type: "progress"; requestId: number; completedRuns: number; totalRuns: number }
  | { type: "result_ab"; requestId: number; result: AbComparisonResult }
  | { type: "result_sweep"; requestId: number; result: SensitivitySweepResult }
  | { type: "result_forecast"; requestId: number; result: StationForecast }
  | { type: "error"; requestId: number; message: string };

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<AnalysisWorkerRequest>) => void) | null;
  postMessage: (message: AnalysisWorkerResponse) => void;
};

workerScope.onmessage = (event: MessageEvent<AnalysisWorkerRequest>) => {
  const payload = event.data;
  try {
    if (payload.type === "run_ab") {
      const result = runAbComparison(payload.configA, payload.configB, payload.options, {
        onProgress: (completedRuns, totalRuns) => {
          workerScope.postMessage({ type: "progress", requestId: payload.requestId, completedRuns, totalRuns });
        },
      });
      workerScope.postMessage({ type: "result_ab", requestId: payload.requestId, result });
      return;
    }

    if (payload.type === "run_sweep") {
      const result = runSensitivitySweep(payload.baseConfig, payload.options, {
        onProgress: (completedRuns, totalRuns) => {
          workerScope.postMessage({ type: "progress", requestId: payload.requestId, completedRuns, totalRuns });
        },
      });
      workerScope.postMessage({ type: "result_sweep", requestId: payload.requestId, result });
      return;
    }

    if (payload.type === "run_forecast") {
      const result = forecastStationWaitTimes(payload.state, payload.config, payload.options);
      workerScope.postMessage({ type: "result_forecast", requestId: payload.requestId, result });
    }
  } catch (error) {
    workerScope.postMessage({
      type: "error",
      requestId: payload.requestId,
      message: error instanceof Error ? error.message : "离线分析执行失败",
    });
  }
};
