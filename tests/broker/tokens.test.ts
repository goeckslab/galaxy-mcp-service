import { describe, expect, it } from "vitest";

import { loadUniversalAuth } from "../../apps/service/src/auth.js";
import { modernRequest, startTestService } from "../helpers/service.js";
import {
  type Tokens,
  apiRequests,
  broker,
  codeFor,
  config,
  database,
  exchange,
  introspect,
  keys,
  otherClientSecret,
  resource,
  restartBroker,
  tokenRequest,
  tokens,
  useBroker,
} from "./harness.js";

useBroker();

describe("Tokens, grants and introspection", () => {
  it("authorizes a bundle atomically, persists and refreshes it, and revokes it without expanding or revoking an existing grant", async () => {
    const priorToken = await tokens();
    const fields = { "api_key.us": keys.us, "api_key.eu": keys.eu };
    const response = await exchange(await codeFor("us", "client-a", undefined, {}, fields));
    expect(response.status).toBe(200);
    const issued = (await response.json()) as Tokens;
    expect(JSON.stringify(issued)).not.toMatch(/fixture-.*-key|galaxy_connections/);
    const expected = {
      active: true,
      galaxy_connections: [
        { instance: "eu", api_key: keys.eu, url: config.instances.eu },
        { instance: "us", api_key: keys.us, url: config.instances.us },
      ],
    };
    const introspection = await (await introspect(issued.access_token)).json();
    expect(introspection).toMatchObject(expected);
    expect(introspection).not.toHaveProperty("galaxy_api_key");
    expect(introspection).not.toHaveProperty("galaxy_instance");
    expect(await (await introspect(issued.access_token, "client-a", "")).json()).toEqual({
      active: false,
    });
    const prior = await (await introspect(priorToken.access_token)).json();
    expect(prior).toMatchObject({
      active: true,
      galaxy_connections: [{ instance: "us", api_key: keys.us, url: config.instances.us }],
    });
    expect(prior.sub).not.toBe(introspection.sub);
    const auth = await loadUniversalAuth({
      metadataUrl: `${config.issuer}/.well-known/oauth-authorization-server`,
      introspectionClientId: config.resourceClientId,
      introspectionClientSecret: config.resourceClientSecret,
      instancesJson: JSON.stringify(config.instances),
      resourceServerUrl: resource,
    });
    const mcp = await startTestService({ auth });
    try {
      await Promise.all(
        ["us", "eu"].map(async (instance) => {
          const request = modernRequest("tools/call", {
            name: "get_histories",
            arguments: { instance },
          });
          request.headers.set("authorization", `Bearer ${issued.access_token}`);
          const response = await fetch(`${mcp.baseUrl}/mcp`, {
            method: "POST",
            headers: request.headers,
            body: JSON.stringify(request.body),
          });
          expect(response.status).toBe(200);
          const payload = await response.json();
          expect(payload.result.structuredContent).toMatchObject({
            galaxy: { instance, url: config.instances[instance] },
            histories: [{ name: `Private ${instance} history` }],
          });
          expect(JSON.stringify(payload)).not.toMatch(/fixture-.*-key/);
        }),
      );
      expect(mcp.logs.join(" ")).not.toContain(issued.access_token);
    } finally {
      await mcp.stop();
    }
    await restartBroker();
    expect(await (await introspect(issued.access_token)).json()).toMatchObject(expected);
    const refreshed = await tokenRequest({
      client_id: "client-a",
      grant_type: "refresh_token",
      refresh_token: issued.refresh_token,
      resource,
    });
    expect(refreshed.status).toBe(200);
    const rotated = (await refreshed.json()) as Tokens;
    expect(await (await introspect(rotated.access_token)).json()).toMatchObject(expected);
    const revoked = await fetch(`${config.issuer}/token/revocation`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: "client-a", token: rotated.refresh_token }),
    });
    expect(revoked.status).toBe(200);
    expect(await (await introspect(rotated.access_token)).json()).toEqual({ active: false });
    expect(
      (
        await tokenRequest({
          client_id: "client-a",
          grant_type: "refresh_token",
          refresh_token: rotated.refresh_token,
          resource,
        })
      ).status,
    ).toBe(400);
    expect(await (await introspect(priorToken.access_token)).json()).toMatchObject({
      active: true,
      galaxy_connections: [{ instance: "us" }],
    });
    const stored = await database.query<{ payload: Buffer }>(
      "SELECT payload FROM galaxy_broker_credentials",
    );
    expect(
      stored.rows.every((row) => !row.payload.includes(keys.us) && !row.payload.includes(keys.eu)),
    ).toBe(true);
  });

  it("invalidates the complete bundle if any allowed site is remapped", async () => {
    const issued = (await (
      await exchange(
        await codeFor(
          "us",
          "client-a",
          undefined,
          {},
          { "api_key.us": keys.us, "api_key.eu": keys.eu },
        ),
      )
    ).json()) as Tokens;
    await restartBroker({
      ...config,
      instances: { ...config.instances, us: config.instances.eu! },
    });
    try {
      expect(await (await introspect(issued.access_token)).json()).toEqual({ active: false });
    } finally {
      await restartBroker();
    }
  });

  it("uses genuine OAuth discovery, PKCE login/consent and privileged introspection with the existing MCP server", async () => {
    const us = await tokens("us");
    const eu = await tokens("eu", "client-b");
    const first = await (await introspect(us.access_token)).json();
    const second = await (await introspect(eu.access_token)).json();
    expect(first).toMatchObject({
      active: true,
      client_id: "client-a",
      aud: resource,
      galaxy_connections: [{ instance: "us", api_key: keys.us, url: config.instances.us }],
    });
    expect(second).toMatchObject({
      active: true,
      client_id: "client-b",
      galaxy_connections: [{ instance: "eu", api_key: keys.eu }],
    });
    expect(first.sub).not.toBe(second.sub);
    expect(await (await introspect(us.access_token, "client-a", "")).json()).toEqual({
      active: false,
    });
    expect(
      await (await introspect(us.access_token, "other-confidential", otherClientSecret)).json(),
    ).toEqual({ active: false });
    expect(await (await introspect(us.refresh_token)).json()).toEqual({ active: false });
    expect(
      (await introspect(us.access_token, config.resourceClientId, "wrong-secret")).status,
    ).toBe(401);
    const auth = await loadUniversalAuth({
      metadataUrl: `${config.issuer}/.well-known/oauth-authorization-server`,
      introspectionClientId: config.resourceClientId,
      introspectionClientSecret: config.resourceClientSecret,
      instancesJson: JSON.stringify(config.instances),
      resourceServerUrl: resource,
    });
    const mcp = await startTestService({ auth });
    try {
      for (const [token, instance] of [
        [us.access_token, "us"],
        [eu.access_token, "eu"],
      ]) {
        const request = modernRequest("tools/call", { name: "get_histories", arguments: {} });
        request.headers.set("authorization", `Bearer ${token}`);
        const response = await fetch(`${mcp.baseUrl}/mcp`, {
          method: "POST",
          headers: request.headers,
          body: JSON.stringify(request.body),
        });
        expect(response.status).toBe(200);
        const output = await response.text();
        expect(output).toContain(`Private ${instance} history`);
        expect(output).not.toMatch(/fixture-.*-key/);
      }
      expect(mcp.logs.join(" ")).not.toContain(us.access_token);
      expect(mcp.logs.join(" ")).not.toContain(keys.us);
    } finally {
      await mcp.stop();
    }
  });

  it("binds codes to PKCE/client/resource and atomically allows only one concurrent redemption", async () => {
    for (const overrides of [
      { code_verifier: "bad" },
      { client_id: "client-b" },
      { resource: "https://other.test/mcp" },
    ]) {
      expect((await exchange(await codeFor(), overrides)).status).toBe(400);
    }
    const auth = await codeFor();
    const pair = await Promise.all([exchange(auth), exchange(auth)]);
    expect(pair.map((response) => response.status).sort()).toEqual([200, 400]);
    const winner = (await pair.find((response) => response.status === 200)!.json()) as Tokens;
    expect(await (await introspect(winner.access_token)).json()).toEqual({ active: false });
  });

  it("persists tokens across provider restart, revokes refresh replays, and isolates another user's grant", async () => {
    const first = await tokens();
    const other = await tokens("eu", "client-b");
    const beforeRecovery = apiRequests.length;
    // Only connections in this suite's dedicated fixture database are interrupted.
    const interrupted = await database.query<{ pg_terminate_backend: boolean }>(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()",
    );
    expect(interrupted.rows.some((row) => row.pg_terminate_backend)).toBe(true);
    await expect.poll(async () => (await fetch(`${config.issuer}/readyz`)).status).toBe(200);
    expect(await (await introspect(first.access_token)).json()).toMatchObject({ active: true });
    expect(apiRequests).toHaveLength(beforeRecovery);
    await restartBroker();
    expect(await (await introspect(first.access_token)).json()).toMatchObject({
      active: true,
      galaxy_connections: [{ api_key: keys.us }],
    });
    const refresh = () =>
      tokenRequest({
        client_id: "client-a",
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        resource,
      });
    const refreshed = await refresh();
    expect(refreshed.status).toBe(200);
    const rotated = (await refreshed.json()) as Tokens;
    expect(rotated.refresh_token).not.toBe(first.refresh_token);
    expect((await refresh()).status).toBe(400);
    expect(await (await introspect(rotated.access_token)).json()).toEqual({ active: false });
    expect(await (await introspect(other.access_token)).json()).toMatchObject({
      active: true,
      galaxy_connections: [{ api_key: keys.eu }],
    });
    const revoked = await fetch(`${config.issuer}/token/revocation`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: "client-b", token: other.access_token }),
    });
    expect(revoked.status).toBe(200);
    expect(await (await introspect(other.access_token)).json()).toEqual({ active: false });
    expect(
      (
        await tokenRequest({
          client_id: "client-b",
          grant_type: "refresh_token",
          refresh_token: other.refresh_token,
        })
      ).status,
    ).toBe(400);
  });

  it("invalidates an old credential when an instance alias is remapped", async () => {
    const before = await tokens();
    await restartBroker({
      ...config,
      instances: { ...config.instances, us: config.instances.eu! },
    });
    expect(await (await introspect(before.access_token)).json()).toEqual({ active: false });
    await restartBroker();
  });

  it("allows only one simultaneous refresh and revokes its chain after replay", async () => {
    const original = await tokens();
    const request = () =>
      tokenRequest({
        client_id: "client-a",
        grant_type: "refresh_token",
        refresh_token: original.refresh_token,
        resource,
      });
    const responses = await Promise.all([request(), request()]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 400]);
    const winner = (await responses.find((response) => response.status === 200)!.json()) as Tokens;
    expect(await (await introspect(winner.access_token)).json()).toEqual({ active: false });
    expect(
      (
        await tokenRequest({
          client_id: "client-a",
          grant_type: "refresh_token",
          refresh_token: winner.refresh_token,
        })
      ).status,
    ).toBe(400);
  });

  it("keeps an explicitly consented galaxy:full-only connection usable after browser session loss", async () => {
    const response = await exchange(
      await codeFor("us", "client-a", undefined, { scope: "galaxy:full" }),
    );
    expect(response.status).toBe(200);
    const issued = (await response.json()) as Tokens;
    expect(issued.refresh_token).toBeTruthy();
    await database.query("DELETE FROM galaxy_broker_models WHERE model='Session'");
    expect(await (await introspect(issued.access_token)).json()).toMatchObject({ active: true });
    const refreshed = await tokenRequest({
      client_id: "client-a",
      grant_type: "refresh_token",
      refresh_token: issued.refresh_token,
      resource,
    });
    expect(refreshed.status).toBe(200);
  });

  it("rejects expired access-token storage and preserves a valid refresh grant", async () => {
    const issued = await tokens();
    const storedToken = await broker.provider.AccessToken.find(issued.access_token);
    const grant = await broker.provider.Grant.find(storedToken!.grantId!);
    expect(grant!.exp).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60);
    expect(grant!.exp).toBeGreaterThan(Math.floor(Date.now() / 1000) + 29 * 24 * 60 * 60);
    expect(
      (
        await tokenRequest({
          client_id: "client-a",
          grant_type: "refresh_token",
          refresh_token: issued.refresh_token,
          resource,
          scope: "galaxy:full admin",
        })
      ).status,
    ).toBe(400);
    await database.query("UPDATE galaxy_broker_models SET expires_at=0 WHERE model='AccessToken'");
    expect(await (await introspect(issued.access_token)).json()).toEqual({ active: false });
    const refreshed = await tokenRequest({
      client_id: "client-a",
      grant_type: "refresh_token",
      refresh_token: issued.refresh_token,
      resource,
    });
    expect(refreshed.status).toBe(200);
    const current = (await refreshed.json()) as Tokens;
    expect(await (await introspect(current.access_token)).json()).toMatchObject({ active: true });
    await database.query("UPDATE galaxy_broker_models SET expires_at=0 WHERE model='Grant'");
    expect(await (await introspect(current.access_token)).json()).toEqual({ active: false });
    expect(
      (
        await tokenRequest({
          client_id: "client-a",
          grant_type: "refresh_token",
          refresh_token: current.refresh_token,
          resource,
        })
      ).status,
    ).toBe(400);
  });
});
