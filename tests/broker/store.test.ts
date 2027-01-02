import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { LoginTokens } from "../../apps/broker/src/galaxy-login.js";
import { createStore, type Connection } from "../../apps/broker/src/store.js";
import { config, database, databaseUrl, keys, resource, useBroker } from "./harness.js";

useBroker();

describe("Encrypted broker storage", () => {
  it("persists encrypted credentials and consumed state, with immutable and authenticated bindings", async () => {
    const store = await createStore(databaseUrl, config.encryptionKey);
    try {
      const adapter = new store.adapter("AuthorizationCode");
      const id = randomBytes(16).toString("hex");
      const single = `${id}-single`;
      await adapter.upsert(single, {}, 60);
      await adapter.consume(single);
      expect((await adapter.find(single))?.consumed).toBeGreaterThan(
        Math.floor(Date.now() / 1000) - 5,
      );
      expect((await adapter.find(single))?.consumed).toBeLessThanOrEqual(
        Math.floor(Date.now() / 1000),
      );
      await adapter.upsert(id, { grantId: id }, 60);
      const consumed = await Promise.allSettled([adapter.consume(id), adapter.consume(id)]);
      expect(consumed.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(consumed.filter((result) => result.status === "rejected")).toHaveLength(1);
      await store.saveCredential(
        id,
        {
          accountId: `fixture-${id}`,
          clientId: "client-a",
          instance: "us",
          audience: resource,
          connections: [{ instance: "us", apiKey: keys.us, baseUrl: config.instances.us! }],
        },
        Date.now() + 60000,
      );
      await expect(
        store.saveCredential(
          id,
          {
            accountId: "other",
            clientId: "client-a",
            instance: "eu",
            audience: resource,
            connections: [{ instance: "eu", apiKey: keys.eu, baseUrl: config.instances.eu! }],
          },
          Date.now() + 60000,
        ),
      ).rejects.toThrow();
      expect(await store.credential(id)).toMatchObject({
        instance: "us",
        connections: [{ instance: "us" }],
      });
      const encrypted = await database.query<{ grant_id: string; payload: Buffer }>(
        "SELECT grant_id,payload FROM galaxy_broker_credentials WHERE account_id=$1",
        [`fixture-${id}`],
      );
      expect(encrypted.rows).toHaveLength(1);
      const stored = encrypted.rows[0]!;
      expect(stored.payload.includes(Buffer.from(keys.us))).toBe(false);
      expect(stored.payload.includes(Buffer.from(config.instances.us!))).toBe(false);
      const models = await database.query<{ payload: Buffer }>(
        "SELECT payload FROM galaxy_broker_models",
      );
      expect(models.rows.every((row) => !row.payload.includes(Buffer.from(keys.us)))).toBe(true);
      await database.query("UPDATE galaxy_broker_credentials SET instance='eu' WHERE grant_id=$1", [
        stored.grant_id,
      ]);
      await expect(store.credential(id)).rejects.toThrow();
      await database.query(
        "UPDATE galaxy_broker_credentials SET instance='us',payload=$2 WHERE grant_id=$1",
        [stored.grant_id, Buffer.alloc(stored.payload.length)],
      );
      await expect(store.credential(id)).rejects.toThrow();
      const wrongKey = await createStore(databaseUrl, randomBytes(32));
      try {
        expect(await wrongKey.credential(id)).toBeUndefined();
      } finally {
        await wrongKey.close();
      }
      // After a rotation, the new key encrypts, the old key still reads what it wrote, and lookups keep the old key.
      const earlier = `${id}-earlier`;
      await store.saveCredential(
        earlier,
        {
          accountId: `fixture-${earlier}`,
          clientId: "client-a",
          instance: "us",
          audience: resource,
          connections: [{ instance: "us", apiKey: keys.us, baseUrl: config.instances.us! }],
        },
        Date.now() + 60000,
      );
      const rotated = await createStore(databaseUrl, {
        encryption: randomBytes(32),
        previous: [config.encryptionKey],
        lookup: config.encryptionKey,
      });
      try {
        expect(await rotated.credential(earlier)).toMatchObject({
          instance: "us",
          connections: [{ instance: "us", apiKey: keys.us }],
        });
        const later = `${id}-later`;
        await rotated.saveCredential(
          later,
          {
            accountId: `fixture-${later}`,
            clientId: "client-a",
            instance: "eu",
            audience: resource,
            connections: [{ instance: "eu", apiKey: keys.eu, baseUrl: config.instances.eu! }],
          },
          Date.now() + 60000,
        );
        expect(await rotated.credential(later)).toMatchObject({
          connections: [{ instance: "eu", apiKey: keys.eu }],
        });
        await expect(store.credential(later)).rejects.toThrow();
        for (const grant of [earlier, later])
          await new rotated.adapter("AuthorizationCode").revokeByGrantId(grant);
      } finally {
        await rotated.close();
      }
      await adapter.revokeByGrantId(id);
      expect(await store.credential(id)).toBeUndefined();
    } finally {
      await store.close();
    }
  });

  const signedIn = (instance: string, expiresAt: number) => ({
    instance,
    baseUrl: config.instances[instance]!,
    login: { accessToken: `${instance}-old`, refreshToken: `${instance}-refresh`, expiresAt },
  });
  /** A store whose login provider for eu answers only when told to, with a grant due for a refresh. */
  const refreshingStore = async (
    reply: (instance: string, token: string) => LoginTokens,
    us: Connection = { instance: "us", baseUrl: config.instances.us!, apiKey: keys.us },
  ) => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const refreshed: string[] = [];
    const store = await createStore(databaseUrl, config.encryptionKey, async (instance, token) => {
      refreshed.push(token);
      if (instance === "eu") await answered;
      return reply(instance, token);
    });
    const id = randomBytes(16).toString("hex");
    await store.saveCredential(
      id,
      {
        accountId: `fixture-${id}`,
        clientId: "client-a",
        instance: "eu",
        audience: resource,
        connections: [signedIn("eu", Date.now()), us],
      },
      Date.now() + 60000,
    );
    return { store, id, answer, refreshed };
  };
  const renewed = (instance: string, token: string) => ({
    accessToken: `${instance}-renewed`,
    refreshToken: `${token}-next`,
    expiresAt: Date.now() + 300_000,
  });

  it("answers with the connection as it is when the login provider fails", async () => {
    const { store, id, answer, refreshed } = await refreshingStore(() => {
      throw new Error("fixture provider failure");
    });
    try {
      const waiting = store.freshCredential(id);
      await expect.poll(() => refreshed.length).toBe(1);
      expect(await store.removeConnection(`fixture-${id}`, id, "us")).toBe(true);
      answer();
      expect((await waiting)?.connections.map((value) => value.instance)).toEqual(["eu"]);
    } finally {
      answer();
      await new store.adapter("AuthorizationCode").revokeByGrantId(id);
      await store.close();
    }
  });

  it("does not hold up the other sites for a slow login provider, and keeps its late answer", async () => {
    const { store, id, answer } = await refreshingStore(renewed, signedIn("us", Date.now()));
    try {
      const start = Date.now();
      expect((await store.freshCredential(id))?.connections).toMatchObject([
        { instance: "eu", login: { accessToken: "eu-old" } },
        { instance: "us", login: { accessToken: "us-renewed" } },
      ]);
      // The MCP service gives up after ten seconds.
      expect(Date.now() - start).toBeLessThan(8000);
      answer();
      await expect
        .poll(async () => (await store.credential(id))?.connections)
        .toMatchObject([
          { login: { refreshToken: "eu-refresh-next" } },
          { login: { refreshToken: "us-refresh-next" } },
        ]);
    } finally {
      answer();
      await new store.adapter("AuthorizationCode").revokeByGrantId(id);
      await store.close();
    }
  }, 15_000);

  it("keeps a renewed sign-in when the database connection breaks during the save", async () => {
    const { store, id, answer, refreshed } = await refreshingStore(renewed);
    const locker = await database.connect();
    try {
      const waiting = store.freshCredential(id);
      await expect.poll(() => refreshed.length).toBe(1);
      // The save waits for this lock, and its connection is ended there.
      await locker.query("BEGIN");
      await locker.query("SELECT 1 FROM galaxy_broker_credentials WHERE account_id=$1 FOR UPDATE", [
        `fixture-${id}`,
      ]);
      answer();
      const { pid } = (await locker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
        .rows[0]!;
      const blocked = async () =>
        (
          await database.query<{ pid: number }>(
            "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
            [pid],
          )
        ).rows[0]?.pid;
      await expect.poll(blocked).toBeTruthy();
      await database.query("SELECT pg_terminate_backend($1)", [await blocked()]);
      await locker.query("COMMIT");
      expect((await waiting)?.connections[0]).toMatchObject({
        login: { accessToken: "eu-renewed" },
      });
      expect((await store.credential(id))?.connections[0]).toMatchObject({
        login: { refreshToken: "eu-refresh-next" },
      });
      expect(refreshed).toEqual(["eu-refresh"]);
    } finally {
      answer();
      await locker.query("ROLLBACK");
      locker.release();
      await new store.adapter("AuthorizationCode").revokeByGrantId(id);
      await store.close();
    }
  });

  it("saves a sign-in that is being renewed before it closes", async () => {
    const { store, id, answer, refreshed } = await refreshingStore(renewed);
    const waiting = store.freshCredential(id);
    await expect.poll(() => refreshed.length).toBe(1);
    const closed = store.close();
    answer();
    await Promise.all([waiting, closed]);
    const reopened = await createStore(databaseUrl, config.encryptionKey);
    try {
      expect((await reopened.credential(id))?.connections[0]).toMatchObject({
        login: { refreshToken: "eu-refresh-next" },
      });
    } finally {
      await new reopened.adapter("AuthorizationCode").revokeByGrantId(id);
      await reopened.close();
    }
  });

  it("holds no database connection while a login provider answers, and keeps changes made meanwhile", async () => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const refreshed: string[] = [];
    const store = await createStore(databaseUrl, config.encryptionKey, async (instance, token) => {
      refreshed.push(token);
      await answered;
      return {
        accessToken: `${instance}-renewed`,
        refreshToken: `${token}-next`,
        expiresAt: Date.now() + 300_000,
      };
    });
    const id = randomBytes(16).toString("hex");
    try {
      await store.saveCredential(
        id,
        {
          accountId: `fixture-${id}`,
          clientId: "client-a",
          instance: "eu",
          audience: resource,
          connections: [signedIn("eu", Date.now()), signedIn("us", Date.now())],
        },
        Date.now() + 60000,
      );
      // More requests than the pool has connections, all waiting for the provider.
      const waiting = Array.from({ length: 12 }, () => store.freshCredential(id));
      await expect.poll(() => refreshed.length).toBe(2);
      // Others are served, and the user can change a site.
      await store.ready();
      expect(
        await store.updateConnections(`fixture-${id}`, id, [
          { instance: "us", baseUrl: config.instances.us!, apiKey: keys.us },
        ]),
      ).toBe(true);
      answer();
      for (const credential of await Promise.all(waiting))
        expect(credential?.connections).toMatchObject([
          { instance: "eu", login: { accessToken: "eu-renewed" } },
          { instance: "us", apiKey: keys.us },
        ]);
      expect(refreshed.sort()).toEqual(["eu-refresh", "us-refresh"]);
      expect((await store.credential(id))?.connections).toMatchObject([
        { instance: "eu", login: { refreshToken: "eu-refresh-next" } },
        { instance: "us", apiKey: keys.us },
      ]);
    } finally {
      answer();
      await new store.adapter("AuthorizationCode").revokeByGrantId(id);
      await store.close();
    }
  });
});
