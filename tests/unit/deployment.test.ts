import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { knownSites } from "../../apps/broker/src/sites.js";

const lightsail = JSON.parse(
  readFileSync(new URL("../../deploy/lightsail.compose.json", import.meta.url), "utf8"),
);

describe("AWS deployment boundary", () => {
  it("keeps the Lightsail database and app ports private with mandatory Universal OAuth inputs", () => {
    const { proxy, mcp, broker, postgres } = lightsail.services;
    expect(Object.keys(lightsail.services)).toEqual(["proxy", "mcp", "broker", "postgres"]);
    expect(proxy.ports).toEqual(["80:80", "443:443"]);
    for (const backend of [mcp, broker, postgres]) expect(backend).not.toHaveProperty("ports");
    expect(lightsail.networks.database.internal).toBe(true);
    expect(postgres.networks).toEqual(["database"]);
    expect(broker.networks).toEqual(["app", "database"]);
    expect(mcp.networks).toEqual(["app"]);
    expect(proxy.networks.app.aliases).toEqual(["${MCP_HOST:?Set the owned MCP hostname}"]);
    expect(Object.keys(proxy.environment)).toEqual(["MCP_HOST"]);
    expect(proxy).not.toHaveProperty("depends_on");
    expect(broker.depends_on.postgres.condition).toBe("service_healthy");
    expect(mcp.depends_on.broker.condition).toBe("service_healthy");
    for (const backend of [mcp, broker]) {
      expect(backend.image).toContain("${GALAXY_MCP_IMAGE:?");
      expect(backend.pull_policy).toBe("never");
      expect(backend.read_only).toBe(true);
      expect(backend.cap_drop).toEqual(["ALL"]);
      expect(backend.environment).not.toHaveProperty("GALAXY_API_KEY");
      expect(backend.environment).not.toHaveProperty("BROKER_ALLOW_LOOPBACK");
      expect(backend.environment.GALAXY_INSTANCES_JSON).toContain(":?");
    }
    expect(mcp.environment.OAUTH_INTROSPECTION_CLIENT_SECRET).toBe(
      broker.environment.BROKER_RESOURCE_CLIENT_SECRET,
    );
    expect(mcp.environment.OAUTH_INTROSPECTION_CLIENT_ID).toBe(
      broker.environment.BROKER_RESOURCE_CLIENT_ID,
    );
    expect(broker.environment.BROKER_RESOURCE).toBe(`${mcp.environment.PUBLIC_BASE_URL}/mcp`);
    expect(mcp.environment.OAUTH_METADATA_URL).toBe(
      `${broker.environment.BROKER_ISSUER}/.well-known/oauth-authorization-server`,
    );
    expect(broker.environment.BROKER_ISSUER).toBe(mcp.environment.PUBLIC_BASE_URL);
    expect(broker.environment.BROKER_GALAXY_LOGINS_JSON).toBe("${BROKER_GALAXY_LOGINS_JSON:-}");
    for (const key of [
      "BROKER_ENCRYPTION_KEY",
      "BROKER_JWKS_JSON",
      "BROKER_COOKIE_KEYS_JSON",
      "BROKER_CLIENTS_JSON",
    ])
      expect(broker.environment[key]).toContain(":?");
    // Keys for a rotation are optional and passed through.
    for (const key of ["BROKER_PREVIOUS_ENCRYPTION_KEYS", "BROKER_LOOKUP_KEY"])
      expect(broker.environment[key]).toBe(`\${${key}:-}`);
    for (const sidecar of [proxy, postgres]) expect(sidecar.image).toMatch(/@sha256:[a-f0-9]{64}$/);
    expect(postgres.volumes).toEqual(["postgres-data:/var/lib/postgresql/data"]);
    // Usage counts live on their own volume, with a key that must persist: a new key would count every returning user as new.
    expect(mcp.volumes).toEqual(["usage-data:/app/usage"]);
    expect(mcp.environment.USAGE_DIR).toBe("/app/usage");
    expect(mcp.environment.USAGE_HASH_KEY).toBe(
      "${USAGE_HASH_KEY:?Set the persistent usage hash key}",
    );
    expect(broker).not.toHaveProperty("volumes");
    const proxyConfig = readFileSync(new URL("../../deploy/Caddyfile", import.meta.url), "utf8");
    expect(proxyConfig).toContain("admin off");
    expect(proxyConfig).toContain("exclude http.log.error");
    expect(proxyConfig).toContain("cert_issuer acme");
    expect(proxyConfig).toContain("dir https://acme-v02.api.letsencrypt.org/directory");
    expect(proxyConfig).not.toContain("tls_insecure_skip_verify");
    const shared = /\{\$MCP_HOST\} \{\n\t@broker path ([^\n]+)/.exec(proxyConfig)![1]!.split(" ");
    for (const path of [
      "/.well-known/oauth-authorization-server",
      "/auth",
      "/token",
      "/jwks",
      "/interaction/*",
      "/connections/*",
      "/management/*",
    ])
      expect(shared).toContain(path);
    for (const path of ["/", "/mcp", "/readyz", "/support"]) expect(shared).not.toContain(path);
    expect(proxyConfig).not.toContain("openai-apps-challenge");
    expect(proxyConfig).not.toContain("/review/");
  });
});

it("names every Galaxy site in the site map, and links all but the test server on the home page", () => {
  const file = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
  const sites = Object.values(
    JSON.parse(file("deploy/galaxy-instances.json")) as Record<string, string>,
  ).sort();
  expect(Object.keys(knownSites).sort()).toEqual(sites);
  const linked = [
    ...file("apps/service/public/home.html").matchAll(/<a href="([^"]+)">[^<]+<span>/g),
  ].map((link) => link[1]);
  // The test server works, but the home page does not offer it.
  expect(linked.sort()).toEqual(sites.filter((url) => url !== "https://test.galaxyproject.org"));
});

it("writes every setting the Compose file requires into the staging settings", () => {
  const directory = mkdtempSync(join(tmpdir(), "staging-settings-"));
  try {
    const script = fileURLToPath(new URL("../../deploy/test-settings.mjs", import.meta.url));
    execFileSync(process.execPath, [script, "staging", "mcp.example.org"], { cwd: directory });
    const written = [
      ...readFileSync(join(directory, "lightsail.env"), "utf8").matchAll(/^(\w+)=./gm),
    ].map((setting) => setting[1]);
    const required = [...JSON.stringify(lightsail).matchAll(/\$\{(\w+):\?/g)].map(
      (setting) => setting[1],
    );
    expect(written).toEqual(expect.arrayContaining(required));
  } finally {
    rmSync(directory, { recursive: true });
  }
});
