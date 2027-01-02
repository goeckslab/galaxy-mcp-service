// HTML for the broker's pages. Every function here returns a whole page or a fragment; values are
// escaped where they are inserted.
import { ConnectionProblem } from "./faults.js";
import { isAddress, OTHER_KEY, OTHER_SITE, type Sites } from "./sites.js";
import { MAX_CONNECTIONS } from "./store.js";
import { isLoopback } from "./web.js";

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[character]!,
  );

/** Shared look of every broker page: neutral colours, one 4/8px spacing scale, thin borders instead of
 * heavy shadows, near-black primary buttons and outlined secondary ones. The colours follow the
 * system setting: these pages open outside the AI app, so there is no host theme to read. */
const baseStyle = [
  ":root{color-scheme:light dark;--bg:#fafafa;--card:#fff;--fg:#18181b;--on-fg:#fff;",
  "--muted:#71717a;--border:#e4e4e7;--strong:#d4d4d8;--selected:#a1a1aa;--hover:#f4f4f5;",
  "--shadow:rgb(0 0 0/.04);--danger:#b91c1c;--danger-line:#fecaca;--danger-hover:#fef2f2;",
  "--warn:#a16207;--ok:#166534;--ok-line:#bbf7d0;--ok-bg:#f0fdf4}",
  "@media(prefers-color-scheme:dark){:root{--bg:#09090b;--card:#18181b;--fg:#fafafa;",
  "--on-fg:#18181b;--muted:#a1a1aa;--border:#27272a;--strong:#3f3f46;--selected:#71717a;",
  "--hover:#27272a;--shadow:rgb(0 0 0/.3);--danger:#f87171;--danger-line:#7f1d1d;",
  "--danger-hover:#2a1215;--warn:#fbbf24;--ok:#4ade80;--ok-line:#14532d;--ok-bg:#0b2414}}",
  "*{box-sizing:border-box}",
  "body{margin:0;padding:48px 16px;background:var(--bg);color:var(--fg);",
  'font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;',
  "-webkit-font-smoothing:antialiased}",
  "h1{margin:0 0 8px;font-size:22px;line-height:1.3;font-weight:600;letter-spacing:-.01em}",
  "h2{margin:0;font-size:16px;line-height:1.4;font-weight:600}",
  "p{margin:0 0 16px}",
  "ol{margin:0 0 16px;padding-left:20px}",
  "li{margin:4px 0}",
  ".small{font-size:13px;color:var(--muted)}",
  "a{color:inherit;text-decoration:underline;text-decoration-color:var(--strong);",
  "text-underline-offset:2px}",
  "a:hover{text-decoration-color:currentColor}",
  ".button,button{display:block;width:100%;height:40px;margin-top:8px;padding:0 16px;",
  "border:1px solid var(--fg);border-radius:8px;background:var(--fg);color:var(--on-fg);",
  "font:inherit;font-weight:500;line-height:38px;text-align:center;text-decoration:none;",
  "cursor:pointer}",
  ".button.secondary,button.secondary,button[value=cancel]{background:var(--card);",
  "color:var(--fg);border-color:var(--strong)}",
  ".button.secondary:hover,button.secondary:hover,button[value=cancel]:hover{",
  "background:var(--hover)}",
  ":focus-visible{outline:2px solid var(--fg);outline-offset:2px}",
  "@media(pointer:coarse){.button,button{height:44px;line-height:42px}}",
].join("");

/** A single centred card, for forms and short notices. */
const cardStyle =
  baseStyle +
  [
    "main{max-width:480px;margin:0 auto;padding:32px;background:var(--card);",
    "border:1px solid var(--border);border-radius:12px;box-shadow:0 1px 2px var(--shadow);",
    "overflow-wrap:anywhere}",
    "@media(max-width:520px){body{padding:16px 12px}main{padding:24px 16px}}",
  ].join("");

