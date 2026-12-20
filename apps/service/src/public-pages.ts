import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * A file of the public website, kept in apps/service/public next to src/ and dist/, so the same
 * path works in tests and in the built service.
 */
export const publicFile = (name: string) =>
  readFileSync(new URL(`../public/${name}`, import.meta.url));

const styles = publicFile("pages.css").toString("utf8");

/** The information pages; each file holds the page's main content, wrapped below in the site's header and footer. */
const pages: Record<string, { title: string; content: string }> = Object.fromEntries(
  [
    ["/", "Galaxy — Your analyses, in conversation", "home.html"],
    ["/support", "Support — Galaxy", "support.html"],
    ["/privacy", "Privacy — Galaxy", "privacy.html"],
    ["/terms", "Terms of use — Galaxy", "terms.html"],
  ].map(([path, title, file]) => [
    path!,
    { title: title!, content: publicFile(file!).toString("utf8") },
  ]),
);

export const publicPagePaths = Object.keys(pages);
export const publicPageCsp = `default-src 'none'; img-src 'self'; style-src 'sha256-${createHash("sha256").update(styles).digest("base64")}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

export function publicPage(path: string): string | undefined {
  const page = Object.hasOwn(pages, path) ? pages[path] : undefined;
  if (!page) return undefined;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>${page.title}</title><link rel="icon" type="image/png" href="/favicon.png"><meta name="description" content="Connect your Galaxy account to an AI assistant for research histories, tools and supported reports."><style>${styles}</style></head><body><a class="skip" href="#main">Skip to content</a><header><div class="wrap bar"><a class="brand" href="/" aria-label="Galaxy home"><span class="mark"><img src="/favicon.png" alt=""></span><span>Galaxy<small>for AI assistants</small></span></a><nav aria-label="Main navigation"><a href="/#install">Get started</a><a href="/support">Support</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a></nav></div></header><main id="main">${page.content}</main><footer><div class="wrap"><p>Published by the <a href="https://galaxyproject.org">Galaxy Project</a> from Penn State University, Johns Hopkins University, Moffitt Cancer Center and Cleveland Clinic.</p><nav aria-label="Footer"><a href="/support">Support and contact</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="https://github.com/galaxyproject/galaxy-hosted-plugin">GitHub</a></nav></div></footer></body></html>`;
}
