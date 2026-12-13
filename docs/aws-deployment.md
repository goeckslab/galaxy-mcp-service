# AWS deployment

How to set up the service on a new AWS Lightsail server. It is for operators; end users install the [Galaxy plugin](https://github.com/galaxyproject/galaxy-hosted-plugin) instead. To release, check, roll back or look after an existing server, use the [operations runbook](operations.md). Configure persistent secrets and OAuth clients with the [broker guide](broker.md).

## Single Lightsail server

[Lightsail Compose](../deploy/lightsail.compose.json) runs the MCP service, OAuth broker, PostgreSQL and Caddy on one Linux server. It creates no AWS resources by itself. A 2 GB machine needs real capacity checks before release and is not highly available.

Only Caddy publishes ports 80/443. MCP and broker ports are unpublished; PostgreSQL is on an internal Docker network shared only with the broker. The database connection stays on that one host's private bridge, without TLS; a remote database requires verified TLS. Applications retain the image's non-root user and readiness checks, read-only root filesystems, and per-container memory/log limits. Named volumes preserve the database and certificate state across container replacements; **volumes are not backups**.

Before starting, approve the server/network costs, attach a stable address, and point the owned hostnames at it: `MCP_HOST` and, while the Compose file still has the legacy services, `LEGACY_MCP_HOST` and `LEGACY_BROKER_HOST`. Allow public TCP 80/443 only after approving public exposure; keep SSH restricted and never open ports 5432, 8080 or Caddy's administration port. Caddy obtains and renews [public HTTPS certificates](https://caddyserver.com/docs/automatic-https) using only Let's Encrypt; obtain approval of the applicable [subscriber agreement](https://letsencrypt.org/repository/) before starting certificate issuance. Certificate Transparency publishes the certified hostnames, not application data. Publish AAAA records only when IPv6 routing and firewall rules are verified.

Create an owner-only `data/lightsail.env` using the deployment's secret-custody process; `data/` is excluded from Git and Docker builds. Set these variables without printing their values:

- `MCP_HOST`: the DNS hostname, without a scheme or path, such as `mcp.example.org`. The MCP service and the broker share it: Caddy sends the OAuth and connection-management paths to the broker and everything else to MCP, and the broker's issuer is `https://MCP_HOST`.
- `LEGACY_MCP_HOST` and `LEGACY_BROKER_HOST`: the two hostnames of the original deployment, served by the `legacy-mcp` and `legacy-broker` containers with the same image, secrets and database. The Compose file requires them. When to remove them, and how: [Legacy hostnames](operations.md#legacy-hostnames).
- `GALAXY_MCP_IMAGE`: a unique local release tag built from the repository's Dockerfile on the target architecture, or an already-loaded digest-pinned image. Both application containers use that exact image; Compose will not pull a replacement.
- `POSTGRES_PASSWORD`: a persistent cryptographically random password of at least 32 characters using only URL-safe letters, digits, `_` and `-` because it is also part of the broker database URL.
- `BROKER_ENCRYPTION_KEY`, `BROKER_COOKIE_KEYS_JSON`, `BROKER_JWKS_JSON`, `BROKER_RESOURCE_CLIENT_SECRET`, `BROKER_CLIENTS_JSON` and `GALAXY_INSTANCES_JSON`: the persistent secrets, actual provider registrations and approved instance map described in the [broker guide](broker.md). Single-quote JSON values in the env file. There is no shared Galaxy key and no example callback registered automatically.
- `USAGE_HASH_KEY`: a persistent random key of at least 32 bytes, base64-encoded, for example from `openssl rand -base64 48`. The MCP containers use it to count users without storing who they are (see the privacy notice). Keep and back it up like the broker keys: with a new key, every returning user counts as new. Counts live in the `usage-data` volume; see [Read usage](operations.md#read-usage).

From the repository root, after these inputs and approvals are in place:

```sh
docker build -t galaxy-mcp-service:release-YYYYMMDD .
docker compose --env-file data/lightsail.env -f deploy/lightsail.compose.json config --quiet
docker compose --env-file data/lightsail.env -f deploy/lightsail.compose.json run --rm --no-deps proxy caddy validate --config /etc/caddy/Caddyfile
docker compose --env-file data/lightsail.env -f deploy/lightsail.compose.json up -d --wait --wait-timeout 180
```

Replace the example tag and use the same tag in `GALAXY_MCP_IMAGE`. Never run plain `compose config`, dump container environment, or capture secret files in logs/screenshots. Restrict access to the host and Docker daemon, which can read container configuration. Back up the database and persistent broker keys separately into approved encrypted custody and verify a restore before public onboarding. Do not use `down --volumes` on production. For a PostgreSQL major upgrade, follow its migration procedure rather than changing the image tag in place.

The proxy has no backend startup dependency, PostgreSQL must become healthy before the broker starts, and MCP waits for the broker. MCP discovery uses the real broker HTTPS hostname, resolved to Caddy inside the Docker network, without disabling certificate verification. The initial MCP start can retry while Caddy obtains its certificate. Repeated failures need investigation; do not replace OAuth with a shared key to get a green health check. Caddy preserves Host, rejects spoofed forwarded headers by default, and streams SSE without response buffering. Its request-error log is excluded to avoid recording OAuth callback query strings; process/TLS logs and metadata-only application logs remain available. Do not enable raw request/debug logging.

The checked-in Caddyfile is a generic deployment configuration. Directory ownership challenges and reviewer-only media routes are deployment-specific: add them to the operator's live Caddyfile only when needed, and keep that configuration out of the public repository. Routine MCP releases do not replace or reload the proxy. Before changing the live Caddyfile, verify that any active review links and ownership challenge will remain reachable.

After startup, verify valid public TLS, unauthenticated MCP rejection, actual provider callbacks, two-user/two-instance isolation, token revocation and a restart. Passing local configuration checks or creating a domain does not establish a running or release-ready service.

### Routine updates

Releases, verification, manual rollback, logs, usage and new sites are in the [operations runbook](operations.md). [`deploy/release.py`](../deploy/release.py) updates the MCP and broker containers only. Initial setup, broker or database migrations and changes to the Compose topology are separate operations. The Compose file gives MCP and broker one image setting: do not follow an MCP-only release with a full-stack `up` unless a broker update is also intended and reviewed.
