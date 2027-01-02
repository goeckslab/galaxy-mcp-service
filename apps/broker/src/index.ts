import { createServer } from "node:http";
import type { Socket } from "node:net";

import { createBroker, type BrokerConfig } from "./broker.js";
import { BrokerError, describeFault } from "./faults.js";
import { parseGalaxyLogins } from "./galaxy-login.js";

const requiredNames = [
  "BROKER_ISSUER",
  "BROKER_RESOURCE",
  "BROKER_DATABASE_URL",
  "BROKER_ENCRYPTION_KEY",
  "BROKER_COOKIE_KEYS_JSON",
  "BROKER_JWKS_JSON",
  "BROKER_CLIENTS_JSON",
  "BROKER_RESOURCE_CLIENT_ID",
  "BROKER_RESOURCE_CLIENT_SECRET",
  "GALAXY_INSTANCES_JSON",
] as const;

/** Names the unset variables; names are not secret, values are never printed. */
class MissingConfiguration extends Error {}

function required(name: (typeof requiredNames)[number]) {
  return process.env[name]!;
}

/** A base64 encoding of 32 bytes, as for BROKER_ENCRYPTION_KEY. */
function encryptionKey(value: string) {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) throw new BrokerError("Invalid broker encryption key.");
  return Buffer.from(value, "base64");
}

/** A JSON setting; createBroker checks what it needs of it. */
const json = <T>(value: string) => JSON.parse(value) as T;

try {
  const missing = requiredNames.filter((name) => !process.env[name]);
  if (missing.length)
    throw new MissingConfiguration(
      `Required broker configuration is missing: ${missing.join(", ")}.`,
    );
  const lookupKey = process.env.BROKER_LOOKUP_KEY;
  const broker = await createBroker({
    issuer: required("BROKER_ISSUER"),
    resource: required("BROKER_RESOURCE"),
    databaseUrl: required("BROKER_DATABASE_URL"),
    encryptionKey: encryptionKey(required("BROKER_ENCRYPTION_KEY")),
    previousEncryptionKeys: (process.env.BROKER_PREVIOUS_ENCRYPTION_KEYS ?? "")
      .split(",")
      .filter((value) => value.trim())
      .map((value) => encryptionKey(value.trim())),
    lookupKey: lookupKey ? encryptionKey(lookupKey) : undefined,
    cookieKeys: json<BrokerConfig["cookieKeys"]>(required("BROKER_COOKIE_KEYS_JSON")),
    jwks: json<BrokerConfig["jwks"]>(required("BROKER_JWKS_JSON")),
    clients: json<BrokerConfig["clients"]>(required("BROKER_CLIENTS_JSON")),
    resourceClientId: required("BROKER_RESOURCE_CLIENT_ID"),
    resourceClientSecret: required("BROKER_RESOURCE_CLIENT_SECRET"),
    instances: json<BrokerConfig["instances"]>(required("GALAXY_INSTANCES_JSON")),
    galaxyLogins: parseGalaxyLogins(process.env.BROKER_GALAXY_LOGINS_JSON),
    hiddenSites: process.env.BROKER_HIDDEN_SITES_JSON
      ? json<NonNullable<BrokerConfig["hiddenSites"]>>(process.env.BROKER_HIDDEN_SITES_JSON)
      : undefined,
    allowLoopback: process.env.BROKER_ALLOW_LOOPBACK === "1",
    trustProxy: process.env.BROKER_TRUST_PROXY === "1",
  });
  const server = createServer((req, res) => void broker.callback(req, res));
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  // Longer than the two minutes the proxy (Caddy) keeps an idle connection: with Node's default of
  // five seconds, a request sent just as the broker closes its connection gets a 502.
  server.keepAliveTimeout = 150_000;
  // The proxy also opens connections it then has no call for. Node does not count them as idle, so the
  // server would wait for them when it stops.
  const unused = new Set<Socket>();
  server.on("connection", (socket) => {
    unused.add(socket);
    socket.once("close", () => unused.delete(socket));
  });
  // Once stopping, end each connection with its answer: the proxy would reuse it for the next
  // request and keep the server open.
  server.prependListener("request", (req, res) => {
    unused.delete(req.socket);
    res.on("finish", () => {
      if (!server.listening) req.socket.destroySoon();
    });
  });
  server.listen(Number(process.env.PORT || 8081), process.env.HOST || "127.0.0.1", () => {
    console.log("Galaxy credential broker is listening.");
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      server.close(() => {
        void broker.close().then(() => process.exit(0));
      });
      server.closeIdleConnections();
      for (const socket of unused) socket.destroy();
    });
  }
} catch (error) {
  console.error(
    error instanceof MissingConfiguration
      ? error.message
      : `Broker startup failed: ${describeFault(error)}. Check the configuration and the database.`,
  );
  process.exitCode = 1;
}
