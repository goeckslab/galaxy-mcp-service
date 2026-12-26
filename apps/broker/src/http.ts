import type { IncomingMessage } from "node:http";

import { errors, type KoaContextWithOIDC } from "oidc-provider";

import { ConnectionProblem, logFault } from "./faults.js";
import { LoginExpired } from "./galaxy-login.js";
import { continuePage, problemPage } from "./pages.js";
import { newToken } from "./store.js";

export type Context = KoaContextWithOIDC;

/** The broker's own pages: no scripts, styles inline, forms only back to the broker. */
export const pageCsp =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/** Over HTTPS, the prefix keeps other hosts of the same domain from setting it. */
const browserCookie = (ctx: Context) => `${ctx.secure ? "__Host-" : ""}galaxy_sign_in`;

/** The random value `markBrowser` left in this browser. */
export const browserMark = (ctx: Context) => ctx.cookies.get(browserCookie(ctx), { signed: false });

/** Marks this browser, so that a sign-in it starts can be finished only in it. */
export function markBrowser(ctx: Context) {
  // Kept when there is one: a sign-in may be under way in another tab.
  const mark = browserMark(ctx) || newToken();
  ctx.cookies.set(browserCookie(ctx), mark, {
    httpOnly: true,
    // The provider sends the browser back from another site, by a top-level GET.
    sameSite: "lax",
    secure: ctx.secure,
    signed: false,
  });
  return mark;
}

/** A small urlencoded form with only the allowed fields, each sent once. */
export async function readForm(req: IncomingMessage, allowed: ReadonlySet<string>) {
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    const buffer = chunk;
    bytes += buffer.length;
    if (bytes > 65536) throw new errors.InvalidRequest("Form is too large.");
    chunks.push(buffer);
  }
  const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  for (const name of form.keys()) {
    if (!allowed.has(name) || form.getAll(name).length !== 1)
      throw new errors.InvalidRequest("Invalid form.");
  }
  return form;
}

/**
 * 400 for a failure the person caused or can act on. Anything else is a fault on our side: it is
 * logged under `what` and gets 500.
 */
export function failureStatus(what: string, error: unknown) {
  if (
    error instanceof ConnectionProblem ||
    error instanceof errors.OIDCProviderError ||
    error instanceof LoginExpired
  )
    return 400;
  logFault(what, error);
  return 500;
}

/** Answers with the problem page (see `problemPage`) and the status from `failureStatus`. */
export function showProblem(
  ctx: Context,
  what: string,
  error: unknown,
  fallback: string,
  back?: string | { token: string; text?: string },
  retry?: string,
) {
  ctx.status = failureStatus(what, error);
  ctx.type = "html";
  // A way back to the management page is a form POST, which needs a non-null Origin.
  if (back && typeof back !== "string") ctx.set("Referrer-Policy", "same-origin");
  ctx.body = problemPage(error, fallback, back, retry);
}

export function showContinue(ctx: Context, target: string, text: string) {
  ctx.type = "html";
  ctx.body = continuePage(target, text);
}
