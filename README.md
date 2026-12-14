# galaxy-mcp-service

An MCP server that lets AI clients work with [Galaxy](https://galaxyproject.org): inspect histories and reports, find tools and workflows, run analyses and check their results. This repository is for developers and operators of the hosted service at `https://mcp.galaxyproject.org/mcp`.

**To use Galaxy from an AI assistant, install the [Galaxy plugin](https://github.com/galaxyproject/galaxy-hosted-plugin).** Users do not need this repository, containers or an AWS account.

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
    legacy["legacy-mcp + legacy-broker<br>same code, old hostnames"]
  end

  plugin -. "skill and connection settings" .-> clients
  clients -- HTTPS --> proxy
  proxy -- "/mcp, cards, public pages" --> mcp
  proxy -- "OAuth and connection pages" --> broker
  proxy -- "old hostnames" --> legacy
  mcp -. "token introspection<br>(through proxy)" .-> broker
  broker --> postgres
  legacy --> postgres
  mcp -- "Galaxy API<br>(galaxy-ops)" --> galaxy
  broker -- "checks each API key" --> galaxy

  classDef client fill:#E8F0FE,stroke:#4C7BD9,stroke-width:1.5px,color:#1B2A4A
  classDef edge fill:#EFE9FB,stroke:#7E57C2,stroke-width:1.5px,color:#2A1B4A
  classDef app fill:#E6F4EA,stroke:#2E9B4F,stroke-width:1.5px,color:#0F3D1E
  classDef data fill:#FFF4E0,stroke:#E08E00,stroke-width:1.5px,color:#4A2C00
  classDef legacy fill:#F1F3F4,stroke:#9AA0A6,stroke-width:1px,stroke-dasharray:4 3,color:#3C4043
  classDef galaxy fill:#2C3143,stroke:#F7C82D,stroke-width:2px,color:#FFFFFF
  class plugin,clients client
  class proxy edge
  class mcp,broker app
  class postgres data
  class legacy legacy
  class galaxy galaxy
  style server fill:none,stroke:#9AA0A6,stroke-width:1px,stroke-dasharray:6 4
```

- **Clients** reach the service on one hostname. Caddy ([`deploy/Caddyfile`](deploy/Caddyfile)) sends the OAuth and connection-management paths to the broker and everything else to MCP.
- **`mcp`** ([`apps/service`](apps/service)) serves the MCP tools at `POST /mcp`, the interactive cards and the public pages. Most Galaxy calls go through [`@galaxyproject/galaxy-ops`](https://github.com/galaxyproject/galaxy-mcp), from the upstream `galaxyproject/galaxy-mcp` repository.
- **`broker`** ([`apps/broker`](apps/broker)) is the OAuth server. It asks the user for a Galaxy API key per site, checks it, and stores it encrypted in **`postgres`**. Clients get opaque tokens, never Galaxy keys.
- On each tool call, `mcp` asks the broker which Galaxy sites and keys the caller's token grants (token introspection), then calls the chosen site.
- **`legacy-mcp`** and **`legacy-broker`** run the same image for the hostnames of the original deployment. They are removed under the criterion in [Legacy hostnames](docs/operations.md#legacy-hostnames).

How a user connects an account, step by step: [broker guide](docs/broker.md#how-a-connection-works).

## Relation to galaxyproject/galaxy-mcp

[galaxyproject/galaxy-mcp](https://github.com/galaxyproject/galaxy-mcp) is the upstream Galaxy MCP project. It publishes `@galaxyproject/galaxy-ops`, which this service uses unmodified, pinned to `0.1.0` in [`apps/service/package.json`](apps/service/package.json).

- This service's tools are moving into galaxyproject/galaxy-mcp in small pull requests. The broker and the deployment stay here.
- `run_tool` and `get_tool_input_template` come from [`tool-requests.ts`](apps/service/src/tool-requests.ts), not galaxy-ops. `run_tool` submits through Galaxy's tool request API, using the legacy `/api/tools` on sites listed in that file or when the tool request API returns HTTP 500, and returns without waiting for the jobs; `get_tool_input_template` gives the nested input that API takes. galaxy-ops' own `run_tool` still posts to the legacy `/api/tools`, up to at least `0.5`. Switch to galaxy-ops' versions once a release offers this; do not copy galaxy-ops into this repository.

## Quick start

Requirements:

- Node.js 22, with Corepack enabled (`corepack enable`; it may need `sudo` when Node.js is installed system-wide). The package scripts call `pnpm` directly, so `corepack pnpm` alone is not enough.
- Python 3 with Pillow, and Poppler (`pdfinfo`, `pdftotext`, `pdftoppm`) on `PATH`, for reading reports.
  - macOS: `brew install poppler`, and Pillow in a virtual environment (`python3 -m venv .venv && .venv/bin/pip install pillow`, then activate it).
  - Debian/Ubuntu: `sudo apt-get install python3-pil poppler-utils fonts-dejavu-core`.
- Docker, for the broker tests.

Install and run the checks:

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm check        # lint, types, unit, contract and integration tests
pnpm check:all    # also the deploy-script and broker tests, as CI runs them
```

Run the service against one test Galaxy account:

```sh
cp .env.example .env
# In .env, set GALAXY_URL and GALAXY_API_KEY to a test account (never a production key).
pnpm dev
```

- The endpoint is `http://127.0.0.1:8080/mcp`. Without `GALAXY_URL` and `GALAXY_API_KEY` the service still starts and lists its tools, but Galaxy calls fail.
- This shared-key mode is for one trusted developer. Keep it on loopback; never publish it through a tunnel or use it for other people.
- `GET /healthz` checks the process and `GET /readyz` readiness. Neither proves that sign-in or a Galaxy call works.

To run the broker locally, see [Start the broker](docs/broker.md#start-the-broker) (`pnpm dev:broker`).

## Where to change what

| To change | Edit |
| --- | --- |
| Which tools exist, their descriptions and schemas | [`apps/service/src/mcp.ts`](apps/service/src/mcp.ts); every tool also needs a title in [`tool-titles.ts`](apps/service/src/tool-titles.ts) |
| Running tools and their input templates | [`tool-requests.ts`](apps/service/src/tool-requests.ts) |
| Run status (`get_run_status`, `show_run_status`) | [`run-status.ts`](apps/service/src/run-status.ts) |
| Reading reports (`read_dataset_report`) | [`report-reader.ts`](apps/service/src/report-reader.ts) and [`report-reader.py`](apps/service/src/report-reader.py) |
| Uploads, collections, user-defined tools, waiting, purpose notes | [`local-upload.ts`](apps/service/src/local-upload.ts), [`collections.ts`](apps/service/src/collections.ts), [`user-tools.ts`](apps/service/src/user-tools.ts), [`wait-datasets.ts`](apps/service/src/wait-datasets.ts), [`run-purpose.ts`](apps/service/src/run-purpose.ts) |
| Cards and the Galaxy panel (HTML, CSS and script) | [`history-summary-ui.ts`](apps/service/src/history-summary-ui.ts) |
| Home, support, privacy and terms pages | [`public-pages.ts`](apps/service/src/public-pages.ts) |
| HTTP routes, Host checks, health | [`app.ts`](apps/service/src/app.ts) |
| How `mcp` checks tokens and picks a Galaxy site | [`auth.ts`](apps/service/src/auth.ts), [`galaxy-connection.ts`](apps/service/src/galaxy-connection.ts) |
| Request logging and redaction | [`packages/protocol/src/index.ts`](packages/protocol/src/index.ts) |
| Usage counts | [`usage.ts`](apps/service/src/usage.ts); report: [`deploy/usage-report.py`](deploy/usage-report.py) |
| OAuth, consent and connection pages, built-in clients, site names | [`apps/broker/src/broker.ts`](apps/broker/src/broker.ts) |
| Broker storage and encryption | [`store.ts`](apps/broker/src/store.ts) |
| Signing in to a Galaxy site instead of an API key | [`galaxy-login.ts`](apps/broker/src/galaxy-login.ts) |
| Broker environment variables | [`apps/broker/src/index.ts`](apps/broker/src/index.ts) |
| Hosted Galaxy sites | [`deploy/galaxy-instances.json`](deploy/galaxy-instances.json) and the files in [Add a Galaxy site](docs/operations.md#add-a-galaxy-site) |
| Containers, proxy, release script | [`deploy/`](deploy), [`Dockerfile`](Dockerfile) |
| CI | [`.github/workflows/check.yml`](.github/workflows/check.yml) |
| Tests | `tests/unit`, `tests/contract` (tool list), `tests/integration` (service over HTTP), `tests/broker` (broker with PostgreSQL), `tests/deploy` (Python scripts) |

Changes that also need the plugin repository are listed in [CONTRIBUTING.md](CONTRIBUTING.md#changes-that-touch-another-repository).

## Documentation

| Document | For |
| --- | --- |
| [Tool and UI contracts](docs/tool-contracts.md) | What tools and cards promise; client compatibility; how to test |
| [Credential broker](docs/broker.md) | OAuth, consent, client registration, sites, tokens and broker settings |
| [AWS deployment](docs/aws-deployment.md) | Setting up a new server |
| [Operations runbook](docs/operations.md) | Releasing, verifying, rolling back, logs, usage, adding a site |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Checks, commit style, review, changes that touch the plugin |
| [SECURITY.md](SECURITY.md) | Reporting a vulnerability |

Logs contain protocol metadata only: never credentials, authorization headers, user or report content, or credential-bearing URLs. Keep it that way when adding log lines.
