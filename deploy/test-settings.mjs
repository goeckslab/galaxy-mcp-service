#!/usr/bin/env node
// Writes settings for a manual test (docs/manual-test.md) with new keys, never production's.
//   node deploy/test-settings.mjs local DIR      broker.env and service.env, both on loopback
//   node deploy/test-settings.mjs staging HOST   lightsail.env for the Compose file
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

const [mode, where] = process.argv.slice(2);
if (!["local", "staging"].includes(mode) || !where) {
  process.stderr.write("Usage: test-settings.mjs local DIR | staging HOST\n");
  process.exit(2);
}
const jwk = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
  format: "jwk",
});
const secret = randomBytes(32).toString("hex");
const broker = {
  BROKER_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  BROKER_COOKIE_KEYS_JSON: JSON.stringify([randomBytes(32).toString("hex")]),
  BROKER_JWKS_JSON: JSON.stringify({ keys: [{ ...jwk, kid: "test-1", alg: "RS256", use: "sig" }] }),
  // MCP Inspector's callbacks.
  BROKER_CLIENTS_JSON: JSON.stringify([
    {
      client_id: "test-inspector",
      client_name: "MCP Inspector",
      application_type: "native",
      redirect_uris: [
        "http://localhost:6274/oauth/callback",
        "http://localhost:6274/oauth/callback/debug",
      ],
      token_endpoint_auth_method: "none",
    },
  ]),
  BROKER_RESOURCE_CLIENT_SECRET: secret,
  GALAXY_INSTANCES_JSON: JSON.stringify({
    us: "https://usegalaxy.org",
    eu: "https://usegalaxy.eu",
    test: "https://test.galaxyproject.org",
  }),
};
const write = (path, values) =>
  writeFileSync(
    path,
    Object.entries(values)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n") + "\n",
    { mode: 0o600 },
  );

if (mode === "staging") {
  write("lightsail.env", {
    MCP_HOST: where,
    // The image the containers run; the deploy command keeps it here.
    GALAXY_MCP_IMAGE: "'galaxy-mcp-staging'",
    POSTGRES_PASSWORD: randomBytes(24).toString("hex"),
    USAGE_HASH_KEY: randomBytes(32).toString("base64"),
    ...broker,
  });
} else {
  write(join(where, "broker.env"), {
    HOST: "127.0.0.1",
    PORT: "8081",
    BROKER_ISSUER: "http://127.0.0.1:8081",
    BROKER_RESOURCE: "http://127.0.0.1:8080/mcp",
    BROKER_DATABASE_URL: "postgresql://postgres:local@127.0.0.1:5433/galaxy_broker",
    BROKER_RESOURCE_CLIENT_ID: "galaxy-mcp-resource-server",
    BROKER_ALLOW_LOOPBACK: "1",
    ...broker,
  });
  write(join(where, "service.env"), {
    HOST: "127.0.0.1",
    PORT: "8080",
    PUBLIC_BASE_URL: "http://127.0.0.1:8080",
    OAUTH_METADATA_URL: "http://127.0.0.1:8081/.well-known/oauth-authorization-server",
    OAUTH_INTROSPECTION_CLIENT_ID: "galaxy-mcp-resource-server",
    OAUTH_INTROSPECTION_CLIENT_SECRET: secret,
    GALAXY_INSTANCES_JSON: broker.GALAXY_INSTANCES_JSON,
  });
}
