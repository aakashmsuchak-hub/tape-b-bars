/**
 * @tape-b-bars/canvas: the browser host for Tape B Bars.
 */
export { createChart } from "./createChart.js";
export { connectFeed, connectChaosFeed } from "./connectFeed.js";
import { getTestingPendingHandles } from "./host.js";

export const __testing = {
  pendingHandles: getTestingPendingHandles,
} as const;

export type {
  Bar,
  BarAuthority,
  BarCell,
  BarFlags,
  BarUpdate,
  ChartApi,
  ChartDigest,
  ChartEvents,
  ChartOptions,
  ChaosConfig,
  ChaosController,
  ChaosMetrics,
  ConnectFeedOptions,
  CrosshairEvent,
  FeedConnection,
  FeedState,
  GapKind,
  GapRange,
  HistoryPage,
  IngestStats,
  MeasureStatus,
  MoveMeasurement,
  NeedDataEvent,
  PriceFormat,
  PriceScaleMode,
  QuoteFreshness,
  RevisionDetail,
  SeriesDescriptor,
  SeriesKey,
  StatusEvent,
  ThemeName,
  Tick,
  Unsubscribe,
  ViewportEvent,
  VolatilityEstimate,
} from "@tape-b-bars/core";

export {
  alignTime,
  BarFlag,
  bucketEnd,
  bucketsBetween,
  DARK_THEME,
  FONT_STACKS,
  formatTimeframe,
  LIGHT_THEME,
  parseTimeframe,
  THEMES,
} from "@tape-b-bars/core";
