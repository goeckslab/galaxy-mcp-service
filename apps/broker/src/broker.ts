import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

import {
  Provider,
  errors,
  interactionPolicy,
  type ClientMetadata,
  type KoaContextWithOIDC,
  type JWKS,
} from "oidc-provider";

import { createGalaxyLogins, type GalaxyLoginConfig, type LoginTokens } from "./galaxy-login.js";
import { createStore, MAX_CONNECTIONS, usableConnections, type Connection } from "./store.js";

export interface BrokerConfig {
  issuer: string;
  resource: string;
  databaseUrl: string;
  encryptionKey: Buffer;
  /** Keys replaced by `encryptionKey`, still used to read state written before the rotation. */
  previousEncryptionKeys?: Buffer[] | undefined;
  /** The key for lookup IDs; defaults to `encryptionKey` and must stay the same when that key is rotated. */
  lookupKey?: Buffer | undefined;
  cookieKeys: string[];
  jwks: JWKS;
  clients: ClientMetadata[];
  resourceClientId: string;
  resourceClientSecret: string;
  instances: Record<string, string>;
  /** Sites whose users can sign in through the site's login provider instead of pasting an API key. */
  galaxyLogins?: Record<string, GalaxyLoginConfig>;
  /**
   * Sites left off every list, added by typing their address, and only for the listed Galaxy accounts.
   * Keyed by instance name; the emails are those of the accounts on that site.
   */
  /** Sites added by address instead of listed; with emails, only those Galaxy accounts can connect. */
  hiddenSites?: Record<string, { name: string; emails?: string[] }>;
  allowLoopback?: boolean;
  trustProxy?: boolean;
}

function secureUrl(value: string, allowLoopback: boolean) {
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(allowLoopback && loopback && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Broker URLs must use HTTPS without credentials, query or fragment.");
  }
  return url;
}
const escape = (value: string) =>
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

function basicCredential(value: string): string {
  return new URLSearchParams({ value }).toString().slice("value=".length);
}

function isClaudeMetadataUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.origin === "https://claude.ai" &&
      url.pathname.startsWith("/oauth/") &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

// Public registrations use documented callbacks, not a wildcard or open DCR.
// URL client IDs let native clients use their published identity automatically.
// Claude Code omits OIDC's application_type; VS Code also declares device_code.
// Register their code flow explicitly instead of changing vendor metadata or
// enabling another grant. PKCE and user consent remain required for every client.
const publicClients: ClientMetadata[] = [
  {
    client_id: "https://chatgpt.com/oauth/codex/client.json",
    client_name: "Codex",
    application_type: "native",
    redirect_uris: ["http://127.0.0.1/callback", "http://localhost/callback"],
    token_endpoint_auth_method: "none",
  },
  {
    client_id: "https://claude.ai/oauth/claude-code-client-metadata",
    client_name: "Claude Code",
    application_type: "native",
    redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    token_endpoint_auth_method: "none",
  },
  {
    client_id: "https://vscode.dev/oauth/client-metadata.json",
    client_name: "Visual Studio Code",
    application_type: "native",
    redirect_uris: ["http://127.0.0.1/", "https://vscode.dev/redirect"],
    token_endpoint_auth_method: "none",
  },
  {
    client_id: "galaxy-cursor",
    client_name: "Cursor",
    application_type: "native",
    redirect_uris: [
      "http://localhost:8787/callback",
      "https://www.cursor.com/agents/mcp/oauth/callback",
    ],
    token_endpoint_auth_method: "none",
  },
  {
    client_id: "galaxy-gemini-cli",
    client_name: "Gemini CLI",
    application_type: "native",
    redirect_uris: ["http://localhost/oauth/callback"],
    token_endpoint_auth_method: "none",
  },
  {
    client_id: "galaxy-grok-build",
    client_name: "Grok Build",
    application_type: "native",
    redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    token_endpoint_auth_method: "none",
  },
  {
    client_id: "https://grok.com/oauth/mcp-client.json",
    client_name: "Grok",
    application_type: "web",
    redirect_uris: [
      "https://grok.com/connectors-oauth-exchange-code/",
      "https://console.x.ai/connectors-oauth-exchange-code/",
    ],
    token_endpoint_auth_method: "none",
  },
  {
    client_id: "https://antigravity.google/oauth/client-metadata.json",
    client_name: "Google Antigravity",
    application_type: "web",
    redirect_uris: ["https://antigravity.google/oauth-callback"],
    token_endpoint_auth_method: "none",
  },
  // The Galaxy plugin's fixed IDs: its Claude Code package listens on port 3118, and ChatGPT
  // users enter galaxy-chatgpt with no secret (see github.com/galaxyproject/galaxy-hosted-plugin).
  {
    client_id: "galaxy-claude-code",
    client_name: "Claude Code",
    application_type: "native",
    redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    token_endpoint_auth_method: "none",
  },
  {
    client_id: "galaxy-chatgpt",
    client_name: "ChatGPT",
    application_type: "web",
    redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
    token_endpoint_auth_method: "none",
  },
];

