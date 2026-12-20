import { randomBytes, timingSafeEqual } from "node:crypto";

import { errors, type Provider } from "oidc-provider";

import { isClaudeMetadataUrl } from "./clients.js";
import { logFault } from "./faults.js";
import { isExpected, readForm, showProblem, type Context } from "./http.js";
import {
  ConnectionProblem,
  connectionsPage,
  editPage,
  linkExpiredPage,
  problemPage,
  managementInfoPage,
  methodLabel,
  openManagementPage,
  siteFields,
} from "./pages.js";
import type { Managed, Progress } from "./sign-in.js";
import type { Sites } from "./sites.js";
import { MAX_CONNECTIONS, type Connection, type createStore, type Records } from "./store.js";

function sameSecret(actual: string, expected: string): boolean {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function basicCredential(value: string): string {
  return new URLSearchParams({ value }).toString().slice("value=".length);
}

/** One button on the management pages, saved for ten minutes under a one-time token. */
export type Action = Managed &
  (
    | { operation: "view" | "revoke" }
    | { operation: "edit"; instance?: string }
    | { operation: "remove"; instance: string }
    | { operation: "save"; sites: string; instance?: string }
  );

/**
 * The connection-management pages. The service asks for a one-time management link with the
 * user's access token; every page after that carries its own one-time action tokens, so no browser
 * cookie is involved.
 */
export function createManagement(deps: {
  provider: Provider;
  store: Awaited<ReturnType<typeof createStore>>;
  sites: Sites;
  tickets: Records<Managed>;
  actions: Records<Action>;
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
  /** A spent or forged link is expected; anything else is our fault and is not passed off as one. */
  const failed = (ctx: Context, error: unknown) => {
    if (isExpected(error)) {
      linkExpired(ctx);
      return;
    }
    logFault("management", error);
    ctx.status = 500;
    ctx.type = "html";
    ctx.body = problemPage(
      new ConnectionProblem("Try again in a few minutes.", "Something went wrong on our side"),
      "",
    );
  };
  const actionToken = async (action: Action) => {
    const token = randomBytes(32).toString("base64url");
    await deps.actions.put(token, action, 600);
    return token;
  };
  const clientLabelFor = (clientId: string) =>
    // As on the consent page: a Claude metadata URL is shown as its trusted origin.
    deps.clientNames.get(clientId) || (isClaudeMetadataUrl(clientId) ? "claude.ai" : clientId);

  const renderConnections = async (ctx: Context, managed: Managed, notice = "") => {
    const credential = await store.managedCredential(managed.accountId, managed.sourceGrant);
    let connection: Parameters<typeof connectionsPage>[1];
    if (credential) {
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
            change: await actionToken({ ...managed, operation: "edit", instance: value.instance }),
            remove: await actionToken({
              ...managed,
              operation: "remove",
              instance: value.instance,
            }),
          })),
        ),
        ...(addable ? { add: await actionToken({ ...managed, operation: "edit" }) } : {}),
        revoke: await actionToken({ ...managed, operation: "revoke" }),
      };
    }
    ctx.set("Referrer-Policy", "same-origin");
    ctx.type = "html";
    ctx.body = connectionsPage(notice, connection);
  };

  /** The form for adding sites to a connection, or for changing how one of its sites is connected. */
  const renderEdit = async (ctx: Context, managed: Managed, instance?: string) => {
    const credential = await store.managedCredential(managed.accountId, managed.sourceGrant);
    if (!credential) throw new errors.InvalidRequest("Connection is no longer available.");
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
      ...managed,
      operation: "save",
      sites: offered.join(" "),
      ...(instance ? { instance } : {}),
    });
    const back = await actionToken({ ...managed, operation: "view" });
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
  const applyChanges = async (ctx: Context, managed: Managed, connections: Connection[]) => {
    if (!(await store.updateConnections(managed.accountId, managed.sourceGrant, connections)))
      throw new errors.InvalidRequest("Connection is no longer available.");
    await renderConnections(
      ctx,
      managed,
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
      await deps.tickets.put(
        value,
        { accountId: access.accountId, sourceGrant: access.grantId },
        300,
      );
      ctx.body = { url: `${deps.issuerOrigin}/connections/${value}`, expires_in: 300 };
    } catch (error) {
      // The service only reads the status; no page for it.
      const expected = isExpected(error);
      if (!expected) logFault("management ticket", error);
      ctx.status = expected ? 400 : 500;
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
      if (ctx.method !== "GET" || !(await deps.tickets.find(value))) {
        linkExpired(ctx);
        return;
      }
      // Its form POST needs a non-null Origin, as on the consent page.
      ctx.set("Referrer-Policy", "same-origin");
      ctx.type = "html";
      ctx.body = openManagementPage(value);
    } catch (error) {
      failed(ctx, error);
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
        const saved = await deps.tickets.find(value);
        if (!saved) throw new errors.InvalidRequest("Invalid management request.");
        await deps.tickets.consume(value);
        await renderConnections(ctx, {
          accountId: saved.accountId,
          sourceGrant: saved.sourceGrant,
        });
        return;
      }
      const form = await readForm(ctx.req, new Set(["action_token"]));
      const token = form.get("action_token") || "";
      const saved = await deps.actions.find(token);
      if (!saved) throw new errors.InvalidRequest("Invalid management request.");
      await deps.actions.consume(token);
      const managed = { accountId: saved.accountId, sourceGrant: saved.sourceGrant };
      switch (saved.operation) {
        case "view":
          await renderConnections(ctx, managed);
          return;
        case "edit":
          await renderEdit(ctx, managed, saved.instance);
          return;
        case "remove":
          if (!(await store.removeConnection(saved.accountId, saved.sourceGrant, saved.instance)))
            throw new errors.InvalidRequest("Connection is no longer available.");
          await renderConnections(ctx, managed, "Galaxy site removed.");
          return;
        case "revoke":
          if (!(await store.revokeCredential(saved.accountId, saved.sourceGrant)))
            throw new errors.InvalidRequest("Connection is no longer available.");
          await renderConnections(ctx, managed, "Connection revoked.");
          return;
        case "save":
          // A save token belongs to /connections/save.
          throw new errors.InvalidRequest("Invalid management request.");
      }
    } catch (error) {
      failed(ctx, error);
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
      const saved = await deps.actions.find(token);
      if (saved?.operation !== "save")
        throw new errors.InvalidRequest("Invalid management request.");
      await deps.actions.consume(token);
      const managed = { accountId: saved.accountId, sourceGrant: saved.sourceGrant };
      const { instance } = saved;
      back = {
        token: await actionToken({
          ...managed,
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
      const credential = await store.managedCredential(managed.accountId, managed.sourceGrant);
      if (!credential) throw new errors.InvalidRequest("Connection is no longer available.");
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
          manage: managed,
          apiKeys,
          signedIn: [],
          users,
          remaining: signIns,
        });
      else await applyChanges(ctx, managed, apiKeys);
    } catch (error) {
      if (!back) {
        failed(ctx, error);
        return;
      }
      showProblem(
        ctx,
        "management",
        error,
        "The change was not saved. Go back to try again.",
        back,
      );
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
