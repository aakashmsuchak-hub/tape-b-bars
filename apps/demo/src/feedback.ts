// One small pulse per movement step. Audio is created only by an explicit click.
export function movementFeedback(target: HTMLElement, sound: HTMLElement, haptic: HTMLElement) {
  let ctx: AudioContext | undefined,
    audible = false,
    vibration = false,
    last = -Infinity;
  const controller = new AbortController();
  const opts = { signal: controller.signal, passive: true, capture: true };
  function pulse(hz: number) {
    const now = performance.now();
    if (now - last < 85) return;
    last = now;
    if (vibration) navigator.vibrate?.(7);
    if (!audible || !ctx || ctx.state !== "running") return;
    const t = ctx.currentTime,
      osc = ctx.createOscillator(),
      gain = ctx.createGain();
    osc.frequency.value = hz;
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(0.034, t + 0.003);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.042);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.05);
    osc.onended = () => {
      osc.disconnect();
      gain.disconnect();
    };
  }
  if (!navigator.vibrate) haptic.hidden = true;
  if (!window.AudioContext) sound.hidden = true;
  sound.addEventListener(
    "click",
    async () => {
      ctx ??= new AudioContext();
      audible = !audible;
      sound.setAttribute("aria-pressed", String(audible));
      if (audible) {
        await ctx.resume();
        pulse(480);
      } else await ctx.suspend();
    },
    opts,
  );
  haptic.addEventListener(
    "click",
    () => {
      vibration = !vibration;
      haptic.setAttribute("aria-pressed", String(vibration));
      if (vibration) pulse(410);
    },
    opts,
  );
  target.addEventListener("wheel", (e) => pulse(e.deltaY > 0 ? 350 : 520), opts);
  let x = 0,
    y = 0;
  target.addEventListener(
    "pointerdown",
    (e) => {
      x = e.clientX;
      y = e.clientY;
    },
    opts,
  );
  target.addEventListener(
    "pointermove",
    (e) => {
      if (!e.buttons || Math.hypot(e.clientX - x, e.clientY - y) < 17) return;
      x = e.clientX;
      y = e.clientY;
      pulse(310);
    },
    opts,
  );
  target.addEventListener(
    "touchmove",
    (e) => {
      if (e.touches.length === 2) pulse(440);
    },
    opts,
  );
  return () => {
    controller.abort();
    void ctx?.close();
  };
}