function sameSecret(actual: string, expected: string): boolean {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function readForm(req: IncomingMessage, allowed: ReadonlySet<string>) {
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

/** A connection failure the person connecting can act on; its message is shown to them. */
class ConnectionProblem extends Error {
  constructor(
    message: string,
    readonly title = "Galaxy is not connected yet",
    readonly action?: { href: string; text: string },
    readonly link?: { host: string; href: string; button: string },
  ) {
    super(message);
  }
}

/** Galaxy refused a sign-in it has not linked to an account yet. */
class NotLinked extends Error {}

/**
 * Shared look of every broker page: neutral colours, one 4/8px spacing scale, thin borders instead of
 * heavy shadows, near-black primary buttons and outlined secondary ones.
 */
const baseStyle = [
  ":root{color-scheme:light dark;--bg:#fafafa;--card:#fff;--fg:#18181b;--on-fg:#fff;--muted:#71717a;--border:#e4e4e7;--strong:#d4d4d8;--selected:#a1a1aa;--hover:#f4f4f5;--shadow:rgb(0 0 0/.04);" +
    "--danger:#b91c1c;--danger-line:#fecaca;--danger-hover:#fef2f2;--warn:#a16207;--ok:#166534;--ok-line:#bbf7d0;--ok-bg:#f0fdf4}",
  // Follows the system setting; these pages open outside the AI app, so there is no host theme to read.
  "@media(prefers-color-scheme:dark){:root{--bg:#09090b;--card:#18181b;--fg:#fafafa;--on-fg:#18181b;--muted:#a1a1aa;--border:#27272a;--strong:#3f3f46;--selected:#71717a;--hover:#27272a;--shadow:rgb(0 0 0/.3);" +
    "--danger:#f87171;--danger-line:#7f1d1d;--danger-hover:#2a1215;--warn:#fbbf24;--ok:#4ade80;--ok-line:#14532d;--ok-bg:#0b2414}}",
  '*{box-sizing:border-box}body{margin:0;padding:48px 16px;background:var(--bg);color:var(--fg);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}',
  "h1{margin:0 0 8px;font-size:22px;line-height:1.3;font-weight:600;letter-spacing:-.01em}h2{margin:0;font-size:16px;line-height:1.4;font-weight:600}",
  "p{margin:0 0 16px}ol{margin:0 0 16px;padding-left:20px}li{margin:4px 0}.small{font-size:13px;color:var(--muted)}",
  "a{color:inherit;text-decoration:underline;text-decoration-color:var(--strong);text-underline-offset:2px}a:hover{text-decoration-color:currentColor}",
  ".button,button{display:block;width:100%;height:40px;margin-top:8px;padding:0 16px;border:1px solid var(--fg);border-radius:8px;background:var(--fg);color:var(--on-fg);font:inherit;font-weight:500;line-height:38px;text-align:center;text-decoration:none;cursor:pointer}",
  ".button.secondary,button.secondary,button[value=cancel]{background:var(--card);color:var(--fg);border-color:var(--strong)}",
  ".button.secondary:hover,button.secondary:hover,button[value=cancel]:hover{background:var(--hover)}:focus-visible{outline:2px solid var(--fg);outline-offset:2px}",
].join("");

/** A single centred card, for forms and short notices. */
const cardStyle =
  baseStyle +
  "main{max-width:480px;margin:0 auto;padding:32px;background:var(--card);border:1px solid var(--border);border-radius:12px;box-shadow:0 1px 2px var(--shadow);overflow-wrap:anywhere}" +
  "@media(max-width:520px){body{padding:16px 12px}main{padding:24px 16px}}";

/** The two numbered steps of linking a sign-in on the Galaxy site. */
const linkStyle =
  ".sub{color:var(--muted)}.steps{list-style:none;margin:24px 0 0;padding:0}" +
  ".steps li{position:relative;margin:0;padding:0 0 24px 40px}.steps li:last-child{padding-bottom:0}" +
  '.steps li:not(:last-child)::before{content:"";position:absolute;left:11px;top:28px;bottom:4px;width:1px;background:var(--border)}' +
  ".dot{position:absolute;left:0;top:0;display:flex;align-items:center;justify-content:center;width:24px;height:24px;border:1px solid var(--border);border-radius:50%;background:var(--hover);color:var(--muted);font-size:12px;font-weight:600}" +
  ".step{margin:0;font-weight:600}.steps .small{margin:0 0 4px}" +
  ".steps .button svg{margin-left:6px;vertical-align:-1px}" +
  ".foot{margin:24px 0 0;padding-top:16px;border-top:1px solid var(--border);font-size:13px}" +
  ".foot a,.foot button{display:inline;width:auto;height:auto;margin:0;padding:0;border:0;background:none;color:var(--muted);font:inherit;line-height:inherit;text-decoration:underline;text-decoration-color:var(--strong);text-underline-offset:2px;cursor:pointer}";

const formStyle = [
  "label{display:block}input[type=checkbox],input[type=radio]{margin:0;width:16px;height:16px;flex:none;accent-color:var(--fg)}",
  ".sites{display:grid;gap:8px;margin:16px 0}",
  // Long host names and status labels wrap instead of widening the card.
  ".site{min-width:0;padding:12px 16px;border:1px solid var(--border);border-radius:8px;overflow-wrap:anywhere}.site:has(.pick input:checked),.site.fixed{border-color:var(--selected)}",
  ".pick{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;cursor:pointer}.name{font-weight:500}.host{margin-left:auto;font-size:13px;color:var(--muted);text-align:right}",
  ".details{display:grid;gap:8px;margin:12px 0 0 28px}.option{display:flex;align-items:flex-start;gap:8px;cursor:pointer}.option>span{min-width:0}.option input{margin-top:4px}",
  ".key input{width:100%;height:36px;padding:0 12px;border:1px solid var(--strong);border-radius:8px;background:var(--card);color:var(--fg);font:inherit}.key input:focus{outline:2px solid var(--fg);outline-offset:1px}",
  ".help{display:inline-block;margin-top:4px;font-size:13px;color:var(--muted)}.hint{margin:0;font-size:13px;color:var(--muted)}.status{font-size:13px;color:var(--muted)}",
  "label.consent{display:flex;gap:8px;align-items:flex-start;margin:16px 0 8px}label.consent input{margin-top:4px}",
  "details.other{padding:12px 16px;border:1px dashed var(--border);border-radius:8px}details.other summary{cursor:pointer;color:var(--muted)}details.other .details{margin-left:0}",
  "details.more{margin-top:24px;font-size:13px;color:var(--muted)}details.more summary{cursor:pointer;color:var(--fg)}details.more p{margin:8px 0 0}",
  "@media(max-width:520px){.host{width:100%;margin-left:28px;text-align:left}.fixed .host{margin-left:0}.details{margin-left:0}}",
  // Without :has() every site stays open, which still works.
  "@supports selector(:has(*)){.site:not(.fixed):not(:has(.pick input:checked)) .details{display:none}",
  ".site:has(input[value=login]:checked) .key{display:none}.site:has(input[value=key]:checked) .first{display:none}}",
].join("");

/**
 * A short card explaining why connecting stopped and what to do next.
 * `back` reopens the connection form, which stays valid for the interaction's ten minutes,
 * or, as a one-time management token, the connection-management page.
 */
function problemPage(
  problem: unknown,
  fallback: string,
  back?: string | { token: string },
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
  const backTo = (style: string) =>
    typeof back === "string"
      ? `<a${style} href="${escape(back)}">Back to Connect Galaxy</a>`
      : back
        ? `<form method="post" action="/connections/action"><input type="hidden" name="action_token" value="${escape(back.token)}"><button${style}>Back to Manage connections</button></form>`
        : "";
  const head = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title>`;
  if (link && retry) {
    return (
      `${head}<style>${cardStyle}${linkStyle}</style><main><h1>${escape(title)}</h1><p class="sub">${escape(message)}</p><ol class="steps">` +
      `<li><span class="dot">1</span><p class="step">Link in a new tab</p><p class="small">If asked to log in, log in, then click “${escape(link.button)}”.</p>` +
      `<a class="button secondary" href="${escape(link.href)}" target="_blank" rel="noopener noreferrer">Link on ${escape(link.host)}` +
      `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 3h4v4M13 3 7 9M12 10v3H3V4h3"/></svg></a></li>` +
      `<li><span class="dot">2</span><p class="step">Come back here</p><p class="small">Once it's linked.</p>` +
      `<form method="post" action="/interaction/keycloak/linked"><input type="hidden" name="state" value="${escape(retry)}"><button class="button">I've linked it, continue</button></form></li></ol>` +
      (back ? `<div class="foot">${backTo("")}</div>` : "") +
      "</main></html>"
    );
  }
  return (
    `${head}<style>${cardStyle}</style><main><h1>${escape(title)}</h1><p>${escape(message)}</p>` +
    (action
      ? `<a class="button" href="${escape(action.href)}" target="_blank" rel="noopener noreferrer">${escape(action.text)}</a>`
      : "") +
    backTo(` class="button${action ? " secondary" : ""}"`) +
    "</main></html>"
  );
}

async function identityBody(response: Response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new errors.InvalidRequest("Galaxy identity could not be verified.");
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 65536) {
        await reader.cancel();
        throw new errors.InvalidRequest("Galaxy identity response is too large.");
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    reader.releaseLock();
  }
}

