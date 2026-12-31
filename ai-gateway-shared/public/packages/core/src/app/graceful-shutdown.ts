export interface ShutdownLog {
  info(message: string): void;
  error(message: string, error?: unknown): void;
}

export interface ShutdownRunnerDeps {
  exit: (code: number) => void;
  log: ShutdownLog;
}

// Runs the registered cleanups in reverse order of their registration, then
// exits.
export class ShutdownRunner {
  private cleanupFns: { name: string; fn: () => Promise<void> }[] = [];
  private running: Promise<void> | null = null;

  constructor(private readonly deps: ShutdownRunnerDeps) {}

  registerCleanup(name: string, fn: () => void | Promise<void>): void {
    const wrapped = (): Promise<void> => Promise.resolve().then(() => fn());
    this.cleanupFns.unshift({ name, fn: wrapped });
  }

  // A second call (SIGINT and SIGTERM both arriving, or a signal during a
  // shutdown already started by the code) joins the run in progress instead
  // of running every cleanup twice.
  shutdown(): Promise<void> {
    this.running ??= this.runCleanups();
    return this.running;
  }

  // A failed cleanup is logged and the rest still run, so one failure cannot
  // skip a later flush or close. The exit code is 1 if any cleanup failed.
  private async runCleanups(): Promise<void> {
    const { log, exit } = this.deps;
    const failed: string[] = [];
    for (const { name, fn } of this.cleanupFns) {
      try {
        log.info(`Running cleanup for ${name}...`);
        await fn();
        log.info(`Cleanup for ${name} completed.`);
      } catch (error) {
        failed.push(name);
        log.error(
          `Error during cleanup for ${name}, continuing with the rest`,
          error,
        );
      }
    }
    if (failed.length > 0) {
      log.error(
        `Cleanups failed: ${failed.join(", ")}. Shutting down with exit code 1`,
      );
    } else {
      log.info(
        "All cleanup functions executed successfully, shutting down with exit code 0",
      );
    }
    exit(failed.length > 0 ? 1 : 0);
  }
}

/* eslint-disable no-console -- cleanups tear down the logger's own transports, so console is the only output that survives to the exit */
const consoleShutdownLog: ShutdownLog = {
  info: (message) => console.log(message),
  error: (message, error) =>
    error === undefined
      ? console.error(message)
      : console.error(message, error),
};
/* eslint-enable no-console */

// The process-wide runner, exiting the process and logging to the console.
export class GracefulShutdown {
  private static readonly runner = new ShutdownRunner({
    exit: (code): never => process.exit(code),
    log: consoleShutdownLog,
  });

  static registerCleanup(name: string, fn: () => void): void;
  static registerCleanup(name: string, fn: () => Promise<void>): void;
  static registerCleanup(
    name: string,
    fn: (() => void) | (() => Promise<void>),
  ): void {
    this.runner.registerCleanup(name, fn);
  }

  static shutdown(): Promise<void> {
    return this.runner.shutdown();
  }
}
