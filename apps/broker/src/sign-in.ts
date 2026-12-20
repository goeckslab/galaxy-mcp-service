import { createHash, randomBytes } from "node:crypto";

import { errors, type Adapter } from "oidc-provider";

import type { createGalaxyLogins, LoginTokens } from "./galaxy-login.js";
import { readForm, showContinue, showProblem, type Context } from "./http.js";
import { ConnectionProblem } from "./pages.js";
import { NotLinked, type ApiKeyChoice, type Sites } from "./sites.js";
import type { Connection } from "./store.js";

/** The connection being managed, and the grant whose sites are changed. */
export type Managed = { accountId: string; sourceGrant: string };
export type Target = Managed & { targetGrant: string };

export type SignIn = {
  /** The consent interaction being completed, or empty when changing an existing connection from the management page. */
  uid: string;
  manage?: Target;
  apiKeys: ApiKeyChoice[];
  signedIn: { instance: string; baseUrl: string; login: LoginTokens }[];
  users: Record<string, string>;
  remaining: string[];
  /** "session" is the interactive sign-in of a two-step site, "authorize" the one whose code is exchanged. */
  step: "session" | "authorize" | "linking" | "returned";
  /** A sign-in Galaxy has not linked yet, kept while the person links it. */
  login?: LoginTokens;
  verifier?: string;
};
export type Progress = Omit<SignIn, "step" | "verifier">;

/**
 * Signing in to the chosen sites one after another, for a new connection or for a change made on
 * the management page. The provider sends the browser back to `loginCallback`.
 */
