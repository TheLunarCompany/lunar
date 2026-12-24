import { focusManager } from "@tanstack/react-query";

export const IDLE_AFTER_MS = 3 * 60_000;

const INPUT_EVENTS = [
  "pointerdown",
  "keydown",
  "wheel",
  "touchmove",
  "focus",
] as const;

// Pauses every polling query after three minutes without input, as React Query
// already does in a hidden tab. The next input refetches and resumes.
export function pausePollingWhenIdle(): void {
  focusManager.setEventListener(watchUser);
}

function watchUser(setActive: (active: boolean) => void): () => void {
  const listeners = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let lastMouse = "";

  const update = (): void => {
    clearTimeout(idleTimer);
    const visible = document.visibilityState !== "hidden";
    if (visible) idleTimer = setTimeout(() => setActive(false), IDLE_AFTER_MS);
    setActive(visible);
  };

  // Browsers can fire mousemove under a still mouse when the page shifts.
  const onMouseMove = ({ screenX, screenY }: MouseEvent): void => {
    const mouse = `${screenX},${screenY}`;
    if (mouse === lastMouse) return;
    lastMouse = mouse;
    update();
  };

  const options = { capture: true, passive: true, signal: listeners.signal };
  for (const event of INPUT_EVENTS) {
    window.addEventListener(event, update, options);
  }
  window.addEventListener("mousemove", onMouseMove, options);
  document.addEventListener("visibilitychange", update, options);
  update();

  return () => {
    clearTimeout(idleTimer);
    listeners.abort();
  };
}
