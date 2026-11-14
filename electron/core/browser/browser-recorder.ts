/**
 * tab 录制 —— sandboxed WebM 录制（移植 OpenBot browser-recorder.ts）。
 *
 * ## 形态
 *
 * 每次录制开一个 1x1 隐藏窗口（独立临时分区、backgroundThrottling 关闭），
 * 经 `setDisplayMediaRequestHandler` 把目标 tab 的 mainFrame 喂给它，
 * 页内 MediaRecorder（vp9→vp8→webm 降级）录制，每秒分片 POST 回
 * 主进程经 protocol.handle 写盘。
 *
 * ## 限制
 *
 *   · 时长 5 分钟、体积 100MB（90MB 触发停止，留 10MB 余量写尾部）；
 *   · 并发 2 个、聚合 200MB；
 *   · video-only：无音频轨；
 *   · 结果是 Downloads 下的 .webm + 元数据（时长/原因），无帧提取。
 */

import { randomUUID } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import * as path from "node:path";
/**
 * electron 必须**延迟**取，不能静态命名导入。
 *
 * 本文件被 browser-host → pi-runtime 静态引入，而 pi-runtime 在 ADR-0017
 * 之后跑在 utilityProcess（会话宿主，不是完整 Electron）。electron 对 ESM
 * 只暴露 default，命名导入会在链接期抛
 *   The requested module 'electron' does not provide an export named 'BrowserWindow'
 * 导致会话宿主 init 失败、runtime 恒为 null（界面上全部 IPC「Pi Runtime 未启动」）。
 * 录制窗口只在主进程里真正开始录屏时才需要，延迟 require 语义不变。
 */
type ElectronRecorderApi = {
  BrowserWindow: typeof import("electron").BrowserWindow;
  session: typeof import("electron").session;
};
let electronRecorderApi: ElectronRecorderApi | null = null;
function electronRecorder(): ElectronRecorderApi {
  if (!electronRecorderApi) {
    const req = (0, eval)("typeof require === 'function' ? require : null") as
      | ((id: string) => unknown)
      | null;
    const m = req?.("electron") as ElectronRecorderApi | undefined;
    if (!m?.BrowserWindow || !m?.session) {
      throw new Error("浏览器录制只能在 Electron 主进程中使用");
    }
    electronRecorderApi = m;
  }
  return electronRecorderApi;
}

export const RECORDING_LIMITS = {
  maxRecordingMs: 5 * 60 * 1_000,
  maxRecordingBytes: 100 * 1024 * 1024,
  recordingStopBytes: 90 * 1024 * 1024,
  maxConcurrent: 2,
  maxAggregateBytes: 200 * 1024 * 1024,
} as const;

export interface RecordingArtifact {
  tabId: string;
  path: string;
  bytes: number;
  durationMs: number;
  stoppedReason: "requested" | "duration-limit" | "size-limit" | "error" | "tab-closed";
}

interface RecorderSession {
  tabId: string;
  window: import("electron").BrowserWindow;
  startedAt: number;
  filePath: string;
  fileHandle: import("node:fs/promises").FileHandle;
  bytes: number;
  writeChain: Promise<void>;
  writeError: string | null;
  finalizeResolve: ((a: RecordingArtifact) => void) | null;
  discarding: boolean;
}

const STOP_TITLE_PREFIX = "cortex-recorder:stopped:";

