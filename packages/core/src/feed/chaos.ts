/**
 * Deterministic chaos socket wrapper (WS6).
 *
 * Wraps any FeedSocketFactory to inject packet drops, duplication, random
 * reordering, bursts, network partitions, and relay epoch restarts using the
 * injected Scheduler and random source. Strictly platform-free.
 */
import type { Cancel, Scheduler } from "../host.js";
import type { FeedSocketFactory, FeedSocketHandle } from "./driver.js";
import { type HelloMsg, parseServerMessage, PROTOCOL_VERSION } from "./protocol.js";

export interface ChaosConfig {
  readonly enabled: boolean;
  readonly duplicateProb: number;
  readonly reorderWindowMs: number;
  readonly dropProb: number;
  readonly burstDelayMs?: number;
}

export interface ChaosMetrics {
  readonly passed: number;
  readonly duplicated: number;
  readonly reordered: number;
  readonly dropped: number;
  readonly partitions: number;
  readonly epochRestarts: number;
}

export interface ChaosController {
  setConfig(patch: Partial<ChaosConfig>): void;
  getConfig(): ChaosConfig;
  triggerPartition(durationMs: number): void;
  injectEpochRestart(): void;
  getMetrics(): ChaosMetrics;
  closeAll(): void;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function normalizeDelay(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, value);
}

interface SocketEntry {
  closed: boolean;
  innerHandle: FeedSocketHandle | null;
  readonly handlers: Parameters<FeedSocketFactory>[1];
  readonly timers: Set<Cancel>;
  readonly burstBuffer: string[];
  burstTimer: Cancel | null;
}

