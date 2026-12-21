// A constraint across env values, beyond what each value's own schema checks.
export interface EnvConstraint<E> {
  // The constraint as a person reads it, e.g. "OIDC_PROVIDER=boomi requires OIDC_ACCOUNT_CLAIM".
  rule: string;
  holds: (env: E) => boolean;
}

// Throws naming every constraint the env breaks.
export function assertEnvConstraints<E>(
  env: E,
  constraints: readonly EnvConstraint<E>[],
): void {
  const broken = constraints
    .filter(({ holds }) => !holds(env))
    .map(({ rule }) => rule);
  if (broken.length > 0) {
    throw new Error(`Env breaks its constraints: ${broken.join("; ")}`);
  }
}
