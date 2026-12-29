/** Minimal types for the Relay Durable Object, used by server tests. */
export interface RelayStorage {
  get(keys: string[]): Promise<Map<string, unknown>>;
  put(values: Record<string, unknown>): Promise<void>;
  deleteAll(): Promise<void>;
}

export class RoomDurableObject {
  constructor(state: {
    storage: RelayStorage;
    waitUntil?: (promise: Promise<unknown>) => void;
    acceptWebSocket?: (ws: unknown, tags?: string[]) => void;
    getWebSockets?: () => unknown[];
    getTags?: (ws: unknown) => string[];
  });
  fetch(request: Request): Promise<Response>;
  webSocketMessage?(ws: unknown, message: string | ArrayBuffer): Promise<void> | void;
  webSocketClose?(ws: unknown, code: number, reason: string, wasClean: boolean): Promise<void> | void;
  webSocketError?(ws: unknown, error: unknown): Promise<void> | void;
}

declare const worker: { fetch(request: Request, env: { ROOMS: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } } }): Promise<Response> };
export default worker;
