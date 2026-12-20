// The broker test harness: a fake Galaxy, a browser with cookies, and the OAuth steps of connecting.

import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";

import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, inject } from "vitest";

import { createBroker, type BrokerConfig } from "../../apps/broker/src/broker.js";

export const resource = "http://127.0.0.1/mcp";
export const callback = "http://127.0.0.1/callback";
export const keys = { us: "fixture-alice-us-key", eu: "fixture-bob-eu-key" };
export const otherClientSecret = "fixture-other-confidential-client-secret";
export const apiRequests: string[] = [];
// Access tokens a signed-in site accepts, mapped to the Galaxy account; null is a sign-in Galaxy has not linked yet.
export const bearerUsers = new Map<string, string | null>();
export let databaseUrl: string;
export let galaxy: Server;
export let server: Server;
export let broker: Awaited<ReturnType<typeof createBroker>>;
export let config: BrokerConfig;
export let handler: RequestListener = (_req, res) => {
  res.writeHead(503).end();
};
export let database: pg.Pool;

export function address(server: Server) {
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
export async function close(server: Server | undefined) {
  if (!server?.listening) return;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

export class Browser {
  cookies = new Map<string, string>();
  async request(url: string, init: RequestInit = {}) {
    expect(new URL(url).origin).toBe(config.issuer);
    const headers = new Headers(init.headers);
    headers.set("cookie", [...this.cookies].map(([key, value]) => `${key}=${value}`).join("; "));
    const response = await fetch(url, { ...init, headers, redirect: "manual" });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";")[0]!;
      const split = pair.indexOf("=");
      this.cookies.set(pair.slice(0, split), pair.slice(split + 1));
    }
    return response;
  }
}

export async function authorization(
  client = "client-a",
  overrides: Record<string, string | undefined> = {},
  browser = new Browser(),
) {
  const verifier = randomBytes(32).toString("base64url");
  const params = new URLSearchParams({
    client_id: client,
    redirect_uri: callback,
    response_type: "code",
    scope: "galaxy:full offline_access",
    resource,
    state: "fixture-state",
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  });
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) params.delete(name);
    else params.set(name, value);
  }
  const start = await browser.request(`${config.issuer}/auth?${params}`);
  expect(start.status).toBe(303);
  const location = new URL(start.headers.get("location")!, config.issuer).href;
  expect(location).toContain("/interaction/");
  const form = await browser.request(location);
  expect(form.status).toBe(200);
  expect(form.headers.get("referrer-policy")).toBe("same-origin");
  const html = await form.text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
  expect(csrf).toBeTruthy();
  return { browser, location, csrf: csrf!, verifier, client, html };
}

/**
 * The fields a person sends by ticking sites: "api_key.<site>" with a key ticks that site and uses the key,
 * "login.<site>" ticks it and chooses to sign in. Other fields pass through unchanged.
 */
export function ticked(fields: Record<string, string>) {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(fields)) {
    if (name.startsWith("login.")) {
      result[`site.${name.slice(6)}`] = "yes";
      result[`method.${name.slice(6)}`] = "login";
      continue;
    }
    result[name] = value;
    if (name.startsWith("api_key.") && value) {
      result[`site.${name.slice(8)}`] = "yes";
      result[`method.${name.slice(8)}`] = "key";
    }
  }
  return result;
}

export async function consent(
  auth: Awaited<ReturnType<typeof authorization>>,
  instance: "us" | "eu" = "us",
  changes: Record<string, string> = {},
) {
  return auth.browser.request(auth.location, {
    method: "POST",
    headers: { origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(
      ticked({
        csrf: auth.csrf,
        [`api_key.${instance}`]: keys[instance],
        consent: "yes",
        action: "connect",
        ...changes,
      }),
    ),
  });
}

export async function resume(auth: Awaited<ReturnType<typeof authorization>>, response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("content-security-policy")).toContain("form-action 'self'");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  const html = await response.text();
  expect(html).not.toMatch(/fixture-.*-key|<script|<form/);
  const target = /http-equiv="refresh" content="0;url=([^"]+)"/.exec(html)?.[1];
  expect(target).toBe(auth.location.replace("/interaction/", "/auth/"));
  expect(html).toContain(`href="${target}"`);
  return auth.browser.request(target!);
}

