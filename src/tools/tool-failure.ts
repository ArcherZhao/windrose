export type ToolStage = "starting" | "creating_session" | "resuming_session" | "running" | "finishing";
export type ToolFailureStage = ToolStage | "configuring_session";

export class ToolFailure extends Error {
  readonly requiresCheck: boolean;
  readonly stage?: ToolFailureStage;

  constructor(message: string, requiresCheck = false, stage?: ToolFailureStage) {
    super(message);
    this.requiresCheck = requiresCheck;
    this.stage = stage;
  }
}