/** The two numbered steps of linking a sign-in on the Galaxy site. */
const linkStyle = [
  ".sub{color:var(--muted)}",
  ".steps{list-style:none;margin:24px 0 0;padding:0}",
  ".steps li{position:relative;margin:0;padding:0 0 24px 40px}",
  ".steps li:last-child{padding-bottom:0}",
  '.steps li:not(:last-child)::before{content:"";position:absolute;left:11px;top:28px;',
  "bottom:4px;width:1px;background:var(--border)}",
  ".dot{position:absolute;left:0;top:0;display:flex;align-items:center;",
  "justify-content:center;width:24px;height:24px;border:1px solid var(--border);",
  "border-radius:50%;background:var(--hover);color:var(--muted);font-size:12px;",
  "font-weight:600}",
  ".step{margin:0;font-weight:600}",
  ".steps .small{margin:0 0 4px}",
  ".steps .button svg{margin-left:6px;vertical-align:-1px}",
  ".foot{margin:24px 0 0;padding-top:16px;border-top:1px solid var(--border);font-size:13px}",
  ".foot a,.foot button{display:inline;width:auto;height:auto;margin:0;padding:0;border:0;",
  "background:none;color:var(--muted);font:inherit;line-height:inherit;",
  "text-decoration:underline;text-decoration-color:var(--strong);text-underline-offset:2px;",
  "cursor:pointer}",
].join("");

/** The site picker. Long host names and status labels wrap instead of widening the card; without
 * :has() every site stays open, which still works. */
const formStyle = [
  "label{display:block}",
  "input[type=checkbox],input[type=radio]{margin:0;width:16px;height:16px;flex:none;",
  "accent-color:var(--fg)}",
  ".sites{display:grid;gap:8px;margin:16px 0}",
  ".site{min-width:0;padding:12px 16px;border:1px solid var(--border);border-radius:8px;",
  "overflow-wrap:anywhere}",
  ".site:has(.pick input:checked),.site.fixed{border-color:var(--selected)}",
  ".pick{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;cursor:pointer}",
  ".name{font-weight:500}",
  ".host{margin-left:auto;font-size:13px;color:var(--muted);text-align:right}",
  ".details{display:grid;gap:8px;margin:12px 0 0 28px}",
  ".option{display:flex;align-items:flex-start;gap:8px;cursor:pointer}",
  ".option>span{min-width:0}",
  ".option input{margin-top:4px}",
  ".key input{width:100%;height:36px;padding:0 12px;border:1px solid var(--strong);",
  "border-radius:8px;background:var(--card);color:var(--fg);font:inherit}",
  ".key input:focus{outline:2px solid var(--fg);outline-offset:1px}",
  ".help{display:inline-block;margin-top:4px;font-size:13px;color:var(--muted)}",
  ".hint{margin:0;font-size:13px;color:var(--muted)}",
  ".error{margin:0 0 4px;font-size:13px;color:var(--danger)}",
  ".key input[aria-invalid]{border-color:var(--danger)}",
  ".problem{margin:16px 0;padding:12px 16px;border:1px solid var(--danger-line);border-radius:8px;",
  "color:var(--danger)}",
  ".status{font-size:13px;color:var(--muted)}",
  "label.consent{display:flex;gap:8px;align-items:flex-start;margin:16px 0 8px}",
  "label.consent input{margin-top:4px}",
  ".allow{margin:16px 0 8px}",
  "form+.small{margin-top:16px}",
  "details.other{padding:12px 16px;border:1px dashed var(--border);border-radius:8px}",
  "details.other summary{cursor:pointer;color:var(--muted)}",
  "details.other .details{margin-left:0}",
  "details.more{margin-top:24px;font-size:13px;color:var(--muted)}",
  "details.more summary{cursor:pointer;color:var(--fg)}",
  "details.more p{margin:8px 0 0}",
  // iPhones zoom in on a field whose text is smaller than 16px.
  "@media(pointer:coarse){.key input{height:44px;font-size:16px}}",
  "@media(max-width:520px){.host{width:100%;margin-left:28px;text-align:left}.fixed .host{",
  "margin-left:0}.details{margin-left:0}}",
  "@supports selector(:has(*)){.site:not(.fixed):not(:has(.pick input:checked)) .details{",
  "display:none}.site:has(input[value=login]:checked) .key{display:none}",
  ".site:has(input[value=key]:checked) .first{display:none}}",
].join("");

