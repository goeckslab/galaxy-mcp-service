# AWS deployment

First setup of the hosted stack. Releases and day-to-day work: [operations runbook](operations.md). Broker settings and clients: [broker guide](broker.md).

## Lightsail (single server)

[`deploy/lightsail.compose.json`](../deploy/lightsail.compose.json) runs Caddy, the MCP service, the broker and PostgreSQL on one server. It is not highly available; check capacity on a 2 GB machine.

### Before starting

- Attach a stable address and point an owned hostname at it.
- Open only TCP 80 and 443 publicly. Limit SSH to your addresses and the console's browser SSH. Never open 5432, 8080 or Caddy's admin port.
- Caddy gets certificates from Let's Encrypt: approve its [subscriber agreement](https://letsencrypt.org/repository/) first.
- Publish AAAA records only after IPv6 routing and firewall rules are verified.

### Settings

On the server, clone this repository at the release into the directory that stays, the live directory, and create `data/lightsail.env` in it, owner-only, without printing values. Single-quote JSON values.

New keys for a new service: `node deploy/test-settings.mjs staging HOST` (needs Node.js) writes `lightsail.env` with every key below into the current directory. Move it to `data/` and replace its image, test client and sites. To move an existing service, take its settings and database along instead: with new keys every user has to connect again.

| Setting | Value |
| --- | --- |
| `MCP_HOST` | DNS hostname, no scheme or path, such as `mcp.example.org`. MCP and broker share it. |
| `GALAXY_MCP_IMAGE` | `ghcr.io/goeckslab/galaxy-mcp-service@sha256:DIGEST`, pulled beforehand, or a tag built as below. Compose never pulls it. |
| `POSTGRES_PASSWORD` | At least 32 random characters, only letters, digits, `_` and `-` (it is part of a URL). Keep it stable. |
| `BROKER_ENCRYPTION_KEY`, `BROKER_COOKIE_KEYS_JSON`, `BROKER_JWKS_JSON`, `BROKER_RESOURCE_CLIENT_SECRET`, `BROKER_CLIENTS_JSON`, `GALAXY_INSTANCES_JSON` | As in the [broker guide](broker.md#start-the-broker). Optional: `BROKER_LOOKUP_KEY`, `BROKER_PREVIOUS_ENCRYPTION_KEYS`, `BROKER_GALAXY_LOGINS_JSON`, `BROKER_HIDDEN_SITES_JSON`. |
| `USAGE_HASH_KEY` | `openssl rand -base64 48`. Never change it: every returning user would count as new. |

### Start

From the repository root, with a tag named as in [release naming](operations.md#2-tag-the-release), the same as in `GALAXY_MCP_IMAGE`:

```sh
docker build -t galaxy-mcp-service:release-YYYYMMDD-NAME \
  --label org.opencontainers.image.version=release-YYYYMMDD-NAME \
  --label org.opencontainers.image.revision=$(git rev-parse HEAD) \
  --label org.galaxyproject.mcp.config-format=$(cat deploy/CONFIG_FORMAT) .
docker compose --env-file data/lightsail.env -f deploy/lightsail.compose.json config --quiet
docker compose --env-file data/lightsail.env -f deploy/lightsail.compose.json run --rm --no-deps -T proxy caddy validate --config /etc/caddy/Caddyfile < /dev/null
docker compose --env-file data/lightsail.env -f deploy/lightsail.compose.json up -d --wait --wait-timeout 180
```

On an empty database one broker can fail its first start; run `up` again. If it keeps failing, its log names a missing setting; for `SyntaxError`, run the [JSON check](operations.md#change-the-configuration). MCP can retry while Caddy gets its certificate.

- Never run `compose config` without `--quiet`, dump container environments, or capture secret files in logs or screenshots.
- Never run `down --volumes` on production. Volumes are not backups.
- Turn on automatic snapshots of the instance before public onboarding. They hold the database and its keys: restrict who can use them. [Restore from one](operations.md#restore-a-lost-server).
- PostgreSQL major upgrades need its migration procedure, not a new image tag.
- Never replace OAuth with a shared key to get a green health check.
- Deployment-specific Caddy routes (ownership challenges, reviewer media) go only in the live Caddyfile, never in the repository.

### After startup

1. Check public TLS, `/mcp` rejecting anonymous requests, each client's real callback, isolation between two users and two Galaxy sites, token revocation, and a restart.
2. [Set up the server](operations.md#set-up-the-server) for releases and alerts.
