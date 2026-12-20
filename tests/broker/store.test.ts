import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import { createStore } from "../../apps/broker/src/store.js";
import {
  apiRequests,
  config,
  database,
  databaseUrl,
  keys,
  resource,
  useBroker,
} from "./harness.js";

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
    expect(apiRequests.every((request) => request.startsWith("GET "))).toBe(true);
  });
});
