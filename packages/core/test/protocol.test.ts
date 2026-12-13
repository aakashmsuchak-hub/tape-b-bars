import { describe, expect, it } from "vitest";
import { parseServerMessage } from "../src/index.js";

describe("wire protocol parsing", () => {
  it("parses a tick", () => {
    const r = parseServerMessage('{"type":"tick","sym":"BTC/USD","ts":1797148801000,"p":48412.7,"seq":42}');
    expect(r).toEqual({ ok: true, msg: { type: "tick", sym: "BTC/USD", ts: 1797148801000, p: 48412.7, seq: 42 } });
  });

  it("maps null volume to NaN and requires asOf on snapshots", () => {
    const bar = { type: "bar", sym: "BTC/USD", tf: "1m", t: 1797148800, o: 1, h: 2, l: 1, c: 2, v: null, authority: "final" };
    const r = parseServerMessage(bar);
    expect(r.ok && r.msg.type === "bar" && Number.isNaN(r.msg.v)).toBe(true);
    expect(parseServerMessage({ ...bar, authority: "snapshot" })).toEqual({ ok: false, error: "snapshot bar needs asOf" });
  });

  it("rejects malformed frames without throwing", () => {
    for (const bad of [
      "not json",
      "[]",
      "null",
      '{"type":"tick","sym":"X","ts":"1","p":1,"seq":1}',
      '{"type":"tick","sym":"X","ts":1,"p":1,"seq":1.5}',
      '{"type":"hello","v":2,"epoch":"e","serverTime":1,"heartbeatMs":1,"simulated":false}',
      '{"type":"hello","v":1,"epoch":"e","serverTime":1,"heartbeatMs":1}',
      '{"type":"status","state":"party"}',
      '{"type":"nope"}',
      "x".repeat(70_000),
    ]) {
      expect(parseServerMessage(bad).ok).toBe(false);
    }
  });
});
