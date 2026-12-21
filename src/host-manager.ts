/**
 * HostManager - manages the C# WebView2 host process lifecycle
 * and provides JSON-lines communication over stdin/stdout.
 */

import { randomUUID } from "crypto";
import { EventEmitter } from "events";

export interface HostEvent {
  event: string;
  window_id?: string;
  channel?: string;
  /** JSON-serialized renderer payload. */
  data?: string;
  request_id?: string;
  eval_id?: string;
  result?: unknown;
  message?: string;
  error?: string;
}

type PendingEval = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const READY_TIMEOUT_MS = 10_000;
const EVAL_TIMEOUT_MS = 10_000;
const STOP_GRACE_MS = 2_000;

export class HostManager extends EventEmitter {
  private proc: Bun.Subprocess | null = null;
  private _ready = false;
  private _running = false;
  private _readyPromise: Promise<void> = Promise.resolve();
  private _resolveReady: () => void = () => {};
  private _rejectReady: (error: Error) => void = () => {};
  private _pendingEval = new Map<string, PendingEval>();

  get ready() {
    return this._ready;
  }

  get readyPromise() {
    return this._readyPromise;
  }

  get pid() {
    return this.proc?.pid;
  }

  get running() {
    return this._running;
  }

  async start(hostPath: string) {
    if (this.proc) await this.stop();

    const file = Bun.file(hostPath);
    if (!(await file.exists())) {
      throw new Error(
        `Host binary not found at: ${hostPath}\nRun "bun run build:host" first.`,
      );
    }

    this._ready = false;
    this._readyPromiseSettled = false;
    this._readyPromise = new Promise<void>((resolve, reject) => {
      this._resolveReady = resolve;
      this._rejectReady = reject;
    });

    const proc = Bun.spawn([hostPath], {
      stdio: ["pipe", "pipe", "inherit"],
      env: {
        ...process.env,
        DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: "1",
      },
    });
    this.proc = proc;
    this._running = true;

    const reader = (proc.stdout as any).getReader() as ReadableStreamDefaultReader<Uint8Array>;
    this.readStdout(reader).catch((error: unknown) => {
      const err = error instanceof Error ? error : new Error(String(error));
      if (this.listenerCount("error") > 0) this.emit("error", err);
      else console.error("Host stdout reader failed:", err);
    });

    proc.exited.then((code) => {
      this._running = false;
      this._ready = false;
      if (!this._readyPromiseSettled) {
        this._rejectReady(new Error(`Host exited before becoming ready (code ${code})`));
      }
      this.rejectPendingEvaluations(new Error(`Host exited (code ${code})`));
      this.emit("exited", code);
      if (this.proc === proc) this.proc = null;
    });

    let readyTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this._readyPromise,
        new Promise<never>((_, reject) => {
          readyTimer = setTimeout(
            () => reject(new Error(`Host did not become ready within ${READY_TIMEOUT_MS}ms`)),
            READY_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (error) {
      await this.stop();
      throw error;
    } finally {
      if (readyTimer) clearTimeout(readyTimer);
    }
  }

  private _readyPromiseSettled = false;

  private async readStdout(reader: ReadableStreamDefaultReader<Uint8Array>) {
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) this.parseEventLine(line);
    }

    buffer += decoder.decode();
    if (buffer.trim()) this.parseEventLine(buffer);
  }

  private parseEventLine(line: string) {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      this.handleEvent(JSON.parse(trimmed) as HostEvent);
    } catch (error) {
      this.emit("protocol-error", { line: trimmed, error });
    }
  }

  private handleEvent(event: HostEvent) {
    if (!this._ready && event.event === "ready") {
      this._ready = true;
      this._readyPromiseSettled = true;
      this._resolveReady();
    }

    if (event.event === "eval_result" && event.eval_id) {
      const pending = this._pendingEval.get(event.eval_id);
      if (pending) {
        clearTimeout(pending.timer);
        this._pendingEval.delete(event.eval_id);
        if (event.error) pending.reject(new Error(event.error));
        else pending.resolve(event.result);
      }
    }

    this.emit("event", event);
    this.emit(event.event, event);
  }

