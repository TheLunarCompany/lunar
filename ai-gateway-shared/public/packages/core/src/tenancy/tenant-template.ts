// Where an account id goes in a host or URL template, e.g.
// `auth-{tenant}.aigateway.example.com`.
export const TENANT_TOKEN = "{tenant}";

// A DNS label: no dots, and no dash at either end.
const DNS_LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";

// Two or more labels, the last one starting with a letter. A browser reads a
// host whose last label starts with a digit as an IPv4 address (`10.0.0.1`,
// `192.0.513`, `0xc0.0.2.1`), and no top-level domain does.
const TENANT_HOSTNAME = new RegExp(
  `^(?:${DNS_LABEL}\\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?$`,
);

// An account id as hostnames and k8s namespaces write it: `ac_me-X1` is `ac-me-x1`, since a DNS label can't hold `_`.
export function toAccountDnsLabel(accountId: string): string {
  return accountId.toLowerCase().replaceAll("_", "-");
}

// A lowercase hostname a tenant can be addressed by, without a trailing dot.
export function isTenantHostname(hostname: string): boolean {
  return TENANT_HOSTNAME.test(hostname);
}

// Lowercase only: hosts are lowercased before matching, so an uppercase
// template could never match. With a sample account id in place of its one
// `{tenant}`, the template must be a tenant hostname.
export function isHostTemplate(template: string): boolean {
  const parts = template.split(TENANT_TOKEN);
  return (
    parts.length === 2 && isTenantHostname(parts.join("a").replace(/\.$/, ""))
  );
}

// Matches the whole text a template describes, its `{tenant}` as one DNS label
// in the regex's one capture group. The rest matches literally, a second
// `{tenant}` too; a template without `{tenant}` matches only itself.
export function compileTenantTemplate(template: string): RegExp {
  const [before = "", ...rest] = template.split(TENANT_TOKEN);
  if (rest.length === 0) {
    return new RegExp(`^${escapeRegExp(before)}$`);
  }
  const after = rest.join(TENANT_TOKEN);
  return new RegExp(
    `^${escapeRegExp(before)}(${DNS_LABEL})${escapeRegExp(after)}$`,
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
