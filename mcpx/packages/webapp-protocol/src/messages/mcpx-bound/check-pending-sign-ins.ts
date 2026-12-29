import { z } from "zod/v4";

// Asks MCPX to check its pending device sign-ins with the vendor. Carries no data.
export const checkPendingSignInsPayloadSchema = z.object({});