  /** Send a command to the host process. */
  async sendCommand(cmd: Record<string, unknown>) {
    if (!this.proc?.stdin || !this._running) throw new Error("Host not started");
    (this.proc.stdin as any).write(JSON.stringify(cmd) + "\n");
  }

  async createWindow(options: {
    id: string;
    url: string;
    width?: number;
    height?: number;
    x?: number;
    y?: number;
    title?: string;
    center?: boolean;
    show?: boolean;
    devTools?: boolean;
  }) {
    const { devTools, ...windowOptions } = options;
    await this.sendCommand({ cmd: "create_window", ...windowOptions, dev_tools: devTools });
  }

  async navigate(windowId: string, url: string) {
    await this.sendCommand({ cmd: "navigate", window_id: windowId, url });
  }

  async eval(windowId: string, code: string): Promise<unknown> {
    const evalId = randomUUID();
    let resolveResult!: (value: unknown) => void;
    let rejectResult!: (error: Error) => void;
    const result = new Promise<unknown>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    const timer = setTimeout(() => {
      this._pendingEval.delete(evalId);
      rejectResult(new Error(`JavaScript evaluation timed out after ${EVAL_TIMEOUT_MS}ms`));
    }, EVAL_TIMEOUT_MS);
    this._pendingEval.set(evalId, { resolve: resolveResult, reject: rejectResult, timer });

    try {
      await this.sendCommand({ cmd: "eval", window_id: windowId, code, eval_id: evalId });
    } catch (error) {
      clearTimeout(timer);
      this._pendingEval.delete(evalId);
      throw error;
    }

    return result;
  }

  async setTitle(windowId: string, title: string) {
    await this.sendCommand({ cmd: "set_title", window_id: windowId, title });
  }

  async setSize(windowId: string, size: { width?: number; height?: number; x?: number; y?: number }) {
    await this.sendCommand({ cmd: "set_size", window_id: windowId, ...size });
  }

  async showDevTools(windowId: string) {
    await this.sendCommand({ cmd: "show_devtools", window_id: windowId });
  }

  async sendToRenderer(windowId: string, channel: string, data: unknown) {
    await this.sendCommand({
      cmd: "send_to_renderer",
      window_id: windowId,
      channel,
      data: JSON.stringify(data) ?? "null",
    });
  }

  async replyToRenderer(windowId: string, requestId: string, data: unknown, error?: string) {
    await this.sendCommand({
      cmd: "reply_to_renderer",
      window_id: windowId,
      request_id: requestId,
      data: JSON.stringify(data) ?? "null",
      error,
    });
  }

  async showWindow(windowId: string) {
    await this.sendCommand({ cmd: "show", window_id: windowId });
  }

  async hideWindow(windowId: string) {
    await this.sendCommand({ cmd: "hide", window_id: windowId });
  }

  async closeWindow(windowId: string) {
    await this.sendCommand({ cmd: "close", window_id: windowId });
  }

  async stop() {
    const proc = this.proc;
    if (!proc) {
      this._ready = false;
      this._running = false;
      return;
    }

    try {
      if (this._running && proc.stdin) {
        (proc.stdin as any).write('{"cmd":"quit"}\n');
        (proc.stdin as any).end();
      }
    } catch {
      try { proc.kill(); } catch {}
    }

    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    const exitedGracefully = await Promise.race([
      proc.exited.then(() => true).catch(() => true),
      new Promise<boolean>((resolve) => {
        stopTimer = setTimeout(() => resolve(false), STOP_GRACE_MS);
      }),
    ]);
    if (stopTimer) clearTimeout(stopTimer);
    if (!exitedGracefully) {
      try { proc.kill(); } catch {}
    }
    await proc.exited.catch(() => {});

    if (this.proc === proc) this.proc = null;
    this._ready = false;
    this._running = false;
    this.rejectPendingEvaluations(new Error("Host stopped"));
  }

  private rejectPendingEvaluations(error: Error) {
    for (const [id, pending] of this._pendingEval) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this._pendingEval.delete(id);
    }
  }
}