/** The connection-management page. */
const manageStyle =
  baseStyle +
  [
    "main{max-width:640px;margin:0 auto}",
    "header{margin-bottom:24px}",
    "header .eyebrow{margin:0 0 4px;font-size:13px;color:var(--muted)}",
    "header p{color:var(--muted)}",
    "section,.empty{padding:24px;background:var(--card);border:1px solid var(--border);",
    "border-radius:12px;box-shadow:0 1px 2px var(--shadow)}",
    "section>p{margin:4px 0 16px;font-size:14px;color:var(--muted)}",
    ".notice{margin-bottom:16px;padding:12px 16px;border:1px solid var(--ok-line);",
    "border-radius:8px;background:var(--ok-bg);color:var(--ok);font-size:14px}",
    "ul{list-style:none;margin:0 0 16px;padding:0;border-top:1px solid var(--border)}",
    "li{display:flex;align-items:center;justify-content:space-between;gap:16px;margin:0;",
    "padding:12px 0;border-bottom:1px solid var(--border)}",
    "li>div:first-child{min-width:0;overflow-wrap:anywhere}",
    "li strong{font-weight:500}",
    ".status{margin-left:8px;font-size:13px;color:var(--muted)}",
    ".status.warn{color:var(--warn)}",
    "li a{font-size:13px;color:var(--muted)}",
    ".actions{display:flex;flex:none;gap:8px}",
    ".actions button,.add button{display:inline-block;width:auto;height:32px;margin:0;",
    "padding:0 12px;font-size:14px;line-height:30px}",
    "@media(pointer:coarse){.actions button,.add button{height:44px;padding:0 16px;",
    "line-height:42px}}",
    ".leave{margin-top:24px;padding-top:16px;border-top:1px solid var(--border)}",
    "button.danger{display:inline-block;width:auto;margin:0;background:var(--card);",
    "color:var(--danger);border-color:var(--danger-line)}",
    "button.danger:hover{background:var(--danger-hover)}",
    "footer{margin-top:16px;font-size:13px;color:var(--muted)}",
    "@media(max-width:600px){body{padding:24px 12px}section{padding:16px}li{",
    "flex-direction:column;align-items:flex-start;gap:8px}}",
  ].join("");

/** A whole page: one centred `main` with the given style. `refresh` sends the browser on at once. */
function page(title: string, style: string, main: string, refresh?: string) {
  return (
    '<!doctype html><html lang="en"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    (refresh ? `<meta http-equiv="refresh" content="0;url=${escapeHtml(refresh)}">` : "") +
    `<title>${escapeHtml(title)}</title><style>${style}</style><main>${main}</main></html>`
  );
}

/** A one-time management action: a form that posts its token back to the management page. */
function actionButton(token: string, text: string, className = "") {
  return (
    `<form method="post" action="/connections/action">` +
    `<input type="hidden" name="action_token" value="${escapeHtml(token)}">` +
    `<button${className ? ` class="${className}"` : ""}>${escapeHtml(text)}</button></form>`
  );
}

const newTabIcon =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
  'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M9 3h4v4M13 3 7 9M12 10v3H3V4h3"/></svg>';

/**
 * A short card explaining why connecting stopped and what to do next.
 * `back` reopens the connection form, which stays valid for the interaction's ten minutes,
 * or, as a one-time management token, a page of connection management: by default its main page.
 * With `retry`, a problem that carries a `link` becomes the two steps of linking a sign-in.
 */
