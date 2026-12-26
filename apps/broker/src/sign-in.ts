import { createHash } from "node:crypto";

import { errors } from "oidc-provider";

import { ConnectionProblem } from "./faults.js";
import type { createGalaxyLogins, LoginTokens } from "./galaxy-login.js";
import { browserMark, readForm, showContinue, showProblem, type Context } from "./http.js";
import { NotLinked, type ApiKeyChoice, type Sites } from "./sites.js";
import { newToken, type Connection, type Records } from "./store.js";

/** The connection open on the management page: its account and grant. */
export type Managed = { accountId: string; sourceGrant: string };

/**
 * Sites still being signed in to, and what is already verified. A sign-in started on the consent
 * page of an authorization carries its `uid`; one started on the management page, `manage` and the
 * mark of the `browser` that started it.
 */
export type Progress = ({ uid: string } | { manage: Managed; browser: string }) & {
  apiKeys: ApiKeyChoice[];
  signedIn: { instance: string; baseUrl: string; login: LoginTokens }[];
  users: Record<string, string>;
  remaining: string[];
};

export type SignIn = Progress &
  (
    | {
        /**
         * At the provider. "session" is the interactive sign-in of a two-step site, "authorize"
         * the one whose code is exchanged.
         */
        step: "session" | "authorize";
        verifier: string;
      }
    | {
        /** Galaxy has not linked this sign-in to an account yet; kept while the person links it. */
        step: "linking";
        login: LoginTokens;
      }
    | {
        /** Signed in; waiting for the browser to return to the consent page it came from. */
        step: "returned";
        uid: string;
      }
  );

const progressOf = (pending: SignIn): Progress => ({
  ...("manage" in pending
    ? { manage: pending.manage, browser: pending.browser }
    : { uid: pending.uid }),
  apiKeys: pending.apiKeys,
  signedIn: pending.signedIn,
  users: pending.users,
  remaining: pending.remaining,
});

/**
 * Signing in to the chosen sites one after another, for a new connection or for a change made on
 * the management page. The provider sends the browser back to `loginCallback`.
 */
export function createSignIn(deps: {
  logins: ReturnType<typeof createGalaxyLogins>;
  sites: Sites;
  signIns: Records<SignIn>;
  issuerOrigin: string;
  loginCallback: string;
  rateLimit: (ip: string) => Promise<boolean>;
  /** Saves the sites of a managed connection and shows the management page again. */
  applyChanges: (ctx: Context, managed: Managed, connections: Connection[]) => Promise<void>;
  /** A one-time token that reopens the management page. */
  manageBack: (managed: Managed) => Promise<string>;
}) {
  const { logins, sites, signIns, loginCallback } = deps;

  /** The provider URL for the next site's sign-in, keeping the connection in progress for ten minutes. */
  const authorize = async (pending: Progress, step?: "session" | "silent") => {
    const state = newToken();
    const verifier = newToken();
    // Built first: a provider that cannot be reached leaves nothing stored.
    const target = await logins.authorizationUrl(pending.remaining[0]!, {
      state,
      redirectUri: loginCallback,
      challenge: createHash("sha256").update(verifier).digest("base64url"),
      ...(step ? { step } : {}),
    });
    await signIns.put(state, {
      ...pending,
      step: step === "session" ? "session" : "authorize",
      verifier,
    });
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
    let manage: Managed | undefined;
    let retry: string | undefined;
    /**
     * Spends the one-time state, then remembers where a failure goes back to. A managed sign-in is
     * saved without returning to its page, so it is refused here to any browser but its own:
     * otherwise a person sent the provider's link would sign in to someone else's connection. An
     * authorization is held to its browser by the interaction cookie, below.
     */
    const start = async (state: string, pending: SignIn) => {
      const mark = browserMark(ctx);
      if ("manage" in pending && (!mark || pending.browser !== mark)) {
        throw new ConnectionProblem(
          "This sign-in was started in another browser. To connect Galaxy here, ask your AI app " +
            "for a new link to manage your Galaxy connections.",
        );
      }
      await signIns.consume(state);
      if ("manage" in pending) manage = pending.manage;
      else back = `/interaction/${encodeURIComponent(pending.uid)}`;
    };
    /**
     * Asks Galaxy whose sign-in this is and carries on. One it has not linked yet is kept ten
     * minutes while the person links it.
     */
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
        retry = await signIns.add({ ...pending, step: "linking", login });
        const host = new URL(baseUrl).host;
        throw new ConnectionProblem(
          "A one-time step before you can connect.",
          `Link your ${host} account`,
          {
            link: {
              host,
              href: `${baseUrl}/authnz/keycloak/login?redirect=true`,
              button: logins.signInButton(instance),
            },
          },
        );
      }
      const progress: Progress = {
        ...pending,
        remaining: pending.remaining.slice(1),
        signedIn: [...pending.signedIn, { instance, baseUrl, login }],
        users: { ...pending.users, [instance]: user },
      };
      if ("manage" in pending) {
        if (progress.remaining.length) await next(ctx, progress);
        else
          await deps.applyChanges(ctx, pending.manage, [...progress.apiKeys, ...progress.signedIn]);
        return;
      }
      const resume = await signIns.add({ ...progress, uid: pending.uid, step: "returned" });
      // The interaction cookie is scoped to the interaction's path, so the same browser has to return there.
      ctx.status = 303;
      ctx.redirect(
        `${deps.issuerOrigin}/interaction/${encodeURIComponent(pending.uid)}/galaxy-login?state=${resume}`,
      );
    };
    try {
      const linked = ctx.path === "/interaction/keycloak/linked";
      if (ctx.method !== (linked ? "POST" : "GET")) {
        ctx.status = 405;
        return;
      }
      if (!(await deps.rateLimit(ctx.ip || "unknown"))) {
        ctx.status = 429;
        ctx.body = "Too many attempts. Try again later.";
        return;
      }
      if (linked) {
        const state = (await readForm(ctx.req, new Set(["state"]))).get("state") || "";
        const pending = await signIns.find(state);
        if (!pending || pending.consumed || pending.step !== "linking")
          throw new errors.InvalidRequest("Invalid sign-in.");
        await start(state, pending);
        // Access tokens last minutes, and linking may have taken longer.
        const login =
          pending.login.expiresAt - Date.now() < 60_000
            ? await logins.refresh(pending.remaining[0]!, pending.login.refreshToken)
            : pending.login;
        await signedIn(progressOf(pending), login);
        return;
      }
      const params = new URLSearchParams(ctx.querystring);
      const state = params.get("state") || "";
      const pending = await signIns.find(state);
      if (
        !pending ||
        pending.consumed ||
        (pending.step !== "session" && pending.step !== "authorize")
      )
        throw new errors.InvalidRequest("Invalid sign-in.");
      // Each provider response is used once, whatever happens next.
      await start(state, pending);
      const instance = pending.remaining[0]!;
      const code = params.get("code");
      if (params.get("error") || !(code || pending.step === "session")) {
        throw new ConnectionProblem(
          `Signing in to ${new URL(sites.url(instance)).host} was not completed. Go back to try again.`,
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
      // The way back to the management page needs the database, which may be what failed.
      const returnTo = manage
        ? await deps.manageBack(manage).then(
            (token) => ({ token }),
            () => undefined,
          )
        : back;
      showProblem(
        ctx,
        "sign-in",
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
