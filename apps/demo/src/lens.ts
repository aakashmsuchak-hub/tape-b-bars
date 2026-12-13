import type { ChartOptions } from "@tape-b-bars/canvas";
type Marks = Parameters<NonNullable<ChartOptions["onAnalysis"]>>[0];
type Kind = Marks[number]["kind"];
const el = (id: string) => document.getElementById(id)!;
export function createLens(
  set: (o: ChartOptions) => void,
  market: () => { symbol: string; interval: string },
  price: (n: number) => string,
) {
  const standard: Kind[] = ["support", "resistance", "trend"];
  let enabled = true,
    selected = standard,
    marks: Marks = [],
    frozen: Marks | null = null;
  let width = 0;
  let owner = "",
    generation = 0,
    timer = 0,
    prior = "",
    signature = "";
  const status = el("paired"),
    panel = el("lens");
  function refresh() {
    const list = frozen ?? marks;
    const shown = list.filter((m) => selected.includes(m.kind));
    const sig = JSON.stringify([list, selected, enabled, !!frozen]);
    if (sig === signature) return;
    signature = sig;
    el("level-list").replaceChildren();
    for (const m of list) {
      const b = document.createElement("button");
      b.setAttribute("aria-pressed", String(enabled && selected.includes(m.kind)));
      const title = document.createElement("b"),
        reason = document.createElement("span");
      title.textContent = m.label + "  " + (m.kind === "trend" ? price(m.p1) + " → " : "") + price(m.p2);
      reason.textContent = m.explanation;
      b.append(title, reason);
      b.onclick = () => {
        selected =
          enabled && selected.includes(m.kind)
            ? selected.filter((k) => k !== m.kind)
            : [...selected.filter((k) => k !== m.kind), m.kind];
        enabled = true;
        apply();
      };
      el("level-list").append(b);
    }
    el("analysis-text").textContent = !enabled
      ? ""
      : !list.length
        ? "Waiting for confirmed turns"
        : !shown.length
          ? "Select a level in Agent Lens"
          : shown
              .map((m) => (m.kind === "trend" ? m.label : (m.label ?? "").split(" · ")[0] + " " + price(m.p1)))
              .join("   ·   ");
    el("lens-toggle").textContent = enabled ? "Hide marks" : "Show marks";
    el("lens-auto").hidden = !frozen;
    el("levels").setAttribute("aria-pressed", String(enabled));
    el("lens-empty").hidden = !!list.length;
    (el("pair") as HTMLButtonElement).disabled = !list.length || !!frozen;
  }
  function apply() {
    set({ levels: enabled, levelKinds: selected });
    refresh();
  }
  function release(token: string) {
    if (token)
      void fetch("/v1/lens", {
        method: "DELETE",
        headers: { Authorization: "Bearer " + token },
        keepalive: true,
      }).catch(() => {});
  }
  function reset() {
    generation++;
    clearTimeout(timer);
    release(owner);
    owner = "";
    frozen = null;
    status.textContent = "";
    el("unpair").hidden = true;
    (el("pair-code") as HTMLTextAreaElement).value = "";
    el("pair-code").hidden = true;
    refresh();
  }
  function auto() {
    reset();
    el("levels").textContent = "Agent Lens";
    selected = standard;
    enabled = true;
    apply();
  }
  el("levels").onclick = () => {
    panel.showPopover();
    refresh();
  };
  el("lens-toggle").onclick = () => {
    enabled = !enabled;
    apply();
  };
  el("lens-auto").onclick = auto;
  el("unpair").onclick = auto;
  el("pair").onclick = async () => {
    if (!marks.length || frozen) return;
    const snapshot = marks;
    const revision = ++generation;
    frozen = snapshot;
    enabled = true;
    apply();
    status.textContent = "Creating a private pairing…";
    el("unpair").hidden = false;
    const expired = () => {
      if (revision === generation) {
        auto();
        status.textContent = "Pairing closed. Try again to share a new view.";
      }
    };
    try {
      const response = await fetch("/v1/lens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...market(),
          marks: snapshot.map(({ kind, t1, t2, p1, p2, evidence }) => ({
            kind,
            t1,
            t2,
            p1,
            p2,
            touches: evidence.length,
          })),
        }),
      });
      if (!response.ok) throw Error();
      const data = await response.json();
      if (revision !== generation) {
        release(data.owner);
        return;
      }
      owner = data.owner;
      const field = el("pair-code") as HTMLTextAreaElement;
      field.value =
        "Use " +
        location.origin +
        "/mcp with pairing code " +
        data.pair +
        ". Call read_chart, then mark_chart to draw the strongest observed levels and trend with a short reason.";
      field.hidden = false;
      field.select();
      status.textContent =
        "Copy this private instruction to a trusted MCP client. It expires in five minutes. The marks are frozen until the agent replies.";
      const poll = async () => {
        try {
          const result = await fetch("/v1/lens", { headers: { Authorization: "Bearer " + owner } });
          if (!result.ok) throw Error();
          const { choice } = await result.json();
          if (revision !== generation) return;
          if (!choice) {
            timer = window.setTimeout(poll, 2000);
            return;
          }
          reset();
          frozen = snapshot;
          selected = choice.kinds;
          enabled = true;
          status.textContent = "Agent’s explanation — " + choice.reason;
          apply();
          el("levels").textContent = "Agent review";
        } catch {
          expired();
        }
      };
      await poll();
    } catch {
      expired();
    }
  };
  function clear() {
    if (frozen) {
      auto();
    }
    marks = [];
    refresh();
    el("levels").textContent = "Agent Lens";
  }
  refresh();
  return {
    clear,
    reset,
    viewport(from: number, to: number, following: boolean) {
      const key = from + "-" + to;
      if (prior && key !== prior && frozen && (!following || width !== to - from)) clear();
      width = to - from;
      prior = key;
    },
    analysis(next: Marks) {
      marks = next;
      refresh();
    },
    // Preserve the snapshot when a later quote updates the same candle.
    fixed() {
      return frozen?.filter((m) => enabled && selected.includes(m.kind));
    },
  };
}