export function problemPage(
  problem: unknown,
  fallback: string,
  back?: string | { token: string; text?: string },
  retry?: string,
) {
  const { title, message, action, link } =
    problem instanceof ConnectionProblem
      ? problem
      : {
          title: "Galaxy is not connected yet",
          message: fallback,
          action: undefined,
          link: undefined,
        };
  const backTo = (className: string) =>
    typeof back === "string"
      ? `<a${className ? ` class="${className}"` : ""} href="${escapeHtml(back)}">Back to Connect Galaxy</a>`
      : back
        ? actionButton(back.token, back.text ?? "Back to Manage connections", className)
        : "";
  if (link && retry) {
    return page(
      title,
      cardStyle + linkStyle,
      `<h1>${escapeHtml(title)}</h1><p class="sub">${escapeHtml(message)}</p><ol class="steps">` +
        '<li><span class="dot">1</span><p class="step">Link in a new tab</p>' +
        `<p class="small">If asked to log in, log in, then click “${escapeHtml(link.button)}”.</p>` +
        `<a class="button secondary" href="${escapeHtml(link.href)}" target="_blank" ` +
        `rel="noopener noreferrer">Link on ${escapeHtml(link.host)}${newTabIcon}</a></li>` +
        '<li><span class="dot">2</span><p class="step">Come back here</p>' +
        '<p class="small">Once it\'s linked.</p>' +
        '<form method="post" action="/interaction/keycloak/linked">' +
        `<input type="hidden" name="state" value="${escapeHtml(retry)}">` +
        '<button class="button">I\'ve linked it, continue</button></form></li></ol>' +
        (back ? `<div class="foot">${backTo("")}</div>` : ""),
    );
  }
  return page(
    title,
    cardStyle,
    `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>` +
      (action
        ? `<a class="button" href="${escapeHtml(action.href)}" target="_blank" ` +
          `rel="noopener noreferrer">${escapeHtml(action.text)}</a>`
        : "") +
      backTo(`button${action ? " secondary" : ""}`),
  );
}

export const linkExpiredPage = () =>
  problemPage(
    new ConnectionProblem(
      "This connection-management link is invalid, expired or already used. " +
        "Ask your AI assistant to “manage my Galaxy connections” for a new link.",
      "This link no longer works",
    ),
    "",
  );

/** Shown for a moment while the browser moves on; a slow connection shows its manual link. */
export const continuePage = (target: string, text: string) =>
  page(
    text,
    cardStyle,
    `<h1>${escapeHtml(text)}</h1>` +
      "<p>This should take a moment. If nothing happens, continue here.</p>" +
      `<a class="button" href="${escapeHtml(target)}">Continue</a>`,
    target,
  );

/** A site form that was sent, and by field what the person has to correct in it. */
export type Resubmission = {
  form: URLSearchParams;
  problems: ReadonlyMap<string, ConnectionProblem>;
};

/**
 * One card per site. Ticking a site opens its card: sites with sign-in offer it first and keep the
 * API key as the other choice; other sites ask for the key with a link to where Galaxy shows it.
 * `fixed` changes one site that is already chosen, so it has no tick box. `other` adds a field for
 * the sites that are not listed. `again` keeps what was chosen in a form that was sent, and says
 * beside each site what to correct. The keys are not sent back: they have to be pasted again.
 */
