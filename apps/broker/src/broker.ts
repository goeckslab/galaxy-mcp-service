import {
  Provider,
  errors,
  interactionPolicy,
  type ClientMetadata,
  type KoaContextWithOIDC,
} from "oidc-provider";

import {
  geminiCallback,
  isAllowedMetadataClient,
  isClaudeMetadataUrl,
  isGeminiCallback,
} from "./clients.js";
import { checkConfig, type BrokerConfig } from "./config.js";
import { createConsent } from "./consent.js";
import { createGalaxyLogins } from "./galaxy-login.js";
import { logFault } from "./faults.js";
import { pageCsp } from "./http.js";
import { createManagement, type Action } from "./management.js";
import { createSignIn, type Managed, type SignIn } from "./sign-in.js";
import { createSites } from "./sites.js";
import { createStore, records, usableConnections } from "./store.js";

export type { BrokerConfig } from "./config.js";

/** Seconds a connection lasts: its grant and refresh token. */
const lifetime = 30 * 24 * 60 * 60;

export async function createBroker(config: BrokerConfig) {
  const { allowLoopback, issuer, resource, clients, instances, hidden } = checkConfig(config);
  const logins = createGalaxyLogins(config.galaxyLogins ?? {}, instances, { allowLoopback });
  const sites = createSites(instances, hidden, logins, resource);
  const store = await createStore(
    config.databaseUrl,
    {
      encryption: config.encryptionKey,
      previous: config.previousEncryptionKeys,
      lookup: config.lookupKey,
    },
    logins.refresh,
  );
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
          ack: "draft-03",
          allowFetch: (_ctx, clientId) => isClaudeMetadataUrl(clientId),
          allowClient: (_ctx, client) => isAllowedMetadataClient(client),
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

  // Callbacks match exactly, except Gemini's, which end in an ID of each user's own.
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called on its client below
  const matchesExactly = provider.Client.prototype.redirectUriAllowed;
  provider.Client.prototype.redirectUriAllowed = function (value) {
    return this.redirectUris?.includes(geminiCallback)
      ? isGeminiCallback(value)
      : matchesExactly.call(this, value);
  };

  const signIns = records<SignIn>(new store.adapter("GalaxySignIn"), 600);
  // The two flows call into each other: a change on the management page may need sign-ins, and the
  // last sign-in of such a change saves it there.
  const management = createManagement({
    provider,
    store,
    sites,
    tickets: records<Managed>(new store.adapter("ManagementTicket"), 300),
    actions: records<Action>(new store.adapter("ManagementAction"), 600),
    issuerOrigin: issuer.origin,
    resource,
    resourceClient: { id: config.resourceClientId, secret: config.resourceClientSecret },
    clientNames,
    signInNext: (ctx, pending) => signIn.next(ctx, pending),
  });
  const signIn = createSignIn({
    logins,
    sites,
    signIns,
    issuerOrigin: issuer.origin,
    // Under /interaction/, which the proxy already sends to the broker.
    loginCallback: `${issuer.origin}/interaction/keycloak/callback`,
    rateLimit: (ip) => store.rateLimit(ip),
    applyChanges: management.applyChanges,
    manageBack: management.viewToken,
  });
  const consent = createConsent({
    provider,
    store,
    sites,
    forms: records<{ uid: string }>(new store.adapter("LoginForm"), 600),
    signIns,
    issuerOrigin: issuer.origin,
    resource,
    resourceClientId: config.resourceClientId,
    clientNames,
    lifetime,
    signInNext: signIn.next,
  });

  /** The broker's own page for a request; undefined for the OAuth provider's routes. */
  const pageFor = (ctx: KoaContextWithOIDC) => {
    const { path } = ctx;
    if (path === "/connections" && ctx.method === "GET") return () => management.info(ctx);
    const ticket = /^\/connections\/([A-Za-z0-9_-]{43})$/.exec(path)?.[1];
    if (ticket) return () => management.open(ctx, ticket);
    if (path === "/connections/start" || path === "/connections/action")
      return () => management.action(ctx);
    if (path === "/connections/save") return () => management.save(ctx);
    if (path === "/interaction/keycloak/callback" || path === "/interaction/keycloak/linked")
      return () => signIn.returned(ctx);
    const interaction = /^\/interaction\/([A-Za-z0-9_-]+)(\/galaxy-login)?$/.exec(path);
    if (interaction) return () => consent(ctx, interaction[1]!, Boolean(interaction[2]));
    return undefined;
  };

  provider.proxy = config.trustProxy === true;
  provider.maxIpsCount = 1;
  provider.silent = true;
  provider.on("server_error", (_ctx, error) => logFault("OAuth request", error));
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

    const oidcCtx = ctx as KoaContextWithOIDC;
    if (ctx.path === "/management/ticket") return management.ticket(oidcCtx);
    const page = pageFor(oidcCtx);
    if (page) {
      ctx.set("Content-Security-Policy", pageCsp);
      return page();
    }

    await next();
    const oidc = oidcCtx.oidc;
    const body: unknown = ctx.body;
    if (
      oidc?.route === "introspection" &&
      typeof body === "object" &&
      body !== null &&
      "active" in body &&
      body.active === true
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
        Object.assign(body, {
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
    void store.cleanup().catch((error: unknown) => logFault("cleanup", error));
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
