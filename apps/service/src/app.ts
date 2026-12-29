import express, { type ErrorRequestHandler, type RequestHandler } from "express";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import {
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthMetadataRouter,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { extractRequestMetadata, metadataLog, requestId } from "./request-log.js";

import type { UniversalAuth } from "./auth.js";
import type { GalaxyConnection } from "./galaxy-connection.js";
import { connectServer, type McpOptions } from "./mcp.js";
import type { Usage } from "./usage.js";
import { publicFile, publicPage, publicPageCsp, publicPagePaths } from "./public-pages.js";

export interface AppOptions {
  auth?: UniversalAuth;
  galaxy?: GalaxyConnection;
  log?: (line: string) => void;
  publicBaseUrl?: string;
  /** Tool-call and user counts; see usage.ts. */
  usage?: Usage;
}

function allowedHostnames(publicBaseUrl?: string): string[] {
  const hostnames = new Set(["localhost", "127.0.0.1", "[::1]"]);
  if (publicBaseUrl === undefined || publicBaseUrl.trim() === "") return [...hostnames];

  const url = new URL(publicBaseUrl);
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(
      "PUBLIC_BASE_URL must be an HTTP(S) origin without credentials, a path, query, or fragment",
    );
  }
  hostnames.add(url.hostname);
  return [...hostnames];
}