/** 页内录制脚本：getUserMedia(tab) → MediaRecorder → 每秒 chunk POST。 */
function startScript(sourceId: string, maxRecordingMs: number): string {
  return `(async () => {
    let stage = 'initialization';
    try {
    const STOP_BYTES = ${RECORDING_LIMITS.recordingStopBytes};
    const MAX_MS = ${maxRecordingMs};
    const sourceId = ${JSON.stringify(sourceId)};
    stage = 'getUserMedia';
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: sourceId } },
      });
    } catch {
      stage = 'getDisplayMedia';
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    }
    const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
      ? 'video/webm;codecs=vp9'
      : MediaRecorder.isTypeSupported('video/webm;codecs=vp8')
        ? 'video/webm;codecs=vp8'
        : 'video/webm';
    stage = 'MediaRecorder';
    const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2500000 });
    const state = {
      bytes: 0, startedAt: performance.now(), reason: null, pending: Promise.resolve(), error: null,
      stop(reason) { if (recorder.state !== 'inactive') recorder.stop(); },
    };
    state.stopped = new Promise(resolve => recorder.addEventListener('stop', async () => {
      await state.pending;
      stream.getTracks().forEach(track => track.stop());
      const reason = state.error ? 'error' : (state.reason || 'requested');
      document.title = '${STOP_TITLE_PREFIX}' + JSON.stringify({
        durationMs: Math.round(performance.now() - state.startedAt), reason, bytes: state.bytes,
      });
      resolve(null);
    }, { once: true }));
    recorder.addEventListener('dataavailable', event => {
      if (!event.data || event.data.size === 0) return;
      state.bytes += event.data.size;
      state.pending = state.pending.then(async () => {
        const response = await fetch('/chunk', { method: 'POST', body: event.data });
        if (!response.ok) throw new Error(await response.text() || 'chunk write failed');
      }).catch(error => {
        state.error = String(error?.message || error);
      });
      if (state.bytes >= STOP_BYTES) state.stop();
    });
    globalThis.__cortexRecorder = state;
    stage = 'start'; recorder.start(1000);
    setTimeout(() => state.stop(), MAX_MS);
    await state.stopped;
    return { ok: true };
    } catch (error) {
      return { ok: false, stage, error: String(error?.message || error) };
    }
  })()`;
}

export class BrowserRecorder {
  private readonly sessions = new Map<string, RecorderSession>();
  private readonly artifacts = new Map<string, RecordingArtifact>();

  constructor(private readonly downloadsRoot: string) {
    // mkdir 延迟到 start（构造在 app ready 前）
  }

  hasActive(tabId: string): boolean {
    return this.sessions.has(tabId);
  }

  takeArtifact(tabId: string): RecordingArtifact | null {
    const a = this.artifacts.get(tabId);
    if (!a) return null;
    this.artifacts.delete(tabId);
    return a;
  }

