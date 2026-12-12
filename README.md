# galaxy-mcp-service

The hosted MCP server for Galaxy, at `https://mcp.galaxyproject.org/mcp`. AI clients sign in with OAuth and work with the user's own Galaxy histories, tools and workflows. Galaxy API calls come from [`@galaxyproject/galaxy-ops`](https://www.npmjs.com/package/@galaxyproject/galaxy-ops).

To use it from an AI assistant, follow the [Galaxy plugin guide](https://github.com/galaxyproject/galaxy-hosted-plugin). This repository is for developers and operators.

## Run locally

Needs Node.js 22 with Corepack (`corepack enable`, as the package scripts call `pnpm` directly), Python 3 with Pillow, and Poppler (`brew install poppler`, or `apt-get install python3-pil poppler-utils fonts-dejavu-core`).

```sh
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env   # set GALAXY_URL and GALAXY_API_KEY of a test account
pnpm dev               # http://127.0.0.1:8080/mcp
```

This shared-key mode is for one trusted user on loopback only.

## Docs

- [Credential broker](docs/broker.md): OAuth, client registration, Galaxy sites, run events.
- [AWS deployment](docs/aws-deployment.md): first setup of the hosted stack.
- [Operations](docs/operations.md): releases, rollback, monitoring.
- [Client compatibility](docs/client-compatibility.md): checks and client acceptance.

## Development

- `pnpm check` runs lint, types and tests; `pnpm check:all` also runs the deploy and broker tests, as CI does.
- `apps/service`: MCP tools and cards. `apps/broker`: authorization. `packages/protocol`: shared validation and logging. `deploy`: deployment files.
- `run_tool` and `get_tool_input_template` live in [tool-requests.ts](apps/service/src/tool-requests.ts) because they use Galaxy's tool request API, which galaxy-ops does not yet offer. Switch to galaxy-ops once it does.