export function createApp(options: AppOptions = {}) {
  if (options.auth !== undefined && options.galaxy !== undefined) {
    throw new Error("Universal OAuth mode cannot use a shared Galaxy connection");
  }
  const log = options.log ?? console.log;
  const allowedHosts = allowedHostnames(options.publicBaseUrl);
  const publicOrigin = options.publicBaseUrl?.trim() ? new URL(options.publicBaseUrl) : undefined;
  const mcpOptions: McpOptions = {
    ...(options.galaxy && { galaxy: options.galaxy }),
    ...(publicOrigin?.protocol === "https:" && { origin: publicOrigin.origin }),
    ...(options.auth && {
      authOrigin: new URL(options.auth.oauthMetadata.issuer).origin,
      createManagementLink: options.auth.createManagementLink,
    }),
    ...(options.usage && { usage: options.usage }),
  };
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    // The container's health check does not send the public Host, so this answers before Host validation.
    if (req.method === "GET" && req.path === "/readyz") {
      res.status(200).json({ status: "ready" });
      return;
    }
    next();
  });
  app.use(hostHeaderValidation(allowedHosts));

  const galaxyIconPng = publicFile("galaxy-icon.png");
  app.get(["/favicon.ico", "/favicon.png"], (_req, res) => {
    res
      .set({ "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" })
      .type("png")
      .send(galaxyIconPng);
  });

  for (const name of ["conversation-demo.webp", "conversation-still.webp"]) {
    const image = publicFile(name);
    app.get(`/${name}`, (_req, res) => {
      res
        .set({ "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" })
        .type("webp")
        .send(image);
    });
  }

  app.get(publicPagePaths, (req, res) => {
    const page = publicPage(req.path);
    if (page === undefined) return res.sendStatus(404);
    res
      .set({
        "Content-Security-Policy": publicPageCsp,
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "public, max-age=300",
      })
      .type("html")
      .send(page);
  });

  if (options.auth !== undefined) {
    app.use(
      mcpAuthMetadataRouter({
        oauthMetadata: options.auth.oauthMetadata,
        resourceServerUrl: options.auth.resourceServerUrl,
        scopesSupported: options.auth.scopes,
        resourceName: "Galaxy",
      }),
    );
  }

  app.use((req, res, next) => {
    const id = requestId(req.header("x-request-id"));
    req.headers["x-request-id"] = id;
    res.setHeader("x-request-id", id);
    res.on("finish", () => {
      const body: unknown = req.path === "/mcp" ? req.body : undefined;
      metadataLog(
        {
          event: "request_complete",
          ...extractRequestMetadata(
            body,
            { get: (name) => req.header(name) ?? null },
            req.method,
            id,
          ),
          http_status: res.statusCode,
          ...(typeof res.locals.jsonrpc_error_code === "number" && {
            jsonrpc_error_code: res.locals.jsonrpc_error_code,
          }),
        },
        log,
      );
    });
    next();
  });

  // Each request gets its own server and transport, so nothing of one caller's is held for the next.
  const mcpRoute: RequestHandler = async (req, res) => {
    // No sessions: no stream to resume (GET) and none to end (DELETE).
    if (req.method !== "POST") {
      res
        .set("Allow", "POST")
        .status(405)
        .json({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32000, message: "Method not allowed." },
        });
      return;
    }
    // MCP dropped batches in 2025-06-18, and one could start a hundred calls at once.
    if (Array.isArray(req.body)) {
      res.status(400).json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Send one message per request." },
      });
      return;
    }
    const transport = new StreamableHTTPServerTransport();
    transport.onerror = (error) =>
      metadataLog(
        {
          timestamp: new Date().toISOString(),
          event: "mcp_error",
          request_id: requestId(req.header("x-request-id")),
          error_name: error.name,
        },
        log,
      );
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    // A client that left while its token was checked must not start a run it will send again.
    if (res.destroyed) return;
    const server = await connectServer(transport, mcpOptions, req.auth, gone.signal);
    res.on("close", () => void server.close());
    await transport.handleRequest(req, res, req.body);
  };
  // Read only once the caller is known to be signed in. The larger limit holds a 2 MB
  // image in `upload_file_from_url`, in base64. Such a body stays in memory until its call is answered, so
  // only a few are held at a time, and only from clients that say how long it is.
  const smallBody = express.json({ limit: "256kb" });
  const largeBody = express.json({ limit: "3mb" });
  let largeBodies = 0;
  const readBody: RequestHandler = (req, res, next) => {
    if (!(Number(req.header("content-length")) > 256 * 1024)) return smallBody(req, res, next);
    if (largeBodies >= 4) {
      res
        .set("Retry-After", "5")
        .status(503)
        .json({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32000, message: "Busy with other large files. Try again in a moment." },
        });
      return;
    }
    // A client that left while its token was checked would never give its turn back.
    if (res.destroyed) return;
    largeBodies += 1;
    res.once("close", () => {
      largeBodies -= 1;
    });
    largeBody(req, res, next);
  };
  if (options.auth === undefined) {
    app.all("/mcp", readBody, mcpRoute);
  } else {
    app.all(
      "/mcp",
      requireBearerAuth({
        verifier: options.auth.verifier,
        requiredScopes: options.auth.scopes,
        resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(options.auth.resourceServerUrl),
      }),
      readBody,
      mcpRoute,
    );
  }

  const errors: ErrorRequestHandler = (error, req, res, next) => {
    if (res.headersSent) return next(error);
    // The body parser's errors carry the client error's status (400, 413, 415); anything else is
    // a failure on our side.
    const { status: reported } = (error ?? {}) as { status?: unknown };
    const status =
      typeof reported === "number" && reported >= 400 && reported < 500 ? reported : 500;
    const parseError = error instanceof SyntaxError && "body" in error;
    const code = parseError ? -32700 : status === 500 ? -32603 : -32600;
    res.locals.jsonrpc_error_code = code;
    metadataLog(
      {
        timestamp: new Date().toISOString(),
        event: "request_error",
        request_id: requestId(req.header("x-request-id")),
        error_name: error instanceof Error ? error.name : "Error",
        jsonrpc_error_code: code,
      },
      log,
    );
    res.status(status).json({
      jsonrpc: "2.0",
      id: null,
      error: {
        code,
        message: parseError
          ? "Parse error"
          : status === 413
            ? "Request body too large"
            : status === 500
              ? "Internal error"
              : "Invalid request",
      },
    });
  };
  app.use(errors);

  return {
    app,
    close(): void {
      options.usage?.stop();
    },
  };
}
