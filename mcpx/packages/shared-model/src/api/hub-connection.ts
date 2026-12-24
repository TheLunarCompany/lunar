import { z } from "zod/v4";

// Body of the 503 sent while the server requires a Hub connection it lacks
export const hubNotConnectedResponseSchema = z.object({
  error: z.string(),
  message: z.string(),
  hubStatus: z.string(),
  connectionError: z.unknown().optional(),
});

export type HubNotConnectedResponse = z.infer<
  typeof hubNotConnectedResponseSchema
>;
