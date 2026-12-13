import { describe, expect, it } from "vitest";
import { parseTimeframe, ReferenceSeriesStore, type SeriesStore, type SeriesStoreOptions } from "../src/index.js";
import { cellToWire, loadFixtures, toBar, toUpdates } from "./helpers.js";

const FIXTURE_DIR = new URL("../../../fixtures/conformance/series/", import.meta.url).pathname;

/**
 * Every store implementation registers here. WS1 adds the columnar store:
 *   ["ColumnarSeriesStore", (o) => new ColumnarSeriesStore(o)]
 */
const IMPLEMENTATIONS: [string, (o: SeriesStoreOptions) => SeriesStore][] = [
  ["ReferenceSeriesStore", (o) => new ReferenceSeriesStore(o)],
];

describe.each(IMPLEMENTATIONS)("%s conformance", (_name, make) => {
  for (const fx of loadFixtures(FIXTURE_DIR)) {
    it(`${fx.name}: ${fx.description}`, () => {
      const opts: SeriesStoreOptions = {
        timeframe: parseTimeframe(fx.timeframe),
        ...(fx.retainBuckets !== undefined ? { retainBuckets: fx.retainBuckets } : {}),
      };
      const store = make(opts);
      for (const step of fx.steps) {
        if (step.setHistory) store.setHistory(step.setHistory.map(toBar));
        if (step.ticks) store.applyTicks(step.ticks);
        if (step.bars) store.mergeBars(toUpdates(step.bars));
      }
      expect(store.slice(0, store.length).map(cellToWire)).toEqual(fx.expect.bars);
      if (fx.expect.stats) expect(store.stats).toMatchObject(fx.expect.stats);
    });
  }
});
