export type ToolStage = "starting" | "creating_session" | "resuming_session" | "running" | "finishing";
export type ToolFailureStage = ToolStage | "configuring_session";

export class ToolFailure extends Error {
  readonly requiresCheck: boolean;
  readonly stage?: ToolFailureStage;
  readonly processCleanupConfirmed: boolean;

  constructor(message: string, requiresCheck = false, stage?: ToolFailureStage, processCleanupConfirmed = false) {
    super(message);
    this.requiresCheck = requiresCheck;
    this.stage = stage;
    this.processCleanupConfirmed = processCleanupConfirmed;
  }
}

export class ToolAbortError extends ToolFailure {}