export async function codeFor(
  instance: "us" | "eu" = "us",
  client = "client-a",
  browser?: Browser,
  parameters: Record<string, string | undefined> = {},
  connectionFields?: Record<string, string>,
) {
  const auth = await authorization(client, parameters, browser);
  let response = await resume(
    auth,
    await (connectionFields
      ? auth.browser.request(auth.location, {
          method: "POST",
          headers: { origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams(
            ticked({ csrf: auth.csrf, consent: "yes", action: "connect", ...connectionFields }),
          ),
        })
      : consent(auth, instance)),
  );
  for (let step = 0; step < 10; step++) {
    if (response.status === 200) {
      const html = await response.text();
      expect(response.headers.get("content-security-policy") || "").not.toContain(
        "form-action 'self'",
      );
      const action = /<form[^>]*action="([^"]+)"/.exec(html)?.[1];
      expect(action).toBeTruthy();
      expect(new URL(action!, config.issuer).pathname).toBe("/session/end/confirm");
      const body = new URLSearchParams();
      for (const field of html.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g))
        body.set(field[1]!, field[2]!);
      response = await auth.browser.request(new URL(action!, config.issuer).href, {
        method: "POST",
        headers: { origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
        body,
      });
      continue;
    }
    expect(response.status, await response.clone().text()).toBe(303);
    const location = new URL(response.headers.get("location")!, config.issuer);
    if (location.origin !== config.issuer) {
      expect(location.origin + location.pathname).toBe(parameters.redirect_uri || callback);
      expect(location.searchParams.get("state")).toBe("fixture-state");
      expect(location.searchParams.get("iss")).toBe(config.issuer);
      expect(location.searchParams.get("error")).toBeNull();
      const code = location.searchParams.get("code");
      expect(code).toBeTruthy();
      return { ...auth, code: code! };
    }
    response = await auth.browser.request(location.href);
  }
  throw new Error("Authorization did not finish.");
}

export async function tokenRequest(form: Record<string, string>) {
  return fetch(`${config.issuer}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  });
}
export async function exchange(
  auth: Awaited<ReturnType<typeof codeFor>>,
  overrides: Record<string, string> = {},
) {
  return tokenRequest({
    client_id: auth.client,
    grant_type: "authorization_code",
    code: auth.code,
    code_verifier: auth.verifier,
    redirect_uri: callback,
    resource,
    ...overrides,
  });
}
export interface Tokens {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scope?: string;
}
export async function tokens(instance: "us" | "eu" = "us", client = "client-a") {
  const response = await exchange(await codeFor(instance, client));
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(JSON.stringify(body)).not.toMatch(/fixture-.*-key/);
  expect(body).toMatchObject({ token_type: "Bearer", expires_in: 600 });
  expect(body.refresh_token).toBeTruthy();
  return body as Tokens;
}
export async function introspect(
  token: string,
  client = config.resourceClientId,
  secret = config.resourceClientSecret,
) {
  const form = new URLSearchParams({ token });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (secret)
    headers.authorization = `Basic ${Buffer.from(`${client}:${secret}`).toString("base64")}`;
  else form.set("client_id", client);
  return fetch(`${config.issuer}/token/introspection`, { method: "POST", headers, body: form });
}

export async function managementLink(token: string) {
  return fetch(`${config.issuer}/management/ticket`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${config.resourceClientId}:${config.resourceClientSecret}`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ token }),
  });
}

/** Opens the management page for an access token's grant and returns its HTML. */
export async function managementPage(token: string, browser = new Browser()) {
  const link = (await (await managementLink(token)).json()) as { url: string };
  const ticket = /name="ticket" value="([^"]+)"/.exec(
    await (await browser.request(link.url)).text(),
  )![1]!;
  const page = await browser.request(`${config.issuer}/connections/start`, {
    method: "POST",
    headers: { origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ticket }),
  });
  expect(page.status).toBe(200);
  return page.text();
}

/** The one-time token of the form whose button reads `text`. */
export function buttonToken(html: string, text: string) {
  return new RegExp(
    `name="action_token" value="([^"]+)"><button[^>]*>${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</button>`,
  ).exec(html)?.[1];
}

