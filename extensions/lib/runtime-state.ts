export type HostMode = "tui" | "rpc" | "json" | "print";

export type BgTaskStatus = "running" | "completed" | "failed" | "cancelled" | "timed_out";

export interface BgTaskSummary {
  id: string;
  command: string;
  status: BgTaskStatus;
  branchEpoch: number;
  goalRunId?: string;
  bridgeTaskId?: string;
  logPath: string;
  fileError?: string;
  exitCode?: number | null;
}

export type GoalPhase = "idle" | "starting" | "running" | "waiting_bg";
export type GoalStatus = "idle" | "active" | "completed" | "stopped" | "exhausted";

export interface GoalState {
  active: boolean;
  goalRunId: string | null;
  branchEpoch: number;
  objective: string;
  maxTurns: number;
  usedTurns: number;
  status: GoalStatus;
  phase: GoalPhase;
  inBeforeSettleToSettledGap: boolean;
  pendingBgWake: boolean;
  stopReason?: string;
  completionSummary?: string;
  completionEvidence?: string;
  touchedFiles: Set<string>;
}

export type BridgeAbortKind = "none" | "stale_run" | "cancelled_bg_wake";

export interface RuntimeState {
  shuttingDown: boolean;
  hostMode: HostMode;
  branchEpoch: number;
  currentRunGoalId: string | null;
  currentRunBridgeTaskId: string | null;
  bridgeAbortKind: BridgeAbortKind;
  plan: {
    active: boolean;
  };
  goal: GoalState;
  bgTasks: Map<string, BgTaskSummary>;
}

export function createIdleGoalState(): GoalState {
  return {
    active: false,
    goalRunId: null,
    branchEpoch: 0,
    objective: "",
    maxTurns: 12,
    usedTurns: 0,
    status: "idle",
    phase: "idle",
    inBeforeSettleToSettledGap: false,
    pendingBgWake: false,
    touchedFiles: new Set<string>(),
  };
}

export function createRuntimeState(): RuntimeState {
  return {
    shuttingDown: false,
    hostMode: "print",
    branchEpoch: 0,
    currentRunGoalId: null,
    currentRunBridgeTaskId: null,
    bridgeAbortKind: "none",
    plan: {
      active: false,
    },
    goal: createIdleGoalState(),
    bgTasks: new Map<string, BgTaskSummary>(),
  };
}
