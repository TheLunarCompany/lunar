// The call's argument keys that the capability declares; values and undeclared keys are never kept.
export function declaredArgNames(params: {
  args: Record<string, unknown> | undefined;
  declared: readonly string[];
}): string[] {
  const { args, declared } = params;
  const allowed = new Set(declared);
  return Object.keys(args ?? {}).filter((key) => allowed.has(key));
}
