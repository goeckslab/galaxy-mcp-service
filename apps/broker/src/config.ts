import type { ClientMetadata, JWKS } from "oidc-provider";

import { applicationClients } from "./clients.js";
import { BrokerError } from "./faults.js";
import type { GalaxyLoginConfig } from "./galaxy-login.js";
import { secureUrl } from "./web.js";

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
  hiddenSites?: Record<string, { name: string; emails?: string[] }> | undefined;
  allowLoopback?: boolean;
  trustProxy?: boolean;
}

/** Checks the configuration and derives what the broker runs on. Throws on anything unusable. */
export function checkConfig(config: BrokerConfig) {
  const allowLoopback = config.allowLoopback === true;
  const issuer = secureUrl(config.issuer, allowLoopback);
  const resource = secureUrl(config.resource, allowLoopback).href;
  if (issuer.pathname !== "/" || config.issuer.endsWith("/"))
    throw new BrokerError("Broker issuer must be an origin without a trailing slash.");
  if (
    !config.cookieKeys.length ||
    config.cookieKeys.some((key) => Buffer.byteLength(key) < 32) ||
    config.resourceClientSecret.length < 32 ||
    !config.resourceClientId ||
    !config.jwks.keys.some((key) => "d" in key)
  ) {
    throw new BrokerError(
      "Broker requires persistent strong cookie, signing, encryption and resource-client keys.",
    );
  }
  const clients = applicationClients(config.clients, config.resourceClientId);
  const instances = new Map(
    Object.entries(config.instances).map(([name, value]) => {
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name))
        throw new BrokerError("Invalid Galaxy instance name.");
      return [name, secureUrl(value, allowLoopback).href.replace(/\/$/, "")];
    }),
  );
  if (!instances.size) throw new BrokerError("Configure at least one approved Galaxy instance.");
  const hidden = new Map(
    Object.entries(config.hiddenSites ?? {}).map(([name, site]) => {
      if (
        !instances.has(name) ||
        !site?.name ||
        (site.emails !== undefined && (!Array.isArray(site.emails) || !site.emails.length))
      ) {
        throw new BrokerError("Invalid hidden Galaxy site.");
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
