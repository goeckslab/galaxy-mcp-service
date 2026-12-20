import { createHash, randomBytes } from "node:crypto";

import { errors, type Adapter, type Provider } from "oidc-provider";

import { isClaudeMetadataUrl } from "./clients.js";
import { readForm, showContinue, type Context } from "./http.js";
import { ConnectionProblem, connectPage, problemPage, siteFields } from "./pages.js";
import type { Progress, SignIn } from "./sign-in.js";
import type { Sites } from "./sites.js";
import { MAX_CONNECTIONS, type Connection, type createStore } from "./store.js";

/**
 * The consent page of an authorization: the person picks Galaxy sites and how to reach each, the
 * broker verifies every key and sign-in, and only then grants the client access to all of them.
 */
export function createConsent(deps: {
  provider: Provider;
  store: Awaited<ReturnType<typeof createStore>>;
  sites: Sites;
  formStore: Adapter;
  signInStore: Adapter;
  issuerOrigin: string;
  resource: string;
  resourceClientId: string;
  /** Seconds a connection lasts. */
  lifetime: number;
  signInNext: (ctx: Context, pending: Progress) => Promise<void>;
}) {
  const { provider, store, sites } = deps;

  /** /interaction/:uid, and /interaction/:uid/galaxy-login when the sign-ins come back. */
  return async (ctx: Context, uid: string, signedIn: boolean) => {
    let back: string | undefined;
    try {
      if (!["GET", "POST"].includes(ctx.method) || (signedIn && ctx.method !== "GET")) {
        ctx.status = 405;
        return;
      }
      if (!(await store.rateLimit(ctx.ip || "unknown"))) {
        ctx.status = 429;
        ctx.body = "Too many attempts. Try again later.";
        return;
      }
      const details = await provider.interactionDetails(ctx.req, ctx.res);
      if (details.uid !== uid || !["login", "consent"].includes(details.prompt.name))
        throw new errors.InvalidRequest("Invalid interaction.");
      // Once the form has been shown, a failed submission or sign-in can return to it.
      if (ctx.method === "POST" || signedIn)
        back = `/interaction/${encodeURIComponent(details.uid)}`;
      const clientId = String(details.params.client_id);
      const client = await provider.Client.find(clientId);
      if (!client || clientId === deps.resourceClientId)
        throw new errors.InvalidRequest("Invalid client.");
      // A fetched name is self-asserted; show the trusted metadata origin instead.
      const clientLabel = isClaudeMetadataUrl(clientId)
        ? "claude.ai"
        : client.clientName || clientId;
      const callbackHost = new URL(String(details.params.redirect_uri)).hostname;
      // Only the provider's validated interaction may supply a return location.
      const returnTo = new URL(details.returnTo);
      if (
        returnTo.origin !== deps.issuerOrigin ||
        returnTo.pathname !== `/auth/${details.uid}` ||
        returnTo.search ||
        returnTo.hash
      ) {
        throw new errors.InvalidRequest("Invalid return location.");
      }
      const finish = async (result: Parameters<Provider["interactionResult"]>[2]) => {
        await provider.interactionResult(ctx.req, ctx.res, result, {
          mergeWithLastSubmission: false,
        });
        // End the form submission before OAuth redirects; keep form-action restricted to this origin.
        showContinue(ctx, returnTo.href, "Finishing your Galaxy connection…");
      };
      /** Saves the complete, verified set of sites as one grant and returns to the AI app. */
      const complete = async (connections: Connection[], users: Record<string, string>) => {
        connections.sort((a, b) => a.instance.localeCompare(b.instance));
        const identities = connections.map(({ instance, baseUrl }) => [baseUrl, users[instance]]);
        const accountId = createHash("sha256")
          .update(JSON.stringify(identities))
          .digest("base64url");
        const grant = new provider.Grant({ accountId, clientId });
        grant.exp = Math.floor(Date.now() / 1000) + deps.lifetime;
        grant.addResourceScope(deps.resource, "galaxy:full");
        grant.addOIDCScope("galaxy:full offline_access openid");
        const grantId = await grant.save();
        try {
          await store.saveCredential(
            grantId,
            {
              accountId,
              clientId,
              audience: deps.resource,
              instance: connections[0]!.instance,
              connections,
            },
            grant.exp! * 1000,
          );
          await finish({ login: { accountId, remember: false }, consent: { grantId } });
        } catch (error) {
          await grant.destroy();
          throw error;
        }
      };
      if (signedIn) {
        // Back from a site's login provider, in the browser that started connecting.
        const state = new URLSearchParams(ctx.querystring).get("state") || "";
        const pending = (await deps.signInStore.find(state)) as
          (SignIn & { consumed?: number }) | undefined;
        if (
          !pending ||
          pending.consumed ||
          pending.step !== "returned" ||
          pending.uid !== details.uid
        )
          throw new errors.InvalidRequest("Invalid sign-in.");
        await deps.signInStore.consume(state);
        const progress = {
          uid: pending.uid,
          apiKeys: pending.apiKeys,
          signedIn: pending.signedIn,
          users: pending.users,
          remaining: pending.remaining,
        };
        if (progress.remaining.length) await deps.signInNext(ctx, progress);
        else await complete([...progress.apiKeys, ...progress.signedIn], progress.users);
        return;
      }
      if (ctx.method === "GET") {
        // Native form POSTs need a non-null Origin; still send no referrer cross-origin.
        ctx.set("Referrer-Policy", "same-origin");
        const csrf = randomBytes(32).toString("base64url");
        await deps.formStore.upsert(csrf, { uid: details.uid }, 600);
        ctx.type = "html";
        ctx.body = connectPage({
          uid: details.uid,
          csrf,
          client: clientLabel,
          callbackHost,
          fields: siteFields(sites, sites.listed, { other: true }),
          requestUrl: sites.requestUrl,
        });
        return;
      }
      if (ctx.get("origin") !== deps.issuerOrigin || !ctx.is("application/x-www-form-urlencoded"))
        throw new errors.InvalidRequest("Invalid form origin.");
      const form = await readForm(
        ctx.req,
        new Set(["csrf", "consent", "action", ...sites.formFields]),
      );
      const csrf = form.get("csrf") || "";
      if ((await deps.formStore.find(csrf))?.uid !== details.uid)
        throw new errors.InvalidRequest("Invalid form token.");
      await deps.formStore.consume(csrf);
      if (form.get("action") === "cancel") {
        await finish({ error: "access_denied" });
        return;
      }
      if (form.get("consent") !== "yes" || form.get("action") !== "connect")
        throw new errors.InvalidRequest("Invalid connection.");
      const { apiKeys, signIns } = sites.readChoices(form, new Set(sites.all));
      const count = apiKeys.length + signIns.length;
      if (!count)
        throw new ConnectionProblem(
          "Tick at least one Galaxy site, then connect.",
          "No site chosen",
        );
      if (count > MAX_CONNECTIONS) throw new errors.InvalidRequest("Invalid connection.");
      // Verify every key before creating any grant or signing in; a failed site never yields partial consent.
      const users = Object.fromEntries(
        await Promise.all(
          apiKeys.map(async ({ instance, baseUrl, apiKey }) => [
            instance,
            await sites.user(baseUrl, { "x-api-key": apiKey }, instance),
          ]),
        ),
      );
      if (signIns.length)
        await deps.signInNext(ctx, {
          uid: details.uid,
          apiKeys,
          signedIn: [],
          users,
          remaining: signIns,
        });
      else await complete(apiKeys, users);
    } catch (error) {
      ctx.respond = true;
      ctx.status = 400;
      ctx.type = "html";
      ctx.body = problemPage(
        error,
        back
          ? "Connection was not completed. Go back to try again."
          : "Connection was not completed. Start connecting again from your AI app.",
        back,
      );
    }
  };
}
