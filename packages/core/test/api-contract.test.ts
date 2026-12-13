import { describe, expectTypeOf, it } from "vitest";
import type { ChartApi, NeedDataEvent, Primitive, SeriesDescriptor, Unsubscribe } from "../src/index.js";

describe("ChartApi contracts (ADR 0013)", () => {
  it("exposes SeriesDescriptor on NeedDataEvent and returns Unsubscribe from markPending", () => {
    expectTypeOf<NeedDataEvent["series"]>().toEqualTypeOf<SeriesDescriptor>();
    expectTypeOf<ReturnType<ChartApi["markPending"]>>().toEqualTypeOf<Unsubscribe>();
    type CandlesPrimitive = Extract<Primitive, { op: "candles" }>;
    expectTypeOf<CandlesPrimitive["hollowUp"]>().toEqualTypeOf<boolean | undefined>();
  });
});