export async function createBroker(config: BrokerConfig) {
  const issuer = secureUrl(config.issuer, config.allowLoopback === true);
  const resource = secureUrl(config.resource, config.allowLoopback === true).href;
  if (issuer.pathname !== "/" || config.issuer.endsWith("/"))
    throw new Error("Broker issuer must be an origin without a trailing slash.");
  if (
    !config.cookieKeys.length ||
    config.cookieKeys.some((key) => Buffer.byteLength(key) < 32) ||
    config.resourceClientSecret.length < 32 ||
    !config.resourceClientId ||
    !config.jwks.keys.some((key) => "d" in key)
  ) {
    throw new Error(
      "Broker requires persistent strong cookie, signing, encryption and resource-client keys.",
    );
  }
  // An operator's explicit registration takes precedence over the built-in profile.
  const clients = [
    ...config.clients,
    ...publicClients.filter(
      (client) => !config.clients.some((value) => value.client_id === client.client_id),
    ),
  ];
  if (
    !config.clients.length ||
    clients.some((client) => client.client_id === config.resourceClientId)
  ) {
    throw new Error("Configure distinct application and resource-server clients.");
  }
  for (const client of clients) {
    if (
      !client.redirect_uris?.length ||
      client.response_types?.some((value) => value !== "code") ||
      client.grant_types?.some((value) => !["authorization_code", "refresh_token"].includes(value))
    ) {
      throw new Error("Broker application clients must use authorization code flow.");
    }
  }
  const instances = new Map(
    Object.entries(config.instances).map(([name, value]) => {
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name))
        throw new Error("Invalid Galaxy instance name.");
      return [name, secureUrl(value, config.allowLoopback === true).href.replace(/\/$/, "")];
    }),
  );
  if (!instances.size) throw new Error("Configure at least one approved Galaxy instance.");
  const logins = createGalaxyLogins(config.galaxyLogins ?? {}, instances, {
    allowLoopback: config.allowLoopback === true,
  });
  const hidden = new Map(
    Object.entries(config.hiddenSites ?? {}).map(([name, site]) => {
      if (
        !instances.has(name) ||
        !site?.name ||
        (site.emails !== undefined && (!Array.isArray(site.emails) || !site.emails.length))
      ) {
        throw new Error("Invalid hidden Galaxy site.");
      }
      return [
        name,
        {
          name: site.name,
          emails:
            site.emails && new Set(site.emails.map((email) => String(email).trim().toLowerCase())),
        },
      ];
    }),
  );
  /** The sites offered by name; hidden ones are added by address. */
  const listed = [...instances.keys()].filter((name) => !hidden.has(name));
  // Under /interaction/, which the proxy already sends to the broker.
  const loginCallback = `${issuer.origin}/interaction/keycloak/callback`;
  const store = await createStore(
    config.databaseUrl,
    {
      encryption: config.encryptionKey,
      previous: config.previousEncryptionKeys,
      lookup: config.lookupKey,
    },
    logins.refresh,
  );
  const formStore = new store.adapter("LoginForm");
  // A connection in progress while the person signs in to one or more Galaxy sites.
  const signInStore = new store.adapter("GalaxySignIn");
  const managementTicketStore = new store.adapter("ManagementTicket");
  /** The name people know a site by, for the common public servers. */
  const knownSites: Record<string, string> = {
    "https://usegalaxy.org": "Galaxy US",
    "https://usegalaxy.eu": "Galaxy Europe",
    "https://usegalaxy.org.au": "Galaxy Australia",
    "https://usegalaxy.fr": "Galaxy France",
    "https://usegalaxy.ca": "Galaxy Canada",
    "https://test.galaxyproject.org": "Galaxy test server",
    "https://galaxy.cfdeworkspace.org": "Galaxy CFDE",
  };
  const siteName = (name: string) =>
    hidden.get(name)?.name ?? knownSites[instances.get(name) ?? ""] ?? name;
  /**
   * One card per site. Ticking a site opens its card: sites with sign-in offer it first and keep the API key
   * as the other choice; other sites ask for the key with a link to where Galaxy shows it. `fixed` changes one
   * site that is already chosen, so it has no tick box.
   */
  const siteFields = (
    names: string[],
    { status = new Map<string, string>(), fixed = false, other = false } = {},
  ) =>
    `<div class="sites">${names
      .map((name) => {
        const url = instances.get(name)!;
        const host = escape(new URL(url).host);
        const label = escape(siteName(name));
        const heading = `<span class="name">${label}</span>${status.has(name) ? `<span class="status">${escape(status.get(name)!)}</span>` : ""}<span class="host">${host}</span>`;
        const key = `<div class="key"><input id="key-${escape(name)}" name="api_key.${escape(name)}" type="password" autocomplete="off" maxlength="4096" placeholder="Paste your ${host} API key" aria-label="API key for ${label}">
      <a class="help" href="${escape(url)}/user/api_key" target="_blank" rel="noopener noreferrer">Find your API key on ${host}</a></div>`;
        const choice = logins.has(name)
          ? `<label class="option"><input type="radio" name="method.${escape(name)}" value="login" checked><span>Sign in with your ${host} account</span></label>
        <p class="hint first">First time signing in to ${host} this way? <a href="${escape(url)}/authnz/keycloak/login?redirect=true" target="_blank" rel="noopener noreferrer">Link your account there</a> once, then come back here.</p>
        <label class="option"><input type="radio" name="method.${escape(name)}" value="key"><span>Use an API key instead</span></label>${key}`
          : key;
        const pick = fixed
          ? `<input type="hidden" name="site.${escape(name)}" value="yes"><div class="pick">${heading}</div>`
          : `<label class="pick"><input type="checkbox" name="site.${escape(name)}" value="yes">${heading}</label>`;
        return `<div class="site${fixed ? " fixed" : ""}">${pick}<div class="details">${choice}</div></div>`;
      })
      .join("")}${
      other && hidden.size
        ? `<details class="other"><summary>Another Galaxy site?</summary><div class="details key">
      <p class="hint">For Galaxy sites that are not listed here. Leave the API key empty to sign in, where the site offers it. Need a site this service does not connect to? <a href="${escape(new URL("/support#request-site", resource).href)}" target="_blank" rel="noopener noreferrer">Request it</a>.</p>
      <input name="other_site" type="text" autocomplete="off" maxlength="255" placeholder="Its address, for example galaxy.example.org" aria-label="Galaxy site address">
      <input name="other_key" type="password" autocomplete="off" maxlength="4096" placeholder="Paste your API key for that site, or leave it empty" aria-label="API key for that site"></div></details>`
        : ""
    }</div>`;
  /** Fields a site form may send for each enabled site. */
  const siteFormFields = [...instances.keys()]
    .flatMap((name) => [`site.${name}`, `method.${name}`, `api_key.${name}`])
    .concat("other_site", "other_key");
  /**
   * The ticked sites of a site form, each by API key or sign-in, limited to the sites it offered.
   * A key typed into a site that was then unticked is ignored.
   */
  const readChoices = (form: URLSearchParams, offered: ReadonlySet<string>) => {
    for (const [name, value] of form) {
      if (name.startsWith("site.") && (value !== "yes" || !offered.has(name.slice(5))))
        throw new errors.InvalidRequest("Invalid connection.");
    }
    const apiKeys: { instance: string; apiKey: string; baseUrl: string }[] = [];
    const signIns: string[] = [];
    for (const instance of [...offered].sort()) {
      if (form.get(`site.${instance}`) !== "yes") continue;
      const method = logins.has(instance) ? (form.get(`method.${instance}`) ?? "login") : "key";
      if (method === "login") {
        signIns.push(instance);
        continue;
      }
      const apiKey = (form.get(`api_key.${instance}`) ?? "").trim();
      if (method !== "key" || apiKey.length > 4096 || /[\r\n]/.test(apiKey))
        throw new errors.InvalidRequest("Invalid connection.");
      if (!apiKey)
        throw new ConnectionProblem(
          `Paste your API key for ${siteName(instance)}, or untick it.`,
          "API key missing",
        );
      apiKeys.push({ instance, apiKey, baseUrl: instances.get(instance)! });
    }
    const address = (form.get("other_site") ?? "").trim();
    if (address) {
      let site = "";
      try {
        const url = new URL(/^https?:\/\//i.test(address) ? address : `https://${address}`);
        site = `${url.origin}${url.pathname.replace(/\/$/, "")}`;
      } catch {
        /* not an address */
      }
      const instance = [...hidden.keys()].find((name) => instances.get(name) === site);
      if (!instance || !offered.has(instance)) {
        throw new ConnectionProblem(
          `${address} is not one of the Galaxy sites this service connects to.`,
          "Site not available",
          { href: new URL("/support#request-site", resource).href, text: "Request a site" },
        );
      }
      const apiKey = (form.get("other_key") ?? "").trim();
      if (apiKey.length > 4096 || /[\r\n]/.test(apiKey))
        throw new errors.InvalidRequest("Invalid connection.");
      if (!apiKey && logins.has(instance)) signIns.push(instance);
      else if (!apiKey)
        throw new ConnectionProblem(`Paste your API key for ${address}.`, "API key missing");
      else if (!apiKeys.some((value) => value.instance === instance))
        apiKeys.push({ instance, apiKey, baseUrl: instances.get(instance)! });
    }
    return { apiKeys, signIns };
  };
  const managementActionStore = new store.adapter("ManagementAction");
  const clientNames = new Map(
    clients.map((client) => [client.client_id, client.client_name || client.client_id]),
  );
  const policy = interactionPolicy.base();
  policy
    .get("login")!
    .checks.add(
      new interactionPolicy.Check(
        "galaxy_connection",
        "Choose and authorize a Galaxy connection.",
        (ctx) => !ctx.oidc.result?.login,
      ),
    );
  const lifetime = 30 * 24 * 60 * 60;
  let provider: Provider;
  try {
    provider = new Provider(config.issuer, {
      adapter: store.adapter,
      clients: [
        ...clients.map((client): ClientMetadata => ({
          ...client,
          response_types: ["code"],
          grant_types: ["authorization_code", "refresh_token"],
          scope: "galaxy:full offline_access openid",
        })),
        {
          client_id: config.resourceClientId,
          client_secret: config.resourceClientSecret,
          response_types: [],
          grant_types: [],
          token_endpoint_auth_method: "client_secret_basic",
        },
      ],
      jwks: config.jwks,
      discovery: { introspection_endpoint_auth_methods_supported: ["client_secret_basic"] },
      cookies: {
        keys: config.cookieKeys,
        long: { httpOnly: true, sameSite: "lax", secure: issuer.protocol === "https:" },
        short: { httpOnly: true, sameSite: "lax", secure: issuer.protocol === "https:" },
      },
      interactions: { policy },
      pkce: { required: () => true },
      scopes: ["galaxy:full", "offline_access"],
      features: {
        // Use the provider's bounded, non-redirecting CIMD fetch and metadata validation.
        // Trust only Claude's published origin, not arbitrary client-supplied URLs.
        clientIdMetadataDocument: {
          enabled: true,
          ack: "draft-02",
          allowFetch: (_ctx, clientId) => isClaudeMetadataUrl(clientId),
          allowClient: (_ctx, client) =>
            isClaudeMetadataUrl(client.clientId) &&
            client.clientAuthMethod === "none" &&
            Boolean(client.grantTypes?.includes("authorization_code")) &&
            Boolean(
              client.grantTypes?.every((value) =>
                ["authorization_code", "refresh_token"].includes(value),
              ),
            ) &&
            Boolean(
              client.responseTypes?.length &&
              client.responseTypes.every((value) => value === "code"),
            ) &&
            Boolean(
              client.redirectUris?.length &&
              client.redirectUris.every(
                (value) => value === "https://claude.ai/api/mcp/auth_callback",
              ),
            ),
        },
        devInteractions: { enabled: false },
        userinfo: { enabled: false },
        revocation: { enabled: true },
        introspection: {
          enabled: true,
          allowedPolicy: (_ctx, client, token) =>
            client.clientId === config.resourceClientId &&
            client.clientAuthMethod === "client_secret_basic" &&
            token.kind === "AccessToken" &&
            token.aud === resource &&
            Boolean(token.accountId && token.grantId),
        },
        resourceIndicators: {
          enabled: true,
          defaultResource: () => resource,
          useGrantedResource: () => true,
          getResourceServerInfo: (_ctx, indicator) => {
            if (indicator !== resource) throw new errors.InvalidTarget();
            return {
              scope: "galaxy:full",
              audience: resource,
              accessTokenFormat: "opaque",
              accessTokenTTL: 600,
            };
          },
        },
      },
      ttl: {
        AccessToken: 600,
        AuthorizationCode: 60,
        RefreshToken: lifetime,
        Grant: lifetime,
        Session: 3600,
        Interaction: 600,
      },
      rotateRefreshToken: true,
      revokeGrantPolicy: () => true,
      // Our own explicit consent covers this connection's fixed 30-day grant, not a browser session.
      expiresWithSession: () => false,
      issueRefreshToken: (_ctx, client, source) =>
        client.grantTypeAllowed("refresh_token") && source.scopes.has("galaxy:full"),
      loadExistingGrant: async (ctx) => {
        const id = ctx.oidc.result?.consent?.grantId;
        return id ? provider.Grant.find(id) : undefined;
      },
      findAccount: async (_ctx, accountId) =>
        (await store.hasAccount(accountId))
          ? { accountId, claims: () => ({ sub: accountId }) }
          : undefined,
      renderError: (ctx) => {
        ctx.type = "text";
        ctx.body = "Authorization could not be completed. Start connecting again.";
      },
    });
  } catch (error) {
    await store.close();
    throw error;
  }
  provider.proxy = config.trustProxy === true;
  provider.maxIpsCount = 1;
  provider.silent = true;
  provider.on("server_error", () => console.error("Broker request failed."));
  provider.use(async (ctx, next) => {
    ctx.set("Cache-Control", "no-store");
    ctx.set("X-Content-Type-Options", "nosniff");
    ctx.set("Referrer-Policy", "no-referrer");
    ctx.set("X-Frame-Options", "DENY");
    if (ctx.path === "/readyz" && ctx.method === "GET") {
      try {
        await store.ready();
        ctx.body = { status: "ready" };
      } catch {
        ctx.status = 503;
        ctx.body = { status: "unavailable" };
      }
      return;
    }
    if (
      ctx.get("host") !== issuer.host ||
      (issuer.protocol === "https:" && ctx.protocol !== "https")
    ) {
      ctx.status = 400;
      ctx.body = "Invalid broker origin.";
      return;
    }
    if (ctx.path === "/auth" && ctx.method === "GET") {
      const params = new URLSearchParams(ctx.querystring);
      // OAuth scope is optional (RFC 6749 §3.3). Keep explicit/signed requests
      // unchanged; the default still requires the same explicit Galaxy consent.
      if (!params.has("scope") && !params.has("request") && !params.has("request_uri")) {
        params.set("scope", "galaxy:full");
        ctx.querystring = params.toString();
      }
    }
    const pageCsp =
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
    type SignIn = {
      /** The consent interaction being completed, or empty when changing an existing connection from the management page. */
      uid: string;
      manage?: { accountId: string; sourceGrant: string; targetGrant: string };
      apiKeys: { instance: string; apiKey: string; baseUrl: string }[];
      signedIn: { instance: string; baseUrl: string; login: LoginTokens }[];
      users: Record<string, string>;
      remaining: string[];
      /** "session" is the interactive sign-in of a two-step site, "authorize" the one whose code is exchanged. */
      step: "session" | "authorize" | "linking" | "returned";
      /** A sign-in Galaxy has not linked yet, kept while the person links it. */
      login?: LoginTokens;
      verifier?: string;
    };
    const continuePage = (target: string, text: string) => {
      ctx.type = "html";
      // Usually replaced at once by the next page; a slow connection shows this card with a manual link.
      ctx.body =
        `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="0;url=${escape(target)}"><title>${escape(text)}</title><style>${cardStyle}</style>` +
        `<main><h1>${escape(text)}</h1><p>This should take a moment. If nothing happens, continue here.</p><a class="button" href="${escape(target)}">Continue</a></main></html>`;
    };
    /** Galaxy's own account id for a key or a sign-in's access token. */
    const galaxyUser = async (
      baseUrl: string,
      headers: Record<string, string>,
      instance?: string,
    ) => {
      const response = await fetch(`${baseUrl}/api/users/current`, {
        headers: { ...headers, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok && headers.authorization) {
        // Galaxy accepts a sign-in only for an account that has used it on that site before.
        const message = await response.text().catch(() => "");
        if (/at least once/i.test(message)) throw new NotLinked();
        throw new errors.InvalidRequest("Galaxy identity could not be verified.");
      }
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        const host = new URL(baseUrl).host;
        throw new ConnectionProblem(
          `${host} did not accept this API key. Copy your key again from User → Preferences → Manage API Key on ${host}; keys from another Galaxy site do not work here.`,
          "API key not accepted",
        );
      }
      const user = JSON.parse(await identityBody(response)) as {
        id?: unknown;
        deleted?: unknown;
        is_anonymous?: unknown;
        email?: unknown;
      };
      if (typeof user.id !== "string" || !user.id || user.deleted || user.is_anonymous)
        throw new errors.InvalidRequest("Galaxy identity could not be verified.");
      const invited = instance === undefined ? undefined : hidden.get(instance)?.emails;
      if (
        invited &&
        !(typeof user.email === "string" && invited.has(user.email.trim().toLowerCase()))
      ) {
        throw new ConnectionProblem(
          `${new URL(baseUrl).host} is open to invited accounts only, and this account is not one of them. Nothing was saved.`,
          "Account not invited",
        );
      }
      return user.id;
    };
    /** The provider URL for the next site's sign-in, keeping the connection in progress for ten minutes. */
    const authorize = async (
      pending: Omit<SignIn, "step" | "verifier">,
      step?: "session" | "silent",
    ) => {
      const state = randomBytes(32).toString("base64url");
      const verifier = randomBytes(32).toString("base64url");
      const target = await logins.authorizationUrl(pending.remaining[0]!, {
        state,
        redirectUri: loginCallback,
        challenge: createHash("sha256").update(verifier).digest("base64url"),
        ...(step ? { step } : {}),
      });
      await signInStore.upsert(
        state,
        { ...pending, step: step === "session" ? "session" : "authorize", verifier },
        600,
      );
      return target;
    };
    /** Sends the browser to the next site's login provider. */
    const signInNext = async (pending: Omit<SignIn, "step" | "verifier">) => {
      const instance = pending.remaining[0]!;
      const target = await authorize(pending, logins.offline(instance) ? "session" : undefined);
      continuePage(target, `Signing in to ${new URL(instances.get(instance)!).host}…`);
    };
    const problem = (
      error: unknown,
      fallback: string,
      back?: string | { token: string },
      retry?: string,
    ) => {
      ctx.status = 400;
      ctx.type = "html";
      // A way back to the management page is a form POST, which needs a non-null Origin.
      if (back && typeof back !== "string") ctx.set("Referrer-Policy", "same-origin");
      ctx.body = problemPage(error, fallback, back, retry);
    };
    const managementError = () => {
      ctx.status = 400;
      ctx.type = "html";
      ctx.body = problemPage(
        new ConnectionProblem(
          "This connection-management link is invalid, expired or already used. Ask your AI assistant to “manage my Galaxy connections” for a new link.",
          "This link no longer works",
        ),
        "",
      );
    };
    const actionToken = async (payload: Record<string, string>) => {
      const token = randomBytes(32).toString("base64url");
      await managementActionStore.upsert(token, payload, 600);
      return token;
    };
    type Managed = { accountId: string; sourceGrant: string };
    type Target = Managed & { targetGrant: string };
    const manageStyle =
      baseStyle +
      [
        "main{max-width:640px;margin:0 auto}header{margin-bottom:24px}header .eyebrow{margin:0 0 4px;font-size:13px;color:var(--muted)}header p{color:var(--muted)}",
        "section,.empty{padding:24px;background:var(--card);border:1px solid var(--border);border-radius:12px;box-shadow:0 1px 2px var(--shadow)}section>p{margin:4px 0 16px;font-size:14px;color:var(--muted)}",
        ".notice{margin-bottom:16px;padding:12px 16px;border:1px solid var(--ok-line);border-radius:8px;background:var(--ok-bg);color:var(--ok);font-size:14px}",
        "ul{list-style:none;margin:0 0 16px;padding:0;border-top:1px solid var(--border)}li{display:flex;align-items:center;justify-content:space-between;gap:16px;margin:0;padding:12px 0;border-bottom:1px solid var(--border)}",
        "li>div:first-child{min-width:0;overflow-wrap:anywhere}li strong{font-weight:500}.status{margin-left:8px;font-size:13px;color:var(--muted)}.status.warn{color:var(--warn)}li a{font-size:13px;color:var(--muted)}",
        ".actions{display:flex;flex:none;gap:8px}.actions button,.add button{display:inline-block;width:auto;height:32px;margin:0;padding:0 12px;font-size:14px;line-height:30px}",
        ".leave{margin-top:24px;padding-top:16px;border-top:1px solid var(--border)}button.danger{display:inline-block;width:auto;margin:0;background:var(--card);color:var(--danger);border-color:var(--danger-line)}button.danger:hover{background:var(--danger-hover)}",
        "footer{margin-top:16px;font-size:13px;color:var(--muted)}@media(max-width:600px){body{padding:24px 12px}section{padding:16px}li{flex-direction:column;align-items:flex-start;gap:8px}}",
      ].join("");
    const actionButton = (token: string, text: string, className = "") =>
      `<form method="post" action="/connections/action"><input type="hidden" name="action_token" value="${token}"><button${className ? ` class="${className}"` : ""}>${escape(text)}</button></form>`;
    const clientLabelFor = (clientId: string) =>
      // As on the consent page: a Claude metadata URL is shown as its trusted origin.
      clientNames.get(clientId) || (isClaudeMetadataUrl(clientId) ? "claude.ai" : clientId);
    const methodLabel = ({ method, expired }: { method: "key" | "login"; expired: boolean }) =>
      expired ? "Sign-in expired" : method === "login" ? "Signed in with Keycloak" : "API key";
    const renderConnections = async ({ accountId, sourceGrant }: Managed, notice = "") => {
      const credential = await store.managedCredential(accountId, sourceGrant);
      let card = "";
      if (credential) {
        const target = { accountId, sourceGrant, targetGrant: credential.grantId };
        const sites = await Promise.all(
          credential.connections.map(async (connection) => {
            const { instance, baseUrl, expired } = connection;
            const change = await actionToken({ ...target, operation: "edit", instance });
            const remove = await actionToken({ ...target, operation: "remove", instance });
            return `<li><div><strong>${escape(siteName(instance))}</strong><span class="status${expired ? " warn" : ""}">${escape(methodLabel(connection))}</span><br><a href="${escape(baseUrl)}" target="_blank" rel="noopener noreferrer">${escape(baseUrl)}</a></div>
            <div class="actions">${actionButton(change, expired ? "Sign in again" : "Change", expired ? "" : "secondary")}${actionButton(remove, "Remove site", "secondary")}</div></li>`;
          }),
        );
        const addable =
          [...instances.keys()].some(
            (name) => !credential.connections.some((value) => value.instance === name),
          ) && credential.connections.length < MAX_CONNECTIONS;
        const add = addable
          ? actionButton(await actionToken({ ...target, operation: "edit" }), "Add a Galaxy site")
          : "";
        const revoke = await actionToken({ ...target, operation: "revoke" });
        card = `<section><h2>${escape(clientLabelFor(credential.clientId))}</h2><p>Can browse Galaxy data and run analyses. Expires on ${escape(new Date(credential.expiresAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }))}.</p><ul>${sites.join("")}</ul>
          <div class="add">${add}</div><div class="leave">${actionButton(revoke, "Disconnect this client", "danger")}</div></section>`;
      }
      ctx.set("Referrer-Policy", "same-origin");
      ctx.type = "html";
      ctx.body = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Manage Galaxy connections</title>
        <style>${manageStyle}</style>
        <main><header><p class="eyebrow">Galaxy MCP</p><h1>Manage connections</h1><p>This page was opened from an active plugin authorization. It does not use a browser login cookie, and API keys are never displayed.</p></header>
        ${notice ? `<div class="notice" role="status">${escape(notice)}</div>` : ""}
        ${card || '<div class="empty"><h2>No active connection</h2><p>This plugin authorization is no longer active. Reconnect Galaxy from your AI client when you want to use it again.</p></div>'}
        <footer><p>Each button is valid once for ten minutes. Use Change to switch a site to another account or a new API key; after creating a new key in Galaxy, delete the old one there. Removing a site or disconnecting does not delete anything in Galaxy.</p></footer></main></html>`;
    };
    /** The form for adding sites to a connection, or for changing how one of its sites is connected. */
    const renderEdit = async (target: Target, instance?: string) => {
      const credential = await store.managedCredential(target.accountId, target.sourceGrant);
      if (!credential || credential.grantId !== target.targetGrant)
        throw new errors.InvalidRequest("Connection is no longer available.");
      const connected = new Map(credential.connections.map((value) => [value.instance, value]));
      const names = instance ? [instance] : listed.filter((name) => !connected.has(name));
      const offered = instance
        ? names
        : [...names, ...[...hidden.keys()].filter((name) => !connected.has(name))];
      if (!offered.length || (instance && (!connected.has(instance) || !instances.has(instance))))
        throw new errors.InvalidRequest("Nothing to change.");
      const status = new Map(
        names.flatMap((name) =>
          connected.has(name) ? [[name, `Now: ${methodLabel(connected.get(name)!)}`] as const] : [],
        ),
      );
      const save = await actionToken({
        ...target,
        operation: "save",
        sites: offered.join(" "),
        ...(instance ? { instance } : {}),
      });
      const back = await actionToken({ ...target, operation: "view" });
      const client = clientLabelFor(credential.clientId);
      const title = instance ? `Change ${siteName(instance)}` : "Add a Galaxy site";
      const intro = instance
        ? `${logins.has(instance) ? "Sign in again, or paste an API key" : "Paste a new API key"}; use another account's key or sign-in to switch accounts.`
        : `Tick the sites to add. A connection holds up to ${MAX_CONNECTIONS} sites; this one has ${credential.connections.length}.`;
      ctx.set("Referrer-Policy", "same-origin");
      ctx.type = "html";
      ctx.body = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title>
        <style>${cardStyle}${formStyle}</style>
        <main><h1>${escape(title)}</h1><p>${escape(intro)}</p>
        <form method="post" action="/connections/save"><input type="hidden" name="action_token" value="${save}">${siteFields(names, { status, fixed: instance !== undefined, other: instance === undefined })}
        <label class="consent"><input type="checkbox" name="consent" value="yes" required>I allow ${escape(client)} to read my Galaxy data and run analyses on ${instance ? "this site" : "the sites I ticked"}.</label>
        <button>Save</button></form>
        <form method="post" action="/connections/action"><input type="hidden" name="action_token" value="${back}"><button class="secondary">Back to Manage connections</button></form>
        <p class="small">Keys and sign-ins are encrypted and shared only with the Galaxy MCP service, never with the AI client.</p></main></html>`;
    };
    /** Saves verified sites into the connection and shows the management page again. */
    const applyChanges = async (target: Target, connections: Connection[]) => {
      if (!(await store.updateConnections(target.accountId, target.targetGrant, connections)))
        throw new errors.InvalidRequest("Connection is no longer available.");
      await renderConnections(
        target,
        connections.length === 1
          ? `${siteName(connections[0]!.instance)} updated.`
          : "Galaxy sites updated.",
      );
    };
    if (ctx.path === "/management/ticket") {
      try {
        if (ctx.method !== "POST" || !ctx.is("application/x-www-form-urlencoded")) {
          ctx.status = 405;
          return;
        }
        const expected = `Basic ${Buffer.from(`${basicCredential(config.resourceClientId)}:${basicCredential(config.resourceClientSecret)}`).toString("base64")}`;
        if (!sameSecret(ctx.get("authorization"), expected)) {
          ctx.status = 401;
          return;
        }
        const form = await readForm(ctx.req, new Set(["token"]));
        const token = form.get("token");
        const access = token ? await provider.AccessToken.find(token) : undefined;
        const audiences = typeof access?.aud === "string" ? [access.aud] : access?.aud;
        if (
          !access?.accountId ||
          !access.grantId ||
          !audiences?.includes(resource) ||
          !access.isValid
        ) {
          ctx.status = 401;
          return;
        }
        const ticket = randomBytes(32).toString("base64url");
        await managementTicketStore.upsert(
          ticket,
          { accountId: access.accountId, sourceGrant: access.grantId },
          300,
        );
        ctx.body = { url: `${issuer.origin}/connections/${ticket}`, expires_in: 300 };
      } catch {
        managementError();
      }
      return;
    }
    if (ctx.path === "/connections" && ctx.method === "GET") {
      ctx.set("Content-Security-Policy", pageCsp);
      ctx.type = "html";
      ctx.body = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Manage Galaxy connections</title><style>${cardStyle}</style><main><h1>Manage Galaxy connections</h1><p>Ask your connected AI assistant to “manage my Galaxy connections.” It will create a private five-minute link using the plugin's current authorization. Browser cookies are not used.</p><p><a href="${escape(new URL("/support", resource).href)}">Get help</a></p></main></html>`;
      return;
    }
    const ticketMatch = /^\/connections\/([A-Za-z0-9_-]{43})$/.exec(ctx.path);
    if (ticketMatch) {
      ctx.set("Content-Security-Policy", pageCsp);
      try {
        if (ctx.method !== "GET" || !(await managementTicketStore.find(ticketMatch[1]!))) {
          managementError();
          return;
        }
        // Its form POST needs a non-null Origin, as on the consent page.
        ctx.set("Referrer-Policy", "same-origin");
        ctx.type = "html";
        ctx.body = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Open Galaxy connection management</title><style>${cardStyle}</style><main><h1>Manage Galaxy connections</h1><p>Continue to see and change the Galaxy sites this AI app can use. This private link works once and does not use a browser login cookie.</p><form method="post" action="/connections/start"><input type="hidden" name="ticket" value="${ticketMatch[1]}"><button class="button">Continue</button></form></main></html>`;
      } catch {
        managementError();
      }
      return;
    }
    if (ctx.path === "/connections/start" || ctx.path === "/connections/action") {
      ctx.set("Content-Security-Policy", pageCsp);
      try {
        if (
          ctx.method !== "POST" ||
          ctx.get("origin") !== issuer.origin ||
          !ctx.is("application/x-www-form-urlencoded") ||
          !(await store.rateLimit(ctx.ip || "unknown"))
        )
          throw new errors.InvalidRequest("Invalid management request.");
        if (ctx.path === "/connections/start") {
          const form = await readForm(ctx.req, new Set(["ticket"]));
          const ticket = form.get("ticket") || "";
          const saved = (await managementTicketStore.find(ticket)) as
            { accountId?: unknown; sourceGrant?: unknown } | undefined;
          if (typeof saved?.accountId !== "string" || typeof saved.sourceGrant !== "string")
            throw new errors.InvalidRequest("Invalid management request.");
          await managementTicketStore.consume(ticket);
          await renderConnections({ accountId: saved.accountId, sourceGrant: saved.sourceGrant });
        } else {
          const form = await readForm(ctx.req, new Set(["action_token"]));
          const token = form.get("action_token") || "";
          const saved = (await managementActionStore.find(token)) as
            | {
                accountId?: unknown;
                sourceGrant?: unknown;
                operation?: unknown;
                targetGrant?: unknown;
                instance?: unknown;
              }
            | undefined;
          if (
            typeof saved?.accountId !== "string" ||
            typeof saved.sourceGrant !== "string" ||
            typeof saved.operation !== "string"
          )
            throw new errors.InvalidRequest("Invalid management request.");
          await managementActionStore.consume(token);
          const managed = { accountId: saved.accountId, sourceGrant: saved.sourceGrant };
          if (saved.operation === "view") {
            await renderConnections(managed);
            return;
          }
          if (typeof saved.targetGrant !== "string")
            throw new errors.InvalidRequest("Connection is no longer available.");
          const target = { ...managed, targetGrant: saved.targetGrant };
          const instance = typeof saved.instance === "string" ? saved.instance : undefined;
          if (saved.operation === "edit") {
            await renderEdit(target, instance);
            return;
          }
          const changed =
            saved.operation === "revoke"
              ? await store.revokeCredential(saved.accountId, saved.targetGrant)
              : saved.operation === "remove" && instance
                ? await store.removeConnection(saved.accountId, saved.targetGrant, instance)
                : false;
          if (!changed) throw new errors.InvalidRequest("Connection is no longer available.");
          await renderConnections(
            managed,
            saved.operation === "remove" ? "Galaxy site removed." : "Connection revoked.",
          );
        }
      } catch {
        managementError();
      }
      return;
    }
    if (ctx.path === "/connections/save") {
      ctx.set("Content-Security-Policy", pageCsp);
      let back: { token: string } | undefined;
      try {
        if (
          ctx.method !== "POST" ||
          ctx.get("origin") !== issuer.origin ||
          !ctx.is("application/x-www-form-urlencoded") ||
          !(await store.rateLimit(ctx.ip || "unknown"))
        )
          throw new errors.InvalidRequest("Invalid management request.");
        const form = await readForm(
          ctx.req,
          new Set(["action_token", "consent", ...siteFormFields]),
        );
        const token = form.get("action_token") || "";
        const saved = (await managementActionStore.find(token)) as
          | {
              accountId?: unknown;
              sourceGrant?: unknown;
              operation?: unknown;
              targetGrant?: unknown;
              sites?: unknown;
              instance?: unknown;
            }
          | undefined;
        if (
          saved?.operation !== "save" ||
          typeof saved.accountId !== "string" ||
          typeof saved.sourceGrant !== "string" ||
          typeof saved.targetGrant !== "string" ||
          typeof saved.sites !== "string"
        )
          throw new errors.InvalidRequest("Invalid management request.");
        await managementActionStore.consume(token);
        const target = {
          accountId: saved.accountId,
          sourceGrant: saved.sourceGrant,
          targetGrant: saved.targetGrant,
        };
        const instance = typeof saved.instance === "string" ? saved.instance : undefined;
        back = {
          token: await actionToken({
            ...target,
            operation: "edit",
            ...(instance ? { instance } : {}),
          }),
        };
        const { apiKeys, signIns } = readChoices(form, new Set(saved.sites.split(" ")));
        if (form.get("consent") !== "yes" || (!apiKeys.length && !signIns.length)) {
          throw new ConnectionProblem(
            "Tick a site and allow access before saving.",
            "Nothing was changed",
          );
        }
        const credential = await store.managedCredential(target.accountId, target.sourceGrant);
        if (!credential || credential.grantId !== target.targetGrant)
          throw new errors.InvalidRequest("Connection is no longer available.");
        const added = [...apiKeys.map((value) => value.instance), ...signIns].filter(
          (name) => !credential.connections.some((value) => value.instance === name),
        );
        if (credential.connections.length + added.length > MAX_CONNECTIONS) {
          throw new ConnectionProblem(
            `A connection holds up to ${MAX_CONNECTIONS} sites. Remove a site first, or add fewer.`,
            "Too many sites",
          );
        }
        // Verify every key before signing in or saving anything.
        const users = Object.fromEntries(
          await Promise.all(
            apiKeys.map(async ({ instance: name, baseUrl, apiKey }) => [
              name,
              await galaxyUser(baseUrl, { "x-api-key": apiKey }, name),
            ]),
          ),
        );
        if (signIns.length)
          await signInNext({
            uid: "",
            manage: target,
            apiKeys,
            signedIn: [],
            users,
            remaining: signIns,
          });
        else await applyChanges(target, apiKeys);
      } catch (error) {
        if (!back) {
          managementError();
          return;
        }
        problem(error, "The change was not saved. Go back to try again.", back);
      }
      return;
    }
    if (
      ctx.path === "/interaction/keycloak/callback" ||
      ctx.path === "/interaction/keycloak/linked"
    ) {
      ctx.set("Content-Security-Policy", pageCsp);
      let back: string | undefined;
      let manage: Target | undefined;
      let retry: string | undefined;
      const progressOf = (pending: SignIn) => ({
        uid: pending.uid,
        ...(pending.manage ? { manage: pending.manage } : {}),
        apiKeys: pending.apiKeys,
        signedIn: pending.signedIn,
        users: pending.users,
        remaining: pending.remaining,
      });
      /** Asks Galaxy whose sign-in this is and carries on; one it has not linked yet is kept ten minutes while the person links it. */
      const signedIn = async (pending: ReturnType<typeof progressOf>, login: LoginTokens) => {
        const instance = pending.remaining[0]!;
        const baseUrl = instances.get(instance)!;
        let user: string;
        try {
          user = await galaxyUser(
            baseUrl,
            { authorization: `Bearer ${login.accessToken}` },
            instance,
          );
        } catch (error) {
          if (!(error instanceof NotLinked)) throw error;
          retry = randomBytes(32).toString("base64url");
          await signInStore.upsert(retry, { ...pending, step: "linking", login }, 600);
          const host = new URL(baseUrl).host;
          throw new ConnectionProblem(
            "A one-time step before you can connect.",
            `Link your ${host} account`,
            undefined,
            {
              host,
              href: `${baseUrl}/authnz/keycloak/login?redirect=true`,
              button: logins.signInButton(instance),
            },
          );
        }
        const next: SignIn = {
          uid: pending.uid,
          apiKeys: pending.apiKeys,
          step: "returned",
          remaining: pending.remaining.slice(1),
          signedIn: [...pending.signedIn, { instance, baseUrl, login }],
          users: { ...pending.users, [instance]: user },
        };
        if (manage) {
          // Management uses no cookie: the one-time state already ties this response to the change being made.
          const progress = {
            uid: "",
            manage,
            apiKeys: next.apiKeys,
            signedIn: next.signedIn,
            users: next.users,
            remaining: next.remaining,
          };
          if (progress.remaining.length) await signInNext(progress);
          else await applyChanges(manage, [...progress.apiKeys, ...progress.signedIn]);
          return;
        }
        const resume = randomBytes(32).toString("base64url");
        await signInStore.upsert(resume, next, 600);
        // The interaction cookie is scoped to the interaction's path, so the same browser has to return there.
        ctx.status = 303;
        ctx.redirect(
          `${issuer.origin}/interaction/${encodeURIComponent(pending.uid)}/galaxy-login?state=${resume}`,
        );
      };
      try {
        if (ctx.path === "/interaction/keycloak/linked") {
          if (ctx.method !== "POST") {
            ctx.status = 405;
            return;
          }
          if (!(await store.rateLimit(ctx.ip || "unknown"))) {
            ctx.status = 429;
            ctx.body = "Too many attempts. Try again later.";
            return;
          }
          const state = (await readForm(ctx.req, new Set(["state"]))).get("state") || "";
          const pending = (await signInStore.find(state)) as
            (SignIn & { consumed?: number }) | undefined;
          if (!pending || pending.consumed || pending.step !== "linking" || !pending.login)
            throw new errors.InvalidRequest("Invalid sign-in.");
          await signInStore.consume(state);
          if (pending.manage) manage = pending.manage;
          else back = `/interaction/${encodeURIComponent(pending.uid)}`;
          // Access tokens last minutes, and linking may have taken longer.
          const login =
            pending.login.expiresAt - Date.now() < 60_000
              ? await logins.refresh(pending.remaining[0]!, pending.login.refreshToken)
              : pending.login;
          await signedIn(progressOf(pending), login);
          return;
        }
        if (ctx.method !== "GET") {
          ctx.status = 405;
          return;
        }
        if (!(await store.rateLimit(ctx.ip || "unknown"))) {
          ctx.status = 429;
          ctx.body = "Too many attempts. Try again later.";
          return;
        }
        const params = new URLSearchParams(ctx.querystring);
        const state = params.get("state") || "";
        const pending = (await signInStore.find(state)) as
          (SignIn & { consumed?: number }) | undefined;
        if (
          !pending ||
          pending.consumed ||
          !["session", "authorize"].includes(pending.step) ||
          !pending.verifier
        )
          throw new errors.InvalidRequest("Invalid sign-in.");
        // Each provider response is used once, whatever happens next.
        await signInStore.consume(state);
        if (pending.manage) manage = pending.manage;
        else back = `/interaction/${encodeURIComponent(pending.uid)}`;
        const instance = pending.remaining[0]!;
        const baseUrl = instances.get(instance)!;
        const code = params.get("code");
        if (params.get("error") || !(code || pending.step === "session")) {
          throw new ConnectionProblem(
            `Signing in to ${new URL(baseUrl).host} was not completed. Go back to try again.`,
          );
        }
        if (pending.step === "session") {
          // The provider session is open. The silent sign-in that follows asks for offline access.
          ctx.status = 303;
          ctx.redirect(await authorize(progressOf(pending), "silent"));
          return;
        }
        await signedIn(
          progressOf(pending),
          await logins.exchange(instance, {
            code: code!,
            verifier: pending.verifier,
            redirectUri: loginCallback,
          }),
        );
      } catch (error) {
        const returnTo = manage
          ? { token: await actionToken({ ...manage, operation: "view" }) }
          : back;
        problem(
          error,
          returnTo
            ? "Signing in was not completed. Go back to try again."
            : "Signing in was not completed. Start connecting again from your AI app.",
          returnTo,
          retry,
        );
      }
      return;
    }
    const match = /^\/interaction\/([A-Za-z0-9_-]+)(\/galaxy-login)?$/.exec(ctx.path);
    if (match) {
      ctx.set("Content-Security-Policy", pageCsp);
      let back: string | undefined;
      try {
        if (!["GET", "POST"].includes(ctx.method) || (match[2] && ctx.method !== "GET")) {
          ctx.status = 405;
          return;
        }
        if (!(await store.rateLimit(ctx.ip || "unknown"))) {
          ctx.status = 429;
          ctx.body = "Too many attempts. Try again later.";
          return;
        }
        const details = await provider.interactionDetails(ctx.req, ctx.res);
        if (details.uid !== match[1] || !["login", "consent"].includes(details.prompt.name))
          throw new errors.InvalidRequest("Invalid interaction.");
        // Once the form has been shown, a failed submission or sign-in can return to it.
        if (ctx.method === "POST" || match[2])
          back = `/interaction/${encodeURIComponent(details.uid)}`;
        const clientId = String(details.params.client_id);
        const client = await provider.Client.find(clientId);
        if (!client || clientId === config.resourceClientId)
          throw new errors.InvalidRequest("Invalid client.");
        // A fetched name is self-asserted; show the trusted metadata origin instead.
        const clientLabel = isClaudeMetadataUrl(clientId)
          ? "claude.ai"
          : client.clientName || clientId;
        const callbackHost = new URL(String(details.params.redirect_uri)).hostname;
        // Only the provider's validated interaction may supply a return location.
        const returnTo = new URL(details.returnTo);
        if (
          returnTo.origin !== issuer.origin ||
          returnTo.pathname !== `/auth/${details.uid}` ||
          returnTo.search ||
          returnTo.hash
        ) {
          throw new errors.InvalidRequest("Invalid return location.");
        }
        const finish = async (result: Parameters<Provider["interactionResult"]>[2]) => {
          await provider.interactionResult(ctx.req, ctx.res, result, {
            mergeWithLastSubmission: false,
          });
          // End the form submission before OAuth redirects; keep form-action restricted to this origin.
          continuePage(returnTo.href, "Finishing your Galaxy connection…");
        };
        /** Saves the complete, verified set of sites as one grant and returns to the AI app. */
        const complete = async (connections: Connection[], users: Record<string, string>) => {
          connections.sort((a, b) => a.instance.localeCompare(b.instance));
          const identities = connections.map(({ instance, baseUrl }) => [baseUrl, users[instance]]);
          const accountId = createHash("sha256")
            .update(JSON.stringify(identities))
            .digest("base64url");
          const grant = new provider.Grant({ accountId, clientId });
          grant.exp = Math.floor(Date.now() / 1000) + lifetime;
          grant.addResourceScope(resource, "galaxy:full");
          grant.addOIDCScope("galaxy:full offline_access openid");
          const grantId = await grant.save();
          try {
            await store.saveCredential(
              grantId,
              {
                accountId,
                clientId,
                audience: resource,
                instance: connections[0]!.instance,
                connections,
              },
              grant.exp! * 1000,
            );
            await finish({
              login: { accountId, remember: false },
              consent: { grantId },
            });
          } catch (error) {
            await grant.destroy();
            throw error;
          }
        };
        if (match[2]) {
          // Back from a site's login provider, in the browser that started connecting.
          const state = new URLSearchParams(ctx.querystring).get("state") || "";
          const pending = (await signInStore.find(state)) as
            (SignIn & { consumed?: number }) | undefined;
          if (
            !pending ||
            pending.consumed ||
            pending.step !== "returned" ||
            pending.uid !== details.uid
          )
            throw new errors.InvalidRequest("Invalid sign-in.");
          await signInStore.consume(state);
          const progress = {
            uid: pending.uid,
            apiKeys: pending.apiKeys,
            signedIn: pending.signedIn,
            users: pending.users,
            remaining: pending.remaining,
          };
          if (progress.remaining.length) await signInNext(progress);
          else await complete([...progress.apiKeys, ...progress.signedIn], progress.users);
          return;
        }
        if (ctx.method === "GET") {
          // Native form POSTs need a non-null Origin; still send no referrer cross-origin.
          ctx.set("Referrer-Policy", "same-origin");
          const csrf = randomBytes(32).toString("base64url");
          await formStore.upsert(csrf, { uid: details.uid }, 600);
          const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(callbackHost);
          const client = escape(clientLabel);
          ctx.type = "html";
          ctx.body = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect Galaxy</title>
            <style>${cardStyle}${formStyle}</style>
            <main><h1>Connect Galaxy</h1><p><strong>${client}</strong> wants to read your Galaxy data and run analyses for you. Tick the Galaxy sites to connect.</p>
            <form method="post" action="/interaction/${escape(details.uid)}"><input type="hidden" name="csrf" value="${csrf}">${siteFields(listed, { other: true })}
            <label class="consent"><input type="checkbox" name="consent" value="yes" required>I allow ${client} to read my Galaxy data and run analyses on the sites I ticked.</label>
            <button name="action" value="connect">Connect Galaxy</button><button name="action" value="cancel" formnovalidate>Cancel</button></form>
            <p class="small">Afterwards you return to <strong>${loopback ? `${client} on this computer (${escape(callbackHost)})` : escape(callbackHost)}</strong>. Keys and sign-ins are encrypted and shared only with the Galaxy MCP service, never with ${client}.</p>
            <details class="more"><summary>More about this connection</summary>
            <p>A connection can include up to ${MAX_CONNECTIONS} sites. Each key belongs to its own site; do not reuse a key on another server.</p>
            <p>Keys and sign-ins are kept for this connection for up to 30 days. Revoking the connection removes them; simply removing an app may not send a revocation request. Your Galaxy accounts and data are not deleted. To immediately disable a key, revoke it in Galaxy.</p>
            <p>Later, ask your connected assistant to “manage my Galaxy connections” to add or remove a site, switch accounts, replace a key or disconnect. It will create a private management link. <a href="/connections">Learn about connection management</a>.</p>
            <p>Missing your Galaxy site? <a href="${escape(new URL("/support#request-site", resource).href)}" target="_blank" rel="noopener noreferrer">Request a site on GitHub</a>. Requests are public and reviewed before a site is enabled. Never post API keys, passwords or private data.</p>
            </details>
            <p class="small">Only connect clients you trust.</p></main></html>`;
          return;
        }
        if (ctx.get("origin") !== issuer.origin || !ctx.is("application/x-www-form-urlencoded"))
          throw new errors.InvalidRequest("Invalid form origin.");
        const form = await readForm(
          ctx.req,
          new Set(["csrf", "consent", "action", ...siteFormFields]),
        );
        const csrf = form.get("csrf") || "";
        if ((await formStore.find(csrf))?.uid !== details.uid)
          throw new errors.InvalidRequest("Invalid form token.");
        await formStore.consume(csrf);
        if (form.get("action") === "cancel") {
          await finish({ error: "access_denied" });
          return;
        }
        if (form.get("consent") !== "yes" || form.get("action") !== "connect")
          throw new errors.InvalidRequest("Invalid connection.");
        const { apiKeys, signIns } = readChoices(form, new Set(instances.keys()));
        const sites = apiKeys.length + signIns.length;
        if (!sites)
          throw new ConnectionProblem(
            "Tick at least one Galaxy site, then connect.",
            "No site chosen",
          );
        if (sites > MAX_CONNECTIONS) throw new errors.InvalidRequest("Invalid connection.");
        // Verify every key before creating any grant or signing in; a failed site never yields partial consent.
        const users = Object.fromEntries(
          await Promise.all(
            apiKeys.map(async ({ instance, baseUrl, apiKey }) => [
              instance,
              await galaxyUser(baseUrl, { "x-api-key": apiKey }, instance),
            ]),
          ),
        );
        if (signIns.length)
          await signInNext({ uid: details.uid, apiKeys, signedIn: [], users, remaining: signIns });
        else await complete(apiKeys, users);
      } catch (error) {
        ctx.respond = true;
        ctx.status = 400;
        ctx.type = "html";
        ctx.body = problemPage(
          error,
          back
            ? "Connection was not completed. Go back to try again."
            : "Connection was not completed. Start connecting again from your AI app.",
          back,
        );
      }
      return;
    }
    await next();
    const oidc = (ctx as KoaContextWithOIDC).oidc;
    if (
      oidc?.route === "introspection" &&
      ctx.body &&
      typeof ctx.body === "object" &&
      "active" in ctx.body &&
      ctx.body.active === true
    ) {
      const token = oidc.accessToken;
      const credential = token?.grantId ? await store.freshCredential(token.grantId) : undefined;
      const connections = credential && usableConnections(credential.connections);
      // A site whose sign-in ended stays in the grant until the user signs in again from the management page,
      // so the grant remains active, and manageable, even when every site needs signing in again.
      const signInNeeded =
        credential?.connections.filter((value) => "login" in value && value.login.expired) ?? [];
      if (
        oidc.client?.clientId !== config.resourceClientId ||
        !credential ||
        !token ||
        credential.accountId !== token.accountId ||
        credential.clientId !== token.clientId ||
        credential.audience !== token.aud ||
        !credential.connections.length ||
        credential.connections.some((value) => value.baseUrl !== instances.get(value.instance))
      ) {
        ctx.body = { active: false };
      } else {
        Object.assign(ctx.body, {
          galaxy_connections: connections!.map((value) =>
            value.tokenType === "bearer"
              ? { instance: value.instance, access_token: value.apiKey, url: value.baseUrl }
              : { instance: value.instance, api_key: value.apiKey, url: value.baseUrl },
          ),
          ...(signInNeeded.length && {
            galaxy_sign_in_needed: signInNeeded.map(({ instance, baseUrl }) => ({
              instance,
              url: baseUrl,
            })),
          }),
        });
      }
    }
  });
  try {
    await store.cleanup();
  } catch (error) {
    await store.close();
    throw error;
  }
  const cleanup = setInterval(() => {
    void store.cleanup().catch(() => console.error("Broker cleanup failed."));
  }, 60000);
  cleanup.unref();
  return {
    provider,
    callback: provider.callback(),
    async close() {
      clearInterval(cleanup);
      await store.close();
    },
  };
}
