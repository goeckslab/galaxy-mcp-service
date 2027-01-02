import type { ClientMetadata } from "oidc-provider";

import { BrokerError } from "./faults.js";

export function isClaudeMetadataUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.origin === "https://claude.ai" &&
      url.pathname.startsWith("/oauth/") &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

/**
 * Claude's client metadata documents are fetched and trusted only from claude.ai, and only for the
 * code flow back to Claude's own callback.
 */
export function isAllowedMetadataClient(client: {
  clientId: string;
  clientAuthMethod?: string | undefined;
  grantTypes?: readonly string[] | undefined;
  responseTypes?: readonly string[] | undefined;
  redirectUris?: readonly string[] | undefined;
}): boolean {
  return (
    isClaudeMetadataUrl(client.clientId) &&
    client.clientAuthMethod === "none" &&
    Boolean(client.grantTypes?.includes("authorization_code")) &&
    Boolean(
      client.grantTypes?.every((value) => ["authorization_code", "refresh_token"].includes(value)),
    ) &&
    Boolean(
      client.responseTypes?.length && client.responseTypes.every((value) => value === "code"),
    ) &&
    Boolean(
      client.redirectUris?.length &&
      client.redirectUris.every((value) => value === "https://claude.ai/api/mcp/auth_callback"),
    )
  );
}

/**
 * The Gemini web app's callback: each custom app a user adds gets its own ID at the end, so this is
 * registered with a * and matched by isGeminiCallback. Google's relay hands the code to whatever
 * project the path names. Nobody can create a project with this prefix, as Google Cloud project IDs
 * cannot contain "_"; between Gemini users we rely, as with other hosted clients, on the client
 * returning the code only to the account that started connecting.
 */
export const geminiCallback =
  "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-*";

export function isGeminiCallback(value: string): boolean {
  return (
    value.startsWith(geminiCallback.slice(0, -1)) &&
    /^[\w.-]{1,128}$/.test(value.slice(geminiCallback.length - 1))
  );
}

// AI clients registered here, each with the callbacks it documents; there is no open dynamic
// registration. The URL-shaped IDs are the clients' published metadata documents, registered here
// with only their code flow: Claude Code omits OIDC's application_type, and VS Code and GitHub
// Copilot CLI also declare device_code. Only Claude's documents are fetched (see
// isAllowedMetadataClient). PKCE and the user's consent are required for every client.
const publicClients: ClientMetadata[] = [
  {
    client_id: "https://chatgpt.com/oauth/codex/client.json",
    client_name: "Codex",
    application_type: "native",
    redirect_uris: ["http://127.0.0.1/callback", "http://localhost/callback"],
    token_endpoint_auth_method: "none",
  },
  {
    client_id: "https://claude.ai/oauth/claude-code-client-metadata",
    client_name: "Claude Code",
    application_type: "native",
    redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    token_endpoint_auth_method: "none",
  },
  {
    client_id: "https://vscode.dev/oauth/client-metadata.json",
    client_name: "Visual Studio Code",
    application_type: "native",
    redirect_uris: ["http://127.0.0.1/", "https://vscode.dev/redirect"],
    token_endpoint_auth_method: "none",
  },
  // Cursor's published identity, which Grok Bot also uses.
  {
    client_id: "https://cursor.com/oauth/mcp-client.json",
    client_name: "Cursor",
    application_type: "native",
    redirect_uris: [
      "https://www.cursor.com/agents/mcp/oauth/callback",
      "https://www.cursor.com/bot/mcp/oauth/callback",
      "https://grok.com/connectors-oauth-exchange-code/",
      "http://localhost:8787/callback",
      "http://127.0.0.1:8787/callback",
    ],
    token_endpoint_auth_method: "none",
  },
  {
    client_id: "https://github.com/copilot/cli/client-metadata.json",
    client_name: "GitHub Copilot CLI",
    application_type: "native",
    redirect_uris: ["http://127.0.0.1/", "http://127.0.0.1/callback"],
    token_endpoint_auth_method: "none",
  },
  {
    client_id: "galaxy-cursor",
    client_name: "Cursor",
    application_type: "native",
    redirect_uris: [
      "http://localhost:8787/callback",
      "https://www.cursor.com/agents/mcp/oauth/callback",
    ],
    token_endpoint_auth_method: "none",
  },
  {
    client_id: "galaxy-gemini-cli",
    client_name: "Gemini CLI",
    application_type: "native",
    redirect_uris: ["http://localhost/oauth/callback"],
    token_endpoint_auth_method: "none",
  },
  // The Gemini web app reads no metadata document; its users enter this ID with no secret.
  {
    client_id: "galaxy-gemini",
    client_name: "Gemini",
    application_type: "web",
    redirect_uris: [geminiCallback],
    token_endpoint_auth_method: "none",
  },
  {
    client_id: "galaxy-grok-build",
    client_name: "Grok Build",
    application_type: "native",
    redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    token_endpoint_auth_method: "none",
  },
  {
    client_id: "https://grok.com/oauth/mcp-client.json",
    client_name: "Grok",
    application_type: "web",
    redirect_uris: [
      "https://grok.com/connectors-oauth-exchange-code/",
      "https://console.x.ai/connectors-oauth-exchange-code/",
    ],
    token_endpoint_auth_method: "none",
  },
  {
    client_id: "https://antigravity.google/oauth/client-metadata.json",
    client_name: "Google Antigravity",
    application_type: "web",
    redirect_uris: ["https://antigravity.google/oauth-callback"],
    token_endpoint_auth_method: "none",
  },
  // The Galaxy plugin's fixed IDs: its Claude Code package listens on port 3118, and ChatGPT
  // users enter galaxy-chatgpt with no secret (see github.com/galaxyproject/galaxy-hosted-plugin).
  {
    client_id: "galaxy-claude-code",
    client_name: "Claude Code",
    application_type: "native",
    redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    token_endpoint_auth_method: "none",
  },
  {
    client_id: "galaxy-chatgpt",
    client_name: "ChatGPT",
    application_type: "web",
    redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
    token_endpoint_auth_method: "none",
  },
  // The scheduled user check (deploy/server/user-check.py), connected by an operator.
  {
    client_id: "galaxy-user-check",
    client_name: "Scheduled user check",
    application_type: "native",
    redirect_uris: ["http://127.0.0.1/callback"],
    token_endpoint_auth_method: "none",
  },
];

/** The operator's application clients plus the built-in ones; an explicit registration wins. */
export function applicationClients(configured: ClientMetadata[], resourceClientId: string) {
  const clients = [
    ...configured,
    ...publicClients.filter(
      (client) => !configured.some((value) => value.client_id === client.client_id),
    ),
  ];
  if (!configured.length || clients.some((client) => client.client_id === resourceClientId)) {
    throw new BrokerError("Configure distinct application and resource-server clients.");
  }
  for (const client of clients) {
    if (
      !client.redirect_uris?.length ||
      client.response_types?.some((value) => value !== "code") ||
      client.grant_types?.some((value) => !["authorization_code", "refresh_token"].includes(value))
    ) {
      throw new BrokerError("Broker application clients must use authorization code flow.");
    }
  }
  return clients;
}

/**
 * The name shown to the user: ours for a registered client. A fetched document's name is
 * self-asserted, so such a client shows its trusted origin instead.
 */
export function clientLabel(names: ReadonlyMap<string, string>, clientId: string) {
  return names.get(clientId) || (isClaudeMetadataUrl(clientId) ? "claude.ai" : clientId);
}
