/**
 * 会话在等什么。
 *
 * 侧栏和状态行以前把审批、重试、压缩、后台任务全部收成
 * 「运行中 / 正在处理」。人看到转圈，不知道该点确认、等网络，
 * 还是只是模型还在写。
 *
 * 这里只读已经存在的信号，不发事件、不改闸门、不改调度。
 * 优先级按「谁挡住了继续」排：等人 > 等重试 > 等压缩 > 等后台 > 普通处理。
 */

export type WaitStage =
  | "confirming"
  | "retrying"
  | "compacting"
  | "background"
  | "working";

export interface WaitSignals {
  confirming?: boolean;
  retrying?: boolean;
  compacting?: boolean;
  background?: number;
  streaming?: boolean;
}

const LABELS: Record<WaitStage, string> = {
  confirming: "等待你确认",
  retrying: "等待重试",
  compacting: "正在压缩上下文",
  background: "等待后台任务",
  working: "正在处理",
};

export function classifyWait(signals: WaitSignals): WaitStage | null {
  if (signals.confirming) return "confirming";
  if (signals.retrying) return "retrying";
  if (signals.compacting) return "compacting";
  /*
   * 后台任务不挡住模型继续写。只有前台已经停了、后台还在跑，
   * 才说「在等后台」。否则人会以为整轮卡住了。
   */
  if ((signals.background ?? 0) > 0 && !signals.streaming) return "background";
  if (signals.streaming) return "working";
  return null;
}

export function waitStageLabel(stage: WaitStage, background = 0): string {
  if (stage === "background" && background > 1) return `等待 ${background} 个后台任务`;
  return LABELS[stage];
}

/** 状态行文案。没有可区分的等待时保持旧句，避免空转时多出一行。 */
export function streamingWaitLine(signals: WaitSignals): string {
  const stage = classifyWait(signals);
  if (!stage || stage === "working") return "cortex正在处理…";
  return `cortex${waitStageLabel(stage, signals.background ?? 0)}…`;
}
