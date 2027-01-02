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
- **`mcp`** ([`apps/service`](apps/service)) serves the MCP tools at `POST /mcp`, the interactive cards and the public pages. Most Galaxy calls go through [`@galaxyproject/galaxy-ops`](https://www.npmjs.com/package/@galaxyproject/galaxy-ops) from [galaxyproject/galaxy-mcp](https://github.com/galaxyproject/galaxy-mcp), used unmodified.
- **`broker`** ([`apps/broker`](apps/broker)) is the OAuth server. It takes a Galaxy API key or a sign-in per site, checks it, and stores it encrypted in **`postgres`**. Clients get opaque tokens, never Galaxy credentials.
- On each tool call, `mcp` asks the broker which sites and credentials the caller's token grants, then calls the chosen site. Step by step: [How a connection works](docs/broker.md#how-a-connection-works).
- `run_tool` and `get_tool_input_template` live in [`tool-requests.ts`](apps/service/src/tool-requests.ts) because they use Galaxy's tool request API, which galaxy-ops does not yet offer. Switch to galaxy-ops once it does.
- The tools and cards in `apps/service` are moving into [galaxyproject/galaxy-mcp](https://github.com/galaxyproject/galaxy-mcp). Once they are there, this service will serve galaxy-mcp's tools and keep only what hosting needs: sign-in, the user's connections and these pages.

## Run locally

Needs Node.js 22 with Corepack (`corepack enable`, as the package scripts call `pnpm` directly), Python 3 with Pillow, and Poppler (`brew install poppler`, or `apt-get install python3-pil poppler-utils fonts-dejavu-core`). The broker tests need Docker.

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
| Tools, their descriptions and schemas | [`mcp.ts`](apps/service/src/mcp.ts); every tool also needs a title in [`tool-titles.ts`](apps/service/src/tool-titles.ts) |
| Running tools and their input templates | [`tool-requests.ts`](apps/service/src/tool-requests.ts) |
| Run status | [`run-status.ts`](apps/service/src/run-status.ts) |
| Reading reports | [`report-reader.ts`](apps/service/src/report-reader.ts), [`report-reader.py`](apps/service/src/report-reader.py) |
| Uploads, collections, user-defined tools, waiting, purpose notes | [`local-upload.ts`](apps/service/src/local-upload.ts), [`collections.ts`](apps/service/src/collections.ts), [`user-tools.ts`](apps/service/src/user-tools.ts), [`wait-datasets.ts`](apps/service/src/wait-datasets.ts), [`run-purpose.ts`](apps/service/src/run-purpose.ts) |
| Cards and the Galaxy panel | [`history-summary-ui.ts`](apps/service/src/history-summary-ui.ts) |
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
