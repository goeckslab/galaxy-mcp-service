# galaxy-mcp-service

The hosted MCP server for Galaxy, at `https://mcp.galaxyproject.org/mcp`. AI clients sign in with OAuth and work with the user's own Galaxy histories, tools and workflows.

To use it from an AI assistant, follow the [Galaxy plugin guide](https://github.com/galaxyproject/galaxy-hosted-plugin). This repository is for developers and operators.

## How it fits together

```mermaid
flowchart LR
  plugin["Galaxy plugin<br>(galaxy-hosted-plugin)"]
  clients["AI clients<br>Claude, ChatGPT, Codex, Grok, ..."]
  galaxy["Users' Galaxy servers<br>usegalaxy.org, .eu, ..."]

  subgraph server["Lightsail server, Docker Compose"]
    proxy["proxy<br>Caddy"]
    mcp["mcp<br>apps/service"]
    broker["broker<br>apps/broker"]
    postgres[("postgres")]
  end

  plugin -. "skill and connection settings" .-> clients
  clients -- HTTPS --> proxy
  proxy -- "/mcp, cards, public pages" --> mcp
  proxy -- "OAuth and connection pages" --> broker
  mcp -. "token introspection<br>(through proxy)" .-> broker
  broker --> postgres
  mcp -- "Galaxy API<br>(galaxy-ops)" --> galaxy
  broker -- "checks each key or sign-in" --> galaxy

  classDef client fill:#E8F0FE,stroke:#4C7BD9,stroke-width:1.5px,color:#1B2A4A
  classDef edge fill:#EFE9FB,stroke:#7E57C2,stroke-width:1.5px,color:#2A1B4A
  classDef app fill:#E6F4EA,stroke:#2E9B4F,stroke-width:1.5px,color:#0F3D1E
  classDef data fill:#FFF4E0,stroke:#E08E00,stroke-width:1.5px,color:#4A2C00
  classDef galaxy fill:#2C3143,stroke:#F7C82D,stroke-width:2px,color:#FFFFFF
  class plugin,clients client
  class proxy edge
  class mcp,broker app
  class postgres data
  class galaxy galaxy
  style server fill:none,stroke:#9AA0A6,stroke-width:1px,stroke-dasharray:6 4
```

- Caddy ([`deploy/Caddyfile`](deploy/Caddyfile)) sends the OAuth and connection-management paths to the broker and everything else to `mcp`.
- **`mcp`** ([`apps/service`](apps/service)) serves the MCP tools at `POST /mcp`, the interactive cards and the public pages. The tools and cards are [galaxyproject/galaxy-mcp](https://github.com/galaxyproject/galaxy-mcp)'s, used unmodified from [`vendor/`](vendor/README.md).
- **`broker`** ([`apps/broker`](apps/broker)) is the OAuth server. It takes a Galaxy API key or a sign-in per site, checks it, and stores it encrypted in **`postgres`**. Clients get opaque tokens, never Galaxy credentials.
- On each tool call, `mcp` asks the broker which sites and credentials the caller's token grants, then calls the chosen site. Step by step: [How a connection works](docs/broker.md#how-a-connection-works).
- `run_tool` is this service's own ([`run-tool.ts`](apps/service/src/run-tool.ts)): it uses Galaxy's tool request API, which refuses an input the tool does not have. galaxy-mcp's runs such a tool with that input's default.
- Which of galaxy-mcp's tools are offered is the list in [`tools.ts`](apps/service/src/tools.ts); a new one upstream stays hidden until it is added there.

## Run locally

Needs Node.js 22 with Corepack (`corepack enable`, as the package scripts call `pnpm` directly) and Python 3. The broker tests need Docker.

```sh
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env   # set GALAXY_URL and GALAXY_API_KEY of a test account
pnpm dev               # http://127.0.0.1:8080/mcp
```

This shared-key mode is for one trusted user on loopback only. To run the broker as well: [Start the broker](docs/broker.md#start-the-broker).

Checks before a commit: [CONTRIBUTING](CONTRIBUTING.md#before-each-commit). Checks before a release: [Manual test](docs/manual-test.md).

## Where to change what

| To change | Edit |
| --- | --- |
| Tools and cards | [galaxyproject/galaxy-mcp](https://github.com/galaxyproject/galaxy-mcp), then [`vendor/`](vendor/README.md) |
| Which tools are offered, and their titles | [`tools.ts`](apps/service/src/tools.ts) |
| Running tools | [`run-tool.ts`](apps/service/src/run-tool.ts) |
| How the user's sites, the management link and the server's guidance reach galaxy-mcp | [`mcp.ts`](apps/service/src/mcp.ts) |
| Home, support, privacy and terms pages | [`apps/service/public/`](apps/service/public), wrapped by [`public-pages.ts`](apps/service/src/public-pages.ts) |
| HTTP routes, Host checks, health | [`app.ts`](apps/service/src/app.ts) |
| How `mcp` checks tokens and picks a site | [`auth.ts`](apps/service/src/auth.ts), [`galaxy-connection.ts`](apps/service/src/galaxy-connection.ts) |
| Request logging and redaction | [`request-log.ts`](apps/service/src/request-log.ts) |
| Usage counts | [`usage.ts`](apps/service/src/usage.ts); report: [`deploy/usage-report.py`](deploy/usage-report.py) |
| OAuth server setup and routes | [`broker.ts`](apps/broker/src/broker.ts) |
| Consent page, signing in to several sites, connection management | [`consent.ts`](apps/broker/src/consent.ts), [`sign-in.ts`](apps/broker/src/sign-in.ts), [`management.ts`](apps/broker/src/management.ts) |
| Built-in clients, site names, page HTML | [`clients.ts`](apps/broker/src/clients.ts), [`sites.ts`](apps/broker/src/sites.ts), [`pages.ts`](apps/broker/src/pages.ts) |
| Broker storage and encryption | [`store.ts`](apps/broker/src/store.ts) |
| Signing in to a Galaxy site | [`galaxy-login.ts`](apps/broker/src/galaxy-login.ts) |
| Broker settings | [`apps/broker/src/index.ts`](apps/broker/src/index.ts) |
| Hosted Galaxy sites | [Add a Galaxy site](docs/operations.md#add-a-galaxy-site) |
| Containers, proxy, deploy command, server setup | [`deploy/`](deploy), [`Dockerfile`](Dockerfile) |
| CI, release images, health alerts | [`.github/workflows/`](.github/workflows) |
| Tests | `tests/unit`, `tests/contract` (tool list), `tests/integration` (service over HTTP), `tests/broker` (broker with PostgreSQL), `tests/deploy` (deploy command, usage report) |

Logs hold protocol metadata only: never credentials, authorization headers, user or report content, or credential-bearing URLs. Keep it that way when adding log lines.

## Docs

- [Credential broker](docs/broker.md): OAuth, client registration, Galaxy sites.
- [AWS deployment](docs/aws-deployment.md): first setup of the hosted stack.
- [Operations](docs/operations.md): releases, rollback, monitoring, updates, restoring.
- [Troubleshooting](docs/troubleshooting.md): what to do about an alert or a user who cannot connect.
- [Manual test](docs/manual-test.md): what to check on a staging server before each release.
- [Contributing](CONTRIBUTING.md): checks, commits, review, changes that touch the plugin.
- [Security](SECURITY.md): reporting a vulnerability.
