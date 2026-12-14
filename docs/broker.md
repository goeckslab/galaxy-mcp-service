# Galaxy credential broker

The broker is a separate OAuth authorization server for the Galaxy MCP service. It lets a user authorize one or more approved Galaxy servers with their own server-specific API keys. The AI client receives opaque OAuth tokens, not Galaxy keys. The MCP resource server retrieves the authorized credentials through authenticated token introspection.

This guide is for operators configuring or maintaining the authorization service. It owns the credential, consent and token contracts; use the [AWS guide](aws-deployment.md) for setup and the [operations runbook](operations.md) for releases. Users connecting an account should use the [Galaxy plugin installation guide](https://github.com/galaxyproject/galaxy-hosted-plugin).

The implementation uses pinned `oidc-provider` for OAuth and PostgreSQL for durable state. The Lightsail stack runs the broker alongside MCP. A new deployment needs HTTPS, a durable database, protected persistent secrets, registered clients and published operator/privacy information.

## How a connection works

Every request below to `mcp` or the broker passes through Caddy on the one public hostname. The broker reaches PostgreSQL and Galaxy directly, and the browser's redirect to the client's callback goes to the client. Code: `apps/broker/src/broker.ts` for the broker steps, `apps/service/src/auth.ts` and `galaxy-connection.ts` for the MCP steps.

```mermaid
sequenceDiagram
  autonumber
  actor U as User's browser
  participant C as AI client
  box Lightsail server
    participant M as mcp
    participant B as broker
    participant DB as postgres
  end
  participant G as Galaxy site

  rect rgba(76,123,217,0.10)
    Note over C,B: Find the authorization server
    C->>M: POST /mcp without a token
    M-->>C: 401, with the protected-resource metadata URL
    C->>M: GET /.well-known/oauth-protected-resource/mcp
    C->>B: GET /.well-known/oauth-authorization-server
  end

  rect rgba(247,200,45,0.14)
    Note over U,G: Connect Galaxy sites
    C->>U: Open /auth (authorization code, PKCE S256)
    U->>B: GET /auth, redirected to /interaction/{uid}
    B-->>U: Connect page: choose sites, paste API keys, consent
    U->>B: POST /interaction/{uid}
    B->>G: GET /api/users/current with each key
    B->>DB: Save the grant, keys encrypted
    B-->>U: Continuation page to /auth/{uid}
    U->>B: GET /auth/{uid}
    B-->>U: Redirect to the client's registered callback with a code
    U->>C: Code
  end

  rect rgba(126,87,194,0.10)
    Note over C,G: Get a token and call a tool
    C->>B: POST /token (code and PKCE verifier)
    B-->>C: Opaque access and refresh tokens
    C->>M: POST /mcp tools/call, Bearer access token
    M->>B: POST /token/introspection (resource client credentials)
    B->>DB: Read the grant
    B-->>M: galaxy_connections: instance, url, api_key
    M->>G: Galaxy API call with that site's key
    M-->>C: Tool result
  end
```

- A site set up for [Galaxy sign-in](#galaxy-sign-in) also offers a sign-in at that site's login provider instead of a pasted key; for a signed-in site, introspection returns `access_token` instead of `api_key`.
- The client never sees a Galaxy key. Only `mcp`, with the resource client's secret, gets keys back from introspection.
- The token decides which sites a call may use. With more than one site, the tool's `instance` argument picks one.

## Start the broker

Install workspace dependencies and build with `pnpm install --frozen-lockfile` and `pnpm build`. Supply the following environment variables, then run `pnpm start:broker`. The command reads the process environment; it does not automatically load an `.env` file. For local development with an ignored `.env`, use `pnpm dev:broker`. If a required variable is unset, the broker exits and names the missing variables. The broker and the service read the same `.env`, including `PORT`; to run both, start the broker with `PORT=8081 pnpm dev:broker` (variables already set take precedence over the file). Running both means hosted mode: leave `GALAXY_URL` and `GALAXY_API_KEY` blank, set the three `OAUTH_*` variables and `PUBLIC_BASE_URL`, and start the broker first.

| Variable | Required value |
| --- | --- |
| `BROKER_ISSUER` | The broker's HTTPS origin, without a path or trailing slash. |
| `BROKER_RESOURCE` | The exact public MCP endpoint, including `/mcp`. |
| `BROKER_DATABASE_URL` | PostgreSQL connection URL for a dedicated broker database. Use authenticated, certificate-verified TLS for remote PostgreSQL. |
| `BROKER_ENCRYPTION_KEY` | Base64 encoding of 32 cryptographically random bytes. Keep this key stable and backed up separately from the database. |
| `BROKER_PREVIOUS_ENCRYPTION_KEYS` | Optional. Comma-separated keys in the same format, replaced by `BROKER_ENCRYPTION_KEY` and still used to read state written before the change; see [Rotate the encryption key](#rotate-the-encryption-key). |
| `BROKER_LOOKUP_KEY` | Optional. A key in the same format for the lookup IDs of stored state. Defaults to `BROKER_ENCRYPTION_KEY`; set it before rotating that key. |
| `BROKER_COOKIE_KEYS_JSON` | JSON array of strong, random signing-key strings, at least 32 bytes each. The first signs new cookies; previous keys can remain during rotation. |
| `BROKER_JWKS_JSON` | A private signing JWK set, with a stable key ID and algorithm, such as an RSA key of at least 2048 bits using `RS256`. |
| `BROKER_CLIENTS_JSON` | JSON array of explicitly registered application clients; see below. |
| `BROKER_RESOURCE_CLIENT_ID` | A distinct client ID used only by the MCP resource server. |
| `BROKER_RESOURCE_CLIENT_SECRET` | A strong secret of at least 32 characters for that resource client. |
| `GALAXY_INSTANCES_JSON` | JSON object mapping approved instance names to canonical HTTPS Galaxy base URLs. Use the same mapping on the MCP service. |
| `BROKER_GALAXY_LOGINS_JSON` | Optional. JSON object of sites whose users can sign in instead of pasting an API key; see [Galaxy sign-in](#galaxy-sign-in). |
| `BROKER_HIDDEN_SITES_JSON` | Optional. JSON object of invite-only sites, keyed by instance name: `{"name": "…", "emails": ["…"]}`. These sites appear on no list; a person adds one by typing its address, and its key is accepted only for an account whose Galaxy email is listed. Keep the list in the server environment, not in the repository. |

Generate production secrets using the deployment's secret-management process. Do not put them in source control, build arguments, shell history, screenshots or logs. Do not generate new encryption, cookie or signing keys on each process start. Changing the encryption key without the steps in [Rotate the encryption key](#rotate-the-encryption-key) makes existing state inaccessible. Keep compatible signing and cookie key history when rotating those keys.

Instance names use lowercase letters, digits, `_` and `-`, beginning with a letter or digit. Instance URLs may contain a Galaxy installation path, but no query, fragment or embedded credentials. The broker never accepts an arbitrary Galaxy URL from the login form. It never reads a shared `GALAXY_API_KEY`.

`HOST` defaults to `127.0.0.1` and `PORT` to `8081`. The shared container image defaults to the MCP service; run the same image with command `node apps/broker/dist/index.js` to start the broker instead. Its container port defaults to `8080` through the existing image environment.

For isolated loopback development only, `BROKER_ALLOW_LOOPBACK=1` permits HTTP URLs on `localhost`, `127.0.0.1` or `::1`. Leave it unset in a public deployment.

Behind a trusted TLS-terminating proxy, set `BROKER_TRUST_PROXY=1` and restrict direct broker access to that proxy. The proxy must preserve the public Host, overwrite the forwarded protocol, and append the actual peer IP. The broker uses the nearest forwarded IP for its login limiter. Do not expose a proxy-trusting broker directly to untrusted traffic.

OAuth and interaction routes reject an unexpected Host or external HTTP origin. The exact `GET /readyz` route is exempt so container and load-balancer probes work without a public Host header; it checks database connectivity and returns only readiness status. It does not test client login or Galaxy connectivity.

### Rotate the encryption key

The broker encrypts new state with `BROKER_ENCRYPTION_KEY` and reads older state with any key in `BROKER_PREVIOUS_ENCRYPTION_KEYS`. Lookup IDs use `BROKER_LOOKUP_KEY`, which stays the same, so existing connections keep working.

1. Set `BROKER_LOOKUP_KEY` to the current key unless it is already set (never change it), set `BROKER_PREVIOUS_ENCRYPTION_KEYS` to the current key, set `BROKER_ENCRYPTION_KEY` to a new key, and restart the broker.
2. After 30 days, every connection and token written with the old key has expired. Remove it from `BROKER_PREVIOUS_ENCRYPTION_KEYS` and restart again.

`BROKER_LOOKUP_KEY` stays the same across rotations and is used only to compute lookup IDs; after step 2, state that was encrypted with it has expired. Changing the lookup key ends every connection, and people connect again. If the current key may have leaked, replace all three keys at once in this way rather than rotating.

## Register an AI client

Claude's hosted clients (Web, Desktop, mobile and Cowork) can use **Use Claude's published identity** without an operator-created client ID or secret. The broker enables the pinned OAuth library's Client ID Metadata Document (CIMD) support and advertises `client_id_metadata_document_supported: true` together with the public-client token authentication method `none`. Dynamic client registration (DCR) is not enabled; do not select **Register automatically**.

CIMD retrieval is restricted to HTTPS metadata under `https://claude.ai/oauth/`, without credentials, query strings or fragments. The library enforces bounded requests and response sizes, rejects redirects, validates the document's exact `client_id`, and caches metadata. Accepted clients must be public, use only authorization-code/refresh-token grants and code responses, and declare only the hosted callback `https://claude.ai/api/mcp/auth_callback`. PKCE `S256`, explicit consent and grant-bound Galaxy credentials still apply. The consent screen shows the trusted metadata hostname and callback hostname instead of trusting a document's display name. See [Claude's authentication requirements](https://claude.com/docs/connectors/building/authentication).

Other clients are registered in `BROKER_CLIENTS_JSON`, which must list at least one client. The broker also includes ten reviewed public-client profiles; `galaxy-claude-code`, `galaxy-chatgpt` and `galaxy-grok-build` are the fixed IDs of the [Galaxy plugin](https://github.com/galaxyproject/galaxy-hosted-plugin). An operator's registration in `BROKER_CLIENTS_JSON` with the same ID takes precedence over the built-in profile. These profiles are connection support, not directory listings or user grants:

| Client | Public client ID | Registered callbacks |
| --- | --- | --- |
| Codex | `https://chatgpt.com/oauth/codex/client.json` | `http://127.0.0.1/callback`, `http://localhost/callback` |
| Claude Code | `https://claude.ai/oauth/claude-code-client-metadata` | `http://localhost/callback`, `http://127.0.0.1/callback` |
| VS Code / GitHub Copilot | `https://vscode.dev/oauth/client-metadata.json` | `http://127.0.0.1/`, `https://vscode.dev/redirect` |
| Cursor | `galaxy-cursor` | `http://localhost:8787/callback`, `https://www.cursor.com/agents/mcp/oauth/callback` |
| Gemini CLI | `galaxy-gemini-cli` | `http://localhost/oauth/callback` |
| Grok Build | `galaxy-grok-build` | `http://localhost/callback`, `http://127.0.0.1/callback` |
| Grok | `https://grok.com/oauth/mcp-client.json` | `https://grok.com/connectors-oauth-exchange-code/`, `https://console.x.ai/connectors-oauth-exchange-code/` |
| Google Antigravity | `https://antigravity.google/oauth/client-metadata.json` | `https://antigravity.google/oauth-callback` |
| Claude Code with the Galaxy plugin | `galaxy-claude-code` | `http://localhost/callback`, `http://127.0.0.1/callback` (the plugin uses port 3118) |
| ChatGPT (Developer mode app) | `galaxy-chatgpt` | `https://chatgpt.com/connector_platform_oauth_redirect` |

The pinned library applies RFC 8252 port-agnostic matching to native HTTP loopback callbacks; host and path must still match. HTTPS callbacks remain exact. The broker advertises RFC 9207 issuer identification and includes `iss` in authorization responses. This allows Codex to use its stable published identity and callback; arbitrary callback-ID-specific documents are not accepted. None of these public clients needs a client secret, and every connection still requires S256 PKCE and explicit consent for the selected Galaxy accounts.

The five URL IDs are **pre-registered profiles**; they do not enable arbitrary metadata fetching. Claude Code's current document omits the OIDC `application_type` needed for variable loopback ports; VS Code's document also declares device-code flow. The registrations explicitly identify those clients as native and allow only authorization-code and rotating refresh flows. Grok is a public web client with exact HTTPS callbacks. This avoids modifying vendor documents or enabling an unused grant. Review their official identities and callbacks when upgrading clients: [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp), [Claude authentication](https://claude.com/docs/connectors/building/authentication), [VS Code identity](https://vscode.dev/oauth/client-metadata.json), [Cursor MCP](https://cursor.com/docs/mcp), [Gemini CLI MCP](https://geminicli.com/docs/tools/mcp-server/), and [Grok identity](https://grok.com/oauth/mcp-client.json).

### Connect a supported client

Use the hosted URL `https://mcp.galaxyproject.org/mcp` for the Galaxy deployment; self-hosters substitute their own HTTPS MCP URL. These examples describe native HTTP connections, not a requirement to run Galaxy or the MCP service locally.

**Codex** can select its published identity from discovery:

```sh
codex mcp add galaxy --url https://mcp.galaxyproject.org/mcp
codex mcp login galaxy
```

**Claude Code** can use its own published identity:

```sh
claude mcp add --transport http galaxy https://mcp.galaxyproject.org/mcp
```

Then authenticate Galaxy in Claude Code's `/mcp` menu. The Galaxy plugin for Claude Code instead uses the fixed `galaxy-claude-code` ID on port 3118; its `plugin.json` and `scripts/check_package.py` pin both.

**VS Code / GitHub Copilot** can use its published identity, or this explicit client ID in its MCP configuration:

```json
{"servers":{"galaxy":{"type":"http","url":"https://mcp.galaxyproject.org/mcp","oauth":{"clientId":"https://vscode.dev/oauth/client-metadata.json"}}}}
```

**Cursor** uses a pre-registered public ID in its MCP configuration:

```json
{"mcpServers":{"galaxy":{"url":"https://mcp.galaxyproject.org/mcp","auth":{"CLIENT_ID":"galaxy-cursor","scopes":["galaxy:full","offline_access"]}}}}
```

**Gemini CLI** uses a pre-registered public ID in its settings:

```json
{"mcpServers":{"galaxy":{"httpUrl":"https://mcp.galaxyproject.org/mcp","oauth":{"enabled":true,"clientId":"galaxy-gemini-cli","scopes":["galaxy:full","offline_access"]}}}}
```

**Grok** users can open [Connectors](https://grok.com/connectors), choose **New Connector → Custom**, enter the name `Galaxy` and the hosted MCP URL, then authenticate. Grok supplies its reviewed public identity automatically; no client ID or secret needs to be entered. Team policy may require an administrator to enable custom connectors. Authorization still requires the user's explicit Galaxy consent. See [Grok's connector guide](https://docs.x.ai/grok/connectors).

**Google Antigravity** (App, IDE and CLI) uses its published identity automatically: add the server with only its URL, for example `{"mcpServers":{"galaxy":{"serverUrl":"https://mcp.galaxyproject.org/mcp"}}}` in `mcp_config.json`, then choose **Authenticate** for it. After Galaxy consent, Antigravity's callback page shows an authorization code to paste back into Antigravity. See [Antigravity MCP authentication](https://antigravity.google/docs/mcp).

**Grok Build** uses the plugin's native HTTP connection with the separate `galaxy-grok-build` public native registration. No local connection adapter is required. Its consent page identifies Grok Build, not Claude Code. The CLI and Grok.com have separate client IDs and grants. See the [Grok Build installation guide](https://github.com/galaxyproject/galaxy-hosted-plugin/blob/main/docs/grok.md).

Gemini CLI support is not a claim that the Gemini consumer chat can use this configuration. Similarly, local clients may use different model providers without needing a separate registration for each model. Interactive cards additionally require an MCP Apps renderer; native tool connectivity alone does not guarantee cards or a ChatGPT-style Workspace.

For each client, obtain its actual redirect URI from its connector setup or official client documentation. Register that exact URI, not a wildcard. Configure authorization-code flow with PKCE `S256`. A public native client's registration has this shape:

```json
[
  {
    "client_id": "example-native-client",
    "client_name": "Example native client",
    "application_type": "native",
    "token_endpoint_auth_method": "none",
    "redirect_uris": ["http://127.0.0.1/callback"]
  }
]
```

The callback above is illustrative, not a universal callback. A confidential web client instead needs its real HTTPS callback, `application_type: "web"`, a strong `client_secret`, and a supported method such as `client_secret_basic`. The broker restricts application registrations to authorization-code and refresh-token grants with the `galaxy:full` scope. Never give application clients the resource-server client ID or secret.

The advertised `openid` scope is enabled for application clients and consented grants. Clients that request it receive a signed identity token with an instance-bound, pseudonymous subject, not a Galaxy key or email address. Galaxy access still requires an opaque access token for the MCP resource.

For ordinary `GET /auth` requests that omit `scope`, the broker uses the predefined `galaxy:full` default, as permitted by [OAuth 2.0 section 3.3](https://www.rfc-editor.org/rfc/rfc6749#section-3.3). Explicit scopes and signed/request-URI authorization requests are not expanded. The default does not bypass the consent form: users must still approve reading and running analyses for their selected Galaxy accounts, with the same 30-day maximum connection lifetime and PKCE protections.

Point the client at the broker's discovery document, `/.well-known/oauth-authorization-server`. Authorization and token endpoints are `/auth` and `/token`. Configure the existing MCP service with:

- `OAUTH_METADATA_URL`: the broker origin plus `/.well-known/oauth-authorization-server`.
- `OAUTH_INTROSPECTION_CLIENT_ID` and `OAUTH_INTROSPECTION_CLIENT_SECRET`: the dedicated resource-client credentials.
- `PUBLIC_BASE_URL`: the public MCP origin; its `/mcp` URL must equal `BROKER_RESOURCE`.
- `GALAXY_INSTANCES_JSON`: the same canonical allowlist used by the broker.

The metadata must advertise authorization code, PKCE `S256`, `galaxy:full` and an introspection endpoint supporting `client_secret_basic`. Active introspection responses must contain `sub`, `client_id`, `scope`, `exp`, `iss` and `aud`; the audience must exactly match the MCP resource URL. Credential fields are specified below; one-site and multi-site grants use the same `galaxy_connections` list. The resource server checks these fields before calling Galaxy. Workspace email/domain restrictions require additional verified-email identity support; the broker's pseudonymous `openid` subject is not an email address.

## Curated Galaxy sites

The hosted common-site list is maintained in [deploy/galaxy-instances.json](../deploy/galaxy-instances.json): US (`us`), Europe (`eu`), Australia (`au`), France (`fr`) and Canada (`ca`), plus the Galaxy test server (`test`, `https://test.galaxyproject.org`) and the CFDE Galaxy (`cfde`, `https://galaxy.cfdeworkspace.org`). CFDE Galaxy signs people in through Tapis; its API takes the API key a member creates under User → Preferences → Manage API Key. The five public servers appear in the [Galaxy account guide](https://training.galaxyproject.org/training-material/faqs/galaxy/account_create.html). The directory is a discovery source, not an automatically trusted registry.

The authorization page labels `https://usegalaxy.org` as **Galaxy US**. Form submissions, saved grants and MCP calls all use the `us` alias. Discover the current authorized aliases with `get_galaxy_connections` before selecting a site.

Users can [request another site through GitHub Issues](https://mcp.galaxyproject.org/support#request-site). Requests are public and should include the canonical HTTPS URL, institution, public operator contact and intended non-sensitive research use, never credentials or private data. Posting a request does not create a connection or enable a site automatically. The publisher reviews the public endpoint and API compatibility before enabling it. Private-network endpoints are outside this hosted list. Account-specific privacy and deletion requests use the separate [private contact form](https://mcp.galaxyproject.org/support#private-contact), not public Issues.

Both MCP and broker must use the same approved map. The [release command](operations.md#3-release) supports reviewed additions with configuration rollback; existing aliases cannot be removed or remapped through that command. Adding a site does not expand saved grants. Users authorize their own account separately for each newly selected site.

## Galaxy sign-in

A site whose Galaxy accepts bearer tokens from an OpenID provider, such as test.galaxyproject.org with the `galaxy-test` realm at auth.usegalaxy.org, can offer sign-in in place of an API key. Configure it per site alias:

```json
{"test": {"issuer": "https://auth.usegalaxy.org/realms/galaxy-test", "client_id": "galaxy-mcp", "client_secret": "..."}}
```

The client is a confidential client of that provider with PKCE and the redirect URI `https://<broker host>/interaction/keycloak/callback`. The path sits under `/interaction/`, which the proxy already sends to the broker. The provider's tokens must carry the audience and scope that site's Galaxy accepts; at auth.usegalaxy.org that means listing the client in the realm's `api_clients`. An optional `scope` is requested in addition to `openid`. The provider's metadata is read on first use, so an unavailable provider does not stop the broker from starting. Only the broker for that host gets the setting; the legacy hostname leaves it empty.

On the authorization page, such a site shows a choice to sign in instead of entering a key. API keys for the other selected sites are verified first. The browser then goes to each chosen provider and back; the broker exchanges the code, verifies the Galaxy account with the access token and returns to the same browser's interaction before the grant is saved. Galaxy accepts a sign-in only for an account that has logged in to that site with the same provider before; the page tells the user to do that once when Galaxy does not recognize the account.

The provider's access and refresh tokens are stored encrypted with the grant's other credentials. Introspection returns `access_token` instead of `api_key` for that site, and the MCP service sends it to Galaxy as `Authorization: Bearer`. An access token with less than two minutes left is refreshed during introspection. Refreshes for one grant are serialized by a row lock, because the provider accepts each refresh token only once and ends the session when one is replayed. When the provider refuses a refresh, that site is marked as needing a new sign-in: introspection lists it under `galaxy_sign_in_needed` instead of `galaxy_connections`, its tool calls fail with an explanation and no Galaxy request, and the management page offers **Sign in again** for it. The grant's other sites keep working, and a grant whose every site needs signing in again stays active so it can still be managed. A temporary provider failure keeps the current token. Removing the site or the grant does not end the provider session, which expires on its own.

## Connection lifetime and revocation

Every authorization requires the broker's own explicit consent form. Enter a key only for each intended server; blank fields grant no access. Up to ten sites can be authorized together, with one account per site. All selected keys are verified through bounded, read-only current-user requests before any grant is saved. If any verification fails, no partial connection is created.

Identity is derived from the selected canonical Galaxy URLs and their user IDs, so identical IDs on different servers remain separate identities. A new authorization creates a grant-bound credential record containing the selected connection set. Reconnecting does not expand, retarget or revoke an older grant: revoke the old grant separately when replacing it. From the connection-management page, the user can add sites to a grant or change how one of its sites is connected (another account, a new API key, or signing in again). The broker verifies new keys and sign-ins exactly as on the consent form, asks for consent again, and updates the credential in place, keeping the grant's expiry and the ten-site limit. The encrypted payload carries the connection set, including when only one site is selected.

After consent or cancellation, the form response completes with a script-free page that automatically continues to the provider's validated same-origin resume URL, with a manual link as fallback. This separates form submission from the subsequent client callback: browsers can enforce `form-action 'self'` without blocking the OAuth redirect. The key is never included in the continuation page or URL, and client callbacks remain exactly registered and PKCE-protected.

The login form uses `Referrer-Policy: same-origin`: native browser form submissions retain the origin needed by the strict CSRF origin check, while cross-origin navigation sends no referrer. Continuation and other responses retain `no-referrer`. Null, absent and foreign form origins are rejected; do not relax this validation to fix browser login failures.

Access tokens last 10 minutes. Connections have a fixed maximum lifetime of 30 days; refresh tokens rotate on each use, and replay revokes their entire grant. Losing a browser session does not revoke an explicitly consented connection. Expired records are rejected immediately and pruned from the live database periodically; backup retention must be specified by the operator.

Clients can revoke an access or refresh token at `/token/revocation`, authenticating as the original application client. Either operation invalidates that grant and deletes its saved credential. Other users' grants remain independent. Removing an app or local connector does **not** guarantee that the client sends revocation. To immediately disable all use of a Galaxy API key, revoke that key in Galaxy.

The self-service flow starts with the MCP tool `get_connection_management_link`. The resource server sends the current opaque access token to the broker's authenticated `POST /management/ticket` endpoint and receives a random one-use link valid for five minutes. Only the dedicated resource client's HTTP Basic credential can create a ticket. The browser confirms that ticket and receives a server-rendered page for that access token's grant; no browser login cookie, separate hosted account, API key or persistent management bearer is used.

Every remove or disconnect form contains a different random action token, stored encrypted and valid once for ten minutes. The action token binds the current pseudonymous account, original grant and exact operation on the server, so the browser never submits an account or grant identifier. Management POSTs require the exact issuer origin and form content type. Ticket and action replay fails closed. API keys and internal identifiers are never rendered.

Removing a site is a monotonic reduction of the current plugin grant: issued tokens immediately introspect to the smaller set. Adding or replacing a site from the same page asks for consent again and then updates the grant. Removing the final site or choosing Disconnect revokes that grant. Other grants remain isolated, including grants for the same Galaxy accounts in another client. None of these operations deletes Galaxy data or cancels jobs. Rotate a key by disconnecting the affected grant, rotating the key in Galaxy and reconnecting; rotating it in Galaxy immediately disables the old key.

Introspection at `/token/introspection` is restricted to the dedicated confidential resource client using `client_secret_basic`. It returns `galaxy_connections` for every grant, including one-site grants; each entry contains `instance`, `api_key` (or `access_token` for a sign-in) and the canonical `url`. Sites whose sign-in has ended are listed separately as `galaxy_sign_in_needed`, with `instance` and `url` only. Public clients, other confidential clients, refresh tokens and wrong audiences cannot obtain that credential-bearing response. Keys do not appear in OAuth token responses, user-facing errors or MCP results. Remapping any instance alias invalidates the whole connection set. Token revocation and refresh replay remove the whole grant; the authenticated management page can instead reduce a grant to fewer sites.

## Multi-instance tool routing

`get_galaxy_connections` lists only the requesting grant's authorized aliases and URLs, never credentials, plus `needs_sign_in` for sites whose sign-in has ended. Tools that call Galaxy accept an optional `instance` alias. Single-site calls may omit it; multi-site calls must specify it, and unknown aliases fail without contacting Galaxy. There is no shared active-site setting. Results include `galaxy: { instance, url }`, and cards retain that source for pagination, report loading and run refresh. A mismatched card response is rejected while the prior content is retained. Identifiers are site-local; this feature does not copy data or run a workflow across servers.

Deploy the updated resource server before updating the broker, and refresh client tool discovery afterward. The [release command](operations.md#3-release) supports `--with-broker` for this ordered update, with per-container immutable rollback images. Existing grants do not acquire additional sites automatically. A resource server that cannot read `galaxy_connections` rejects these grants; it never redirects them to a default site. Keep provider-review snapshots distinct from an operator's newer deployment.

PostgreSQL stores encrypted model payloads and separately encrypted credentials using AES-256-GCM. Model lookup identifiers are keyed hashes; credential metadata is authenticated with its ciphertext. The broker process and authorized resource server necessarily handle plaintext keys in memory. Restrict their runtime access and database credentials, protect backups, and avoid logging HTTP headers, form bodies, tokens or introspection bodies. Encryption does not protect against a compromised running broker.

## Reproduce the integration checks

Run `pnpm test:broker`. By default, it starts an explicitly named disposable `postgres:17-alpine` container on an ephemeral loopback port and stops it afterward. No real Galaxy instance or key is used. Docker must be available; an unavailable dependency fails the test run rather than silently skipping it.

Alternatively, set `BROKER_TEST_DATABASE_URL` to a dedicated PostgreSQL database named `galaxy_broker_test` on loopback. The suite creates fixture tables and resets its rate-limit counters; never point it at production data. This explicit database mode does not require Docker.

The checks exercise real authorization-code/PKCE and refresh requests against the broker, its PostgreSQL adapter, and the existing MCP resource server. They cover two users/instances, the ten curated client profiles, an operator registration overriding a built-in one and issuer-bound callbacks, Claude CIMD with mocked public metadata, confidential-only introspection, consent/CSRF/Host checks, single-use concurrent redemption, refresh replay, provider restart, account switching, `form_post`, session loss, expiry, revocation, rate limiting, URL remapping and encrypted-record tampering. Account switching and `form_post` use an HTTP cookie-jar harness that follows the library's forms; they are not automated visual browser tests. These checks are local integration evidence, not proof that a particular provider's hosted OAuth connection or an AWS deployment has completed validation.

The implementation follows the [provider interaction API](https://github.com/panva/node-oidc-provider/blob/v9.12.2/docs/README.md#user-flows), [adapter contract](https://github.com/panva/node-oidc-provider/blob/v9.12.2/example/my_adapter.js), and [introspection authorization policy](https://github.com/panva/node-oidc-provider/blob/v9.12.2/docs/README.md#featuresintrospection). Review these contracts and rerun the tests when upgrading the pinned OAuth library.
