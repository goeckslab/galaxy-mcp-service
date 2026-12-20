import type { IncomingMessage } from "node:http";

import { errors, type KoaContextWithOIDC } from "oidc-provider";

import { continuePage, problemPage } from "./pages.js";

export type Context = KoaContextWithOIDC;

/** The broker's own pages: no scripts, styles inline, forms only back to the broker. */
export const pageCsp =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/** A small urlencoded form with only the allowed fields, each sent once. */
export async function readForm(req: IncomingMessage, allowed: ReadonlySet<string>) {
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk);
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

/** Answers with the problem page; see `problemPage`. */
export function showProblem(
  ctx: Context,
  error: unknown,
  fallback: string,
  back?: string | { token: string },
  retry?: string,
) {
  ctx.status = 400;
  ctx.type = "html";
  // A way back to the management page is a form POST, which needs a non-null Origin.
  if (back && typeof back !== "string") ctx.set("Referrer-Policy", "same-origin");
  ctx.body = problemPage(error, fallback, back, retry);
}

export function showContinue(ctx: Context, target: string, text: string) {
  ctx.type = "html";
  ctx.body = continuePage(target, text);
}
