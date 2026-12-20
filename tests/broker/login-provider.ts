// A fake login provider like auth.usegalaxy.org: PKCE codes, and refresh tokens it accepts only once.

import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

import { expect } from "vitest";

import { address, bearerUsers, close, config } from "./harness.js";

export const clientSecret = "fixture-signin-client-secret";

export async function startLoginProvider() {
  const state = {
    codes: new Map<string, { challenge: string; user: string | null }>(),
    refresh: new Map<string, string | null>(),
    refreshes: 0,
    /** Set when the provider has ended the session: every refresh fails. */
    ended: false,
    /** The Galaxy account of the next sign-in; null is one Galaxy has not linked yet. */
    nextUser: "signin-user" as string | null,
    count: 0,
    authorizations: [] as { responseType: string; scope: string; prompt: string | null }[],
  };
  const realm = () => `${address(server)}/realms/galaxy-test`;
  const issue = (user: string | null) => {
    const access = `fixture-access-${++state.count}`;
    const refresh = `fixture-refresh-${state.count}`;
    bearerUsers.set(access, user);
    state.refresh.set(refresh, user);
    return { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 300 };
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://fixture");
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/realms/galaxy-test/.well-known/openid-configuration") {
      res.end(
        JSON.stringify({
          issuer: realm(),
          authorization_endpoint: `${realm()}/auth`,
          token_endpoint: `${realm()}/token`,
          code_challenge_methods_supported: ["S256"],
        }),
      );
    } else if (url.pathname === "/realms/galaxy-test/auth") {
      expect(url.searchParams.get("client_id")).toBe("galaxy-mcp");
      expect(url.searchParams.get("redirect_uri")).toBe(
        `${config.issuer}/interaction/keycloak/callback`,
      );
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      const responseType = url.searchParams.get("response_type")!;
      state.authorizations.push({
        responseType,
        scope: url.searchParams.get("scope")!,
        prompt: url.searchParams.get("prompt"),
      });
      const back = `${url.searchParams.get("redirect_uri")}?state=${encodeURIComponent(url.searchParams.get("state")!)}`;
      if (responseType === "none") {
        res.writeHead(302, { location: back }).end();
        return;
      }
      const code = randomBytes(8).toString("hex");
      state.codes.set(code, {
        challenge: url.searchParams.get("code_challenge")!,
        user: state.nextUser,
      });
      res.writeHead(302, { location: `${back}&code=${code}` }).end();
    } else if (url.pathname === "/realms/galaxy-test/token" && req.method === "POST") {
      expect(req.headers.authorization).toBe(
        `Basic ${Buffer.from(`galaxy-mcp:${clientSecret}`).toString("base64")}`,
      );
      let body = "";
      for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      if (form.get("grant_type") === "authorization_code") {
        const issued = state.codes.get(form.get("code")!);
        state.codes.delete(form.get("code")!);
        if (
          !issued ||
          createHash("sha256").update(form.get("code_verifier")!).digest("base64url") !==
            issued.challenge
        ) {
          res.writeHead(400).end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        res.end(JSON.stringify(issue(issued.user)));
      } else {
        state.refreshes++;
        const token = form.get("refresh_token")!;
        // A replayed refresh token ends the whole session, as the realm is configured to do.
        if (state.ended || !state.refresh.has(token)) {
          state.ended = true;
          res.writeHead(400).end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        const user = state.refresh.get(token)!;
        state.refresh.delete(token);
        await new Promise((resolve) => setTimeout(resolve, 50));
        res.end(JSON.stringify(issue(user)));
      }
    } else res.writeHead(404).end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { state, realm, close: () => close(server) };
}