  async start(tabId: string, contents: import("electron").WebContents): Promise<void> {
    if (this.sessions.has(tabId)) throw new Error("This browser tab already has a recording.");
    if (this.artifacts.has(tabId)) {
      throw new Error("Retrieve the completed recording with recording_stop before starting another.");
    }
    const active = this.sessions.size;
    let aggregate = 0;
    for (const s of this.sessions.values()) aggregate += s.bytes;
    if (active >= RECORDING_LIMITS.maxConcurrent || aggregate >= RECORDING_LIMITS.maxAggregateBytes) {
      throw new Error("Recording limit reached (2 concurrent / 200MB aggregate).");
    }
    if (contents.isDestroyed()) throw new Error("Browser tab was closed.");
    await mkdir(this.downloadsRoot, { recursive: true });
    const startedAt = Date.now();
    const filePath = path.join(
      this.downloadsRoot,
      `cortex-browser-${new Date(startedAt).toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}.webm`,
    );
    const fileHandle = await open(filePath, "wx", 0o600);
    let recorderWindow: import("electron").BrowserWindow | null = null;
    let session: RecorderSession | null = null;
    try {
      const recorderPartition = `cortex-recorder-${randomUUID()}`;
      recorderWindow = new (electronRecorder().BrowserWindow)({
        show: false,
        width: 1,
        height: 1,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
          webSecurity: true,
          partition: recorderPartition,
        },
      });
      const rsession = electronRecorder().session.fromPartition(recorderPartition);
      rsession.setPermissionCheckHandler((_wc, permission) => permission === "media");
      rsession.setPermissionRequestHandler((_wc, permission, callback) =>
        callback(permission === "media" || permission === "display-capture"),
      );
      rsession.setDisplayMediaRequestHandler((_request, callback) => callback({ video: contents.mainFrame }), {
        useSystemPicker: false,
      });
      let finalizeResolve: (a: RecordingArtifact) => void;
      const finalized = new Promise<RecordingArtifact>((resolve) => {
        finalizeResolve = resolve;
      });
      session = {
        tabId,
        window: recorderWindow,
        startedAt,
        filePath,
        fileHandle,
        bytes: 0,
        writeChain: Promise.resolve(),
        writeError: null,
        finalizeResolve: finalizeResolve!,
        discarding: false,
      };
      this.sessions.set(tabId, session);

      // 分片写入通道：protocol.handle("/chunk") → 追加写盘
      rsession.protocol.handle("https", async (request) => {
        const url = new URL(request.url);
        if (request.method === "POST" && url.pathname === "/chunk" && session) {
          const chunk = Buffer.from(await request.arrayBuffer());
          session.writeChain = session.writeChain.then(async () => {
            await session!.fileHandle.write(chunk);
            session!.bytes += chunk.byteLength;
          }).catch((e) => {
            session!.writeError = e instanceof Error ? e.message : String(e);
          });
          await session.writeChain;
          if (session.writeError) return new Response(session.writeError, { status: 500 });
          return new Response(null, { status: 204 });
        }
        return new Response("<!doctype html><title>cortex-recorder:ready</title>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      });
      recorderWindow.on("closed", () => {
        if (session && this.sessions.get(tabId) === session && !session.discarding) {
          session.discarding = true;
          const artifact: RecordingArtifact = {
            tabId,
            path: session.filePath,
            bytes: session.bytes,
            durationMs: Date.now() - session.startedAt,
            stoppedReason: "tab-closed",
          };
          this.artifacts.set(tabId, artifact);
          this.sessions.delete(tabId);
          session.finalizeResolve?.(artifact);
        }
      });
      recorderWindow.webContents.on("page-title-updated", (_e, title) => {
        if (!title.startsWith(STOP_TITLE_PREFIX) || !session) return;
        try {
          const info = JSON.parse(title.slice(STOP_TITLE_PREFIX.length)) as {
            durationMs: number; reason: RecordingArtifact["stoppedReason"]; bytes: number;
          };
          if (session.discarding) return;
          session.discarding = true;
          const artifact: RecordingArtifact = {
            tabId,
            path: session.filePath,
            bytes: info.bytes ?? session.bytes,
            durationMs: info.durationMs,
            stoppedReason: info.reason,
          };
          void session.fileHandle.close().catch(() => undefined);
          if (session.writeError) rm(session.filePath, { force: true }).catch(() => undefined);
          this.artifacts.set(tabId, artifact);
          this.sessions.delete(tabId);
          session.finalizeResolve?.(artifact);
        } catch {
          /* 标题异常按丢弃 */
        }
      });

      await recorderWindow.loadURL("https://recorder.cortex.invalid/");
      const sourceId = contents.getMediaSourceId(recorderWindow.webContents);
      const result = (await recorderWindow.webContents.executeJavaScript(startScript(sourceId, RECORDING_LIMITS.maxRecordingMs), true)) as {
        ok: boolean; stage?: string; error?: string;
      };
      if (!result?.ok) throw new Error(`recorder start failed at ${result?.stage}: ${result?.error}`);
    } catch (e) {
      // 启动失败：清理全部资源
      if (recorderWindow && !recorderWindow.isDestroyed()) recorderWindow.destroy();
      await fileHandle.close().catch(() => undefined);
      await rm(filePath, { force: true }).catch(() => undefined);
      if (session) this.sessions.delete(tabId);
      throw new Error(`Unable to start recording: ${(e as Error).message}`);
    }
  }

  /** 停止并返回产物。先查 artifacts（可能已因时长/体积自动结束）。 */
  async stop(tabId: string): Promise<RecordingArtifact> {
    const done = this.takeArtifact(tabId);
    if (done) return done;
    const session = this.sessions.get(tabId);
    if (!session) throw new Error("No recording for this tab.");
    // 让页内脚本停：销毁隐藏窗口会触发 closed → discard，所以先从会话表摘除再取 title 流程
    const win = session.window;
    await win.webContents.executeJavaScript(
      `globalThis.__cortexRecorder && globalThis.__cortexRecorder.stop ? (globalThis.__cortexRecorder.stop(), true) : false`,
      true,
    ).catch(() => undefined);
    // 等 title 事件落地（最多 8s）
    for (let i = 0; i < 40 && this.sessions.has(tabId) && !this.artifacts.has(tabId); i += 1) {
      await new Promise((r) => setTimeout(r, 200));
    }
    const artifact = this.takeArtifact(tabId);
    if (artifact) return artifact;
    // title 流程没跑（页面异常）：硬停，丢弃（不可靠的半截文件不交付）
    session.discarding = true;
    if (!win.isDestroyed()) win.destroy();
    await session.fileHandle.close().catch(() => undefined);
    await rm(session.filePath, { force: true }).catch(() => undefined);
    this.sessions.delete(tabId);
    throw new Error("Recording could not be finalized. Try again.");
  }
}
