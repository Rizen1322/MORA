/** Minimal types for the Relay Durable Object, used by server tests. */
export interface RelayStorage {
  get(keys: string[]): Promise<Map<string, unknown>>;
  put(values: Record<string, unknown>): Promise<void>;
  deleteAll(): Promise<void>;
}

export class RoomDurableObject {
  constructor(state: { storage: RelayStorage });
  fetch(request: Request): Promise<Response>;
}

declare const worker: { fetch(request: Request, env: { ROOMS: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } } }): Promise<Response> };
export default worker;
