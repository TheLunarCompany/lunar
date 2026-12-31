import { loggableError } from "@aigw/core/logging";
import { PollingAbortedError } from "@aigw/core/time";
import { Logger } from "winston";
import type { TenantId } from "@aigw/core/tenancy";
import { TenantPubSubRedisClientI } from "./pub-sub-client.js";

export class CorrelationAwaiter<
  TResponse,
  C extends { correlationId: string },
> {
  private logger: Logger;

  constructor(
    private responsePubSub: TenantPubSubRedisClientI<TResponse, C>,
    logger: Logger,
  ) {
    this.logger = logger.child({ component: "CorrelationAwaiter" });
  }

  async waitForResponse(props: {
    tenantId: TenantId;
    channelParams: C;
    timeoutMs: number;
    abortSignal?: AbortSignal;
  }): Promise<TResponse> {
    const { tenantId, timeoutMs, channelParams, abortSignal } = props;
    const { correlationId } = channelParams;
    if (abortSignal?.aborted) throw new PollingAbortedError();

    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = async (complete: () => void): Promise<void> => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        abortSignal?.removeEventListener("abort", onAbort);
        try {
          await this.responsePubSub.unsubscribe(channelParams);
        } catch (error) {
          this.logger.warn("Failed to unsubscribe after correlated wait", {
            correlationId,
            error: loggableError(error),
          });
        }
        // Cleanup failures must not leave the caller waiting indefinitely.
        complete();
      };
      const onAbort = (): void => {
        void settle(() => reject(new PollingAbortedError()));
      };
      const timeoutHandle = setTimeout(() => {
        void settle(() =>
          reject(
            new Error(
              `Timeout waiting for response (${timeoutMs}ms): correlationId=${correlationId}`,
            ),
          ),
        );
      }, timeoutMs);
      abortSignal?.addEventListener("abort", onAbort, { once: true });

      this.responsePubSub
        .forTenant(tenantId)
        .subscribe(async (msg) => {
          this.logger.debug("Received correlated response", {
            correlationId,
            tenantId,
          });
          await settle(() => resolve(msg));
        }, channelParams)
        .catch((error: unknown) => {
          void settle(() => reject(error));
        });

      this.logger.debug("Waiting for correlated response", {
        correlationId,
        timeoutMs,
      });
    });
  }
}
