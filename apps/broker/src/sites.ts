import { errors } from "oidc-provider";

import { BrokerError, ConnectionProblem } from "./faults.js";
import type { createGalaxyLogins } from "./galaxy-login.js";
import { ask } from "./web.js";

/** Galaxy refused a sign-in it has not linked to an account yet. */
export class NotLinked extends Error {}

/** The name people know a site by, for the common public servers. */
export const knownSites: Record<string, string> = {
  "https://usegalaxy.org": "Galaxy US",
  "https://usegalaxy.eu": "Galaxy Europe",
  "https://usegalaxy.org.au": "Galaxy Australia",
  "https://usegalaxy.fr": "Galaxy France",
  "https://usegalaxy.ca": "Galaxy Canada",
  "https://test.galaxyproject.org": "Galaxy test server",
  "https://galaxy.cfdeworkspace.org": "Galaxy CFDE",
};

async function identityBody(response: Response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new errors.InvalidRequest("Galaxy identity could not be verified.");
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 65536) {
        await reader.cancel();
        throw new errors.InvalidRequest("Galaxy identity response is too large.");
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    reader.releaseLock();
  }
}

/** The form fields for the sites that are offered by address, not by name. */
export const OTHER_SITE = "other_site";
export const OTHER_KEY = "other_key";
/** An API key pasted into the address field has no dot; it is never shown. */
export const isAddress = (value: string) => value.includes(".");

export type ApiKeyChoice = { instance: string; apiKey: string; baseUrl: string };
export type Sites = ReturnType<typeof createSites>;