export function createChaosSocketFactory(
  inner: FeedSocketFactory,
  scheduler: Scheduler,
  random: () => number,
  initial?: Partial<ChaosConfig>,
): { openSocket: FeedSocketFactory; controller: ChaosController } {
  let config: ChaosConfig = {
    enabled: initial?.enabled ?? false,
    duplicateProb: clamp01(initial?.duplicateProb ?? 0),
    reorderWindowMs: normalizeDelay(initial?.reorderWindowMs ?? 0),
    dropProb: clamp01(initial?.dropProb ?? 0),
    ...(initial?.burstDelayMs !== undefined ? { burstDelayMs: normalizeDelay(initial.burstDelayMs) } : {}),
  };

  let passed = 0;
  let duplicated = 0;
  let reordered = 0;
  let dropped = 0;
  let partitions = 0;
  let epochRestarts = 0;

  let partitionActive = false;
  let partitionTimer: Cancel | null = null;
  let epochCounter = 0;
  let lastHelloMeta = {
    epoch: "",
    serverTime: 0,
    heartbeatMs: 10_000,
    simulated: false,
  };

  const sockets = new Set<SocketEntry>();

  function cancelEntryTimers(entry: SocketEntry): void {
    for (const cancel of entry.timers) {
      cancel();
    }
    entry.timers.clear();
    entry.burstTimer = null;
    entry.burstBuffer.length = 0;
  }

  function closeEntry(entry: SocketEntry): void {
    if (entry.closed) return;
    entry.closed = true;
    cancelEntryTimers(entry);
    sockets.delete(entry);
    if (entry.innerHandle !== null) {
      const h = entry.innerHandle;
      entry.innerHandle = null;
      try {
        h.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  function scheduleDeliver(entry: SocketEntry, frame: string): void {
    if (entry.closed) return;
    if (config.reorderWindowMs > 0) {
      const unit = clamp01(random());
      const delayMs = Math.round(config.reorderWindowMs * unit);
      if (delayMs > 0) {
        reordered++;
        let cancel: Cancel = () => {};
        cancel = scheduler.setTimer(delayMs, () => {
          entry.timers.delete(cancel);
          if (!entry.closed) {
            entry.handlers.onMessage(frame);
          }
        });
        entry.timers.add(cancel);
        return;
      }
    }
    entry.handlers.onMessage(frame);
  }

  function deliverWithBurst(entry: SocketEntry, frames: readonly string[]): void {
    const burstMs = config.burstDelayMs;
    if (burstMs !== undefined && burstMs > 0) {
      for (const f of frames) {
        entry.burstBuffer.push(f);
      }
      if (entry.burstTimer === null) {
        let cancel: Cancel = () => {};
        cancel = scheduler.setTimer(burstMs, () => {
          entry.timers.delete(cancel);
          entry.burstTimer = null;
          const batch = entry.burstBuffer.splice(0);
          if (entry.closed) return;
          for (const f of batch) {
            if (entry.closed) break;
            scheduleDeliver(entry, f);
          }
        });
        entry.burstTimer = cancel;
        entry.timers.add(cancel);
      }
      return;
    }

    for (const f of frames) {
      if (entry.closed) break;
      scheduleDeliver(entry, f);
    }
  }

  const openSocket: FeedSocketFactory = (url, handlers) => {
    const entry: SocketEntry = {
      closed: false,
      innerHandle: null,
      handlers,
      timers: new Set<Cancel>(),
      burstBuffer: [],
      burstTimer: null,
    };
    sockets.add(entry);

    if (partitionActive) {
      let cancel: Cancel = () => {};
      cancel = scheduler.setTimer(0, () => {
        entry.timers.delete(cancel);
        if (entry.closed) return;
        entry.closed = true;
        cancelEntryTimers(entry);
        sockets.delete(entry);
        handlers.onClose(4000);
      });
      entry.timers.add(cancel);
      return {
        send: () => {},
        close: () => {
          closeEntry(entry);
        },
      };
    }

    const innerHandle = inner(url, {
      onOpen: () => {
        if (entry.closed) return;
        handlers.onOpen();
      },
      onMessage: (frame: string) => {
        if (entry.closed) return;

        const parsed = parseServerMessage(frame);
        if (parsed.ok) {
          if (parsed.msg.type === "hello") {
            lastHelloMeta = {
              epoch: parsed.msg.epoch,
              serverTime: parsed.msg.serverTime,
              heartbeatMs: parsed.msg.heartbeatMs,
              simulated: parsed.msg.simulated,
            };
            passed++;
            handlers.onMessage(frame);
            return;
          }
          if (parsed.msg.type === "hb") {
            lastHelloMeta.serverTime = parsed.msg.serverTime;
          }
        }

        if (!config.enabled) {
          passed++;
          handlers.onMessage(frame);
          return;
        }

        if (config.dropProb > 0 && clamp01(random()) < config.dropProb) {
          dropped++;
          return;
        }

        passed++;
        const toSend: string[] = [frame];
        if (config.duplicateProb > 0 && clamp01(random()) < config.duplicateProb) {
          duplicated++;
          toSend.push(frame);
        }
        deliverWithBurst(entry, toSend);
      },
      onClose: (code: number) => {
        if (entry.closed) return;
        entry.closed = true;
        cancelEntryTimers(entry);
        entry.innerHandle = null;
        sockets.delete(entry);
        handlers.onClose(code);
      },
      onError: (message: string) => {
        if (entry.closed) return;
        handlers.onError(message);
      },
    });

    if (entry.closed) {
      try {
        innerHandle.close();
      } catch {
        // Ignore close errors.
      }
    } else {
      entry.innerHandle = innerHandle;
    }

    return {
      send: (data: string) => {
        if (entry.closed || entry.innerHandle === null) return;
        entry.innerHandle.send(data);
      },
      close: () => {
        closeEntry(entry);
      },
    };
  };

  const controller: ChaosController = {
    setConfig(patch: Partial<ChaosConfig>): void {
      const nextBurst =
        patch.burstDelayMs !== undefined ? normalizeDelay(patch.burstDelayMs) : config.burstDelayMs;
      config = {
        enabled: patch.enabled ?? config.enabled,
        duplicateProb: patch.duplicateProb !== undefined ? clamp01(patch.duplicateProb) : config.duplicateProb,
        reorderWindowMs:
          patch.reorderWindowMs !== undefined ? normalizeDelay(patch.reorderWindowMs) : config.reorderWindowMs,
        dropProb: patch.dropProb !== undefined ? clamp01(patch.dropProb) : config.dropProb,
        ...(nextBurst !== undefined ? { burstDelayMs: nextBurst } : {}),
      };
    },

    getConfig(): ChaosConfig {
      return { ...config };
    },

    triggerPartition(durationMs: number): void {
      partitions++;
      partitionActive = true;
      if (partitionTimer !== null) {
        partitionTimer();
        partitionTimer = null;
      }
      const ms = normalizeDelay(durationMs);
      partitionTimer = scheduler.setTimer(ms, () => {
        partitionTimer = null;
        partitionActive = false;
      });

      for (const entry of [...sockets]) {
        if (entry.closed) continue;
        entry.closed = true;
        cancelEntryTimers(entry);
        sockets.delete(entry);
        if (entry.innerHandle !== null) {
          const h = entry.innerHandle;
          entry.innerHandle = null;
          try {
            h.close();
          } catch {
            // Ignore close errors.
          }
        }
        entry.handlers.onClose(4000);
      }
    },

    injectEpochRestart(): void {
      epochRestarts++;
      epochCounter++;
      let nextEpoch = `chaos-epoch-${epochCounter}`;
      while (nextEpoch === lastHelloMeta.epoch) {
        epochCounter++;
        nextEpoch = `chaos-epoch-${epochCounter}`;
      }
      lastHelloMeta.epoch = nextEpoch;

      const hello: HelloMsg = {
        type: "hello",
        v: PROTOCOL_VERSION,
        epoch: nextEpoch,
        serverTime: lastHelloMeta.serverTime,
        heartbeatMs: lastHelloMeta.heartbeatMs,
        simulated: lastHelloMeta.simulated,
      };
      const frame = JSON.stringify(hello);
      for (const entry of [...sockets]) {
        if (!entry.closed) {
          entry.handlers.onMessage(frame);
        }
      }
    },

    getMetrics(): ChaosMetrics {
      return {
        passed,
        duplicated,
        reordered,
        dropped,
        partitions,
        epochRestarts,
      };
    },

    closeAll(): void {
      if (partitionTimer !== null) {
        partitionTimer();
        partitionTimer = null;
      }
      partitionActive = false;
      for (const entry of [...sockets]) {
        closeEntry(entry);
      }
    },
  };

  return { openSocket, controller };
}
