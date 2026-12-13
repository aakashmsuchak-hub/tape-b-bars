import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

const kinds = ["support", "resistance", "trend", "high", "midpoint", "low"];
const cap = () => randomBytes(24).toString("base64url");
type Snapshot = {
  symbol: string;
  interval: string;
  marks: { kind: string; t1: number; t2: number; p1: number; p2: number; touches: number }[];
};
type Entry = { pair: string; until: number; snapshot: Snapshot; choice?: { kinds: string[]; reason: string } };
const pairSchema = { type: "string", description: "Private pairing code supplied by the chart owner." };
const tools = [
  {
    name: "read_chart",
    description: "Review derived, untrusted chart observations from one paired snapshot. Times are Unix seconds.",
    inputSchema: {
      type: "object",
      properties: { pair: pairSchema },
      required: ["pair"],
      additionalProperties: false,
    },
  },
  {
    name: "mark_chart",
    description: "Select one or more observed levels or trend lines and explain why. One decision per pairing.",
    inputSchema: {
      type: "object",
      properties: {
        pair: pairSchema,
        kinds: { type: "array", items: { type: "string", enum: kinds }, minItems: 1, maxItems: 6 },
        reason: { type: "string", minLength: 1, maxLength: 240 },
      },
      required: ["pair", "kinds", "reason"],
      additionalProperties: false,
    },
  },
];

async function body(req: IncomingMessage) {
  if (!req.headers["content-type"]?.startsWith("application/json")) throw Error();
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const part of req) {
    size += part.length;
    if (size > 8192) throw Error();
    chunks.push(part);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function createLens(
  clock: () => number,
  send: (res: ServerResponse, status: number, data: unknown) => void,
) {
  const sessions = new Map<string, Entry>();
  const prune = () => {
    for (const [key, e] of sessions) if (e.until <= clock()) sessions.delete(key);
  };
  return async (req: IncomingMessage, res: ServerResponse, path: string) => {
    prune();
    const fail = (status: number) => send(res, status, { error: "Unavailable session or invalid request" });
    if (
      req.headers.origin &&
      !["https://" + req.headers.host, "http://" + req.headers.host].includes(req.headers.origin)
    )
      return fail(403);
    try {
      if (path === "/v1/lens") {
        if (req.method === "POST") {
          if (sessions.size >= 128) return fail(429);
          const s = (await body(req)) as Snapshot;
          if (
            !/^[A-Z0-9/]{1,20}$/.test(s.symbol) ||
            !/^\d{1,3}[smh]$/.test(s.interval) ||
            !Array.isArray(s.marks) ||
            !s.marks.length ||
            s.marks.length > 6
          )
            return fail(400);
          const marks = s.marks.map(({ kind, t1, t2, p1, p2, touches }) => {
            if (!kinds.includes(kind) || ![t1, t2, p1, p2, touches].every(Number.isFinite)) throw Error();
            return { kind, t1, t2, p1, p2, touches };
          });
          const owner = cap(),
            pair = cap();
          sessions.set(owner, {
            pair,
            snapshot: { symbol: s.symbol, interval: s.interval, marks },
            until: clock() + 300000,
          });
          return send(res, 201, { owner, pair });
        }
        const owner = /^Bearer ([\w-]+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
        const e = sessions.get(owner);
        if (!e) return fail(404);
        if (req.method === "DELETE") {
          sessions.delete(owner);
          return send(res, 200, { closed: true });
        }
        if (req.method === "GET") return send(res, 200, { choice: e.choice ?? null });
        return fail(405);
      }
      if (req.method !== "POST") return fail(405);
      const msg = await body(req);
      const id = msg.id ?? null;
      const reply = (result: unknown) => send(res, 200, { jsonrpc: "2.0", id, result });
      const error = (code: number, message: string) =>
        send(res, 200, { jsonrpc: "2.0", id, error: { code, message } });
      if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return error(-32600, "Invalid request");
      if (msg.method.startsWith("notifications/")) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === "initialize") {
        const version = msg.params?.protocolVersion;
        return reply({
          protocolVersion: ["2025-03-26", "2025-06-18", "2025-11-25"].includes(version) ? version : "2025-06-18",
          serverInfo: { name: "tape-b-bars", version: "1.0.0" },
          capabilities: { tools: {} },
        });
      }
      if (msg.method === "ping") return reply({});
      if (msg.method === "tools/list") return reply({ tools });
      if (msg.method !== "tools/call") return error(-32601, "Unknown method");
      const { name, arguments: args } = msg.params ?? {};
      const entry = Array.from(sessions.values()).find((s) => s.pair === args?.pair && s.until > clock());
      if (!entry || entry.choice) return error(-32602, "Pairing expired, used or unavailable");
      const result = (data: unknown) => reply({ content: [{ type: "text", text: JSON.stringify(data) }] });
      if (name === "read_chart") return result(entry.snapshot);
      if (
        name !== "mark_chart" ||
        !Array.isArray(args.kinds) ||
        !args.kinds.length ||
        args.kinds.length > 6 ||
        !args.kinds.every((k: unknown) => entry.snapshot.marks.some((m) => m.kind === k)) ||
        typeof args.reason !== "string" ||
        !args.reason.trim() ||
        args.reason.length > 240
      )
        return error(-32602, "Choose observed marks and supply a short reason");
      entry.choice = { kinds: [...new Set<string>(args.kinds)], reason: args.reason };
      return result({ queued: true });
    } catch {
      return fail(400);
    }
  };
}
