import { randomBytes, timingSafeEqual } from "node:crypto";

import { errors, type Adapter, type Provider } from "oidc-provider";

import { isClaudeMetadataUrl } from "./clients.js";
import { readForm, showProblem, type Context } from "./http.js";
import {
  ConnectionProblem,
  connectionsPage,
  editPage,
  linkExpiredPage,
  managementInfoPage,
  methodLabel,
  openManagementPage,
  siteFields,
} from "./pages.js";
import type { Managed, Progress, Target } from "./sign-in.js";
import type { Sites } from "./sites.js";
import { MAX_CONNECTIONS, type Connection, type createStore } from "./store.js";

function sameSecret(actual: string, expected: string): boolean {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function basicCredential(value: string): string {
  return new URLSearchParams({ value }).toString().slice("value=".length);
}

/**
 * The connection-management pages. The service asks for a one-time management link with the
 * user's access token; every page after that carries its own one-time action tokens, so no browser
 * cookie is involved.
 */
export function createManagement(deps: {
  provider: Provider;
  store: Awaited<ReturnType<typeof createStore>>;
  sites: Sites;
  ticketStore: Adapter;
  actionStore: Adapter;
  issuerOrigin: string;
  resource: string;
  resourceClient: { id: string; secret: string };
  clientNames: ReadonlyMap<string, string>;
  /** Starts signing in to the sites a change adds or renews. */
  signInNext: (ctx: Context, pending: Progress) => Promise<void>;
}) {
  const { store, sites } = deps;

  const linkExpired = (ctx: Context) => {
    ctx.status = 400;
    ctx.type = "html";
    ctx.body = linkExpiredPage();
  };
  const actionToken = async (payload: Record<string, string>) => {
    const token = randomBytes(32).toString("base64url");
    await deps.actionStore.upsert(token, payload, 600);
    return token;
  };
  const clientLabelFor = (clientId: string) =>
    // As on the consent page: a Claude metadata URL is shown as its trusted origin.
    deps.clientNames.get(clientId) || (isClaudeMetadataUrl(clientId) ? "claude.ai" : clientId);

  const renderConnections = async (
    ctx: Context,
    { accountId, sourceGrant }: Managed,
    notice = "",
  ) => {
    const credential = await store.managedCredential(accountId, sourceGrant);
    let connection: Parameters<typeof connectionsPage>[1];
    if (credential) {
      const target = { accountId, sourceGrant, targetGrant: credential.grantId };
      const addable =
        sites.all.some(
          (name) => !credential.connections.some((value) => value.instance === name),
        ) && credential.connections.length < MAX_CONNECTIONS;
      connection = {
        client: clientLabelFor(credential.clientId),
        expiresAt: credential.expiresAt,
        sites: await Promise.all(
          credential.connections.map(async (value) => ({
            name: sites.name(value.instance),
            baseUrl: value.baseUrl,
            method: value.method,
            expired: value.expired,
            change: await actionToken({ ...target, operation: "edit", instance: value.instance }),
            remove: await actionToken({ ...target, operation: "remove", instance: value.instance }),
          })),
        ),
        ...(addable ? { add: await actionToken({ ...target, operation: "edit" }) } : {}),
        revoke: await actionToken({ ...target, operation: "revoke" }),
      };
    }
    ctx.set("Referrer-Policy", "same-origin");
    ctx.type = "html";
    ctx.body = connectionsPage(notice, connection);
  };

  /** The form for adding sites to a connection, or for changing how one of its sites is connected. */
  const renderEdit = async (ctx: Context, target: Target, instance?: string) => {
    const credential = await store.managedCredential(target.accountId, target.sourceGrant);
    if (!credential || credential.grantId !== target.targetGrant)
      throw new errors.InvalidRequest("Connection is no longer available.");
    const connected = new Map(credential.connections.map((value) => [value.instance, value]));
    const names = instance ? [instance] : sites.listed.filter((name) => !connected.has(name));
    const offered = instance
      ? names
      : [...names, ...sites.hiddenNames.filter((name) => !connected.has(name))];
    if (!offered.length || (instance && (!connected.has(instance) || !sites.has(instance))))
      throw new errors.InvalidRequest("Nothing to change.");
    const status = new Map(
      names.flatMap((name) =>
        connected.has(name) ? [[name, `Now: ${methodLabel(connected.get(name)!)}`] as const] : [],
      ),
    );
    const save = await actionToken({
      ...target,
      operation: "save",
      sites: offered.join(" "),
      ...(instance ? { instance } : {}),
    });
    const back = await actionToken({ ...target, operation: "view" });
    ctx.set("Referrer-Policy", "same-origin");
    ctx.type = "html";
    ctx.body = editPage({
      title: instance ? `Change ${sites.name(instance)}` : "Add a Galaxy site",
      intro: instance
        ? `${sites.hasLogin(instance) ? "Sign in again, or paste an API key" : "Paste a new API key"}; ` +
          "use another account's key or sign-in to switch accounts."
        : `Tick the sites to add. A connection holds up to ${MAX_CONNECTIONS} sites; ` +
          `this one has ${credential.connections.length}.`,
      save,
      back,
      fields: siteFields(sites, names, {
        status,
        fixed: instance !== undefined,
        other: instance === undefined,
      }),
      client: clientLabelFor(credential.clientId),
      oneSite: instance !== undefined,
    });
  };

  /** Saves verified sites into the connection and shows the management page again. */
  const applyChanges = async (ctx: Context, target: Target, connections: Connection[]) => {
    if (!(await store.updateConnections(target.accountId, target.targetGrant, connections)))
      throw new errors.InvalidRequest("Connection is no longer available.");
    await renderConnections(
      ctx,
      target,
      connections.length === 1
        ? `${sites.name(connections[0]!.instance)} updated.`
        : "Galaxy sites updated.",
    );
  };

  /** POST /management/ticket: the service trades a user's access token for a five-minute link. */
  const ticket = async (ctx: Context) => {
    try {
      if (ctx.method !== "POST" || !ctx.is("application/x-www-form-urlencoded")) {
        ctx.status = 405;
        return;
      }
      const credentials = `${basicCredential(deps.resourceClient.id)}:${basicCredential(deps.resourceClient.secret)}`;
      if (
        !sameSecret(
          ctx.get("authorization"),
          `Basic ${Buffer.from(credentials).toString("base64")}`,
        )
      ) {
        ctx.status = 401;
        return;
      }
      const form = await readForm(ctx.req, new Set(["token"]));
      const token = form.get("token");
      const access = token ? await deps.provider.AccessToken.find(token) : undefined;
      const audiences = typeof access?.aud === "string" ? [access.aud] : access?.aud;
      if (
        !access?.accountId ||
        !access.grantId ||
        !audiences?.includes(deps.resource) ||
        !access.isValid
      ) {
        ctx.status = 401;
        return;
      }
      const value = randomBytes(32).toString("base64url");
      await deps.ticketStore.upsert(
        value,
        { accountId: access.accountId, sourceGrant: access.grantId },
        300,
      );
      ctx.body = { url: `${deps.issuerOrigin}/connections/${value}`, expires_in: 300 };
    } catch {
      linkExpired(ctx);
    }
  };

  /** GET /connections: what this is, for someone who opens it without a link. */
  const info = (ctx: Context) => {
    ctx.type = "html";
    ctx.body = managementInfoPage(new URL("/support", deps.resource).href);
  };

  /** GET /connections/:ticket: the landing page of a management link. */
  const open = async (ctx: Context, value: string) => {
    try {
      if (ctx.method !== "GET" || !(await deps.ticketStore.find(value))) {
        linkExpired(ctx);
        return;
      }
      // Its form POST needs a non-null Origin, as on the consent page.
      ctx.set("Referrer-Policy", "same-origin");
      ctx.type = "html";
      ctx.body = openManagementPage(value);
    } catch {
      linkExpired(ctx);
    }
  };

  const checkPost = async (ctx: Context) => {
    if (
      ctx.method !== "POST" ||
      ctx.get("origin") !== deps.issuerOrigin ||
      !ctx.is("application/x-www-form-urlencoded") ||
      !(await store.rateLimit(ctx.ip || "unknown"))
    )
      throw new errors.InvalidRequest("Invalid management request.");
  };

  /** POST /connections/start (spends the link) and POST /connections/action (one button). */
  const action = async (ctx: Context) => {
    try {
      await checkPost(ctx);
      if (ctx.path === "/connections/start") {
        const form = await readForm(ctx.req, new Set(["ticket"]));
        const value = form.get("ticket") || "";
        const saved = (await deps.ticketStore.find(value)) as
          { accountId?: unknown; sourceGrant?: unknown } | undefined;
        if (typeof saved?.accountId !== "string" || typeof saved.sourceGrant !== "string")
          throw new errors.InvalidRequest("Invalid management request.");
        await deps.ticketStore.consume(value);
        await renderConnections(ctx, {
          accountId: saved.accountId,
          sourceGrant: saved.sourceGrant,
        });
        return;
      }
      const form = await readForm(ctx.req, new Set(["action_token"]));
      const token = form.get("action_token") || "";
      const saved = (await deps.actionStore.find(token)) as
        | {
            accountId?: unknown;
            sourceGrant?: unknown;
            operation?: unknown;
            targetGrant?: unknown;
            instance?: unknown;
          }
        | undefined;
      if (
        typeof saved?.accountId !== "string" ||
        typeof saved.sourceGrant !== "string" ||
        typeof saved.operation !== "string"
      )
        throw new errors.InvalidRequest("Invalid management request.");
      await deps.actionStore.consume(token);
      const managed = { accountId: saved.accountId, sourceGrant: saved.sourceGrant };
      if (saved.operation === "view") {
        await renderConnections(ctx, managed);
        return;
      }
      if (typeof saved.targetGrant !== "string")
        throw new errors.InvalidRequest("Connection is no longer available.");
      const target = { ...managed, targetGrant: saved.targetGrant };
      const instance = typeof saved.instance === "string" ? saved.instance : undefined;
      if (saved.operation === "edit") {
        await renderEdit(ctx, target, instance);
        return;
      }
      const changed =
        saved.operation === "revoke"
          ? await store.revokeCredential(saved.accountId, saved.targetGrant)
          : saved.operation === "remove" && instance
            ? await store.removeConnection(saved.accountId, saved.targetGrant, instance)
            : false;
      if (!changed) throw new errors.InvalidRequest("Connection is no longer available.");
      await renderConnections(
        ctx,
        managed,
        saved.operation === "remove" ? "Galaxy site removed." : "Connection revoked.",
      );
    } catch {
      linkExpired(ctx);
    }
  };

  /** POST /connections/save: the add-sites or change-site form. */
  const save = async (ctx: Context) => {
    let back: { token: string } | undefined;
    try {
      await checkPost(ctx);
      const form = await readForm(
        ctx.req,
        new Set(["action_token", "consent", ...sites.formFields]),
      );
      const token = form.get("action_token") || "";
      const saved = (await deps.actionStore.find(token)) as
        | {
            accountId?: unknown;
            sourceGrant?: unknown;
            operation?: unknown;
            targetGrant?: unknown;
            sites?: unknown;
            instance?: unknown;
          }
        | undefined;
      if (
        saved?.operation !== "save" ||
        typeof saved.accountId !== "string" ||
        typeof saved.sourceGrant !== "string" ||
        typeof saved.targetGrant !== "string" ||
        typeof saved.sites !== "string"
      )
        throw new errors.InvalidRequest("Invalid management request.");
      await deps.actionStore.consume(token);
      const target = {
        accountId: saved.accountId,
        sourceGrant: saved.sourceGrant,
        targetGrant: saved.targetGrant,
      };
      const instance = typeof saved.instance === "string" ? saved.instance : undefined;
      back = {
        token: await actionToken({
          ...target,
          operation: "edit",
          ...(instance ? { instance } : {}),
        }),
      };
      const { apiKeys, signIns } = sites.readChoices(form, new Set(saved.sites.split(" ")));
      if (form.get("consent") !== "yes" || (!apiKeys.length && !signIns.length)) {
        throw new ConnectionProblem(
          "Tick a site and allow access before saving.",
          "Nothing was changed",
        );
      }
      const credential = await store.managedCredential(target.accountId, target.sourceGrant);
      if (!credential || credential.grantId !== target.targetGrant)
        throw new errors.InvalidRequest("Connection is no longer available.");
      const added = [...apiKeys.map((value) => value.instance), ...signIns].filter(
        (name) => !credential.connections.some((value) => value.instance === name),
      );
      if (credential.connections.length + added.length > MAX_CONNECTIONS) {
        throw new ConnectionProblem(
          `A connection holds up to ${MAX_CONNECTIONS} sites. Remove a site first, or add fewer.`,
          "Too many sites",
        );
      }
      // Verify every key before signing in or saving anything.
      const users = Object.fromEntries(
        await Promise.all(
          apiKeys.map(async ({ instance: name, baseUrl, apiKey }) => [
            name,
            await sites.user(baseUrl, { "x-api-key": apiKey }, name),
          ]),
        ),
      );
      if (signIns.length)
        await deps.signInNext(ctx, {
          uid: "",
          manage: target,
          apiKeys,
          signedIn: [],
          users,
          remaining: signIns,
        });
      else await applyChanges(ctx, target, apiKeys);
    } catch (error) {
      if (!back) {
        linkExpired(ctx);
        return;
      }
      showProblem(ctx, error, "The change was not saved. Go back to try again.", back);
    }
  };

  return {
    ticket,
    info,
    open,
    action,
    save,
    applyChanges,
    viewToken: (managed: Managed) => actionToken({ ...managed, operation: "view" }),
  };
}
