export class AlreadyExistsError extends Error {
  constructor(message = "Resource already exists") {
    super(message);
    this.name = "AlreadyExistsError";
  }
}
export class NotFoundError extends Error {
  constructor(message = "Resource not found") {
    super(message);
    this.name = "NotFoundError";
  }
}
export class NotAllowedError extends Error {
  constructor(message = "Operation not allowed") {
    super(message);
    this.name = "NotAllowedError";
  }
}
// The server stays in the setup but may not connect: its catalog item left the
// owner's catalog, or strict mode no longer approves its name.
export class ServerBlockedByAdminError extends Error {
  constructor(serverName: string) {
    super(`Server "${serverName}" is not available in the catalog`);
    this.name = "ServerBlockedByAdminError";
  }
}
// Shared by the config-validation gate and the spawn-time backstop so the UI
// and logs report the same reason.
export const STDIO_SERVERS_DISABLED_MESSAGE =
  "This organization does not allow STDIO MCP servers. Contact your administrator for access.";
export const DIND_DISABLED_MESSAGE =
  "Docker in Docker is not enabled. Cannot start docker mcp server. Please try to run MCPX server with '--privileged' access and try again.";

export class FailedToConnectToTargetServer extends Error {
  constructor(message = "Failed to connect to target server") {
    super(message);
    this.name = "FailedToConnectToTargetServer";
  }
}
export class InvalidConfigError extends Error {
  constructor(message = "Invalid configuration") {
    super(message);
    this.name = "InvalidConfigError";
  }
}
export class InvalidSchemaError extends Error {
  constructor(message = "Invalid schema") {
    super(message);
    this.name = "InvalidSchemaError";
  }
}

export type MissingEnvVar =
  | { key: string; type: "literal" }
  | { key: string; type: "fromEnv"; fromEnvName: string };

export class PendingInputError extends Error {
  constructor(public readonly missingEnvVars: MissingEnvVar[]) {
    super(
      `Missing environment variables: ${missingEnvVars.map((v) => v.key).join(", ")}`,
    );
    this.name = "PendingInputError";
  }
}

export function isPendingInputError(
  error: unknown,
): error is PendingInputError {
  return error instanceof PendingInputError;
}

export class TokenExpiredError extends Error {
  constructor(public readonly serverName: string) {
    super(
      `The "${serverName}" token is unavailable — its tools cannot be used until the user authenticates. ` +
        `Call the \`${serverName}__request_authentication_link\` tool right now, ` +
        `present the returned URL to the user as a clickable link, and ask them to open it to sign in. ` +
        `Once they authorize, retry the original request.`,
    );
    this.name = "TokenExpiredError";
  }
}

type ListPaginationErrorData = { method: string; pages: number };

// Code string matches the SDK v2 client's SdkErrorCode.ListPaginationExceeded.
export class ListPaginationExceededError extends Error {
  readonly code = "LIST_PAGINATION_EXCEEDED";
  readonly data: ListPaginationErrorData;
  constructor(params: ListPaginationErrorData) {
    super(
      `${params.method}: exceeded ${params.pages} pages; upstream pagination did not terminate`,
    );
    this.name = "ListPaginationExceededError";
    this.data = params;
  }
}

export class ListPaginationNoProgressError extends Error {
  readonly code = "LIST_PAGINATION_NO_PROGRESS";
  readonly data: ListPaginationErrorData;
  constructor(params: ListPaginationErrorData) {
    super(
      `${params.method}: page ${params.pages} repeated the previous page and cursor; upstream pagination made no progress`,
    );
    this.name = "ListPaginationNoProgressError";
    this.data = params;
  }
}
