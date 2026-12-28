import { loggableError } from "@aigw/core/logging";
import { Logger } from "winston";

export interface ShutdownStep {
  name: string;
  run: () => void | Promise<void>;
}

// Runs every step even when one throws, then rejects naming the failed ones so the exit code shows it.
export async function runShutdownSequence(params: {
  logger: Logger;
  begin: ShutdownStep[];
  earlySend: ShutdownStep;
  drain: ShutdownStep;
  finalSend: ShutdownStep;
  teardown: ShutdownStep[];
}): Promise<void> {
  const { logger } = params;
  const failedSteps: string[] = [];
  const runStep = async (step: ShutdownStep): Promise<void> => {
    try {
      await step.run();
    } catch (error) {
      failedSteps.push(step.name);
      logger.error("Shutdown step failed", {
        step: step.name,
        error: loggableError(error),
      });
    }
  };

  for (const step of params.begin) await runStep(step);
  // Each isolated: a failed early send must not cut the drain short.
  await Promise.all([runStep(params.earlySend), runStep(params.drain)]);
  await runStep(params.finalSend);
  for (const step of params.teardown) await runStep(step);

  if (failedSteps.length > 0) {
    throw new Error(`Shutdown steps failed: ${failedSteps.join(", ")}`);
  }
}