export async function managementPost(
  path: "action" | "save",
  fields: Record<string, string>,
  browser = new Browser(),
) {
  return browser.request(`${config.issuer}/connections/${path}`, {
    method: "POST",
    headers: { origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(ticked(fields)),
  });
}

/** Starts the fake Galaxy and a broker for the calling test file; tests share them. */
export function useBroker() {
  beforeAll(async () => {
    databaseUrl = inject("brokerDatabaseUrl");
    galaxy = createServer((req, res) => {
      const path = new URL(req.url!, "http://fixture").pathname;
      if (path.startsWith("/signin/")) {
        const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
        apiRequests.push(
          `${req.method} ${path} bearer:${token} key:${req.headers["x-api-key"] ?? ""}`,
        );
        res.setHeader("content-type", "application/json");
        const user = bearerUsers.get(token);
        if (user === null) {
          res.writeHead(401).end(
            JSON.stringify({
              err_msg:
                "Cannot locate user by access token. The user should log into Galaxy at least once with this OIDC provider.",
            }),
          );
          return;
        }
        if (!user || req.headers["x-api-key"]) {
          res.writeHead(401).end(JSON.stringify({ err_msg: "Invalid access token." }));
          return;
        }
        if (path.endsWith("/api/users/current"))
          res.end(JSON.stringify({ id: user, deleted: false }));
        else if (path.endsWith("/api/histories"))
          res.end(
            JSON.stringify([{ id: "history-test", name: "Signed-in test history", state: "ok" }]),
          );
        else res.writeHead(404).end("{}");
        return;
      }
      const instance = path.startsWith("/us/") ? "us" : "eu";
      apiRequests.push(`${req.method} ${path} ${req.headers["x-api-key"]}`);
      res.setHeader("content-type", "application/json");
      if (req.method !== "GET" || req.headers["x-api-key"] !== keys[instance]) {
        res.writeHead(401).end("{}");
        return;
      }
      if (path.endsWith("/api/users/current"))
        res.end(
          JSON.stringify({
            id: "same-id-on-two-instances",
            email: `${instance}-user@example.org`,
            deleted: false,
          }),
        );
      else if (path.endsWith("/api/histories"))
        res.end(
          JSON.stringify([
            { id: `history-${instance}`, name: `Private ${instance} history`, state: "ok" },
          ]),
        );
      else if (path.endsWith("/api/invocations/run-1/jobs_summary"))
        res.end(JSON.stringify({ states: { ok: 1 }, populated_state: "ok" }));
      else if (path.endsWith("/api/invocations/run-1"))
        res.end(
          JSON.stringify({ id: "run-1", state: "scheduled", history_id: `history-${instance}` }),
        );
      else res.writeHead(404).end("{}");
    });
    galaxy.listen(0, "127.0.0.1");
    await once(galaxy, "listening");
    server = createServer((req, res) => handler(req, res));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const signingKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
      format: "jwk",
    });
    config = {
      issuer: address(server),
      resource,
      databaseUrl,
      encryptionKey: randomBytes(32),
      cookieKeys: [randomBytes(32).toString("hex")],
      jwks: { keys: [{ ...signingKey, kid: "fixture-signing", alg: "RS256", use: "sig" }] },
      resourceClientId: "galaxy-resource",
      resourceClientSecret: randomBytes(32).toString("hex"),
      clients: [
        ...["client-a", "client-b"].map((client_id): BrokerConfig["clients"][number] => ({
          client_id,
          application_type: "native",
          redirect_uris: [callback],
          token_endpoint_auth_method: "none",
        })),
        {
          client_id: "other-confidential",
          client_secret: otherClientSecret,
          application_type: "native",
          redirect_uris: [callback],
          token_endpoint_auth_method: "client_secret_basic",
        },
      ],
      instances: { us: `${address(galaxy)}/us`, eu: `${address(galaxy)}/eu` },
      allowLoopback: true,
    };
    broker = await createBroker(config);
    handler = broker.callback;
    database = new pg.Pool({ connectionString: databaseUrl });
  }, 60000);

  beforeEach(async () => {
    await database.query("DELETE FROM galaxy_broker_limits");
  });

  afterAll(async () => {
    // The broker only ever reads from Galaxy.
    expect(apiRequests.every((request) => request.startsWith("GET "))).toBe(true);
    await close(server);
    await broker?.close();
    await database?.end();
    await close(galaxy);
  }, 30000);
}

/** Replaces the running broker, by default with the shared configuration. */
export async function restartBroker(settings: BrokerConfig = config) {
  await broker.close();
  broker = await createBroker(settings);
  handler = broker.callback;
}
