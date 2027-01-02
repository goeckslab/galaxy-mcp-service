import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import type { BrokerConfig } from "../../apps/broker/src/broker.js";
import {
  Browser,
  type Tokens,
  address,
  authorization,
  broker,
  codeFor,
  config,
  exchange,
  galaxy,
  introspect,
  keys,
  managementLink,
  resource,
  restartBroker,
  tokenRequest,
  useBroker,
} from "./harness.js";

useBroker();

describe("Built-in and metadata-document clients", () => {
  it.each([
    [
      "https://chatgpt.com/oauth/codex/client.json",
      ["http://127.0.0.1:43111/callback", "http://localhost:43112/callback"],
    ],
    [
      "https://claude.ai/oauth/claude-code-client-metadata",
      ["http://localhost:43113/callback", "http://127.0.0.1:43114/callback"],
    ],
    [
      "https://vscode.dev/oauth/client-metadata.json",
      ["http://127.0.0.1:43115/", "https://vscode.dev/redirect"],
    ],
    [
      "https://cursor.com/oauth/mcp-client.json",
      [
        "https://www.cursor.com/agents/mcp/oauth/callback",
        "https://www.cursor.com/bot/mcp/oauth/callback",
        "https://grok.com/connectors-oauth-exchange-code/",
        "http://localhost:8787/callback",
        "http://127.0.0.1:8787/callback",
      ],
    ],
    [
      "https://github.com/copilot/cli/client-metadata.json",
      ["http://127.0.0.1:43120/", "http://127.0.0.1:43121/callback"],
    ],
    [
      "galaxy-cursor",
      ["http://localhost:8787/callback", "https://www.cursor.com/agents/mcp/oauth/callback"],
    ],
    [
      "galaxy-gemini-cli",
      ["http://localhost:43116/oauth/callback", "http://localhost:43117/oauth/callback"],
    ],
    [
      "galaxy-gemini",
      [
        "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-0123456789abcdef01234567",
        "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-1234567890-mcp_example_org",
      ],
    ],
    ["galaxy-grok-build", ["http://localhost:3120/callback", "http://127.0.0.1:43118/callback"]],
    [
      "https://grok.com/oauth/mcp-client.json",
      [
        "https://grok.com/connectors-oauth-exchange-code/",
        "https://console.x.ai/connectors-oauth-exchange-code/",
      ],
    ],
    [
      "https://antigravity.google/oauth/client-metadata.json",
      ["https://antigravity.google/oauth-callback"],
    ],
    ["galaxy-claude-code", ["http://localhost:3118/callback", "http://127.0.0.1:43119/callback"]],
    ["galaxy-chatgpt", ["https://chatgpt.com/connector_platform_oauth_redirect"]],
    ["galaxy-user-check", ["http://127.0.0.1/callback"]],
  ] as const)(
    "authorizes the curated %s profile with issuer-bound callbacks, PKCE and isolated rotating refresh",
    async (clientId, callbacks) => {
      const client = await broker.provider.Client.find(clientId);
      expect(client?.applicationType).toBe(
        clientId.startsWith("https://grok.com/") ||
          clientId.startsWith("https://antigravity.google/") ||
          clientId === "galaxy-chatgpt" ||
          clientId === "galaxy-gemini"
          ? "web"
          : "native",
      );
      for (const redirect of [
        "https://attacker.example/callback",
        "http://localhost.attacker.example/callback",
        "http://127.0.0.2/callback",
        "http://localhost/callback/extra",
        "http://localhost/oauth/callback?next=evil",
        "https://grok.com/connectors-oauth-exchange-code",
        "https://grok.com:444/connectors-oauth-exchange-code/",
        "https://console.x.ai/connectors-oauth-exchange-code/?next=evil",
        "https://oauth-redirect.googleusercontent.com/r/attacker-project",
        "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-",
        "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-*",
        "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-1/../attacker-project",
        "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-1%2F..%2Fattacker",
        "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-1?next=evil",
        "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-1#evil",
        "https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-1",
        "https://oauth-redirect.googleusercontent.com.attacker.example/r/user_bound_custom-mcp-1",
        "http://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-1",
        "https://cursor.com/bot/mcp/oauth/callback",
        "https://www.cursor.com/bot/mcp/oauth/callback/extra",
        "https://www.cursor.com.attacker.example/bot/mcp/oauth/callback",
        "cursor://anysphere.cursor-mcp/oauth/callback",
      ]) {
        expect(client?.redirectUriAllowed(redirect)).toBe(false);
        const params = new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirect,
          response_type: "code",
          scope: "galaxy:full",
          resource,
          code_challenge_method: "S256",
          code_challenge: "fixture-challenge",
        });
        const rejected = await fetch(`${config.issuer}/auth?${params}`, { redirect: "manual" });
        expect(rejected.headers.get("location")).toBeNull();
        expect(rejected.status).toBe(400);
      }
      for (const redirect_uri of callbacks) {
        const issued = await codeFor("us", clientId, undefined, { redirect_uri });
        expect(issued.html).toContain(`<strong>${client?.clientName}</strong>`);
        const response = await exchange(issued, { redirect_uri });
        expect(response.status).toBe(200);
        const body = (await response.json()) as Tokens;
        expect(body.refresh_token).toBeTruthy();
        expect(JSON.stringify(body)).not.toContain(keys.us);
        expect(await (await introspect(body.access_token)).json()).toMatchObject({
          active: true,
          client_id: clientId,
          galaxy_connections: [{ instance: "us", api_key: keys.us }],
        });
        const refreshed = await tokenRequest({
          client_id: clientId,
          grant_type: "refresh_token",
          refresh_token: body.refresh_token,
          resource,
        });
        expect(refreshed.status).toBe(200);
        const rotated = (await refreshed.json()) as Tokens;
        expect(rotated.refresh_token).not.toBe(body.refresh_token);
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
      }
    },
  );

  it("uses Claude's published identity without registration while retaining consent, PKCE, refresh and metadata boundaries", async () => {
    const callbackUri = "https://claude.ai/api/mcp/auth_callback";
    const clientId = `https://claude.ai/oauth/fixture-${randomBytes(6).toString("hex")}`;
    const metadata = {
      client_id: clientId,
      client_name: "Untrusted display name",
      redirect_uris: [callbackUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
    const documents = new Map<string, object>([[clientId, metadata]]);
    const fetched: string[] = [];
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith(config.issuer) && !url.startsWith(address(galaxy))) {
        fetched.push(url);
        expect(init?.redirect).toBe("manual");
        expect(init?.signal).toBeTruthy();
        if (!documents.has(url)) throw new Error("Unexpected metadata fetch.");
        return Response.json(documents.get(url), { headers: { "cache-control": "max-age=60" } });
      }
      return originalFetch(input, init);
    });
    try {
      const discovery = await (
        await fetch(`${config.issuer}/.well-known/oauth-authorization-server`)
      ).json();
      expect(discovery.client_id_metadata_document_supported).toBe(true);
      expect(discovery.token_endpoint_auth_methods_supported).toContain("none");
      expect(discovery.registration_endpoint).toBeUndefined();
      expect(discovery.authorization_response_iss_parameter_supported).toBe(true);
      const issued = await codeFor("us", clientId, undefined, { redirect_uri: callbackUri });
      expect(issued.html).toContain("<strong>claude.ai</strong>");
      expect(issued.html).not.toContain(metadata.client_name);
      expect(fetched).toEqual([clientId]);
      expect(
        (await exchange(issued, { redirect_uri: callbackUri, code_verifier: "wrong-verifier" }))
          .status,
      ).toBe(400);
      // A rejected exchange may consume its code, so use a fresh explicitly consented grant.
      const response = await exchange(
        await codeFor("us", clientId, undefined, { redirect_uri: callbackUri }),
        { redirect_uri: callbackUri },
      );
      const body = (await response.json()) as Tokens;
      expect(response.status).toBe(200);
      expect(body).toMatchObject({ token_type: "Bearer", expires_in: 600 });
      expect(JSON.stringify(body)).not.toContain(keys.us);
      expect(await (await introspect(body.access_token)).json()).toMatchObject({
        active: true,
        client_id: clientId,
        galaxy_connections: [{ instance: "us", api_key: keys.us }],
      });
      const refreshed = await tokenRequest({
        client_id: clientId,
        grant_type: "refresh_token",
        refresh_token: body.refresh_token,
        resource,
      });
      const rotated = (await refreshed.json()) as Tokens;
      expect(refreshed.status).toBe(200);
      expect(rotated.refresh_token).not.toBe(body.refresh_token);
      expect(await (await introspect(rotated.access_token)).json()).toMatchObject({
        active: true,
        client_id: clientId,
      });
      const link = (await (await managementLink(rotated.access_token)).json()) as { url: string };
      const browser = new Browser();
      const ticket = /name="ticket" value="([^"]+)"/.exec(
        await (await browser.request(link.url)).text(),
      )?.[1];
      const managed = await (
        await browser.request(`${config.issuer}/connections/start`, {
          method: "POST",
          headers: { origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ ticket: ticket! }),
        })
      ).text();
      expect(managed).toContain("<h2>claude.ai</h2>");
      expect(managed).not.toContain(clientId);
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

      for (const overrides of [
        { redirect_uri: "https://attacker.example/callback" },
        { code_challenge_method: "plain" },
      ]) {
        const params = new URLSearchParams({
          client_id: clientId,
          redirect_uri: callbackUri,
          response_type: "code",
          scope: "galaxy:full",
          resource,
          code_challenge: createHash("sha256").update("fixture-verifier").digest("base64url"),
          code_challenge_method: "S256",
          ...overrides,
        });
        const rejected = await fetch(`${config.issuer}/auth?${params}`, { redirect: "manual" });
        expect(rejected.headers.get("location") || "").not.toContain("/interaction/");
        expect(rejected.headers.get("location") || "").not.toContain("attacker.example");
      }
      const before = fetched.length;
      for (const id of [
        "https://attacker.example/oauth/metadata",
        "https://claude.ai.attacker.example/oauth/metadata",
        "http://claude.ai/oauth/metadata",
        "https://claude.ai/oauth/metadata?redirect=evil",
        "https://claude.ai/profile/metadata",
        "https://cursor.com/oauth/other-client.json",
        "https://cursor.com/oauth/mcp-client.json?redirect=evil",
      ])
        await expect(
          broker.provider.Client.find(id).catch(() => undefined),
        ).resolves.toBeUndefined();
      expect(fetched).toHaveLength(before);
      for (const changes of [
        { client_id: "https://attacker.example/wrong" },
        { client_secret: "forbidden" },
        { token_endpoint_auth_method: "private_key_jwt", jwks: config.jwks },
        { redirect_uris: ["https://attacker.example/callback"] },
      ]) {
        const id = `https://claude.ai/oauth/fixture-${randomBytes(6).toString("hex")}`;
        documents.set(id, { ...metadata, client_id: id, ...changes });
        await expect(broker.provider.Client.find(id)).rejects.toThrow();
      }
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("starts with the plugin's client IDs also in the operator's registrations, and uses the operator's", async () => {
    const registered: BrokerConfig["clients"] = [
      {
        client_id: "galaxy-claude-code",
        client_name: "Operator Claude Code",
        application_type: "native",
        redirect_uris: ["http://localhost:3118/callback"],
        token_endpoint_auth_method: "none",
      },
      {
        client_id: "galaxy-chatgpt",
        client_name: "Operator ChatGPT",
        application_type: "web",
        redirect_uris: [
          "https://chatgpt.com/connector_platform_oauth_redirect",
          "https://chatgpt.example/callback",
        ],
        token_endpoint_auth_method: "none",
      },
    ];
    await restartBroker({ ...config, clients: [...config.clients, ...registered] });
    try {
      const claudeCode = await broker.provider.Client.find("galaxy-claude-code");
      expect(claudeCode?.clientName).toBe("Operator Claude Code");
      expect(claudeCode?.redirectUriAllowed("http://localhost:3118/callback")).toBe(true);
      expect(claudeCode?.redirectUriAllowed("http://127.0.0.1:3118/callback")).toBe(false);
      const chatgpt = await broker.provider.Client.find("galaxy-chatgpt");
      expect(chatgpt?.clientName).toBe("Operator ChatGPT");
      expect(chatgpt?.redirectUriAllowed("https://chatgpt.example/callback")).toBe(true);
      const issued = await codeFor("us", "galaxy-chatgpt", undefined, {
        redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
      });
      expect(
        (
          await exchange(issued, {
            redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
          })
        ).status,
      ).toBe(200);
    } finally {
      await restartBroker();
    }
  });

  it("accepts advertised OIDC scopes and issues an identity token without Galaxy credentials", async () => {
    const metadata = await (
      await fetch(`${config.issuer}/.well-known/oauth-authorization-server`)
    ).json();
    const response = await exchange(
      await codeFor("us", "client-a", undefined, {
        scope: metadata.scopes_supported.join(" "),
        nonce: "fixture-oidc-nonce",
      }),
    );
    expect(response.status).toBe(200);
    const issued = await response.json();
    const [header, payload, signature] = issued.id_token.split(".");
    const jwks = await (await fetch(metadata.jwks_uri)).json();
    expect(JSON.parse(Buffer.from(header, "base64url").toString()).alg).toBe("RS256");
    expect(
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        createPublicKey({ key: jwks.keys[0], format: "jwk" }),
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
    const identity = JSON.parse(Buffer.from(payload, "base64url").toString());
    const access = await (await introspect(issued.access_token)).json();
    expect(identity).toMatchObject({
      iss: config.issuer,
      aud: "client-a",
      sub: access.sub,
      nonce: "fixture-oidc-nonce",
    });
    expect(identity.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(access).toMatchObject({ active: true, galaxy_connections: [{ instance: "us" }] });
    expect(JSON.stringify([issued, identity])).not.toMatch(/fixture-.*-key|galaxy_api_key/);
  });

  it("defaults an omitted native authorization scope without expanding explicit scopes", async () => {
    const response = await exchange(
      await codeFor("us", "galaxy-grok-build", undefined, { scope: undefined }),
    );
    expect(response.status).toBe(200);
    const issued = (await response.json()) as Tokens;
    expect(issued.scope).toBe("galaxy:full");
    expect(await (await introspect(issued.access_token)).json()).toMatchObject({
      active: true,
      client_id: "galaxy-grok-build",
      galaxy_connections: [{ instance: "us" }],
    });
    const explicit = await authorization("client-a", { scope: "openid" });
    const interaction = await broker.provider.Interaction.find(
      new URL(explicit.location).pathname.split("/").at(-1)!,
    );
    expect(interaction?.params.scope).toBe("openid");
  });
});
