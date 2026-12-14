# AWS deployment

First setup of the hosted stack. Releases and day-to-day work: [operations runbook](operations.md). Broker settings and clients: [broker guide](broker.md).

## Lightsail (single server)

[`deploy/lightsail.compose.json`](../deploy/lightsail.compose.json) runs Caddy, the MCP service, the broker and PostgreSQL on one server. It is not highly available; check capacity on a 2 GB machine.

### Before starting

- Attach a stable address and point an owned hostname at it.
- Open only TCP 80 and 443 publicly; restrict SSH. Never open 5432, 8080 or Caddy's admin port.
- Caddy gets certificates from Let's Encrypt: approve its [subscriber agreement](https://letsencrypt.org/repository/) first.
- Publish AAAA records only after IPv6 routing and firewall rules are verified.

### Settings

Create `data/lightsail.env`, owner-only, without printing values. Single-quote JSON values.

| Setting | Value |
| --- | --- |
| `MCP_HOST` | DNS hostname, no scheme or path, such as `mcp.example.org`. MCP and broker share it. |
| `LEGACY_MCP_HOST`, `LEGACY_BROKER_HOST` | The original two hostnames, until the [legacy removal](operations.md#remove-the-legacy-hostnames-from-the-server). |
| `GALAXY_MCP_IMAGE` | `ghcr.io/goeckslab/galaxy-mcp-service@sha256:DIGEST`, pulled beforehand, or a tag built as below. Compose never pulls it. |
| `POSTGRES_PASSWORD` | At least 32 random characters, only letters, digits, `_` and `-` (it is part of a URL). Keep it stable. |
| `BROKER_ENCRYPTION_KEY`, `BROKER_COOKIE_KEYS_JSON`, `BROKER_JWKS_JSON`, `BROKER_RESOURCE_CLIENT_SECRET`, `BROKER_CLIENTS_JSON`, `GALAXY_INSTANCES_JSON` | As in the [broker guide](broker.md#start-the-broker). Optional: `BROKER_LOOKUP_KEY`, `BROKER_PREVIOUS_ENCRYPTION_KEYS`, `BROKER_GALAXY_LOGINS_JSON`, `BROKER_HIDDEN_SITES_JSON`. |
| `USAGE_HASH_KEY` | `openssl rand -base64 48`. Back it up with the broker keys and never change it: every returning user would count as new. |

### Start

From the repository root, with a tag named as in [release naming](operations.md#2-tag-the-release), the same as in `GALAXY_MCP_IMAGE`:

```sh
docker build -t galaxy-mcp-service:release-YYYYMMDD-NAME \
  --label org.opencontainers.image.version=release-YYYYMMDD-NAME \
  --label org.opencontainers.image.revision=$(git rev-parse HEAD) \
  --label org.galaxyproject.mcp.config-format=$(cat deploy/CONFIG_FORMAT) .
docker compose --env-file data/lightsail.env -f deploy/lightsail.compose.json config --quiet
docker compose --env-file data/lightsail.env -f deploy/lightsail.compose.json run --rm --no-deps proxy caddy validate --config /etc/caddy/Caddyfile
docker compose --env-file data/lightsail.env -f deploy/lightsail.compose.json up -d --wait --wait-timeout 180
```

On an empty database one broker can fail its first start; run `up` again. MCP can retry while Caddy gets its certificate.

- Never run `compose config` without `--quiet`, dump container environments, or capture secret files in logs or screenshots.
- Never run `down --volumes` on production. Volumes are not backups.
- Back up the database and broker keys separately, encrypted, and test a restore before public onboarding.
- PostgreSQL major upgrades need its migration procedure, not a new image tag.
- Never replace OAuth with a shared key to get a green health check.
- Deployment-specific Caddy routes (ownership challenges, reviewer media) go only in the live Caddyfile, never in the repository.

### After startup

1. Check public TLS, `/mcp` rejecting anonymous requests, each client's real callback, isolation between two users and two Galaxy sites, token revocation, and a restart.
2. [Set up the server](operations.md#set-up-the-server) for releases and alerts.

## ECS Express (MCP service only)

[`deploy/ecs-express.json`](../deploy/ecs-express.json) runs the MCP service on ECS Express Mode. It does not deploy the broker, a domain or DNS. Deploy the broker on its own HTTPS origin with a private PostgreSQL (verified TLS, encrypted backups); Cognito cannot replace it, since it lacks the credential-bearing introspection the service needs.

Parameters (no defaults):

| Parameter | Value |
| --- | --- |
| `ServiceName` | Service name. |
| `ImageUri` | ECR image by digest, built for `linux/amd64`. |
| `ExecutionRoleArn`, `InfrastructureRoleArn` | Roles as in [AWS's guide](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/express-service-getting-started.html). The execution role also needs access to the secret and, for a customer-managed key, `kms:Decrypt`. |
| `PublicSubnetA`, `PublicSubnetB` | Public subnets in one VPC, different zones, Internet Gateway routes, 8+ free IPs each. Private subnets give an internal load balancer. |
| `PublicBaseUrl` | HTTPS origin clients use, no trailing slash or `/mcp`. Needs an ACM certificate in the Region. |
| `OAuthMetadataUrl`, `IntrospectionClientId` | The running broker's metadata URL and the resource client ID. |
| `IntrospectionSecretArn` | Secrets Manager ARN whose whole `SecretString` is the client secret, not JSON. Rotating it needs new tasks. |
| `GalaxyInstancesJson` | The broker's site map. No API keys. |

Validate (no AWS calls), then create and review a change set in CloudFormation before executing it:

```sh
pnpm exec vitest run tests/unit/deployment.test.ts
cfn-lint deploy/ecs-express.json   # a release that knows AWS::ECS::ExpressGatewayService
```

Connect the hostname ([AWS procedure](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/express-service-advanced-customization.html)); the stack outputs name the listener and rule:

1. Add the hostname as another OR value of the Express-managed rule's host-header condition. Keep the AWS hostname and forward actions.
2. Attach the ACM certificate to the HTTPS listener.
3. Point a Route 53 alias, or an external CNAME, at the load balancer.

Record these changes and recheck them after service updates. Never loosen the service's Host check to work around routing. Then check HTTPS and `/readyz` on the custom hostname, `/mcp` returning 401, and the checks in [After startup](#after-startup).