export function siteFields(
  sites: Sites,
  names: string[],
  {
    status = new Map<string, string>(),
    fixed = false,
    other = false,
    again,
  }: {
    status?: Map<string, string>;
    fixed?: boolean;
    other?: boolean;
    again?: Resubmission;
  } = {},
) {
  const first = [...names, OTHER_SITE, OTHER_KEY].find((field) => again?.problems.has(field));
  /** What is wrong with a field, above it, and the attributes that tie the two together. */
  const correction = (field: string) => {
    const problem = again?.problems.get(field);
    if (!problem) return { said: "", marked: "" };
    const id = `error-${escapeHtml(field)}`;
    return {
      said: `<p class="error" id="${id}">${escapeHtml(problem.message)}</p>`,
      marked: ` aria-invalid="true" aria-describedby="${id}"${field === first ? " autofocus" : ""}`,
    };
  };
  const cards = names.map((name) => {
    const url = sites.url(name);
    const host = escapeHtml(new URL(url).host);
    const label = escapeHtml(sites.name(name));
    const id = escapeHtml(name);
    const state = status.get(name);
    const heading =
      `<span class="name">${label}</span>` +
      (state ? `<span class="status">${escapeHtml(state)}</span>` : "") +
      `<span class="host">${host}</span>`;
    const chosen = again?.form.get(`site.${name}`) === "yes";
    const byKey = chosen && (again.form.get(`method.${name}`) === "key" || !sites.hasLogin(name));
    const { said, marked } = correction(name);
    // The key field is hidden while sign-in is chosen, so a problem with that stands above the choice.
    const aboveChoice = sites.hasLogin(name) && !byKey;
    const key =
      `<div class="key">${aboveChoice ? "" : said}` +
      (byKey && !said
        ? '<p class="hint">Paste this key again. None was kept, because not every site could be connected.</p>'
        : "") +
      `<input id="key-${id}" name="api_key.${id}" type="password" ` +
      'autocomplete="off" maxlength="4096" placeholder="Paste your API key" ' +
      `aria-label="API key for ${label}"${aboveChoice ? "" : marked}>\n` +
      `<a class="help" href="${escapeHtml(url)}/user/api_key" target="_blank" ` +
      `rel="noopener noreferrer">Find your API key on ${host}</a></div>`;
    const choice = sites.hasLogin(name)
      ? `${aboveChoice ? said : ""}<label class="option"><input type="radio" name="method.${id}" value="login"${byKey ? "" : " checked"}>` +
        `<span>Sign in with your ${host} account</span></label>\n` +
        `<p class="hint first">First time signing in to ${host} this way? ` +
        `<a href="${escapeHtml(url)}/authnz/keycloak/login?redirect=true" target="_blank" ` +
        'rel="noopener noreferrer">Link your account there</a> once, then come back here.</p>\n' +
        `<label class="option"><input type="radio" name="method.${id}" value="key"${byKey ? " checked" : ""}>` +
        `<span>Use an API key instead</span></label>${key}`
      : key;
    const pick = fixed
      ? `<input type="hidden" name="site.${id}" value="yes"><div class="pick">${heading}</div>`
      : `<label class="pick"><input type="checkbox" name="site.${id}" value="yes"${chosen ? " checked" : ""}>${heading}</label>`;
    return `<div class="site${fixed ? " fixed" : ""}">${pick}<div class="details">${choice}</div></div>`;
  });
  const sent = again?.form.get(OTHER_SITE)?.trim() ?? "";
  const address = isAddress(sent) ? sent : "";
  const wrongSite = correction(OTHER_SITE);
  const wrongKey = correction(OTHER_KEY);
  const otherSite =
    other && sites.hasHidden
      ? `<details class="other"${sent ? " open" : ""}><summary>` +
        'Another Galaxy site?</summary><div class="details key">\n' +
        wrongSite.said +
        '<p class="hint">For Galaxy sites that are not listed here. Leave the API key empty to ' +
        "sign in, where the site offers it. Need a site this service does not connect to? " +
        `<a href="${escapeHtml(sites.requestUrl)}" target="_blank" rel="noopener noreferrer">` +
        "Request it</a>.</p>\n" +
        '<input name="other_site" type="text" autocomplete="off" maxlength="255" ' +
        'placeholder="Such as galaxy.example.org" aria-label="Galaxy site address"' +
        `${address ? ` value="${escapeHtml(address)}"` : ""}${wrongSite.marked}>\n` +
        wrongKey.said +
        (again?.form.get(OTHER_KEY) && !wrongKey.said
          ? '<p class="hint">Paste this key again.</p>'
          : "") +
        '<input name="other_key" type="password" autocomplete="off" maxlength="4096" ' +
        'placeholder="API key, or leave it empty" ' +
        `aria-label="API key for that site"${wrongKey.marked}></div></details>`
      : "";
  const problem = !again
    ? ""
    : again.problems.size
      ? "Nothing was connected yet. See what to correct below."
      : "Tick at least one Galaxy site, then connect.";
  return `${problem && `<p class="problem" role="alert">${problem}</p>`}<div class="sites">${cards.join("")}${otherSite}</div>`;
}

