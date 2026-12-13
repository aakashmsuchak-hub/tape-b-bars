/**
 * Browser Host adapters for @tape-b-bars/core (WS5, ADR 0006).
 *
 * Implements Clock, counting Scheduler (tracked globally for leak verification),
 * cached TextMeasurer (with IBM Plex Mono preload + loadingdone re-measure), and
 * Intl-backed TimeZoneResolver.
 */
import type { Cancel, Clock, FontSpec, Scheduler, TextMeasurer, TimeZoneResolver } from "@tape-b-bars/core";

let globalActiveHandles = 0;

export function getTestingPendingHandles(): number {
  return globalActiveHandles;
}

export interface BrowserScheduler extends Scheduler {
  cancelAll(): void;
}

export function createBrowserScheduler(): BrowserScheduler {
  const frames = new Map<number, { readonly kind: "raf" | "timer"; readonly handle: number | ReturnType<typeof setTimeout> }>();
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  let nextId = 1;
  let localPending = 0;

  function dec(): void {
    if (localPending > 0) localPending--;
    if (globalActiveHandles > 0) globalActiveHandles--;
  }

  return {
    get pending(): number {
      return localPending;
    },

    requestFrame(cb: (frameTimeMs: number) => void): Cancel {
      const id = nextId++;
      localPending++;
      globalActiveHandles++;
      let active = true;

      const hasRaf = typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function";
      if (hasRaf) {
        const rafId = requestAnimationFrame((ts) => {
          if (!active) return;
          active = false;
          frames.delete(id);
          dec();
          cb(ts);
        });
        frames.set(id, { kind: "raf", handle: rafId });
      } else {
        const timerId = setTimeout(() => {
          if (!active) return;
          active = false;
          frames.delete(id);
          dec();
          cb(Date.now());
        }, 16);
        frames.set(id, { kind: "timer", handle: timerId });
      }

      return () => {
        if (!active) return;
        active = false;
        const entry = frames.get(id);
        frames.delete(id);
        if (entry !== undefined) {
          if (entry.kind === "raf" && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(entry.handle as number);
          } else {
            clearTimeout(entry.handle);
          }
          dec();
        }
      };
    },

    setTimer(ms: number, cb: () => void): Cancel {
      const id = nextId++;
      localPending++;
      globalActiveHandles++;
      let active = true;

      const timerId = setTimeout(() => {
        if (!active) return;
        active = false;
        timers.delete(id);
        dec();
        cb();
      }, Math.max(0, ms));
      timers.set(id, timerId);

      return () => {
        if (!active) return;
        active = false;
        const handle = timers.get(id);
        timers.delete(id);
        if (handle !== undefined) {
          clearTimeout(handle);
          dec();
        }
      };
    },

    cancelAll(): void {
      for (const [id, entry] of frames) {
        frames.delete(id);
        if (entry.kind === "raf" && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(entry.handle as number);
        } else {
          clearTimeout(entry.handle);
        }
        dec();
      }
      for (const [id, handle] of timers) {
        timers.delete(id);
        clearTimeout(handle);
        dec();
      }
    },
  };
}

export function createBrowserClock(): Clock {
  return {
    now: () => Date.now(),
  };
}

const MAX_TEXT_CACHE = 2048;
const PLEX_LOAD_DESCRIPTOR = '500 11px "IBM Plex Mono"';
// IBM Plex Mono has exact UPEM=1000, advance=600 across glyphs, so 0.6em produces 0px jump while loading.
const PLEX_CHAR_WIDTH_RATIO = 0.6;

export function createBrowserTextMeasurer(signal: AbortSignal, onFontsReady: () => void): TextMeasurer {
  const cache = new Map<string, number>();
  let ctx: CanvasRenderingContext2D | null = null;
  let plexChecked = false;
  let plexReady = false;

  if (typeof document !== "undefined") {
    const scratch = document.createElement("canvas");
    ctx = scratch.getContext("2d");

    const fontSet = document.fonts;
    if (fontSet) {
      try {
        plexReady = fontSet.check(PLEX_LOAD_DESCRIPTOR);
      } catch {
        plexReady = false;
      }

      if (!plexReady && typeof fontSet.load === "function") {
        void fontSet
          .load(PLEX_LOAD_DESCRIPTOR)
          .then(() => {
            if (signal.aborted) return;
            plexReady = true;
            cache.clear();
            onFontsReady();
          })
          .catch(() => {
            // Keep monospace fallback metrics cleanly.
          });
      }

      if (typeof fontSet.addEventListener === "function") {
        fontSet.addEventListener(
          "loadingdone",
          () => {
            if (signal.aborted) return;
            try {
              plexReady = fontSet.check(PLEX_LOAD_DESCRIPTOR);
            } catch {
              plexReady = true;
            }
            cache.clear();
            onFontsReady();
          },
          { signal },
        );
      }
    }
  }

  return {
    measure(text: string, font: FontSpec): number {
      const key = `${font.weight}:${font.size}:${font.family}|${text}`;
      const hit = cache.get(key);
      if (hit !== undefined) return hit;

      let width: number;
      if (!plexChecked && typeof document !== "undefined" && document.fonts) {
        plexChecked = true;
        try {
          plexReady = document.fonts.check(PLEX_LOAD_DESCRIPTOR);
        } catch {
          plexReady = false;
        }
      }

      const isPlexMono = font.family.startsWith('"IBM Plex Mono"');
      if (isPlexMono && !plexReady) {
        width = text.length * font.size * PLEX_CHAR_WIDTH_RATIO;
      } else if (ctx !== null) {
        ctx.font = `${font.weight} ${font.size}px ${font.family}`;
        width = ctx.measureText(text).width;
      } else {
        width = text.length * font.size * PLEX_CHAR_WIDTH_RATIO;
      }

      if (cache.size >= MAX_TEXT_CACHE) {
        cache.clear();
      }
      cache.set(key, width);
      return width;
    },
  };
}

export function createBrowserTimeZoneResolver(): TimeZoneResolver {
  const formatters = new Map<string, Intl.DateTimeFormat>();

  return {
    offsetSeconds(tz: string, tSec: number): number {
      if (!tz || tz === "UTC" || tz === "Etc/UTC") return 0;
      let fmt = formatters.get(tz);
      if (!fmt) {
        try {
          fmt = new Intl.DateTimeFormat("en-US", {
            timeZone: tz,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hourCycle: "h23",
          });
          formatters.set(tz, fmt);
        } catch {
          return 0;
        }
      }

      const wholeSec = Math.floor(tSec);
      const parts = fmt.formatToParts(new Date(wholeSec * 1000));
      let y = 1970;
      let m = 1;
      let d = 1;
      let hh = 0;
      let mm = 0;
      let ss = 0;
      for (const p of parts) {
        switch (p.type) {
          case "year":
            y = Number(p.value);
            break;
          case "month":
            m = Number(p.value);
            break;
          case "day":
            d = Number(p.value);
            break;
          case "hour":
            hh = Number(p.value);
            break;
          case "minute":
            mm = Number(p.value);
            break;
          case "second":
            ss = Number(p.value);
            break;
          default:
            break;
        }
      }
      const asUtcSec = Math.floor(Date.UTC(y, m - 1, d, hh, mm, ss) / 1000);
      return asUtcSec - wholeSec;
    },
  };
}
