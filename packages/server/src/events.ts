import { EventEmitter } from "node:events";

export type BerthEvent =
  | { type: "workspace"; workspace: unknown }
  | { type: "session"; session: unknown }
  | { type: "output"; workspaceId: string; sessionId: string; chunk: string }
  | { type: "message"; workspaceId: string; sessionId: string; message: unknown }
  | { type: "bot_run"; run: unknown }
  | { type: "orchestration"; orchestration: unknown }
  | { type: "automation"; run: unknown }
  | { type: "usage"; usage: unknown };

export class EventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(200);
  }

  emit(event: BerthEvent): void {
    this.emitter.emit("event", event);
    this.emitter.emit(event.type, event);
  }

  on(listener: (event: BerthEvent) => void): () => void {
    this.emitter.on("event", listener);
    return () => this.emitter.off("event", listener);
  }

  onType<T extends BerthEvent["type"]>(type: T, listener: (event: Extract<BerthEvent, { type: T }>) => void): () => void {
    const wrapped = (event: BerthEvent): void => {
      if (event.type === type) listener(event as Extract<BerthEvent, { type: T }>);
    };
    this.emitter.on("event", wrapped);
    return () => this.emitter.off("event", wrapped);
  }

  /** Wait until a predicate event arrives, or reject after timeoutMs. */
  waitFor<T extends BerthEvent["type"]>(
    type: T,
    predicate: (event: Extract<BerthEvent, { type: T }>) => boolean,
    timeoutMs: number,
  ): Promise<Extract<BerthEvent, { type: T }>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out waiting for ${type} event`));
      }, timeoutMs);
      timer.unref?.();
      const off = this.onType(type, (event) => {
        if (predicate(event)) {
          clearTimeout(timer);
          off();
          resolve(event);
        }
      });
    });
  }
}
