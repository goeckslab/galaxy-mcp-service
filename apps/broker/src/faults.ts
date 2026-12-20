/**
 * A fault for the operator's log: the error's name and code, never its message, which can quote a
 * token, a key or a response body.
 */
export function describeFault(error: unknown) {
  const name = error instanceof Error ? error.name : typeof error;
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: { code?: unknown } };
  const detail = typeof code === "string" ? code : cause?.code;
  return typeof detail === "string" ? `${name} (${detail})` : name;
}

export function logFault(what: string, error: unknown) {
  console.error(`Broker ${what} failed: ${describeFault(error)}`);
}
