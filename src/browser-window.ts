/** BrowserWindow - creates and manages native windows with WebView2. */

import { randomUUID } from "crypto";
import { EventEmitter } from "events";
import path from "path";
import { HostManager, type HostEvent } from "./host-manager";

export interface BrowserWindowOptions {
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  title?: string;
  center?: boolean;
  show?: boolean;
  webPreferences?: {
    devTools?: boolean;
  };
}

type ResolvedBrowserWindowOptions = {
  width: number;
  height: number;
  x: number;
  y: number;
  title: string;
  center: boolean;
  show: boolean;
  webPreferences: { devTools: boolean };
};

export class BrowserWindow extends EventEmitter {
  public id: string;
  public webContents: WebContents;

  private host: HostManager;
  private options: ResolvedBrowserWindowOptions;
  private _closed = false;
  private _readyToShow = false;

  private onHostClosed = (event: HostEvent) => {
    if (event.window_id !== this.id || this._closed) return;
    this._closed = true;
    this.host.off("window_closed", this.onHostClosed);
    this.host.off("ready_to_show", this.onHostReadyToShow);
    this.webContents.dispose();
    this.emit("closed");
  };

  private onHostReadyToShow = (event: HostEvent) => {
    if (event.window_id !== this.id || this._readyToShow) return;
    this._readyToShow = true;
    this.emit("ready-to-show");
  };

  constructor(host: HostManager, opts: BrowserWindowOptions = {}) {
    super();
    this.id = randomUUID();
    this.host = host;
    this.options = {
      width: opts.width ?? 1024,
      height: opts.height ?? 768,
      x: opts.x ?? 0,
      y: opts.y ?? 0,
      title: opts.title ?? "Bun Electron",
      center: opts.center ?? true,
      show: opts.show ?? true,
      webPreferences: { devTools: opts.webPreferences?.devTools ?? false },
    };

    this.webContents = new WebContents(this.id, host);
    host.on("window_closed", this.onHostClosed);
    host.on("ready_to_show", this.onHostReadyToShow);
  }

  /** Create the window and navigate to a URL. */
  async loadURL(url: string) {
    await this.host.createWindow({
      id: this.id,
      url,
      width: this.options.width,
      height: this.options.height,
      x: this.options.x,
      y: this.options.y,
      title: this.options.title,
      center: this.options.center,
      show: this.options.show,
      devTools: this.options.webPreferences.devTools,
    });
  }

  /** Serve a local file and navigate to it. */
  async loadFile(filePath: string) {
    const url = await StaticServer.serveFile(filePath);
    await this.loadURL(url);
  }

  async close() {
    if (!this._closed) await this.host.closeWindow(this.id);
  }

  async setTitle(title: string) {
    await this.host.setTitle(this.id, title);
  }

  async setBounds(bounds: { width?: number; height?: number; x?: number; y?: number }) {
    await this.host.setSize(this.id, bounds);
  }

  async show() {
    await this.host.showWindow(this.id);
  }

  async hide() {
    await this.host.hideWindow(this.id);
  }

  async toggleDevTools() {
    if (!this.options.webPreferences.devTools) {
      throw new Error("DevTools are disabled for this window; set webPreferences.devTools to true.");
    }
    await this.host.showDevTools(this.id);
  }

  get isClosed() {
    return this._closed;
  }

  get isReadyToShow() {
    return this._readyToShow;
  }
}

/** WebContents - represents the renderer process of a window. */
class WebContents extends EventEmitter {
  private onHostMessage = (event: HostEvent) => {
    if (event.window_id !== this.windowId || !event.channel) return;

    let data: unknown = event.data;
    if (typeof event.data === "string") {
      try {
        data = JSON.parse(event.data);
      } catch {
        this.emit("protocol-error", new Error(`Invalid IPC JSON on channel ${event.channel}`));
        return;
      }
    }
    this.emit("ipc-message", event.channel, data);
  };

  constructor(public windowId: string, private host: HostManager) {
    super();
    host.on("ipc_message", this.onHostMessage);
  }

  dispose() {
    this.host.off("ipc_message", this.onHostMessage);
    this.removeAllListeners();
  }

  async send(channel: string, data: unknown) {
    await this.host.sendToRenderer(this.windowId, channel, data);
  }

  async executeJavaScript(code: string): Promise<unknown> {
    return this.host.eval(this.windowId, code);
  }
}

/** Serves local files from loopback-only HTTP servers. */
class StaticServer {
  private static servers = new Map<
    string,
    { server: ReturnType<typeof Bun.serve>; rootDir: string }
  >();

  static async serveFile(filePath: string): Promise<string> {
    const absPath = path.resolve(process.cwd(), filePath);
    const rootDir = path.resolve(path.dirname(absPath));
    if (!(await Bun.file(absPath).exists())) {
      throw new Error(`File not found: ${absPath}`);
    }

    let entry = this.servers.get(rootDir);
    if (!entry) {
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const url = new URL(req.url);
          let requestPath: string;
          try {
            requestPath = decodeURIComponent(url.pathname).replace(/^[/\\]+/, "");
          } catch {
            return new Response("Bad Request", { status: 400 });
          }

          const resolvedPath = path.resolve(rootDir, requestPath || "index.html");
          const normalizedRoot = rootDir.toLowerCase();
          const normalizedPath = resolvedPath.toLowerCase();
          if (normalizedPath !== normalizedRoot && !normalizedPath.startsWith(normalizedRoot + path.sep.toLowerCase())) {
            return new Response("Forbidden", { status: 403 });
          }

          let file = Bun.file(resolvedPath);
          if (!(await file.exists()) && !path.extname(requestPath)) {
            file = Bun.file(path.join(rootDir, "index.html"));
          }
          if (!(await file.exists())) return new Response("Not Found", { status: 404 });
          return new Response(file);
        },
      });
      entry = { server, rootDir };
      this.servers.set(rootDir, entry);
    }

    const baseName = path.basename(absPath);
    const urlPath = baseName === "index.html" ? "/" : `/${encodeURIComponent(baseName)}`;
    return `http://127.0.0.1:${entry.server.port}${urlPath}`;
  }

  static stop() {
    for (const { server } of this.servers.values()) server.stop();
    this.servers.clear();
  }
}

export function stopStaticServers() {
  StaticServer.stop();
}
