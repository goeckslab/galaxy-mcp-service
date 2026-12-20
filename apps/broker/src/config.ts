import type { ClientMetadata, JWKS } from "oidc-provider";

import { applicationClients } from "./clients.js";
import type { GalaxyLoginConfig } from "./galaxy-login.js";

export interface BrokerConfig {
  issuer: string;
  resource: string;
  databaseUrl: string;
  encryptionKey: Buffer;
  /** Keys replaced by `encryptionKey`, still used to read state written before the rotation. */
  previousEncryptionKeys?: Buffer[] | undefined;
  /** The key for lookup IDs; defaults to `encryptionKey` and must stay the same when that key is rotated. */
  lookupKey?: Buffer | undefined;
  cookieKeys: string[];
  jwks: JWKS;
  clients: ClientMetadata[];
  resourceClientId: string;
  resourceClientSecret: string;
  instances: Record<string, string>;
  /** Sites whose users can sign in through the site's login provider instead of pasting an API key. */
  galaxyLogins?: Record<string, GalaxyLoginConfig>;
  /** Sites added by address instead of listed; with emails, only those Galaxy accounts can connect. */
  hiddenSites?: Record<string, { name: string; emails?: string[] }>;
  allowLoopback?: boolean;
  trustProxy?: boolean;
}

export function secureUrl(value: string, allowLoopback: boolean) {
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(allowLoopback && loopback && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Broker URLs must use HTTPS without credentials, query or fragment.");
  }
  return url;
}

/** Checks the configuration and derives what the broker runs on. Throws on anything unusable. */
export function checkConfig(config: BrokerConfig) {
  const allowLoopback = config.allowLoopback === true;
  const issuer = secureUrl(config.issuer, allowLoopback);
  const resource = secureUrl(config.resource, allowLoopback).href;
  if (issuer.pathname !== "/" || config.issuer.endsWith("/"))
    throw new Error("Broker issuer must be an origin without a trailing slash.");
  if (
    !config.cookieKeys.length ||
    config.cookieKeys.some((key) => Buffer.byteLength(key) < 32) ||
    config.resourceClientSecret.length < 32 ||
    !config.resourceClientId ||
    !config.jwks.keys.some((key) => "d" in key)
  ) {
    throw new Error(
      "Broker requires persistent strong cookie, signing, encryption and resource-client keys.",
    );
  }
  const clients = applicationClients(config.clients, config.resourceClientId);
  const instances = new Map(
    Object.entries(config.instances).map(([name, value]) => {
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name))
        throw new Error("Invalid Galaxy instance name.");
      return [name, secureUrl(value, allowLoopback).href.replace(/\/$/, "")];
    }),
  );
  if (!instances.size) throw new Error("Configure at least one approved Galaxy instance.");
  const hidden = new Map(
    Object.entries(config.hiddenSites ?? {}).map(([name, site]) => {
      if (
        !instances.has(name) ||
        !site?.name ||
        (site.emails !== undefined && (!Array.isArray(site.emails) || !site.emails.length))
      ) {
        throw new Error("Invalid hidden Galaxy site.");
      }
      return [
        name,
        {
          name: site.name,
          emails:
            site.emails && new Set(site.emails.map((email) => String(email).trim().toLowerCase())),
        },
      ];
    }),
  );
  return { allowLoopback, issuer, resource, clients, instances, hidden };
}
