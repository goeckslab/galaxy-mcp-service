/** A failure of the broker itself whose message is fixed text, safe to log. */
export class BrokerError extends Error {
  override name = "BrokerError";
}

/**
 * A connection failure the person connecting can act on; its message is shown to them. `action`
 * adds a button that opens a page; `link` turns the page into the steps of linking a sign-in.
 */
export class ConnectionProblem extends Error {
  readonly action: { href: string; text: string } | undefined;
  readonly link: { host: string; href: string; button: string } | undefined;
  constructor(
    message: string,
    readonly title = "Galaxy is not connected yet",
    extra: {
      action?: ConnectionProblem["action"];
      link?: ConnectionProblem["link"];
    } = {},
  ) {
    super(message);
    this.action = extra.action;
    this.link = extra.link;
  }
}

/**
 * A fault for the operator's log. Other errors show only their name and code, never their message,
 * which can quote a token, a key or a response body.
 */
export function describeFault(error: unknown) {
  if (error instanceof BrokerError) return error.message;
  const name = error instanceof Error ? error.name : typeof error;
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: { code?: unknown } };
  const detail = typeof code === "string" ? code : cause?.code;
  return typeof detail === "string" ? `${name} (${detail})` : name;
}

export function logFault(what: string, error: unknown) {
  console.error(`Broker ${what} failed: ${describeFault(error)}`);
}
