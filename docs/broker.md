# Galaxy credential broker

The OAuth server that holds users' Galaxy credentials; the MCP service gets them by token introspection. Users connect through the [Galaxy plugin guide](https://github.com/galaxyproject/galaxy-hosted-plugin).

## How a connection works

Every request below to `mcp` or the broker passes through Caddy on the one public hostname. Code: `apps/broker/src/` for the broker steps (`broker.ts` wires them together), `apps/service/src/auth.ts` and `galaxy-connection.ts` for the MCP steps.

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

- A site set up for [Galaxy sign-in](#galaxy-sign-in) also offers a sign-in at that site's login provider instead of a key; introspection then returns `access_token` instead of `api_key`.
- Only `mcp`, with the resource client's secret, gets credentials back from introspection; the client never sees them.
- The token decides which sites a call may use. With more than one site, the tool's `instance` argument picks one.

## Start the broker

```sh
pnpm install --frozen-lockfile && pnpm build
pnpm start:broker                                   # reads the process environment, not .env
pnpm dev:broker                                     # local development with an ignored .env
```

In a container, run the service image with the command `node apps/broker/dist/index.js`. If a required setting is unset, the broker exits and names it. The broker and the service read the same `.env`, including `PORT`; to run both, start the broker with `PORT=8081 pnpm dev:broker` (variables already set take precedence over the file). The quickest way to run both locally, with a database and new keys, is in the [manual test](manual-test.md#run-locally).

| Setting | Value |
| --- | --- |
| `BROKER_ISSUER` | The broker's HTTPS origin, no path or trailing slash. |
| `BROKER_RESOURCE` | The public MCP endpoint, including `/mcp`. |
| `BROKER_DATABASE_URL` | PostgreSQL URL of a dedicated database. Remote PostgreSQL: authenticated, certificate-verified TLS. |
| `BROKER_ENCRYPTION_KEY` | Base64 of 32 random bytes. Back it up apart from the database. |
| `BROKER_PREVIOUS_ENCRYPTION_KEYS` | Optional. Comma-separated older keys; see [Rotate the encryption key](#rotate-the-encryption-key). |
| `BROKER_LOOKUP_KEY` | Optional. Same format; defaults to `BROKER_ENCRYPTION_KEY`. Set once, before the first rotation of that key; never change it. |
| `BROKER_COOKIE_KEYS_JSON` | JSON array of random strings, at least 32 bytes each. The first signs new cookies. |
| `BROKER_JWKS_JSON` | Private signing JWK set with a stable key ID and algorithm, e.g. RSA ≥ 2048 bits, `RS256`. |
| `BROKER_CLIENTS_JSON` | JSON array of registered clients, at least one: an entry of a [built-in client](../apps/broker/src/clients.ts) will do; see [Register an AI client](#register-an-ai-client). |
| `BROKER_RESOURCE_CLIENT_ID` | Client ID used only by the MCP service. |
| `BROKER_RESOURCE_CLIENT_SECRET` | Its secret, at least 32 characters. |
| `GALAXY_INSTANCES_JSON` | JSON object of alias to canonical HTTPS Galaxy URL; the same on the MCP service. Aliases: lowercase letters, digits, `_`, `-`, starting with a letter or digit. URLs: no query, fragment or credentials. |
| `BROKER_GALAXY_LOGINS_JSON` | Optional; see [Galaxy sign-in](#galaxy-sign-in). |
| `BROKER_HIDDEN_SITES_JSON` | Optional. Sites added by address instead of listed, by alias: `{"name": "…", "emails": ["…"]}`. With `emails`, only those Galaxy accounts can connect, by API key or sign-in; without it, anyone who knows the address can. Keep it in the server environment, never in the repository. |
| `HOST`, `PORT` | Default `127.0.0.1`, `8081`. |
| `BROKER_TRUST_PROXY=1` | Behind a TLS proxy that keeps the public Host, overwrites the forwarded protocol and appends the peer IP. Never expose such a broker directly. |
| `BROKER_ALLOW_LOOPBACK=1` | Loopback development only; never in a public deployment. |

The MCP service needs:

- `OAUTH_METADATA_URL`: broker origin + `/.well-known/oauth-authorization-server`;
- `OAUTH_INTROSPECTION_CLIENT_ID`, `OAUTH_INTROSPECTION_CLIENT_SECRET`: the resource client's credentials;
- `PUBLIC_BASE_URL`: the public MCP origin; its `/mcp` URL must equal `BROKER_RESOURCE`;
- `GALAXY_INSTANCES_JSON`: the broker's map.

Secrets:

- Never put them in source control, build arguments, shell history, screenshots or logs.
- Never generate new keys on each start. Changing the encryption key without [rotation](#rotate-the-encryption-key) makes all stored state unreadable.
- Keep previous signing and cookie keys while rotating them.
- Never give AI clients the resource client's ID or secret.

### Rotate the encryption key

1. If `BROKER_LOOKUP_KEY` is not set, set it to the current `BROKER_ENCRYPTION_KEY`. If it is set, from an earlier rotation, leave it.
2. Add the current key to `BROKER_PREVIOUS_ENCRYPTION_KEYS`, set `BROKER_ENCRYPTION_KEY` to a new key (`openssl rand -base64 32`), and recreate the broker. On the server this is a [configuration change](operations.md#change-the-configuration); a plain restart does not read the settings again.
3. Check that a connection made before the change still works, and back up the new key and the lookup key.
4. After 30 days, remove the old key from `BROKER_PREVIOUS_ENCRYPTION_KEYS` and recreate the broker. Set a reminder.

Changing `BROKER_LOOKUP_KEY` ends every connection. If the current key may have leaked, replace all three keys at once instead.

### Change the database password

Users stay connected. PostgreSQL reads `POSTGRES_PASSWORD` only when it creates an empty database, so changing the setting alone locks the broker out. As a [configuration change](operations.md#change-the-configuration):

1. Make a password (`openssl rand -hex 24`) and give it to the database; it asks twice:

   ```sh
   $C exec postgres psql -U galaxy_broker -d galaxy_broker -c '\password'
   ```

2. At once, set the same value as `POSTGRES_PASSWORD` in the settings and recreate the broker. Signing in and some calls can fail for the seconds in between.

## Register an AI client

- Claude's hosted clients (web, desktop, mobile, Cowork): choose **Use Claude's published identity**. Dynamic registration is off: never choose **Register automatically**.
- Built in ([`clients.ts`](../apps/broker/src/clients.ts), with their callbacks); a `BROKER_CLIENTS_JSON` entry with the same ID overrides one:

  | Client | Client ID |
  | --- | --- |
  | Codex | `https://chatgpt.com/oauth/codex/client.json` |
  | Claude Code | `https://claude.ai/oauth/claude-code-client-metadata` |
  | VS Code / GitHub Copilot | `https://vscode.dev/oauth/client-metadata.json` |
  | GitHub Copilot CLI | `https://github.com/copilot/cli/client-metadata.json` |
  | Cursor and Grok Bot | `https://cursor.com/oauth/mcp-client.json` |
  | Cursor, entered by hand | `galaxy-cursor` |
  | Gemini CLI | `galaxy-gemini-cli` |
  | Gemini web app | `galaxy-gemini` |
  | Grok Build | `galaxy-grok-build` |
  | Grok | `https://grok.com/oauth/mcp-client.json` |
  | Google Antigravity | `https://antigravity.google/oauth/client-metadata.json` |
  | Claude Code with the [Galaxy plugin](https://github.com/galaxyproject/galaxy-hosted-plugin) (port 3118) | `galaxy-claude-code` |
  | ChatGPT with the Galaxy plugin | `galaxy-chatgpt` |

- When upgrading these, recheck their published identities and callbacks: [Codex](https://learn.chatgpt.com/docs/extend/mcp), [Claude](https://claude.com/docs/connectors/building/authentication), [VS Code](https://vscode.dev/oauth/client-metadata.json), [GitHub Copilot CLI](https://github.com/copilot/cli/client-metadata.json), [Cursor](https://cursor.com/oauth/mcp-client.json) and its [static callbacks](https://cursor.com/docs/mcp), [Gemini CLI](https://geminicli.com/docs/tools/mcp-server/), [Gemini web app](https://developers.google.com/connected-apps/mcp/oauth), [Grok](https://grok.com/oauth/mcp-client.json).
- Any other client: add it to `BROKER_CLIENTS_JSON` with the exact redirect URI from its official docs, never a guessed one or a wildcard. Only the Gemini web app is matched by a pattern, because each custom app added there has its own callback, shown under **Advanced features** while adding it. A public native client:

  ```json
  [{"client_id": "example-native-client", "client_name": "Example native client", "application_type": "native",
    "token_endpoint_auth_method": "none", "redirect_uris": ["http://127.0.0.1/callback"]}]
  ```

  A confidential web client: its HTTPS callback, `"application_type": "web"`, a strong `client_secret` and `"token_endpoint_auth_method": "client_secret_basic"`.

### Connect a supported client

Self-hosters replace the URL with their own.

| Client | Setup |
| --- | --- |
| Codex | `codex mcp add galaxy --url https://mcp.galaxyproject.org/mcp`, then `codex mcp login galaxy` |
| Claude Code | `claude mcp add --transport http galaxy https://mcp.galaxyproject.org/mcp`, then authenticate in `/mcp` |
| VS Code | `{"servers":{"galaxy":{"type":"http","url":"https://mcp.galaxyproject.org/mcp","oauth":{"clientId":"https://vscode.dev/oauth/client-metadata.json"}}}}` |
| GitHub Copilot CLI | `copilot mcp add --transport http galaxy https://mcp.galaxyproject.org/mcp`, then `/mcp auth galaxy` in `copilot` |
| Cursor | `{"mcpServers":{"galaxy":{"url":"https://mcp.galaxyproject.org/mcp","auth":{"CLIENT_ID":"galaxy-cursor","scopes":["galaxy:full","offline_access"]}}}}` |
| Gemini CLI | `{"mcpServers":{"galaxy":{"httpUrl":"https://mcp.galaxyproject.org/mcp","oauth":{"enabled":true,"clientId":"galaxy-gemini-cli","scopes":["galaxy:full","offline_access"]}}}}` |
| Gemini web app | [Connectors](https://gemini.google.com/customize/connectors) → **Custom**, the MCP URL; under **Advanced features** enter the client ID `galaxy-gemini` and no secret. Google [limits custom apps](https://support.google.com/gemini/answer/17209137) by account, country and language. |
| Grok | [Connectors](https://grok.com/connectors) → **New Connector → Custom**, name `Galaxy`, the MCP URL. Team policy may need an admin to allow custom connectors. |
| Grok Build | [Grok Build guide](https://github.com/galaxyproject/galaxy-hosted-plugin/blob/main/docs/grok.md) |
| Antigravity | `{"mcpServers":{"galaxy":{"serverUrl":"https://mcp.galaxyproject.org/mcp"}}}` in `mcp_config.json`, **Authenticate**, then paste the code its callback page shows. |

## Curated Galaxy sites

- The list is [`deploy/galaxy-instances.json`](../deploy/galaxy-instances.json); add sites with the [site procedure](operations.md#add-a-galaxy-site). Never remove or remap an alias: remapping invalidates every connection that includes it.
- Site requests: public [GitHub issues](https://mcp.galaxyproject.org/support#request-site). Privacy and deletion requests: the [private contact form](https://mcp.galaxyproject.org/support#private-contact).
- CFDE members create their API key under **User → Preferences → Manage API Key**.

## Galaxy sign-in

For a site whose Galaxy accepts bearer tokens from an OpenID provider, `BROKER_GALAXY_LOGINS_JSON` lets users sign in instead of pasting a key:

```json
{"test": {"issuer": "https://auth.usegalaxy.org/realms/galaxy-test", "client_id": "galaxy-mcp", "client_secret": "..."}}
```

- The client is a confidential client of that provider with PKCE and redirect URI `https://<broker host>/interaction/keycloak/callback`.
- Its tokens must carry the audience and scope the site's Galaxy accepts; at auth.usegalaxy.org, list the client in the realm's `api_clients`. Optional `scope` is requested in addition to `openid`.
- With `"scope": "offline_access"`, a connection lasts as long as the realm's offline sessions instead of its login sessions. [Keycloak 26.1 and later](https://www.keycloak.org/docs/latest/upgrading/#migrating-to-26-1-0) end a login session whose first request asks for `offline_access`, so the broker first opens the session with `response_type=none` and then asks for `offline_access` with `prompt=none`; the user signs in once and stays signed in to the provider for linking.
- Galaxy accepts a sign-in only for an account linked to that provider. Users who are not linked yet get a button to the site's `/authnz/keycloak/login` to link once, so the site must name the provider `keycloak`. Optional `sign_in_button` is the label of that provider's button on the site's login page (default `Sign in with Keycloak`), which the page tells users to click if the site asks them to log in first. The broker keeps their sign-in for ten minutes, and continuing asks Galaxy again without signing in again.

## Connections and revocation

- Connections last at most 30 days; access tokens 10 minutes.
- Users manage or disconnect a connection from the link the tool `get_connection_management_link` gives.
- To disable a Galaxy key at once, revoke it in Galaxy.
- The `/management/ticket` and `/token/introspection` endpoints accept only the resource client's credentials.
- Restrict access to the broker, the MCP service, their database credentials and backups. Never log HTTP headers, form bodies, tokens or introspection bodies.

## Reproduce the integration checks

- `pnpm test:broker` starts a disposable `postgres:17-alpine` container and needs Docker.
- Without Docker: set `BROKER_TEST_DATABASE_URL` to a dedicated loopback database named `galaxy_broker_test`. The suite resets data in it: never point it at production.
- When upgrading `oidc-provider`, review its [interaction API](https://github.com/panva/node-oidc-provider/blob/v9.16.3/docs/README.md#user-flows), [adapter contract](https://github.com/panva/node-oidc-provider/blob/v9.16.3/example/my_adapter.js) and [introspection policy](https://github.com/panva/node-oidc-provider/blob/v9.16.3/docs/README.md#featuresintrospection), and rerun the tests.
