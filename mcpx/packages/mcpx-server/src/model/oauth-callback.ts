import z from "zod/v4";

const oauthCallbackBaseSchema = z.object({
  state: z.string().min(1),
  iss: z.string().min(1).optional(),
});

const oauthCallbackErrorSchema = oauthCallbackBaseSchema.extend({
  kind: z.literal("error").default("error"),
  error: z.string().min(1),
  error_description: z.string().optional(),
});

const oauthCallbackSuccessSchema = oauthCallbackBaseSchema.extend({
  kind: z.literal("success").default("success"),
  code: z.string().min(1),
});

// RFC 6749 §4.1.2: a response carries either `code` or `error`.
export const oauthCallbackQuerySchema = z.union([
  oauthCallbackErrorSchema,
  oauthCallbackSuccessSchema,
]);

// The part of a successful callback that `finishAuth` reads.
export type AuthorizationResponse = Pick<
  z.infer<typeof oauthCallbackSuccessSchema>,
  "code" | "iss"
>;

export type OAuthCompletion =
  | { kind: "authorization-code"; authorizationParams: AuthorizationResponse }
  | { kind: "device-flow" };
