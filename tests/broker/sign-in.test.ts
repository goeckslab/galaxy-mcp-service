import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

import { describe, expect, it, vi } from "vitest";

import type { BrokerConfig } from "../../apps/broker/src/broker.js";
import { loadUniversalAuth } from "../../apps/service/src/auth.js";
import { modernRequest, startTestService } from "../helpers/service.js";
import {
  Browser,
  type Tokens,
  address,
  apiRequests,
  authorization,
  bearerUsers,
  buttonToken,
  close,
  config,
  database,
  exchange,
  galaxy,
  introspect,
  keys,
  managementLink,
  managementPage,
  managementPost,
  resource,
  restartBroker,
  resume,
  ticked,
  tokenRequest,
  tokens,
  useBroker,
} from "./harness.js";

useBroker();

describe("Signing in through a site's login provider", () => {
  it("signs in to a site through its login provider, refreshes the token once for concurrent requests, and drops the site when the sign-in ends", async () => {
    // A login provider like auth.usegalaxy.org: PKCE codes, and refresh tokens it accepts only once.
    const provider = {
      codes: new Map<string, { challenge: string; user: string | null }>(),
      refresh: new Map<string, string | null>(),
      refreshes: 0,
      ended: false,
      nextUser: "signin-user" as string | null,
      count: 0,
      authorizations: [] as { responseType: string; scope: string; prompt: string | null }[],
    };
    const clientSecret = "fixture-signin-client-secret";
    const realm = () => `${address(idp)}/realms/galaxy-test`;
    const issue = (user: string | null) => {
      const access = `fixture-access-${++provider.count}`;
      const refresh = `fixture-refresh-${provider.count}`;
      bearerUsers.set(access, user);
      provider.refresh.set(refresh, user);
      return {
        access_token: access,
        refresh_token: refresh,
        token_type: "Bearer",
        expires_in: 300,
      };
    };
    const idp = createServer(async (req, res) => {
      const url = new URL(req.url!, "http://fixture");
      res.setHeader("content-type", "application/json");
      if (url.pathname === "/realms/galaxy-test/.well-known/openid-configuration") {
        res.end(
          JSON.stringify({
            issuer: realm(),
            authorization_endpoint: `${realm()}/auth`,
            token_endpoint: `${realm()}/token`,
            code_challenge_methods_supported: ["S256"],
          }),
        );
      } else if (url.pathname === "/realms/galaxy-test/auth") {
        expect(url.searchParams.get("client_id")).toBe("galaxy-mcp");
        expect(url.searchParams.get("redirect_uri")).toBe(
          `${config.issuer}/interaction/keycloak/callback`,
        );
        expect(url.searchParams.get("code_challenge_method")).toBe("S256");
        const responseType = url.searchParams.get("response_type")!;
        provider.authorizations.push({
          responseType,
          scope: url.searchParams.get("scope")!,
          prompt: url.searchParams.get("prompt"),
        });
        const state = `state=${encodeURIComponent(url.searchParams.get("state")!)}`;
        if (responseType === "none") {
          res
            .writeHead(302, { location: `${url.searchParams.get("redirect_uri")}?${state}` })
            .end();
          return;
        }
        const code = randomBytes(8).toString("hex");
        provider.codes.set(code, {
          challenge: url.searchParams.get("code_challenge")!,
          user: provider.nextUser,
        });
        res
          .writeHead(302, {
            location: `${url.searchParams.get("redirect_uri")}?code=${code}&${state}`,
          })
          .end();
      } else if (url.pathname === "/realms/galaxy-test/token" && req.method === "POST") {
        expect(req.headers.authorization).toBe(
          `Basic ${Buffer.from(`galaxy-mcp:${clientSecret}`).toString("base64")}`,
        );
        let body = "";
        for await (const chunk of req) body += chunk;
        const form = new URLSearchParams(body);
        if (form.get("grant_type") === "authorization_code") {
          const issued = provider.codes.get(form.get("code")!);
          provider.codes.delete(form.get("code")!);
          if (
            !issued ||
            createHash("sha256").update(form.get("code_verifier")!).digest("base64url") !==
              issued.challenge
          ) {
            res.writeHead(400).end(JSON.stringify({ error: "invalid_grant" }));
            return;
          }
          res.end(JSON.stringify(issue(issued.user)));
        } else {
          provider.refreshes++;
          const token = form.get("refresh_token")!;
          // A replayed refresh token ends the whole session, as the realm is configured to do.
          if (provider.ended || !provider.refresh.has(token)) {
            provider.ended = true;
            res.writeHead(400).end(JSON.stringify({ error: "invalid_grant" }));
            return;
          }
          const user = provider.refresh.get(token)!;
          provider.refresh.delete(token);
          await new Promise((resolve) => setTimeout(resolve, 50));
          res.end(JSON.stringify(issue(user)));
        }
      } else res.writeHead(404).end("{}");
    });
    idp.listen(0, "127.0.0.1");
    await once(idp, "listening");
    const signInConfig: BrokerConfig = {
      ...config,
      instances: { ...config.instances, test: `${address(galaxy)}/signin` },
      galaxyLogins: {
        test: {
          issuer: realm(),
          client_id: "galaxy-mcp",
          client_secret: clientSecret,
          scope: "offline_access",
          sign_in_button: "Sign in with Galaxy SSO",
        },
      },
    };
    await restartBroker(signInConfig);
    /**
     * Follows the provider's interactive sign-in, which opens its session without offline access, and the silent one that
     * asks for it; returns the broker callback carrying the code that is exchanged.
     */
    const providerReturn = async (target: string, browser: Browser) => {
      await database.query("DELETE FROM galaxy_broker_limits"); // this test signs in more often than the per-address limit allows
      const before = provider.authorizations.length;
      const opened = await browser.request(
        (await fetch(target, { redirect: "manual" })).headers.get("location")!,
      );
      expect(opened.status).toBe(303);
      const back = (
        await fetch(opened.headers.get("location")!, { redirect: "manual" })
      ).headers.get("location")!;
      const [interactive, silent] = provider.authorizations.slice(before);
      expect(interactive).toEqual({ responseType: "none", scope: "openid", prompt: null });
      expect(silent).toEqual({
        responseType: "code",
        scope: "openid offline_access",
        prompt: "none",
      });
      return back;
    };
    /** Connects with the given fields, following the provider's login page; returns the response back at the broker. */
    const connect = async (fields: Record<string, string>, browser = new Browser()) => {
      const auth = await authorization("client-a", {}, browser);
      const submitted = await auth.browser.request(auth.location, {
        method: "POST",
        headers: { origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(
          ticked({ csrf: auth.csrf, consent: "yes", action: "connect", ...fields }),
        ),
      });
      expect(submitted.status).toBe(200);
      expect(submitted.headers.get("content-security-policy")).toContain("form-action 'self'");
      const html = await submitted.text();
      expect(html).not.toMatch(/fixture-.*-key/);
      // The provider is reached by navigation, not by redirecting a form submission past form-action.
      const target = /http-equiv="refresh" content="0;url=([^"]+)"/
        .exec(html)![1]!
        .replaceAll("&amp;", "&");
      expect(target.startsWith(`${realm()}/auth?`)).toBe(true);
      return { auth, back: await providerReturn(target, auth.browser) };
    };
    try {
      const form = await authorization();
      expect(form.html).not.toContain('name="method.us"');
      expect(form.html).toContain(
        `First time signing in to ${new URL(signInConfig.instances.test!).host} this way? <a href="${signInConfig.instances.test}/authnz/keycloak/login?redirect=true"`,
      );
      // Ticking the site opens it with signing in chosen; the API key is the other choice.
      expect(form.html).toMatch(
        /name="site\.test" value="yes">[^]*name="method\.test" value="login" checked>[^]*name="method\.test" value="key"><span>Use an API key instead<\/span>[^]*name="api_key\.test"/,
      );
      expect(form.html).toContain(`href="${config.instances.us}/user/api_key"`);
      expect(form.html).toContain(
        "return to <strong>client-a on this computer (127.0.0.1)</strong>",
      );

      const { auth, back } = await connect({ "login.test": "yes", "api_key.us": keys.us });
      const returned = await auth.browser.request(back);
      expect(returned.status).toBe(303);
      // The provider's response works once.
      expect((await auth.browser.request(back)).status).toBe(400);
      // Only the browser that started connecting can finish: the interaction cookie is scoped to its path.
      expect((await new Browser().request(returned.headers.get("location")!)).status).toBe(400);
      let response = await resume(
        auth,
        await auth.browser.request(returned.headers.get("location")!),
      );
      while (
        response.status === 303 &&
        new URL(response.headers.get("location")!, config.issuer).origin === config.issuer
      ) {
        response = await auth.browser.request(
          new URL(response.headers.get("location")!, config.issuer).href,
        );
      }
      const code = new URL(response.headers.get("location")!).searchParams.get("code")!;
      const issued = (await (await exchange({ ...auth, code })).json()) as Tokens;
      expect(await (await introspect(issued.access_token)).json()).toMatchObject({
        active: true,
        galaxy_connections: [
          { instance: "test", access_token: "fixture-access-1", url: signInConfig.instances.test },
          { instance: "us", api_key: keys.us, url: config.instances.us },
        ],
      });
      expect(provider.refreshes).toBe(0);
      const stored = await database.query<{ payload: Buffer }>(
        "SELECT payload FROM galaxy_broker_credentials",
      );
      expect(
        stored.rows.every(
          (row) =>
            !row.payload.includes("fixture-refresh-") && !row.payload.includes("fixture-access-"),
        ),
      ).toBe(true);

      // The service sends the sign-in to Galaxy as a bearer token, never as an API key.
      const service = await loadUniversalAuth({
        metadataUrl: `${config.issuer}/.well-known/oauth-authorization-server`,
        introspectionClientId: config.resourceClientId,
        introspectionClientSecret: config.resourceClientSecret,
        instancesJson: JSON.stringify(signInConfig.instances),
        resourceServerUrl: resource,
      });
      const mcp = await startTestService({ auth: service });
      try {
        const request = modernRequest("tools/call", {
          name: "get_histories",
          arguments: { instance: "test" },
        });
        request.headers.set("authorization", `Bearer ${issued.access_token}`);
        const payload = await (
          await fetch(`${mcp.baseUrl}/mcp`, {
            method: "POST",
            headers: request.headers,
            body: JSON.stringify(request.body),
          })
        ).json();
        expect(payload.result.structuredContent).toMatchObject({
          galaxy: { instance: "test" },
          histories: [{ name: "Signed-in test history" }],
        });
        expect(apiRequests).toContain("GET /signin/api/histories bearer:fixture-access-1 key:");
        expect(mcp.logs.join(" ")).not.toContain("fixture-access-1");
      } finally {
        await mcp.stop();
      }

      // Close to expiry, concurrent requests wait for one refresh; the provider would end the session on a replay.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 250_000);
      const concurrent = await Promise.all(
        Array.from({ length: 5 }, async () => (await introspect(issued.access_token)).json()),
      );
      expect(provider.refreshes).toBe(1);
      for (const value of concurrent)
        expect(value.galaxy_connections).toContainEqual({
          instance: "test",
          access_token: "fixture-access-2",
          url: signInConfig.instances.test,
        });

      // When the provider ends the sign-in, the site is left out until the user connects again; other sites keep working.
      provider.ended = true;
      vi.setSystemTime(Date.now() + 250_000);
      const renewed = (await (
        await tokenRequest({
          client_id: "client-a",
          grant_type: "refresh_token",
          refresh_token: issued.refresh_token,
          resource,
        })
      ).json()) as Tokens;
      expect(await (await introspect(renewed.access_token)).json()).toMatchObject({
        active: true,
        galaxy_connections: [{ instance: "us", api_key: keys.us, url: config.instances.us }],
      });
      expect(
        (await (await introspect(renewed.access_token)).json()).galaxy_connections,
      ).toHaveLength(1);
      expect(provider.refreshes).toBe(2);
      vi.useRealTimers();
      expect(await (await introspect(renewed.access_token)).json()).toMatchObject({
        galaxy_sign_in_needed: [{ instance: "test", url: signInConfig.instances.test }],
      });

      // The management page marks the ended sign-in; signing in again restores that site alone.
      provider.ended = false;
      const renewing = new Browser();
      const expiredPage = await managementPage(renewed.access_token, renewing);
      expect(expiredPage).toContain('<span class="status warn">Sign-in expired</span>');
      const renewForm = await (
        await managementPost(
          "action",
          { action_token: buttonToken(expiredPage, "Sign in again")! },
          renewing,
        )
      ).text();
      expect(renewForm).toContain("<h1>Change test</h1>");
      expect(renewForm).toContain('<span class="status">Now: Sign-in expired</span>');
      const renewSave =
        /action="\/connections\/save"><input type="hidden" name="action_token" value="([^"]+)"/.exec(
          renewForm,
        )![1]!;
      const toProvider = await managementPost(
        "save",
        { action_token: renewSave, consent: "yes", "login.test": "yes" },
        renewing,
      );
      const renewAt = /http-equiv="refresh" content="0;url=([^"]+)"/
        .exec(await toProvider.text())![1]!
        .replaceAll("&amp;", "&");
      const renewed2 = await renewing.request(await providerReturn(renewAt, renewing));
      expect(await renewed2.text()).toContain("test updated.");
      const restored = (await (await introspect(renewed.access_token)).json()) as {
        galaxy_connections: Array<{ instance: string }>;
      };
      expect(restored.galaxy_connections.map((value) => value.instance)).toEqual(["test", "us"]);
      expect(restored).not.toHaveProperty("galaxy_sign_in_needed");

      // A sign-in Galaxy has not linked to an account yet says what to do instead of failing silently.
      provider.ended = false;
      provider.nextUser = null;
      const unlinked = await connect({ "login.test": "yes" });
      const refused = await unlinked.auth.browser.request(unlinked.back);
      expect(refused.status).toBe(400);
      expect(refused.headers.get("content-type")).toContain("text/html");
      const refusal = await refused.text();
      expect(refusal).toContain("A one-time step before you can connect.");
      expect(refusal).toContain(
        `href="${signInConfig.instances.test}/authnz/keycloak/login?redirect=true"`,
      );
      expect(refusal).toContain(
        "If asked to log in, log in, then click “Sign in with Galaxy SSO”.",
      );
      // The same browser can go back to the form and try again while the interaction lasts.
      const backTo = /<a href="([^"]+)">Back to Connect Galaxy<\/a>/.exec(refusal)![1]!;
      const again = await unlinked.auth.browser.request(new URL(backTo, config.issuer).href);
      expect(again.status).toBe(200);
      expect(await again.text()).toContain('name="method.test"');
      // The sign-in is kept while the person links it on the site; continuing asks Galaxy again without signing in again.
      const retryState = (page: string) =>
        /action="\/interaction\/keycloak\/linked"><input type="hidden" name="state" value="([^"]+)"/.exec(
          page,
        )![1]!;
      const continueLinked = (state: string) =>
        unlinked.auth.browser.request(new URL("/interaction/keycloak/linked", config.issuer).href, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ state }),
        });
      const notYet = await continueLinked(retryState(refusal));
      expect(notYet.status).toBe(400);
      const notYetText = await notYet.text();
      expect(notYetText).toContain("I've linked it, continue");
      // Each kept sign-in continues once.
      const replayed = await (await continueLinked(retryState(refusal))).text();
      expect(replayed).toContain("Start connecting again from your AI app.");
      expect(replayed).not.toContain("/interaction/keycloak/linked");
      const unlinkedTokens = new Set(
        [...bearerUsers].filter(([, user]) => user === null).map(([token]) => token),
      );
      for (const token of unlinkedTokens) bearerUsers.set(token, "signin-user");
      for (const [token, user] of provider.refresh)
        if (user === null) provider.refresh.set(token, "signin-user");
      const authorizations = provider.authorizations.length;
      const refreshes = provider.refreshes;
      // Linking took longer than the access token lasts, so continuing refreshes it first.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 250_000);
      const resumed = await continueLinked(retryState(notYetText)).finally(() =>
        vi.useRealTimers(),
      );
      expect(resumed.status).toBe(303);
      expect(resumed.headers.get("location")).toContain("/galaxy-login?state=");
      expect(provider.refreshes).toBe(refreshes + 1);
      const asked = apiRequests.filter((request) => request.includes("/api/users/current")).at(-1)!;
      expect([...unlinkedTokens].some((token) => asked.includes(`bearer:${token} `))).toBe(false);
      expect(provider.authorizations.length).toBe(authorizations);

      // Cancelling at the provider, a replayed callback, and a key together with sign-in for one site are refused.
      provider.nextUser = "signin-user";
      const cancelled = await connect({ "login.test": "yes" });
      const url = new URL(cancelled.back);
      url.searchParams.delete("code");
      url.searchParams.set("error", "access_denied");
      expect(await (await cancelled.auth.browser.request(url.href)).text()).toContain(
        "was not completed",
      );
      expect((await cancelled.auth.browser.request(cancelled.back)).status).toBe(400);
      const both = await authorization();
      // Choosing the API key for a ticked site needs the key; the page says so and offers a way back.
      const bothRefused = await both.browser.request(both.location, {
        method: "POST",
        headers: { origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          csrf: both.csrf,
          consent: "yes",
          action: "connect",
          "site.test": "yes",
          "method.test": "key",
          "api_key.test": "",
        }),
      });
      expect(bothRefused.status).toBe(400);
      const bothText = await bothRefused.text();
      expect(bothText).toContain("API key missing");
      expect(bothText).toContain(`<a class="button" href="/interaction/`);

      // A key-only connection can add the site by signing in from the management page, with no browser cookie.
      const plain = await tokens("us");
      const managing = new Browser();
      const addForm = await (
        await managementPost(
          "action",
          {
            action_token: buttonToken(
              await managementPage(plain.access_token, managing),
              "Add a Galaxy site",
            )!,
          },
          managing,
        )
      ).text();
      expect(addForm).toContain('name="method.test"');
      expect(addForm).toContain("First time signing in to");
      const addSave =
        /action="\/connections\/save"><input type="hidden" name="action_token" value="([^"]+)"/.exec(
          addForm,
        )![1]!;
      const leaving = await managementPost(
        "save",
        { action_token: addSave, consent: "yes", "login.test": "yes" },
        managing,
      );
      expect(leaving.status).toBe(200);
      const providerUrl = /http-equiv="refresh" content="0;url=([^"]+)"/
        .exec(await leaving.text())![1]!
        .replaceAll("&amp;", "&");
      expect(providerUrl.startsWith(`${realm()}/auth?`)).toBe(true);
      const returning = await providerReturn(providerUrl, managing);
      const finished = await managing.request(returning);
      expect(finished.status).toBe(200);
      const finishedPage = await finished.text();
      expect(finishedPage).toContain("test updated.");
      expect(finishedPage).toContain('<span class="status">Signed in with Keycloak</span>');
      expect(managing.cookies.size).toBe(0);
      const added = (await (await introspect(plain.access_token)).json()) as {
        galaxy_connections: Array<{ instance: string; access_token?: string; api_key?: string }>;
      };
      expect(added.galaxy_connections.map((value) => value.instance)).toEqual(["test", "us"]);
      expect(added.galaxy_connections[0]!.access_token).toMatch(/^fixture-access-/);
      // The provider's response is single-use here too.
      expect((await managing.request(returning)).status).toBe(400);

      // When the only site's sign-in ends, the grant stays active so the user can sign in again from management.
      const only = await connect({ "login.test": "yes" });
      const onlyBack = await only.auth.browser.request(only.back);
      expect(onlyBack.status).toBe(303);
      let onlyResponse = await resume(
        only.auth,
        await only.auth.browser.request(onlyBack.headers.get("location")!),
      );
      while (
        onlyResponse.status === 303 &&
        new URL(onlyResponse.headers.get("location")!, config.issuer).origin === config.issuer
      ) {
        onlyResponse = await only.auth.browser.request(
          new URL(onlyResponse.headers.get("location")!, config.issuer).href,
        );
      }
      const onlyTokens = (await (
        await exchange({
          ...only.auth,
          code: new URL(onlyResponse.headers.get("location")!).searchParams.get("code")!,
        })
      ).json()) as Tokens;
      provider.ended = true;
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 250_000);
      expect(await (await introspect(onlyTokens.access_token)).json()).toMatchObject({
        active: true,
        galaxy_connections: [],
        galaxy_sign_in_needed: [{ instance: "test", url: signInConfig.instances.test }],
      });
      expect((await managementLink(onlyTokens.access_token)).status).toBe(200);
      vi.useRealTimers();

      // A site added by address instead of listed signs in when its API key is left empty.
      provider.ended = false;
      const unlistedConfig = (emails?: string[]) => ({
        ...signInConfig,
        hiddenSites: { test: { name: "Galaxy test server", ...(emails ? { emails } : {}) } },
      });
      await restartBroker(unlistedConfig());
      const unlisted = await authorization();
      expect(unlisted.html).not.toContain('name="site.test"');
      expect(unlisted.html).toContain("Another Galaxy site?");
      const byAddress = await connect({ other_site: signInConfig.instances.test!, other_key: "" });
      const byAddressBack = await byAddress.auth.browser.request(byAddress.back);
      expect(byAddressBack.status).toBe(303);
      expect(byAddressBack.headers.get("location")).toContain("/galaxy-login?state=");
      // With an invitation list, signing in checks it as an API key does.
      await restartBroker(unlistedConfig(["someone-else@example.org"]));
      const uninvited = await connect({ other_site: signInConfig.instances.test!, other_key: "" });
      const uninvitedBack = await uninvited.auth.browser.request(uninvited.back);
      expect(uninvitedBack.status).toBe(400);
      expect(await uninvitedBack.text()).toContain("is open to invited accounts only");
    } finally {
      vi.useRealTimers();
      await close(idp);
      await restartBroker();
    }
  });
});
