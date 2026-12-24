import { Logger } from "winston";

// Counts MCP requests being served so shutdown can wait for them.
export class InFlightRequests {
  private running = 0;
  // Set while drain waits; called when the count reaches 0.
  private onDrained: (() => void) | null = null;

  constructor(private readonly deps: { logger: Logger }) {}

  get count(): number {
    return this.running;
  }

  enter(): () => void {
    this.running += 1;
    const visit = { left: false };
    return () => {
      if (visit.left) return;
      visit.left = true;
      this.running -= 1;
      if (this.running === 0) this.onDrained?.();
    };
  }

  async drain(params: { timeoutMs: number }): Promise<{ remaining: number }> {
    if (this.running === 0) return { remaining: 0 };
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.onDrained = null;
        resolve();
      };
      const timer = setTimeout(done, params.timeoutMs);
      this.onDrained = done;
    });
    if (this.running > 0) {
      this.deps.logger.info("Drain timed out with requests still in flight", {
        remaining: this.running,
      });
    }
    return { remaining: this.running };
  }
}