/** The consent page where a person picks the Galaxy sites an AI client may use. */
export function connectPage(options: {
  uid: string;
  csrf: string;
  client: string;
  callbackHost: string;
  fields: string;
  requestUrl: string;
}) {
  const client = escapeHtml(options.client);
  const host = escapeHtml(options.callbackHost);
  const loopback = isLoopback(options.callbackHost);
  return page(
    "Connect Galaxy",
    cardStyle + formStyle,
    `<h1>Connect Galaxy</h1><p><strong>${client}</strong> wants to read your Galaxy data and run ` +
      "analyses for you. Tick the Galaxy sites to connect.</p>\n" +
      `<form method="post" action="/interaction/${escapeHtml(options.uid)}">` +
      `<input type="hidden" name="csrf" value="${escapeHtml(options.csrf)}">${options.fields}\n` +
      `<p class="allow">This allows ${client} to read your Galaxy data and run analyses on the sites ` +
      "you chose.</p>\n" +
      '<button name="action" value="connect">Allow and connect</button>' +
      '<button name="action" value="cancel" formnovalidate>Cancel</button></form>\n' +
      `<p class="small">Afterwards you return to <strong>` +
      (loopback ? `${client} on this computer (${host})` : host) +
      "</strong>. Keys and sign-ins are encrypted and shared only with the Galaxy MCP service, " +
      `never with ${client}.</p>\n` +
      '<details class="more"><summary>More about this connection</summary>\n' +
      `<p>A connection can include up to ${MAX_CONNECTIONS} sites. Each key belongs to its own ` +
      "site; do not reuse a key on another server.</p>\n" +
      "<p>Keys and sign-ins are kept for this connection for up to 30 days. Revoking the " +
      "connection removes them; simply removing an app may not send a revocation request. Your " +
      "Galaxy accounts and data are not deleted. To immediately disable a key, revoke it in " +
      "Galaxy.</p>\n" +
      "<p>Later, ask your connected assistant to “manage my Galaxy connections” to add or remove a " +
      "site, switch accounts, replace a key or disconnect. It will create a private management " +
      'link. <a href="/connections">Learn about connection management</a>.</p>\n' +
      `<p>Missing your Galaxy site? <a href="${escapeHtml(options.requestUrl)}" target="_blank" ` +
      'rel="noopener noreferrer">Request a site on GitHub</a>. Requests are public and reviewed ' +
      "before a site is enabled. Never post API keys, passwords or private data.</p>\n" +
      "</details>\n" +
      '<p class="small">Only connect clients you trust.</p>',
  );
}

/** How a site of a connection is reached, as shown on the management pages. */
export const methodLabel = ({ method, expired }: { method: "key" | "login"; expired: boolean }) =>
  expired ? "Sign-in expired" : method === "login" ? "Signed in with Keycloak" : "API key";

