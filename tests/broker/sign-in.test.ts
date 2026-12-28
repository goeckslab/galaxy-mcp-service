import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createBroker, type BrokerConfig } from "../../apps/broker/src/broker.js";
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
import { clientSecret, startLoginProvider } from "./login-provider.js";

useBroker();

describe("Signing in through a site's login provider", () => {
  let provider: Awaited<ReturnType<typeof startLoginProvider>>;
  let signInConfig: BrokerConfig;
  /** The site that signs in, as the broker's configuration names it. */
  let site: string;

  beforeAll(async () => {
    provider = await startLoginProvider();
    site = `${address(galaxy)}/signin`;
    signInConfig = {
      ...config,
      instances: { ...config.instances, test: site },
      galaxyLogins: {
        test: {
          issuer: provider.realm(),
          client_id: "galaxy-mcp",
          client_secret: clientSecret,
          scope: "offline_access",
          sign_in_button: "Sign in with Galaxy SSO",
        },
      },
    };
    await restartBroker(signInConfig);
  });
  beforeEach(() => {
    provider.state.ended = false;
    provider.state.nextUser = "signin-user";
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  afterAll(async () => {
    await provider.close();
    await restartBroker();
  });

  /** Moves the broker's clock past most of an access token's five minutes. */
  const later = () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 250_000);
  };

  /**
   * Follows the provider's interactive sign-in, which opens its session without offline access, and
   * the silent one that asks for it; returns the broker callback carrying the code to exchange.
   */
  const providerReturn = async (target: string, browser: Browser) => {
    // These tests sign in more often than the per-address limit allows.
    await database.query("DELETE FROM galaxy_broker_limits");
    const before = provider.state.authorizations.length;
    const opened = await browser.request(
      (await fetch(target, { redirect: "manual" })).headers.get("location")!,
    );
    expect(opened.status).toBe(303);
    const back = (await fetch(opened.headers.get("location")!, { redirect: "manual" })).headers.get(
      "location",
    )!;
    const [interactive, silent] = provider.state.authorizations.slice(before);
    expect(interactive).toEqual({ responseType: "none", scope: "openid", prompt: null });
    expect(silent).toEqual({
      responseType: "code",
      scope: "openid offline_access",
      prompt: "none",
    });
    return back;
  };

  /** The provider URL a page sends the browser on to. */
  const onward = (html: string) =>
    /http-equiv="refresh" content="0;url=([^"]+)"/.exec(html)![1]!.replaceAll("&amp;", "&");

  /** Submits the consent form with `fields` and follows the provider; returns the callback URL. */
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
    const target = onward(html);
    expect(target.startsWith(`${provider.realm()}/auth?`)).toBe(true);
    return { auth, back: await providerReturn(target, auth.browser) };
  };

  /** Finishes a connection whose sign-ins all succeed and returns the client's tokens. */
  const finish = async ({ auth, back }: Awaited<ReturnType<typeof connect>>) => {
    const returned = await auth.browser.request(back);
    expect(returned.status).toBe(303);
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
    return (await (await exchange({ ...auth, code })).json()) as Tokens;
  };

  type Introspection = {
    active: boolean;
    galaxy_connections: { instance: string; access_token?: string; api_key?: string }[];
    galaxy_sign_in_needed?: { instance: string }[];
  };
  const connections = async (token: string) =>
    (await (await introspect(token)).json()) as Introspection;

  /**
   * Opens the management page's "Sign in again" or "Add a Galaxy site" form and saves it with
   * sign-in; returns the provider URL the browser is sent on to.
   */
  const leaveManagement = async (token: string, button: string, browser = new Browser()) => {
    const form = await (
      await managementPost(
        "action",
        { action_token: buttonToken(await managementPage(token, browser), button)! },
        browser,
      )
    ).text();
    const save =
      /action="\/connections\/save"><input type="hidden" name="action_token" value="([^"]+)"/.exec(
        form,
      )![1]!;
    const leaving = await managementPost(
      "save",
      { action_token: save, consent: "yes", "login.test": "yes" },
      browser,
    );
    expect(leaving.status).toBe(200);
    return { browser, form, target: onward(await leaving.text()) };
  };
  const signInFromManagement = async (token: string, button: string) => {
    const { browser, form, target } = await leaveManagement(token, button);
    const returning = await providerReturn(target, browser);
    return { browser, form, returning, finished: await browser.request(returning) };
  };

  it("offers signing in first, with the site's API key as the other choice", async () => {
    const { html } = await authorization();
    expect(html).not.toContain('name="method.us"');
    expect(html).toContain(
      `First time signing in to ${new URL(site).host} this way? <a href="${site}/authnz/keycloak/login?redirect=true"`,
    );
    expect(html).toMatch(
      /name="site\.test" value="yes">[^]*name="method\.test" value="login" checked>[^]*name="method\.test" value="key"><span>Use an API key instead<\/span>[^]*name="api_key\.test"/,
    );
    expect(html).toContain(`href="${config.instances.us}/user/api_key"`);
    expect(html).toContain("return to <strong>client-a on this computer (127.0.0.1)</strong>");
  });

  it("connects a signed-in site next to a keyed one, from the browser that started", async () => {
    const connected = await connect({ "login.test": "yes", "api_key.us": keys.us });
    const returned = await connected.auth.browser.request(connected.back);
    expect(returned.status).toBe(303);
    // The provider's response works once.
    expect((await connected.auth.browser.request(connected.back)).status).toBe(400);
    // Only the browser that started connecting can finish: the interaction cookie is scoped to its path.
    expect((await new Browser().request(returned.headers.get("location")!)).status).toBe(400);
    let response = await resume(
      connected.auth,
      await connected.auth.browser.request(returned.headers.get("location")!),
    );
    while (
      response.status === 303 &&
      new URL(response.headers.get("location")!, config.issuer).origin === config.issuer
    ) {
      response = await connected.auth.browser.request(
        new URL(response.headers.get("location")!, config.issuer).href,
      );
    }
    const code = new URL(response.headers.get("location")!).searchParams.get("code")!;
    const issued = (await (await exchange({ ...connected.auth, code })).json()) as Tokens;
    expect(await connections(issued.access_token)).toMatchObject({
      active: true,
      galaxy_connections: [
        { instance: "test", access_token: expect.stringMatching(/^fixture-access-/), url: site },
        { instance: "us", api_key: keys.us, url: config.instances.us },
      ],
    });
    // Sign-in tokens are stored only encrypted.
    const stored = await database.query<{ payload: Buffer }>(
      "SELECT payload FROM galaxy_broker_credentials",
    );
    for (const row of stored.rows) {
      expect(row.payload.includes("fixture-refresh-")).toBe(false);
      expect(row.payload.includes("fixture-access-")).toBe(false);
    }
  });

  it("has the service send the sign-in to Galaxy as a bearer token, never as an API key", async () => {
    const issued = await finish(await connect({ "login.test": "yes" }));
    const access = (await connections(issued.access_token)).galaxy_connections[0]!.access_token!;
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
      expect(apiRequests).toContain(`GET /signin/api/histories bearer:${access} key:`);
      expect(mcp.logs.join(" ")).not.toContain(access);
    } finally {
      await mcp.stop();
    }
  });

  it("refreshes a sign-in close to expiry once for concurrent requests", async () => {
    const issued = await finish(await connect({ "login.test": "yes" }));
    const first = (await connections(issued.access_token)).galaxy_connections[0]!.access_token;
    const refreshes = provider.state.refreshes;
    later();
    // The provider would end the session on a replayed refresh token.
    const concurrent = await Promise.all(
      Array.from({ length: 5 }, () => connections(issued.access_token)),
    );
    expect(provider.state.refreshes).toBe(refreshes + 1);
    const renewed = concurrent[0]!.galaxy_connections[0]!.access_token;
    expect(renewed).not.toBe(first);
    for (const value of concurrent)
      expect(value.galaxy_connections).toContainEqual({
        instance: "test",
        access_token: renewed,
        url: site,
      });
  });

  it("leaves out an ended sign-in until the user signs in again from the management page", async () => {
    const issued = await finish(await connect({ "login.test": "yes", "api_key.us": keys.us }));
    provider.state.ended = true;
    later();
    const renewed = (await (
      await tokenRequest({
        client_id: "client-a",
        grant_type: "refresh_token",
        refresh_token: issued.refresh_token,
        resource,
      })
    ).json()) as Tokens;
    // Other sites keep working.
    const ended = await connections(renewed.access_token);
    expect(ended).toMatchObject({
      active: true,
      galaxy_connections: [{ instance: "us", api_key: keys.us, url: config.instances.us }],
      galaxy_sign_in_needed: [{ instance: "test", url: site }],
    });
    expect(ended.galaxy_connections).toHaveLength(1);
    vi.useRealTimers();

    // The management page marks the ended sign-in; signing in again restores that site alone.
    provider.state.ended = false;
    expect(await managementPage(renewed.access_token)).toContain(
      '<span class="status warn">Sign-in expired</span>',
    );
    const { form, finished } = await signInFromManagement(renewed.access_token, "Sign in again");
    expect(form).toContain("<h1>Change test</h1>");
    expect(form).toContain('<span class="status">Now: Sign-in expired</span>');
    expect(await finished.text()).toContain("test updated.");
    const restored = await connections(renewed.access_token);
    expect(restored.galaxy_connections.map((value) => value.instance)).toEqual(["test", "us"]);
    expect(restored).not.toHaveProperty("galaxy_sign_in_needed");
  });

  it("explains linking a sign-in Galaxy has not linked yet, and continues once it is linked", async () => {
    provider.state.nextUser = null;
    const unlinked = await connect({ "login.test": "yes" });
    const refused = await unlinked.auth.browser.request(unlinked.back);
    expect(refused.status).toBe(400);
    expect(refused.headers.get("content-type")).toContain("text/html");
    const refusal = await refused.text();
    expect(refusal).toContain("A one-time step before you can connect.");
    expect(refusal).toContain(`href="${site}/authnz/keycloak/login?redirect=true"`);
    expect(refusal).toContain("If asked to log in, log in, then click “Sign in with Galaxy SSO”.");
    // The same browser can go back to the form and try again while the interaction lasts.
    const backTo = /<a href="([^"]+)">Back to Connect Galaxy<\/a>/.exec(refusal)![1]!;
    const again = await unlinked.auth.browser.request(new URL(backTo, config.issuer).href);
    expect(again.status).toBe(200);
    expect(await again.text()).toContain('name="method.test"');

    // The sign-in is kept while the person links it; continuing asks Galaxy again without signing in again.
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

    // The person links the account on the site.
    const unlinkedTokens = new Set(
      [...bearerUsers].filter(([, user]) => user === null).map(([token]) => token),
    );
    for (const token of unlinkedTokens) bearerUsers.set(token, "signin-user");
    for (const [token, user] of provider.state.refresh)
      if (user === null) provider.state.refresh.set(token, "signin-user");
    const authorizations = provider.state.authorizations.length;
    const refreshes = provider.state.refreshes;
    // Linking took longer than the access token lasts, so continuing refreshes it first.
    later();
    const resumed = await continueLinked(retryState(notYetText));
    vi.useRealTimers();
    expect(resumed.status).toBe(303);
    expect(resumed.headers.get("location")).toContain("/galaxy-login?state=");
    expect(provider.state.refreshes).toBe(refreshes + 1);
    const asked = apiRequests.filter((request) => request.includes("/api/users/current")).at(-1)!;
    expect([...unlinkedTokens].some((token) => asked.includes(`bearer:${token} `))).toBe(false);
    expect(provider.state.authorizations.length).toBe(authorizations);
  });

  it("refuses a sign-in cancelled at the provider and a replayed callback", async () => {
    const cancelled = await connect({ "login.test": "yes" });
    const url = new URL(cancelled.back);
    url.searchParams.delete("code");
    url.searchParams.set("error", "access_denied");
    expect(await (await cancelled.auth.browser.request(url.href)).text()).toContain(
      "was not completed",
    );
    expect((await cancelled.auth.browser.request(cancelled.back)).status).toBe(400);
  });

  it("asks for the key when the API key is chosen for a site that offers sign-in", async () => {
    const both = await authorization();
    const refused = await both.browser.request(both.location, {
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
    expect(refused.status).toBe(400);
    const text = await refused.text();
    expect(text).toContain("API key missing");
    expect(text).toContain(`<a class="button" href="/interaction/`);
  });

  it("adds a sign-in site to a key-only connection from the management page", async () => {
    const plain = await tokens("us");
    const { browser, form, returning, finished } = await signInFromManagement(
      plain.access_token,
      "Add a Galaxy site",
    );
    expect(form).toContain('name="method.test"');
    expect(form).toContain("First time signing in to");
    expect(finished.status).toBe(200);
    const page = await finished.text();
    expect(page).toContain("test updated.");
    expect(page).toContain('<span class="status">Signed in with Keycloak</span>');
    const added = await connections(plain.access_token);
    expect(added.galaxy_connections.map((value) => value.instance)).toEqual(["test", "us"]);
    expect(added.galaxy_connections[0]!.access_token).toMatch(/^fixture-access-/);
    // The provider's response is single-use here too.
    expect((await browser.request(returning)).status).toBe(400);
  });

  it("finishes a sign-in from the management page only in the browser that started it", async () => {
    const plain = await tokens("us");
    const { browser, target } = await leaveManagement(plain.access_token, "Add a Galaxy site");
    const sites = async () =>
      (await connections(plain.access_token)).galaxy_connections.map((value) => value.instance);
    /** What another browser gets: no change, and no way into this connection's management page. */
    const refuses = async (other: Browser, url: string) => {
      const refused = await other.request(url);
      expect(refused.status).toBe(400);
      const page = await refused.text();
      expect(page).toContain("started in another browser");
      expect(page).not.toContain("action_token");
      expect(await sites()).toEqual(["us"]);
    };

    // Someone sent the provider link comes back from the provider's sign-in, the first step.
    const opened = (await fetch(target, { redirect: "manual" })).headers.get("location")!;
    await refuses(new Browser(), opened);
    // Nor with a sign-in of their own under way, nor at the step that carries the code.
    const other = await leaveManagement(
      (await tokens("us", "client-b")).access_token,
      "Add a Galaxy site",
    );
    const returning = await providerReturn(target, browser);
    await refuses(other.browser, returning);

    // The browser that started still finishes, also after starting again in a second tab.
    await leaveManagement(plain.access_token, "Add a Galaxy site", browser);
    expect(await (await browser.request(returning)).text()).toContain("test updated.");
    expect(await sites()).toEqual(["test", "us"]);
  });

  it("keeps a connection manageable when its only site's sign-in ends", async () => {
    const issued = await finish(await connect({ "login.test": "yes" }));
    provider.state.ended = true;
    later();
    expect(await connections(issued.access_token)).toMatchObject({
      active: true,
      galaxy_connections: [],
      galaxy_sign_in_needed: [{ instance: "test", url: site }],
    });
    expect((await managementLink(issued.access_token)).status).toBe(200);
  });

  it("signs in to a site added by address, checking its invitation list", async () => {
    const unlisted = (emails?: string[]) => ({
      ...signInConfig,
      hiddenSites: { test: { name: "Galaxy test server", ...(emails ? { emails } : {}) } },
    });
    try {
      await restartBroker(unlisted());
      const form = await authorization();
      expect(form.html).not.toContain('name="site.test"');
      expect(form.html).toContain("Another Galaxy site?");
      // With the API key left empty, the site signs in.
      const byAddress = await connect({ other_site: site, other_key: "" });
      const back = await byAddress.auth.browser.request(byAddress.back);
      expect(back.status).toBe(303);
      expect(back.headers.get("location")).toContain("/galaxy-login?state=");
      // With an invitation list, signing in checks it as an API key does.
      await restartBroker(unlisted(["someone-else@example.org"]));
      const uninvited = await connect({ other_site: site, other_key: "" });
      const refused = await uninvited.auth.browser.request(uninvited.back);
      expect(refused.status).toBe(400);
      expect(await refused.text()).toContain("is open to invited accounts only");
    } finally {
      await restartBroker(signInConfig);
    }
  });

  it("stores nothing when the login provider cannot be reached", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const down = { ...signInConfig.galaxyLogins!.test!, issuer: "http://127.0.0.1:1/realm" };
    const stored = async () =>
      (await database.query("SELECT id FROM galaxy_broker_models WHERE model='GalaxySignIn'")).rows;
    try {
      await restartBroker({ ...signInConfig, galaxyLogins: { test: down } });
      const auth = await authorization();
      const before = await stored();
      const submitted = await auth.browser.request(auth.location, {
        method: "POST",
        headers: { origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(
          ticked({ csrf: auth.csrf, consent: "yes", action: "connect", "login.test": "yes" }),
        ),
      });
      expect(submitted.status).toBe(500);
      expect(logged).toHaveBeenCalledWith(expect.stringMatching(/^Broker consent failed: /));
      expect(await stored()).toEqual(before);
    } finally {
      logged.mockRestore();
      await restartBroker(signInConfig);
    }
  });

  it("refuses to start with a query in a login provider's address, which discovery would lose", async () => {
    const issuer = `${provider.realm()}?tenant=a`;
    const login = { ...signInConfig.galaxyLogins!.test!, issuer };
    await expect(createBroker({ ...signInConfig, galaxyLogins: { test: login } })).rejects.toThrow(
      "has credentials, a query or a fragment",
    );
  });
});
