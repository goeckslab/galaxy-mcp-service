import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import { createStore } from "../../apps/broker/src/store.js";
import {
  Browser,
  type Tokens,
  buttonToken,
  codeFor,
  config,
  database,
  databaseUrl,
  exchange,
  introspect,
  keys,
  managementLink,
  managementPage,
  managementPost,
  resource,
  tokens,
  useBroker,
} from "./harness.js";

useBroker();

describe("Connection management", () => {
  it("manages the active plugin grant without cookies, exposing keys or changing another grant", async () => {
    const connected = await codeFor(
      "us",
      "client-a",
      undefined,
      {},
      { "api_key.us": keys.us, "api_key.eu": keys.eu },
    );
    const issuedResponse = await exchange(connected);
    expect(issuedResponse.status).toBe(200);
    const issued = (await issuedResponse.json()) as Tokens;
    const other = await tokens("us", "client-b");
    const unrelated = await tokens("eu", "client-a");

    const denied = await managementLink("inactive-token");
    expect(denied.status).toBe(401);
    expect(await denied.text()).not.toMatch(/fixture-.*-key/);
    const linkResponse = await managementLink(issued.access_token);
    expect(linkResponse.status).toBe(200);
    const link = (await linkResponse.json()) as { url: string; expires_in: number };
    expect(link).toMatchObject({ expires_in: 300 });
    expect(link.url).toMatch(
      new RegExp(
        `^${config.issuer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/connections/[A-Za-z0-9_-]+$`,
      ),
    );
    expect(link.url).not.toMatch(/fixture-.*-key/);

    const browser = new Browser();
    expect((await browser.request(`${config.issuer}/connections`)).status).toBe(200);
    const landing = await browser.request(link.url);
    expect(landing.status).toBe(200);
    expect(landing.headers.get("referrer-policy")).toBe("same-origin");
    expect(browser.cookies.size).toBe(0);
    const landingHtml = await landing.text();
    const ticket = /name="ticket" value="([^"]+)"/.exec(landingHtml)?.[1];
    expect(ticket).toBeTruthy();
    const page = await browser.request(`${config.issuer}/connections/start`, {
      method: "POST",
      headers: { origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ticket: ticket! }),
    });
    expect(page.status).toBe(200);
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    const html = await page.text();
    expect(html).toContain("Manage connections");
    expect(html).toContain(config.instances.us);
    expect(html).toContain(config.instances.eu);
    expect(html).toContain("Can browse Galaxy data and run analyses");
    expect(html).not.toMatch(/fixture-.*-key|grant_id|account_id/);
    expect(browser.cookies.size).toBe(0);
    expect(
      (
        await browser.request(`${config.issuer}/connections/start`, {
          method: "POST",
          headers: { origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ ticket: ticket! }),
        })
      ).status,
    ).toBe(400);
    // Opening the spent link again says so at once.
    const reopened = await browser.request(link.url);
    expect(reopened.status).toBe(400);
    expect(await reopened.text()).toContain("This link no longer works");
    const remove =
      /<strong>us<\/strong>[\s\S]*?name="action_token" value="([^"]+)"><button class="secondary">Remove site/.exec(
        html,
      )?.[1];
    expect(remove).toBeTruthy();

    const forged = await browser.request(`${config.issuer}/connections/action`, {
      method: "POST",
      headers: {
        origin: "https://attacker.example",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ action_token: remove! }),
    });
    expect(forged.status).toBe(400);
    expect(await (await introspect(issued.access_token)).json()).toMatchObject({
      active: true,
      galaxy_connections: [{ instance: "eu" }, { instance: "us" }],
    });

    const removed = await browser.request(`${config.issuer}/connections/action`, {
      method: "POST",
      headers: { origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ action_token: remove! }),
    });
    expect(removed.status).toBe(200);
    expect(await (await introspect(issued.access_token)).json()).toMatchObject({
      active: true,
      galaxy_connections: [{ instance: "eu", api_key: keys.eu }],
    });
    expect(
      (
        await browser.request(`${config.issuer}/connections/action`, {
          method: "POST",
          headers: { origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ action_token: remove! }),
        })
      ).status,
    ).toBe(400);
    const removedHtml = await removed.text();
    expect(removedHtml).not.toContain(config.instances.us);
    const revoke =
      /name="action_token" value="([^"]+)"><button class="danger">Disconnect this client/.exec(
        removedHtml,
      )?.[1];
    expect(revoke).toBeTruthy();
    const revoked = await browser.request(`${config.issuer}/connections/action`, {
      method: "POST",
      headers: { origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ action_token: revoke! }),
    });
    expect(revoked.status).toBe(200);
    expect(await (await introspect(issued.access_token)).json()).toEqual({ active: false });
    expect(await (await introspect(other.access_token)).json()).toMatchObject({ active: true });
    expect(await (await introspect(unrelated.access_token)).json()).toMatchObject({ active: true });
  });

  it("adds a site to an existing grant and switches a site's key from the management page, verifying and confirming each change", async () => {
    const issued = await tokens("us");
    const other = await tokens("us", "client-b");
    const page = await managementPage(issued.access_token);
    expect(page).toContain('<span class="status">API key</span>');
    expect(page).not.toContain(config.instances.eu);

    // Adding offers only the sites not yet in this connection.
    const adding = await managementPost("action", {
      action_token: buttonToken(page, "Add a Galaxy site")!,
    });
    expect(adding.status).toBe(200);
    const addForm = await adding.text();
    expect(addForm).toContain('name="api_key.eu"');
    expect(addForm).not.toContain('name="api_key.us"');
    expect(addForm).toContain("I allow client-a to read my Galaxy data");
    const save =
      /action="\/connections\/save"><input type="hidden" name="action_token" value="([^"]+)"/.exec(
        addForm,
      )![1]!;

    // A key Galaxy refuses saves nothing and offers a way back.
    const refused = await managementPost("save", {
      action_token: save,
      consent: "yes",
      "api_key.eu": "wrong-key",
    });
    expect(refused.status).toBe(400);
    expect(refused.headers.get("referrer-policy")).toBe("same-origin");
    const refusal = await refused.text();
    expect(refusal).toContain("API key not accepted");
    expect(refusal).not.toContain("wrong-key");
    expect(await (await introspect(issued.access_token)).json()).toMatchObject({
      galaxy_connections: [{ instance: "us" }],
    });
    // The save token was used; the page's own back button opens a fresh form for the same change.
    expect(
      (await managementPost("save", { action_token: save, consent: "yes", "api_key.eu": keys.eu }))
        .status,
    ).toBe(400);
    const retry = await (
      await managementPost("action", {
        action_token: buttonToken(refusal, "Back to Manage connections")!,
      })
    ).text();
    const retrySave =
      /action="\/connections\/save"><input type="hidden" name="action_token" value="([^"]+)"/.exec(
        retry,
      )![1]!;
    // A site the form did not offer cannot be slipped in.
    expect(
      (
        await managementPost("save", {
          action_token: retrySave,
          consent: "yes",
          "api_key.us": keys.us,
        })
      ).status,
    ).toBe(400);

    const again = await managementPost("action", {
      action_token: buttonToken(await managementPage(issued.access_token), "Add a Galaxy site")!,
    });
    const addSave =
      /action="\/connections\/save"><input type="hidden" name="action_token" value="([^"]+)"/.exec(
        await again.text(),
      )![1]!;
    const added = await managementPost("save", {
      action_token: addSave,
      consent: "yes",
      "api_key.eu": keys.eu,
    });
    expect(added.status).toBe(200);
    const addedPage = await added.text();
    expect(addedPage).toContain("eu updated.");
    expect(addedPage).not.toContain("Add a Galaxy site");
    expect(await (await introspect(issued.access_token)).json()).toMatchObject({
      active: true,
      galaxy_connections: [
        { instance: "eu", api_key: keys.eu },
        { instance: "us", api_key: keys.us },
      ],
    });
    // Another client's grant for the same account is untouched.
    expect(await (await introspect(other.access_token)).json()).toMatchObject({
      galaxy_connections: [{ instance: "us" }],
    });
    expect((await (await introspect(other.access_token)).json()).galaxy_connections).toHaveLength(
      1,
    );

    // Changing one site offers only that site and needs consent again.
    const changing = await managementPost("action", {
      action_token:
        /<strong>us<\/strong>[\s\S]*?name="action_token" value="([^"]+)"><button class="secondary">Change/.exec(
          addedPage,
        )![1]!,
    });
    const changeForm = await changing.text();
    expect(changeForm).toContain("<h1>Change us</h1>");
    expect(changeForm).toContain('<span class="status">Now: API key</span>');
    expect(changeForm).not.toContain('name="api_key.eu"');
    const changeSave =
      /action="\/connections\/save"><input type="hidden" name="action_token" value="([^"]+)"/.exec(
        changeForm,
      )![1]!;
    const unconfirmed = await managementPost("save", {
      action_token: changeSave,
      "api_key.us": keys.us,
    });
    expect(unconfirmed.status).toBe(400);
    expect(await unconfirmed.text()).toContain("Nothing was changed");
  });

  it("starts and edits connections alongside an old run-subscription table", async () => {
    await database.query(`CREATE TABLE IF NOT EXISTS galaxy_broker_events (
      id text PRIMARY KEY, grant_id text NOT NULL REFERENCES galaxy_broker_credentials(grant_id) ON DELETE CASCADE)`);
    const store = await createStore(databaseUrl, config.encryptionKey);
    try {
      const id = randomBytes(16).toString("hex");
      const accountId = `fixture-${id}`;
      await store.saveCredential(
        id,
        {
          accountId,
          clientId: "client-a",
          instance: "eu",
          audience: resource,
          connections: [
            { instance: "eu", apiKey: keys.eu, baseUrl: config.instances.eu! },
            { instance: "us", apiKey: keys.us, baseUrl: config.instances.us! },
          ],
        },
        Date.now() + 60000,
      );
      // The stored grant id, which the old table referenced.
      const grantId = (
        await database.query<{ grant_id: string }>(
          "SELECT grant_id FROM galaxy_broker_credentials WHERE account_id=$1",
          [accountId],
        )
      ).rows[0]!.grant_id;
      await database.query("INSERT INTO galaxy_broker_events (id,grant_id) VALUES ($1,$2)", [
        `sub_${id}`,
        grantId,
      ]);
      expect(
        await store.updateConnections(accountId, id, [
          { instance: "us", apiKey: `${keys.us}-new`, baseUrl: config.instances.us! },
        ]),
      ).toBe(true);
      expect(await store.credential(id)).toMatchObject({
        connections: [{ instance: "eu" }, { instance: "us", apiKey: `${keys.us}-new` }],
      });
      expect(await store.removeConnection(accountId, id, "eu")).toBe(true);
      expect(await store.credential(id)).toMatchObject({
        instance: "us",
        connections: [{ instance: "us" }],
      });
      expect(await store.revokeCredential(accountId, id)).toBe(true);
      expect(await store.credential(id)).toBeUndefined();
      expect(
        (await database.query("SELECT 1 FROM galaxy_broker_events WHERE grant_id=$1", [grantId]))
          .rowCount,
      ).toBe(0);
    } finally {
      await store.close();
      await database.query("DROP TABLE IF EXISTS galaxy_broker_events");
    }
  });
});