/** The connection-management page: the client's sites, each with one-time action buttons. */
export function connectionsPage(
  notice: string,
  connection?: {
    client: string;
    expiresAt: number;
    sites: {
      name: string;
      baseUrl: string;
      method: "key" | "login";
      expired: boolean;
      change: string;
      remove: string;
    }[];
    add?: string;
    revoke: string;
  },
) {
  const card = connection
    ? `<section><h2>${escapeHtml(connection.client)}</h2>` +
      "<p>Can browse Galaxy data and run analyses. Expires on " +
      escapeHtml(
        new Date(connection.expiresAt).toLocaleDateString("en-GB", {
          day: "numeric",
          month: "long",
          year: "numeric",
          timeZone: "UTC",
        }),
      ) +
      ".</p><ul>" +
      connection.sites
        .map(
          (site) =>
            `<li><div><strong>${escapeHtml(site.name)}</strong>` +
            `<span class="status${site.expired ? " warn" : ""}">${escapeHtml(methodLabel(site))}</span>` +
            `<br><a href="${escapeHtml(site.baseUrl)}" target="_blank" rel="noopener noreferrer">` +
            `${escapeHtml(site.baseUrl)}</a></div>\n<div class="actions">` +
            actionButton(
              site.change,
              site.expired ? "Sign in again" : "Change",
              site.expired ? "" : "secondary",
            ) +
            actionButton(site.remove, "Remove site", "secondary") +
            "</div></li>",
        )
        .join("") +
      "</ul>\n" +
      `<div class="add">${connection.add ? actionButton(connection.add, "Add a Galaxy site") : ""}</div>` +
      `<div class="leave">${actionButton(connection.revoke, "Disconnect this client", "danger")}</div>` +
      "</section>"
    : '<div class="empty"><h2>No active connection</h2><p>This plugin authorization is no longer ' +
      "active. Reconnect Galaxy from your AI client when you want to use it again.</p></div>";
  return page(
    "Manage Galaxy connections",
    manageStyle,
    '<header><p class="eyebrow">Galaxy MCP</p><h1>Manage connections</h1><p>This page was opened ' +
      "from an active plugin authorization. It does not use a browser login cookie, and API keys " +
      "are never displayed.</p></header>\n" +
      (notice ? `<div class="notice" role="status">${escapeHtml(notice)}</div>\n` : "") +
      card +
      "\n<footer><p>Each button is valid once for ten minutes. Use Change to switch a site to " +
      "another account or a new API key; after creating a new key in Galaxy, delete the old one " +
      "there. Removing a site or disconnecting does not delete anything in Galaxy.</p></footer>",
  );
}

/** The form for adding sites to a connection, or for changing how one of its sites is connected. */
export function editPage(options: {
  title: string;
  intro: string;
  save: string;
  back: string;
  fields: string;
  client: string;
  oneSite: boolean;
}) {
  return page(
    options.title,
    cardStyle + formStyle,
    `<h1>${escapeHtml(options.title)}</h1><p>${escapeHtml(options.intro)}</p>\n` +
      '<form method="post" action="/connections/save">' +
      `<input type="hidden" name="action_token" value="${escapeHtml(options.save)}">${options.fields}\n` +
      '<label class="consent"><input type="checkbox" name="consent" value="yes" required>' +
      `I allow ${escapeHtml(options.client)} to read my Galaxy data and run analyses on ` +
      `${options.oneSite ? "this site" : "the sites I ticked"}.</label>\n` +
      "<button>Save</button></form>\n" +
      actionButton(options.back, "Back to Manage connections", "secondary") +
      '\n<p class="small">Keys and sign-ins are encrypted and shared only with the Galaxy MCP ' +
      "service, never with the AI client.</p>",
  );
}

/** What /connections explains to someone who opens it without a management link. */
export const managementInfoPage = (helpUrl: string) =>
  page(
    "Manage Galaxy connections",
    cardStyle,
    "<h1>Manage Galaxy connections</h1><p>Ask your connected AI assistant to “manage my Galaxy " +
      "connections.” It will create a private five-minute link using the plugin's current " +
      `authorization.</p><p><a href="${escapeHtml(helpUrl)}">Get help</a></p>`,
  );

/** The landing page of a management link; continuing spends the link. */
export const openManagementPage = (ticket: string) =>
  page(
    "Open Galaxy connection management",
    cardStyle,
    "<h1>Manage Galaxy connections</h1><p>Continue to see and change the Galaxy sites this AI app " +
      "can use. This private link works once and does not use a browser login cookie.</p>" +
      '<form method="post" action="/connections/start">' +
      `<input type="hidden" name="ticket" value="${escapeHtml(ticket)}">` +
      '<button class="button">Continue</button></form>',
  );