/** The approved Galaxy sites: their names, the site form, and who an account on one of them is. */
export function createSites(
  instances: ReadonlyMap<string, string>,
  hidden: ReadonlyMap<string, { name: string; emails: Set<string> | undefined }>,
  logins: ReturnType<typeof createGalaxyLogins>,
  resource: string,
) {
  const name = (site: string) =>
    hidden.get(site)?.name ?? knownSites[instances.get(site) ?? ""] ?? site;
  /** Fields a site form may send for each enabled site. */
  const formFields = [...instances.keys()]
    .flatMap((site) => [`site.${site}`, `method.${site}`, `api_key.${site}`])
    .concat(OTHER_SITE, OTHER_KEY);
  const requestUrl = new URL("/support#request-site", resource).href;

  /** Galaxy keys are printable ASCII; a pasted key with a space or an invisible character is not. */
  const checkKey = (apiKey: string, site: string) =>
    /^[\x21-\x7e]+$/.test(apiKey)
      ? undefined
      : new ConnectionProblem(
          `The API key for ${site} contains a space or another character that keys never have. ` +
            "Copy it again from Galaxy.",
          "API key not accepted",
        );
  /**
   * The ticked sites of a site form, each by API key or sign-in, limited to the sites it offered.
   * A key typed into a site that was then unticked is ignored. What the person has to correct is in
   * `problems`, by `fieldOf` the site.
   */
  const readChoices = (form: URLSearchParams, offered: ReadonlySet<string>) => {
    const problems = new Map<string, ConnectionProblem>();
    for (const [field, value] of form) {
      if (field.startsWith("site.") && (value !== "yes" || !offered.has(field.slice(5))))
        throw new errors.InvalidRequest("Invalid connection.");
    }
    const apiKeys: ApiKeyChoice[] = [];
    const signIns: string[] = [];
    for (const instance of [...offered].sort()) {
      if (form.get(`site.${instance}`) !== "yes") continue;
      const method = logins.has(instance) ? (form.get(`method.${instance}`) ?? "login") : "key";
      if (method === "login") {
        signIns.push(instance);
        continue;
      }
      const apiKey = (form.get(`api_key.${instance}`) ?? "").trim();
      if (method !== "key" || apiKey.length > 4096)
        throw new errors.InvalidRequest("Invalid connection.");
      const problem = apiKey
        ? checkKey(apiKey, name(instance))
        : new ConnectionProblem(
            `Paste your API key for ${name(instance)}, or untick it.`,
            "API key missing",
          );
      if (problem) problems.set(instance, problem);
      else apiKeys.push({ instance, apiKey, baseUrl: instances.get(instance)! });
    }
    const address = (form.get(OTHER_SITE) ?? "").trim();
    if (address) {
      let site = "";
      try {
        const url = new URL(/^https?:\/\//i.test(address) ? address : `https://${address}`);
        site = `${url.origin}${url.pathname.replace(/\/$/, "")}`;
      } catch {
        /* not an address */
      }
      const instance = [...hidden.keys()].find((value) => instances.get(value) === site);
      if (!instance || !offered.has(instance)) {
        problems.set(
          OTHER_SITE,
          new ConnectionProblem(
            `${isAddress(address) ? address : "This"} is not one of the Galaxy sites this service connects to.`,
            "Site not available",
            { action: { href: requestUrl, text: "Request a site" } },
          ),
        );
        return { apiKeys, signIns, problems };
      }
      const apiKey = (form.get(OTHER_KEY) ?? "").trim();
      if (apiKey.length > 4096) throw new errors.InvalidRequest("Invalid connection.");
      const problem = apiKey
        ? checkKey(apiKey, address)
        : logins.has(instance)
          ? undefined
          : new ConnectionProblem(`Paste your API key for ${address}.`, "API key missing");
      if (problem) problems.set(OTHER_KEY, problem);
      else if (!apiKey) signIns.push(instance);
      else if (!apiKeys.some((value) => value.instance === instance))
        apiKeys.push({ instance, apiKey, baseUrl: instances.get(instance)! });
    }
    return { apiKeys, signIns, problems };
  };

  /** Galaxy's own account id for a key or a sign-in's access token. */
  const user = async (baseUrl: string, headers: Record<string, string>, instance?: string) => {
    const response = await ask(`${baseUrl}/api/users/current`, {
      headers: { ...headers, accept: "application/json" },
    });
    if (response.status >= 500) {
      await response.body?.cancel();
      throw new BrokerError(`${new URL(baseUrl).host} answered with status ${response.status}.`);
    }
    if (!response.ok && headers.authorization) {
      // Galaxy accepts a sign-in only for an account that has used it on that site before.
      const message = await response.text().catch(() => "");
      if (/at least once/i.test(message)) throw new NotLinked();
      throw new errors.InvalidRequest("Galaxy identity could not be verified.");
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      const host = new URL(baseUrl).host;
      throw new ConnectionProblem(
        `${host} did not accept this API key. Copy your key again from User → Preferences → ` +
          `Manage API Key on ${host}; keys from another Galaxy site do not work here.`,
        "API key not accepted",
      );
    }
    const account = JSON.parse(await identityBody(response)) as {
      id?: unknown;
      deleted?: unknown;
      is_anonymous?: unknown;
      email?: unknown;
    };
    if (typeof account.id !== "string" || !account.id || account.deleted || account.is_anonymous)
      throw new errors.InvalidRequest("Galaxy identity could not be verified.");
    const invited = instance === undefined ? undefined : hidden.get(instance)?.emails;
    if (
      invited &&
      !(typeof account.email === "string" && invited.has(account.email.trim().toLowerCase()))
    ) {
      throw new ConnectionProblem(
        `${new URL(baseUrl).host} is open to invited accounts only, and this account is not one ` +
          "of them. Nothing was saved.",
        "Account not invited",
      );
    }
    return account.id;
  };

  return {
    /** The sites offered by name; hidden ones are added by address. */
    listed: [...instances.keys()].filter((site) => !hidden.has(site)),
    all: [...instances.keys()],
    hiddenNames: [...hidden.keys()],
    hasHidden: hidden.size > 0,
    has: (site: string) => instances.has(site),
    url: (site: string) => instances.get(site)!,
    name,
    hasLogin: (site: string) => logins.has(site),
    requestUrl,
    formFields,
    readChoices,
    /** The field of a site form for this site's key. */
    fieldOf: (site: string) => (hidden.has(site) ? OTHER_KEY : site),
    user,
  };
}
