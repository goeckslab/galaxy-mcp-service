import { createHash } from "node:crypto";

import { errors, type Provider } from "oidc-provider";

import { clientLabel } from "./clients.js";
import { ConnectionProblem } from "./faults.js";
import { failureStatus, readForm, showContinue, showProblem, type Context } from "./http.js";
import { connectPage, siteFields, type Resubmission } from "./pages.js";
import type { Progress, SignIn } from "./sign-in.js";
import type { Sites } from "./sites.js";
import { MAX_CONNECTIONS, type Connection, type createStore, type Records } from "./store.js";

/**
 * The consent page of an authorization: the person picks Galaxy sites and how to reach each, the
 * broker verifies every key and sign-in, and only then grants the client access to all of them.
 */
export function createConsent(deps: {
  provider: Provider;
  store: Awaited<ReturnType<typeof createStore>>;
  sites: Sites;
  forms: Records<{ uid: string }>;
  signIns: Records<SignIn>;
  issuerOrigin: string;
  resource: string;
  resourceClientId: string;
  /** The registered clients' names, by client ID. */
  clientNames: ReadonlyMap<string, string>;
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
      const finish = async (
        result: Parameters<Provider["interactionResult"]>[2],
        message: string,
      ) => {
        await provider.interactionResult(ctx.req, ctx.res, result, {
          mergeWithLastSubmission: false,
        });
        // End the form submission before OAuth redirects; keep form-action restricted to this origin.
        showContinue(ctx, returnTo.href, message);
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
            grant.exp * 1000,
          );
          await finish(
            { login: { accountId, remember: false }, consent: { grantId } },
            "Finishing your Galaxy connection…",
          );
        } catch (error) {
          await grant.destroy();
          throw error;
        }
      };
      if (signedIn) {
        // Back from a site's login provider, in the browser that started connecting.
        const state = new URLSearchParams(ctx.querystring).get("state") || "";
        const pending = await deps.signIns.find(state);
        if (
          !pending ||
          pending.consumed ||
          pending.step !== "returned" ||
          pending.uid !== details.uid
        )
          throw new errors.InvalidRequest("Invalid sign-in.");
        await deps.signIns.consume(state);
        const { apiKeys, signedIn: done, users, remaining } = pending;
        if (remaining.length)
          await deps.signInNext(ctx, {
            uid: pending.uid,
            apiKeys,
            signedIn: done,
            users,
            remaining,
          });
        else await complete([...apiKeys, ...done], users);
        return;
      }
      /** The form, or `again` what was sent, with what to correct beside it. */
      const showForm = async (status: number, again?: Resubmission) => {
        // Native form POSTs need a non-null Origin; still send no referrer cross-origin.
        ctx.set("Referrer-Policy", "same-origin");
        const csrf = await deps.forms.add({ uid: details.uid });
        ctx.status = status;
        ctx.type = "html";
        ctx.body = connectPage({
          uid: details.uid,
          csrf,
          client: clientLabel(deps.clientNames, clientId),
          callbackHost,
          fields: siteFields(sites, sites.listed, { other: true, ...(again && { again }) }),
          requestUrl: sites.requestUrl,
        });
      };
      if (ctx.method === "GET") {
        await showForm(200);
        return;
      }
      if (ctx.get("origin") !== deps.issuerOrigin || !ctx.is("application/x-www-form-urlencoded"))
        throw new errors.InvalidRequest("Invalid form origin.");
      const form = await readForm(ctx.req, new Set(["csrf", "action", ...sites.formFields]));
      const csrf = form.get("csrf") || "";
      if ((await deps.forms.find(csrf))?.uid !== details.uid)
        throw new errors.InvalidRequest("Invalid form token.");
      await deps.forms.consume(csrf);
      if (form.get("action") === "cancel") {
        await finish({ error: "access_denied" }, "Connection cancelled. Returning to your AI app…");
        return;
      }
      if (form.get("action") !== "connect") throw new errors.InvalidRequest("Invalid connection.");
      const { apiKeys, signIns, problems } = sites.readChoices(form, new Set(sites.all));
      if (apiKeys.length + signIns.length + problems.size > MAX_CONNECTIONS)
        throw new errors.InvalidRequest("Invalid connection.");
      // Verify every key before creating any grant or signing in; a failed site never yields partial consent.
      const users: Record<string, string> = {};
      let status = 400;
      await Promise.all(
        apiKeys.map(async ({ instance, baseUrl, apiKey }) => {
          try {
            users[instance] = await sites.user(baseUrl, { "x-api-key": apiKey }, instance);
          } catch (error) {
            status = Math.max(status, failureStatus("consent", error));
            problems.set(
              sites.fieldOf(instance),
              error instanceof ConnectionProblem
                ? error
                : new ConnectionProblem(
                    `${new URL(baseUrl).host} could not check this key just now. Try again, or leave this site out.`,
                  ),
            );
          }
        }),
      );
      if (problems.size || !(apiKeys.length || signIns.length)) {
        await showForm(status, { form, problems });
        return;
      }
      if (!signIns.length) {
        await complete(apiKeys, users);
        return;
      }
      try {
        await deps.signInNext(ctx, {
          uid: details.uid,
          apiKeys,
          signedIn: [],
          users,
          remaining: signIns,
        });
      } catch (error) {
        const { host } = new URL(sites.url(signIns[0]!));
        const problem = new ConnectionProblem(
          `The sign-in of ${host} does not answer just now. Try again, or leave this site out.`,
        );
        problems.set(sites.fieldOf(signIns[0]!), problem);
        await showForm(failureStatus("consent", error), { form, problems });
      }
    } catch (error) {
      showProblem(
        ctx,
        "consent",
        error,
        back
          ? "Connection was not completed. Go back to try again."
          : "Connection was not completed. Start connecting again from your AI app.",
        back,
      );
    }
  };
}
