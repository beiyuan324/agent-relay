// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import worker, { RelayRoom, type Env } from "../workers/relay/src/index";
import tunnel from "./fixtures/tunnel-v1.json";

class Socket {
  sent: (string | ArrayBuffer)[] = [];
  close = vi.fn();
  constructor(public attachment: any) {}
  serializeAttachment(value: any) { this.attachment = structuredClone(value); }
  deserializeAttachment() { return structuredClone(this.attachment); }
  send(value: string | ArrayBuffer) { this.sent.push(value); }
  frames() { return this.sent.map(value => JSON.parse(value as string)); }
}
function room(sockets: Socket[], buffer = new Map<string, unknown>()) {
  const state = {
    getWebSockets: (role: string) => sockets.filter(ws => ws.attachment.role === role),
    storage: {
      get: async (key: string) => structuredClone(buffer.get(key)),
      put: async (key: string, value: unknown) => { buffer.set(key, structuredClone(value)); },
      delete: async (key: string) => buffer.delete(key),
      setAlarm: vi.fn(async () => {}),
    },
  };
  return new RelayRoom(state as any, {} as any);
}
describe("shared tunnel contract", () => {
  it("routes both fixture paths to the same room and forwards the original upgrade", async () => {
    const names: string[] = [], requests: Request[] = [];
    const namespace = {
      idFromName: (name: string) => { names.push(name); return name; },
      get: () => ({ fetch: (request: Request) => { requests.push(request); return new Response(null); } }),
    };
    const env = { RELAY_ROOM: namespace } as unknown as Env;
    const path = [tunnel.agentPath, tunnel.clientPath, tunnel.clientPath + "/"];
    for (const route of path) {
      const request = new Request(`https://relay.example${route}`, { headers: { Upgrade: "websocket" } });
      expect((await worker.fetch(request, env)).status).toBe(200);
      expect(requests.at(-1)).toBe(request);
    }
    expect(names).toEqual(path.map(() => tunnel.register.tokenHash));
  });

  it("opens before replaying a buffered text frame and forwards binary and close frames", async () => {
    const agent = new Socket({ role: "agent", reg: false });
    const client = new Socket({ role: "phone", id: null, pid: "pending", deadline: Date.now() + 60_000 });
    const buffer = new Map<string, unknown>();
    const sockets = [agent, client];
    await room(sockets, buffer).webSocketMessage(client as any, tunnel.clientText.s);
    // An isolate can be recreated while the pending phone is in durable storage.
    const relay = room(sockets, buffer);
    await relay.webSocketMessage(agent as any, JSON.stringify(tunnel.register));
    const id = client.attachment.id;
    expect(id).toEqual(expect.any(String));
    expect(agent.frames()).toEqual([tunnel.registered, { ...tunnel.open, id }, { ...tunnel.clientText, id }]);
    expect(buffer.size).toBe(0);
    await relay.webSocketMessage(agent as any, JSON.stringify({ ...tunnel.opened, id }));
    await relay.webSocketMessage(agent as any, JSON.stringify({ ...tunnel.agentBinary, id }));
    expect(Array.from(new Uint8Array(client.sent[0] as ArrayBuffer))).toEqual(tunnel.binaryBytes);
    await relay.webSocketMessage(agent as any, JSON.stringify({ ...tunnel.close, id }));
    expect(client.close).toHaveBeenCalledWith(tunnel.close.code, "");
  });
});

describe("agent replacement", () => {
  it("closes established tunnels, keeps pending phones, and ignores old agent frames", async () => {
    const old = new Socket({ role: "agent", reg: true });
    const replacement = new Socket({ role: "agent", reg: false });
    const phone = new Socket({ role: "phone", id: "old-tunnel", pid: "p1", deadline: null });
    const pending = new Socket({ role: "phone", id: null, pid: "p2", deadline: Date.now() + 60_000 });
    const relay = room([old, replacement, phone, pending]);
    await relay.webSocketMessage(replacement as any, JSON.stringify({ t: "register" }));
    expect(old.close).toHaveBeenCalledWith(4000, expect.any(String));
    expect(phone.close).toHaveBeenCalledWith(1012, "agent replaced");
    expect(phone.attachment.id).toBeNull();
    expect(pending.close).not.toHaveBeenCalled();
    expect(pending.attachment.id).toBeTruthy();
    expect(replacement.frames().map(value => value.t)).toEqual(["registered", "wopen"]);
    await relay.webSocketMessage(old as any, JSON.stringify({ t: "wmsg", id: pending.attachment.id, s: "stale" }));
    expect(pending.sent).toEqual([]);
    const opened = replacement.sent.length;
    await relay.webSocketMessage(phone as any, "late frame from closed tunnel");
    expect(replacement.sent).toHaveLength(opened);
    await relay.webSocketClose(old as any, 4000, "", true);
    expect(pending.close).not.toHaveBeenCalled();
  });
  it("acknowledges repeated registration without interrupting active tunnels", async () => {
    const agent = new Socket({ role: "agent", reg: true });
    const phone = new Socket({ role: "phone", id: "tunnel", pid: "p1", deadline: null });
    await room([agent, phone]).webSocketMessage(agent as any, JSON.stringify({ t: "register" }));
    expect(phone.close).not.toHaveBeenCalled();
    expect(agent.frames()).toEqual([tunnel.registered]);
  });
});
