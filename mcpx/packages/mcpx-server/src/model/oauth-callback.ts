import z from "zod/v4";

const oauthCallbackBaseSchema = z.object({
  state: z.string().min(1),
});

const oauthCallbackErrorSchema = oauthCallbackBaseSchema.extend({
  error: z.string().min(1),
  error_description: z.string().optional(),
});

const oauthCallbackSuccessSchema = oauthCallbackBaseSchema.extend({
  code: z.string().min(1),
});

// RFC 6749 §4.1.2: a response carries either `code` or `error`.
export const oauthCallbackQuerySchema = z.union([
  oauthCallbackErrorSchema,
  oauthCallbackSuccessSchema,
]);
