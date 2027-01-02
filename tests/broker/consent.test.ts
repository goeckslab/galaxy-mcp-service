import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { describe, expect, it, vi } from "vitest";

import {
  Browser,
  type Tokens,
  apiRequests,
  authorization,
  callback,
  codeFor,
  config,
  consent,
  database,
  exchange,
  introspect,
  keys,
  restartBroker,
  resume,
  ticked,
  useBroker,
} from "./harness.js";

useBroker();

describe("Connecting Galaxy sites on the consent page", () => {
  it("uses only the us alias for usegalaxy.org authorization", async () => {
    const before = apiRequests.length;
    await restartBroker({
      ...config,
      instances: { ...config.instances, us: "https://usegalaxy.org" },
    });
    try {
      const { html } = await authorization();
      expect(html).toContain(
        '<input type="checkbox" name="site.us" value="yes"><span class="name">Galaxy US</span><span class="host">usegalaxy.org</span>',
      );
      expect(html).toContain('id="key-us" name="api_key.us"');
      expect(html).toContain('aria-label="API key for Galaxy US"');
      expect(html).toContain('href="https://usegalaxy.org/user/api_key"');
      expect(html).not.toContain("api_key.main");
      expect(html).toContain('name="api_key.eu"');
      expect(apiRequests).toHaveLength(before);
    } finally {
      await restartBroker();
    }
  });

  it("offers an invite-only site by address alone and connects it only for a listed Galaxy account", async () => {
    const invited = (emails: string[]) => ({
      ...config,
      hiddenSites: { eu: { name: "Galaxy Invited", emails } },
    });
    await restartBroker(invited(["EU-User@example.org"]));
    try {
      const { html } = await authorization();
      expect(html).not.toContain("api_key.eu");
      expect(html).not.toContain("Galaxy Invited");
      expect(html).toContain('name="other_site"');
      expect(html).toContain("Another Galaxy site?");
      expect(html).toContain("For Galaxy sites that are not listed here.");
      const response = await exchange(
        await codeFor(
          "us",
          "client-a",
          undefined,
          {},
          { "api_key.us": keys.us, other_site: `${config.instances.eu}/`, other_key: keys.eu },
        ),
      );
      expect(response.status).toBe(200);
      const issued = (await response.json()) as Tokens;
      expect((await (await introspect(issued.access_token)).json()).galaxy_connections).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ instance: "eu", api_key: keys.eu }),
          expect.objectContaining({ instance: "us" }),
        ]),
      );
      const unknown = await consent(await authorization(), "us", {
        other_site: "galaxy.example.org",
        other_key: "fixture-unknown-key",
      });
      expect(unknown.status).toBe(400);
      expect(await unknown.text()).toContain(
        "galaxy.example.org is not one of the Galaxy sites this service connects to.",
      );
      await restartBroker(invited(["someone-else@example.org"]));
      const before = (
        await database.query("SELECT count(*)::int AS n FROM galaxy_broker_credentials")
      ).rows[0].n;
      const refused = await consent(await authorization(), "us", {
        other_site: config.instances.eu!,
        other_key: keys.eu,
      });
      expect(refused.status).toBe(400);
      expect(await refused.text()).toContain("is open to invited accounts only");
      expect(
        (await database.query("SELECT count(*)::int AS n FROM galaxy_broker_credentials")).rows[0]
          .n,
      ).toBe(before);
    } finally {
      await restartBroker();
    }
  });

  it("rejects empty, obsolete, duplicate, unapproved and partially invalid connection sets without saving any keys", async () => {
    for (const fields of [
      {},
      { "api_key.us": "", "api_key.eu": "" },
      { "api_key.us": keys.us, "api_key.eu": "wrong-key" },
      { "api_key.us": keys.us, "api_key.eu": keys.us },
      { "api_key.unknown": keys.us },
      { "api_key.us": keys.us, instance: "us", api_key: keys.us },
    ]) {
      const before = (await database.query("SELECT count(*) FROM galaxy_broker_credentials"))
        .rows[0];
      const auth = await authorization();
      expect(auth.html).toContain('name="api_key.us"');
      expect(auth.html).toContain('name="api_key.eu"');
      expect(auth.html).toContain("Tick the Galaxy sites to connect.");
      expect(auth.html).toContain('href="http://127.0.0.1/support#request-site"');
      expect(auth.html).toContain("Request a site on GitHub");
      expect(auth.html).toContain("Never post API keys, passwords or private data.");
      expect(auth.html).toContain(
        "This allows client-a to read your Galaxy data and run analyses on the sites you chose.",
      );
      expect(auth.html).toContain(
        "to add or remove a site, switch accounts, replace a key or disconnect",
      );
      const response = await auth.browser.request(auth.location, {
        method: "POST",
        headers: { origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(ticked({ csrf: auth.csrf, action: "connect", ...fields })),
      });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(keys.us);
      expect(
        (await database.query("SELECT count(*) FROM galaxy_broker_credentials")).rows[0],
      ).toEqual(before);
    }
    const auth = await authorization();
    const body = new URLSearchParams({
      csrf: auth.csrf,
      action: "connect",
      "api_key.us": keys.us,
    });
    body.append("api_key.us", keys.us);
    expect(
      (
        await auth.browser.request(auth.location, {
          method: "POST",
          headers: { origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
          body,
        })
      ).status,
    ).toBe(400);
    const single = await exchange(
      await codeFor("us", "client-a", undefined, {}, { "api_key.us": keys.us, "api_key.eu": "" }),
    );
    expect(single.status).toBe(200);
    expect(await (await introspect((await single.json()).access_token)).json()).toMatchObject({
      active: true,
      galaxy_connections: [{ instance: "us", api_key: keys.us }],
    });
  });

  it("connects only the ticked sites, ignoring a key left in a site that was unticked", async () => {
    const auth = await authorization();
    const response = await resume(
      auth,
      await auth.browser.request(auth.location, {
        method: "POST",
        headers: { origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          csrf: auth.csrf,
          action: "connect",
          "site.us": "yes",
          "api_key.us": `  ${keys.us}  `,
          "api_key.eu": "typed-then-unticked",
        }),
      }),
    );
    let next = response;
    while (
      next.status === 303 &&
      new URL(next.headers.get("location")!, config.issuer).origin === config.issuer
    ) {
      next = await auth.browser.request(new URL(next.headers.get("location")!, config.issuer).href);
    }
    const issued = (await (
      await exchange({
        ...auth,
        code: new URL(next.headers.get("location")!).searchParams.get("code")!,
      })
    ).json()) as Tokens;
    expect((await (await introspect(issued.access_token)).json()).galaxy_connections).toEqual([
      { instance: "us", api_key: keys.us, url: config.instances.us },
    ]);
    expect(apiRequests.join(" ")).not.toContain("typed-then-unticked");
  });

  it("rejects CSRF, wrong origins, no button pressed, invalid keys and unapproved instances without calling arbitrary URLs", async () => {
    for (const changes of [
      { csrf: "wrong" },
      { action: "" },
      { "api_key.us": "wrong" },
      { instance: "https://attacker.test" },
      { api_key: "wrong" },
    ]) {
      const auth = await authorization();
      const response = await consent(auth, "us", changes);
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(keys.us);
    }
    const auth = await authorization();
    for (const origin of ["https://attacker.test", "null", ""]) {
      expect(
        (
          await auth.browser.request(auth.location, {
            method: "POST",
            headers: { origin, "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ csrf: auth.csrf }),
          })
        ).status,
      ).toBe(400);
    }
    expect(
      (await fetch(`${config.issuer}/auth`, { headers: { host: "attacker.test" } })).status,
    ).toBe(400);
    expect(
      (await fetch(`${config.issuer}/readyz`, { headers: { host: "127.0.0.1" } })).status,
    ).toBe(200);
    const cancellation = await authorization();
    const cancelPage = await consent(cancellation, "us", { action: "cancel" });
    const cancelHtml = await cancelPage.clone().text();
    expect(cancelHtml).toContain("Connection cancelled. Returning to your AI app…");
    expect(cancelHtml).not.toContain("Finishing your Galaxy connection");
    const cancelled = await resume(cancellation, cancelPage);
    expect(cancelled.status).toBe(303);
    expect(new URL(cancelled.headers.get("location")!).searchParams.get("error")).toBe(
      "access_denied",
    );
    const onceOnly = await authorization();
    expect((await consent(onceOnly)).status).toBe(200);
    expect((await consent(onceOnly)).status).toBe(400);
  });

  it("keeps what was chosen when a key is refused, says so beside each one, and then connects", async () => {
    const auth = await authorization();
    const first = await consent(auth, "us", { "api_key.us": "wrong-key", "api_key.eu": keys.eu });
    expect(first.status).toBe(400);
    expect(first.headers.get("referrer-policy")).toBe("same-origin");
    const html = await first.text();
    for (const site of ["us", "eu"])
      expect(html).toContain(`name="site.${site}" value="yes" checked>`);
    expect(html).toMatch(/<p class="error" id="error-us">[^<]+ did not accept this API key\./);
    expect(html).toContain(
      'aria-label="API key for us" aria-invalid="true" aria-describedby="error-us" autofocus>',
    );
    expect(html).not.toContain('id="error-eu"');
    expect(html).toContain("Paste this key again.");
    expect(html).not.toContain("wrong-key");
    expect(html).not.toContain(keys.eu);
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    expect(csrf).not.toBe(auth.csrf);
    expect((await consent({ ...auth, csrf })).status).toBe(200);
  });

  it("says what is wrong with every site at once, and when none was ticked", async () => {
    const auth = await authorization();
    const both = await consent(auth, "us", {
      "api_key.us": "",
      "site.us": "yes",
      "api_key.eu": "with space",
    });
    const html = await both.text();
    expect(html).toContain("Paste your API key for us, or untick it.");
    expect(html).toContain("The API key for eu contains a space");
    expect(html.match(/autofocus/g)).toHaveLength(1);
    const none = await consent(await authorization(), "us", { "api_key.us": "" });
    expect(none.status).toBe(400);
    expect(await none.text()).toContain("Tick at least one Galaxy site, then connect.");
  });

  it("never shows an API key that was pasted as a site's address", async () => {
    await restartBroker({
      ...config,
      hiddenSites: { eu: { name: "Galaxy Invited", emails: ["eu-user@example.org"] } },
    });
    try {
      const pasted = await consent(await authorization(), "us", { other_site: keys.eu });
      const html = await pasted.text();
      expect(html).toContain("This is not one of the Galaxy sites");
      expect(html).not.toContain(keys.eu);
      const wrong = await consent(await authorization(), "us", {
        other_site: config.instances.eu!,
        other_key: "wrong-key",
      });
      expect(await wrong.text()).toContain(
        'aria-label="API key for that site" aria-invalid="true" aria-describedby="error-other_key" autofocus>',
      );
    } finally {
      await restartBroker();
    }
  });

  it("explains a pasted key with an invisible character instead of sending it", async () => {
    const before = apiRequests.length;
    const response = await consent(await authorization(), "us", {
      "api_key.us": `${keys.us}\u200b`,
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("contains a space or another character");
    expect(apiRequests).toHaveLength(before);
  });

  it("answers a fault on our side with 500, logs it, and keeps the way back", async () => {
    // A site whose server is down: connecting fails, but not because of anything the person did.
    const down = createServer();
    down.listen(0, "127.0.0.1");
    await once(down, "listening");
    const url = `http://127.0.0.1:${(down.address() as AddressInfo).port}`;
    await new Promise((resolve) => down.close(resolve));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await restartBroker({ ...config, instances: { ...config.instances, down: url } });
    try {
      const auth = await authorization();
      const response = await auth.browser.request(auth.location, {
        method: "POST",
        headers: { origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(
          ticked({
            csrf: auth.csrf,
            "api_key.down": "fixture-down-key",
            action: "connect",
          }),
        ),
      });
      expect(response.status).toBe(500);
      const html = await response.text();
      expect(html).toContain("could not check this key just now");
      expect(html).toContain('name="site.down" value="yes" checked>');
      expect(logged).toHaveBeenCalledWith(
        expect.stringMatching(/^Broker consent failed: TypeError/),
      );
      expect(JSON.stringify(logged.mock.calls)).not.toContain("fixture-down-key");
    } finally {
      logged.mockRestore();
      await restartBroker();
    }
  });

  it("enforces the persisted interaction rate limit", async () => {
    // The limit counts by the minute; a run that crossed into the next one started over.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const auth = await authorization();
      for (let attempt = 0; attempt < 29; attempt++) {
        expect((await auth.browser.request(auth.location)).status).toBe(200);
      }
      expect((await auth.browser.request(auth.location)).status).toBe(429);
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports library form_post responses and changing Galaxy account in the same browser", async () => {
    const browser = new Browser();
    const first = await exchange(await codeFor("us", "client-a", browser));
    expect(first.status).toBe(200);
    const changed = await exchange(await codeFor("eu", "client-a", browser));
    expect(changed.status).toBe(200);
    const changedTokens = (await changed.json()) as Tokens;
    expect(await (await introspect(changedTokens.access_token)).json()).toMatchObject({
      active: true,
      galaxy_connections: [{ instance: "eu" }],
    });
    const auth = await authorization("client-a", { response_mode: "form_post" });
    const post = await resume(auth, await consent(auth));
    expect(post.status).toBe(200);
    const html = await post.text();
    expect(html).toContain(callback);
    expect(html).toContain('name="code"');
    expect(html).toContain("<script");
    expect(post.headers.get("content-security-policy") || "").not.toContain("default-src 'none'");
    expect(html).not.toMatch(/fixture-.*-key/);
  });
});
