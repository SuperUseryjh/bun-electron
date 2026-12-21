/** IPC Main - handles messages and invoke requests from renderer processes. */

import { EventEmitter } from "events";
import { HostManager, type HostEvent } from "./host-manager";

type IpcHandler = (event: IpcMainEvent, ...args: unknown[]) => void | Promise<void>;
type IpcInvokeHandler = (event: IpcMainEvent, ...args: unknown[]) => unknown | Promise<unknown>;

export interface IpcMainEvent {
  sender: {
    send: (channel: string, data: unknown) => Promise<void>;
    windowId: string;
  };
  windowId: string;
}

export class IpcMain extends EventEmitter {
  private channelListeners = new Map<string, IpcHandler[]>();
  private handlers = new Map<string, IpcInvokeHandler>();

  private onHostMessage = (event: HostEvent) => {
    if (!event.channel || !event.window_id) return;

    const sender: IpcMainEvent = {
      sender: {
        send: (channel: string, data: unknown) =>
          this.host.sendToRenderer(event.window_id!, channel, data),
        windowId: event.window_id,
      },
      windowId: event.window_id,
    };

    let parsedData: unknown = event.data;
    if (typeof event.data === "string") {
      try {
        parsedData = JSON.parse(event.data);
      } catch (error) {
        this.emit("protocol-error", error, event);
        return;
      }
    }
    const args = Array.isArray(parsedData) ? parsedData : [parsedData];

    if (event.request_id) {
      void this.handleInvoke(event, sender, args);
      return;
    }

    for (const handler of this.channelListeners.get(event.channel) ?? []) {
      try {
        const result = handler(sender, ...args);
        if (result instanceof Promise) {
          result.catch((error) => console.error(`IPC listener error (${event.channel}):`, error));
        }
      } catch (error) {
        console.error(`IPC listener error (${event.channel}):`, error);
      }
    }
  };

  constructor(private host: HostManager) {
    super();
    host.on("ipc_message", this.onHostMessage);
  }

  /** Listen for one-way IPC messages from renderer processes. */
  override on(channel: string, handler: IpcHandler): this {
    if (!this.channelListeners.has(channel)) this.channelListeners.set(channel, []);
    this.channelListeners.get(channel)!.push(handler);
    return this;
  }

  /** Remove one-way IPC listeners. */
  override removeAllListeners(channel?: string): this {
    if (channel) this.channelListeners.delete(channel);
    else this.channelListeners.clear();
    return this;
  }

  /** Register a renderer invoke handler. Its return value is sent back to the caller. */
  handle(channel: string, handler: IpcInvokeHandler): void {
    if (this.handlers.has(channel)) {
      throw new Error(`An IPC handler is already registered for channel "${channel}"`);
    }
    this.handlers.set(channel, handler);
  }

  removeHandler(channel: string): void {
    this.handlers.delete(channel);
  }

  private async handleInvoke(event: HostEvent, sender: IpcMainEvent, args: unknown[]) {
    const requestId = event.request_id!;
    const handler = this.handlers.get(event.channel!);
    if (!handler) {
      await this.host.replyToRenderer(
        sender.windowId,
        requestId,
        null,
        `No IPC handler registered for channel "${event.channel}"`,
      );
      return;
    }

    try {
      const result = await handler(sender, ...args);
      await this.host.replyToRenderer(sender.windowId, requestId, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.host.replyToRenderer(sender.windowId, requestId, null, message);
    }
  }
}