export function createSignIn(deps: {
  logins: ReturnType<typeof createGalaxyLogins>;
  sites: Sites;
  signInStore: Adapter;
  issuerOrigin: string;
  loginCallback: string;
  rateLimit: (ip: string) => Promise<boolean>;
  /** Saves the sites of a managed connection and shows the management page again. */
  applyChanges: (ctx: Context, target: Target, connections: Connection[]) => Promise<void>;
  /** A one-time token that reopens the management page. */
  manageBack: (managed: Managed) => Promise<string>;
}) {
  const { logins, sites, signInStore, loginCallback } = deps;

  /** The provider URL for the next site's sign-in, keeping the connection in progress for ten minutes. */
  const authorize = async (pending: Progress, step?: "session" | "silent") => {
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const target = await logins.authorizationUrl(pending.remaining[0]!, {
      state,
      redirectUri: loginCallback,
      challenge: createHash("sha256").update(verifier).digest("base64url"),
      ...(step ? { step } : {}),
    });
    await signInStore.upsert(
      state,
      { ...pending, step: step === "session" ? "session" : "authorize", verifier },
      600,
    );
    return target;
  };

  /** Sends the browser to the next site's login provider. */
  const next = async (ctx: Context, pending: Progress) => {
    const instance = pending.remaining[0]!;
    const target = await authorize(pending, logins.offline(instance) ? "session" : undefined);
    showContinue(ctx, target, `Signing in to ${new URL(sites.url(instance)).host}…`);
  };

  /** /interaction/keycloak/callback and /interaction/keycloak/linked. */
  const returned = async (ctx: Context) => {
    let back: string | undefined;
    let manage: Target | undefined;
    let retry: string | undefined;
    const progressOf = (pending: SignIn): Progress => ({
      uid: pending.uid,
      ...(pending.manage ? { manage: pending.manage } : {}),
      apiKeys: pending.apiKeys,
      signedIn: pending.signedIn,
      users: pending.users,
      remaining: pending.remaining,
    });
    /** Asks Galaxy whose sign-in this is and carries on; one it has not linked yet is kept ten minutes while the person links it. */
    const signedIn = async (pending: Progress, login: LoginTokens) => {
      const instance = pending.remaining[0]!;
      const baseUrl = sites.url(instance);
      let user: string;
      try {
        user = await sites.user(
          baseUrl,
          { authorization: `Bearer ${login.accessToken}` },
          instance,
        );
      } catch (error) {
        if (!(error instanceof NotLinked)) throw error;
        retry = randomBytes(32).toString("base64url");
        await signInStore.upsert(retry, { ...pending, step: "linking", login }, 600);
        const host = new URL(baseUrl).host;
        throw new ConnectionProblem(
          "A one-time step before you can connect.",
          `Link your ${host} account`,
          undefined,
          {
            host,
            href: `${baseUrl}/authnz/keycloak/login?redirect=true`,
            button: logins.signInButton(instance),
          },
        );
      }
      const after: SignIn = {
        uid: pending.uid,
        apiKeys: pending.apiKeys,
        step: "returned",
        remaining: pending.remaining.slice(1),
        signedIn: [...pending.signedIn, { instance, baseUrl, login }],
        users: { ...pending.users, [instance]: user },
      };
      if (manage) {
        // Management uses no cookie: the one-time state already ties this response to the change being made.
        const progress = {
          uid: "",
          manage,
          apiKeys: after.apiKeys,
          signedIn: after.signedIn,
          users: after.users,
          remaining: after.remaining,
        };
        if (progress.remaining.length) await next(ctx, progress);
        else await deps.applyChanges(ctx, manage, [...progress.apiKeys, ...progress.signedIn]);
        return;
      }
      const resume = randomBytes(32).toString("base64url");
      await signInStore.upsert(resume, after, 600);
      // The interaction cookie is scoped to the interaction's path, so the same browser has to return there.
      ctx.status = 303;
      ctx.redirect(
        `${deps.issuerOrigin}/interaction/${encodeURIComponent(pending.uid)}/galaxy-login?state=${resume}`,
      );
    };
    try {
      if (ctx.path === "/interaction/keycloak/linked") {
        if (ctx.method !== "POST") {
          ctx.status = 405;
          return;
        }
        if (!(await deps.rateLimit(ctx.ip || "unknown"))) {
          ctx.status = 429;
          ctx.body = "Too many attempts. Try again later.";
          return;
        }
        const state = (await readForm(ctx.req, new Set(["state"]))).get("state") || "";
        const pending = (await signInStore.find(state)) as
          (SignIn & { consumed?: number }) | undefined;
        if (!pending || pending.consumed || pending.step !== "linking" || !pending.login)
          throw new errors.InvalidRequest("Invalid sign-in.");
        await signInStore.consume(state);
        if (pending.manage) manage = pending.manage;
        else back = `/interaction/${encodeURIComponent(pending.uid)}`;
        // Access tokens last minutes, and linking may have taken longer.
        const login =
          pending.login.expiresAt - Date.now() < 60_000
            ? await logins.refresh(pending.remaining[0]!, pending.login.refreshToken)
            : pending.login;
        await signedIn(progressOf(pending), login);
        return;
      }
      if (ctx.method !== "GET") {
        ctx.status = 405;
        return;
      }
      if (!(await deps.rateLimit(ctx.ip || "unknown"))) {
        ctx.status = 429;
        ctx.body = "Too many attempts. Try again later.";
        return;
      }
      const params = new URLSearchParams(ctx.querystring);
      const state = params.get("state") || "";
      const pending = (await signInStore.find(state)) as
        (SignIn & { consumed?: number }) | undefined;
      if (
        !pending ||
        pending.consumed ||
        !["session", "authorize"].includes(pending.step) ||
        !pending.verifier
      )
        throw new errors.InvalidRequest("Invalid sign-in.");
      // Each provider response is used once, whatever happens next.
      await signInStore.consume(state);
      if (pending.manage) manage = pending.manage;
      else back = `/interaction/${encodeURIComponent(pending.uid)}`;
      const instance = pending.remaining[0]!;
      const baseUrl = sites.url(instance);
      const code = params.get("code");
      if (params.get("error") || !(code || pending.step === "session")) {
        throw new ConnectionProblem(
          `Signing in to ${new URL(baseUrl).host} was not completed. Go back to try again.`,
        );
      }
      if (pending.step === "session") {
        // The provider session is open. The silent sign-in that follows asks for offline access.
        ctx.status = 303;
        ctx.redirect(await authorize(progressOf(pending), "silent"));
        return;
      }
      await signedIn(
        progressOf(pending),
        await logins.exchange(instance, {
          code: code!,
          verifier: pending.verifier,
          redirectUri: loginCallback,
        }),
      );
    } catch (error) {
      const returnTo = manage ? { token: await deps.manageBack(manage) } : back;
      showProblem(
        ctx,
        error,
        returnTo
          ? "Signing in was not completed. Go back to try again."
          : "Signing in was not completed. Start connecting again from your AI app.",
        returnTo,
        retry,
      );
    }
  };

  return { next, returned };
}
