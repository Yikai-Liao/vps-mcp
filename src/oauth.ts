import { Database } from "bun:sqlite";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { type AppConfig } from "./config.ts";

/**
 * Self-contained OAuth 2.1 + PKCE (S256) + Rotating Refresh Token provider
 * tailored for Google Connected Apps / Gemini custom MCP servers.
 *
 * Security invariants:
 * - Redirect URIs must both match allowed origins AND belong to the client's registered URIs.
 * - Confidential clients MUST authenticate with client_secret on /oauth/token and /oauth/revoke.
 * - Authorization codes are consumed atomically (single-use) with RFC 7636 PKCE S256 verification.
 * - Refresh tokens rotate on every refresh; replay of a revoked refresh token revokes all tokens
 *   for that client.
 * - Consent endpoint enforces clickjacking headers, CSRF cookie binding, and brute-force rate limiting.
 */

const CODE_TTL_SEC = 120;
const MAX_DCR_CLIENTS = 50;
const MAX_CONSENT_FAILURES = 5;
const CONSENT_LOCKOUT_MS = 15 * 60 * 1000;

const GOOGLE_REDIRECT_PATTERNS = [
  /^https:\/\/oauth-redirect(?:-[a-z0-9-]+)?\.googleusercontent\.com\/[ra]\/[A-Za-z0-9._~-]+$/,
  /^https:\/\/vertexaisearch\.cloud\.google\.com\/oauth-redirect$/,
];

const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function sha256Base64Url(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("base64url");
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function parseCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return null;
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

export class OAuthProvider {
  private readonly db: Database;
  private readonly config: AppConfig;
  private consentFailures = 0;
  private consentLockedUntil = 0;

  constructor(config: AppConfig) {
    this.config = config;
    this.db = new Database(join(config.dataDir, "oauth.sqlite"));
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA busy_timeout = 5000");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_secret_hash TEXT,
        client_name TEXT,
        redirect_uris TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS oauth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        scope TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used INTEGER NOT NULL DEFAULT 0
      )
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS oauth_tokens (
        token_hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        client_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        revoked_at INTEGER
      )
    `);
    // Backward-compatible migration for existing oauth.sqlite databases.
    const cols = this.db.query<{ name: string }, []>("PRAGMA table_info(oauth_tokens)").all();
    if (!cols.some((c) => c.name === "revoked_at")) {
      this.db.run("ALTER TABLE oauth_tokens ADD COLUMN revoked_at INTEGER");
    }

    if (config.staticClientId) {
      const secretHash = config.staticClientSecret ? sha256Hex(config.staticClientSecret) : null;
      const urisJson = JSON.stringify(config.staticClientRedirectUris);
      this.db
        .query(
          `INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, created_at)
           VALUES (?, ?, 'static-client', ?, ?)
           ON CONFLICT(client_id) DO UPDATE SET client_secret_hash = excluded.client_secret_hash, redirect_uris = excluded.redirect_uris`,
        )
        .run(config.staticClientId, secretHash, urisJson, Date.now());
    }
  }

  close(): void {
    this.db.close();
  }

  private pruneExpired(): void {
    const now = Math.floor(Date.now() / 1000);
    this.db.query("DELETE FROM oauth_codes WHERE expires_at < ?").run(now - 300);
    this.db.query("DELETE FROM oauth_tokens WHERE expires_at < ?").run(now - 3600);
  }

  isAllowedRedirectUri(uri: string): boolean {
    if (GOOGLE_REDIRECT_PATTERNS.some((re) => re.test(uri))) return true;
    try {
      const parsed = new URL(uri);
      return this.config.extraRedirectOrigins.includes(parsed.origin);
    } catch {
      return false;
    }
  }

  private isRegisteredRedirectUri(clientRedirectUrisJson: string, uri: string): boolean {
    let list: string[];
    try {
      list = JSON.parse(clientRedirectUrisJson) as string[];
    } catch {
      return false;
    }
    if (Array.isArray(list) && list.length > 0) {
      return list.includes(uri);
    }
    // Static clients with empty configured redirect list fall back to strict Google patterns only.
    return GOOGLE_REDIRECT_PATTERNS.some((re) => re.test(uri));
  }

  verifyBearer(req: Request): boolean {
    if (this.config.authMode === "none") return true;
    const auth = req.headers.get("authorization") ?? "";
    if (!auth.startsWith("Bearer ")) return false;
    const raw = auth.slice(7).trim();
    if (!raw) return false;
    const hash = sha256Hex(raw);
    const row = this.db
      .query<{ expires_at: number; revoked: number }, [string]>(
        "SELECT expires_at, revoked FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'",
      )
      .get(hash);
    if (!row || row.revoked !== 0) return false;
    return row.expires_at > Math.floor(Date.now() / 1000);
  }

  unauthorizedResponse(): Response {
    const resourceMeta = `${this.config.publicUrl}/.well-known/oauth-protected-resource`;
    return jsonResponse(
      { error: "unauthorized", error_description: "Valid Bearer token required" },
      401,
      { "www-authenticate": `Bearer resource_metadata="${resourceMeta}"` },
    );
  }

  async handleRequest(req: Request, url: URL): Promise<Response | null> {
    const path = url.pathname;
    if (path === "/.well-known/oauth-protected-resource" && req.method === "GET") {
      return jsonResponse({
        resource: this.config.publicUrl,
        authorization_servers: [this.config.publicUrl],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp"],
      });
    }

    if (
      (path === "/.well-known/oauth-authorization-server" ||
        path === "/.well-known/openid-configuration") &&
      req.method === "GET"
    ) {
      const base = this.config.publicUrl;
      return jsonResponse({
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        ...(this.config.disableDcr ? {} : { registration_endpoint: `${base}/oauth/register` }),
        revocation_endpoint: `${base}/oauth/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        scopes_supported: ["mcp"],
      });
    }

    if (path === "/oauth/register" && req.method === "POST") {
      return this.handleRegister(req);
    }

    if (path === "/oauth/authorize" && (req.method === "GET" || req.method === "POST")) {
      return this.handleAuthorize(req, url);
    }

    if (path === "/oauth/token" && req.method === "POST") {
      return this.handleToken(req);
    }

    if (path === "/oauth/revoke" && req.method === "POST") {
      return this.handleRevoke(req);
    }

    return null;
  }

  private async handleRegister(req: Request): Promise<Response> {
    if (this.config.disableDcr) {
      return jsonResponse({ error: "access_denied", error_description: "Dynamic client registration is disabled" }, 403);
    }
    const existingCount =
      this.db.query<{ c: number }, []>("SELECT COUNT(*) as c FROM oauth_clients").get()?.c ?? 0;
    if (existingCount >= MAX_DCR_CLIENTS) {
      return jsonResponse({ error: "too_many_clients", error_description: "Client registration cap reached" }, 429);
    }

    let body: { client_name?: string; redirect_uris?: string[]; token_endpoint_auth_method?: string };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return jsonResponse({ error: "invalid_client_metadata" }, 400);
    }
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    if (uris.length === 0 || uris.length > 8 || !uris.every((u) => typeof u === "string" && this.isAllowedRedirectUri(u))) {
      return jsonResponse(
        {
          error: "invalid_redirect_uri",
          error_description: "All redirect_uris must match allowed Google OAuth redirect origins",
        },
        400,
      );
    }
    const requestedAuth = body.token_endpoint_auth_method;
    const isPublic = requestedAuth === "none";
    const authMethod = isPublic
      ? "none"
      : requestedAuth === "client_secret_basic"
        ? "client_secret_basic"
        : "client_secret_post";
    const clientId = `mcp_${randomToken(18)}`;
    const clientSecret = isPublic ? null : randomToken(32);
    const clientName = String(body.client_name ?? "gemini-client").slice(0, 80);

    this.db
      .query(
        `INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(clientId, clientSecret ? sha256Hex(clientSecret) : null, clientName, JSON.stringify(uris), Date.now());

    console.info(`[oauth] register client=${clientId} name=${clientName} auth=${authMethod}`);
    return jsonResponse(
      {
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret } : {}),
        client_name: clientName,
        redirect_uris: uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: authMethod,
      },
      201,
    );
  }

  private async handleAuthorize(req: Request, url: URL): Promise<Response> {
    let clientId = url.searchParams.get("client_id") ?? "";
    let redirectUri = url.searchParams.get("redirect_uri") ?? "";
    let state = url.searchParams.get("state") ?? "";
    let codeChallenge = url.searchParams.get("code_challenge") ?? "";
    let codeChallengeMethod = url.searchParams.get("code_challenge_method") ?? "";
    let scope = url.searchParams.get("scope") ?? "mcp";
    let responseType = url.searchParams.get("response_type") ?? "";
    let passphrase = "";
    let formCsrf = "";

    if (req.method === "POST") {
      let form: FormData;
      try {
        form = await req.formData();
      } catch {
        return jsonResponse({ error: "invalid_request", error_description: "Malformed form body" }, 400);
      }
      clientId = String(form.get("client_id") ?? "");
      redirectUri = String(form.get("redirect_uri") ?? "");
      state = String(form.get("state") ?? "");
      codeChallenge = String(form.get("code_challenge") ?? "");
      codeChallengeMethod = String(form.get("code_challenge_method") ?? "");
      scope = String(form.get("scope") ?? "mcp");
      responseType = String(form.get("response_type") ?? "code");
      passphrase = String(form.get("passphrase") ?? "").trim();
      formCsrf = String(form.get("csrf_token") ?? "");
    }

    if (responseType !== "code") {
      return jsonResponse({ error: "unsupported_response_type" }, 400);
    }
    if (!codeChallenge || codeChallengeMethod !== "S256" || !PKCE_CHALLENGE_RE.test(codeChallenge)) {
      return jsonResponse({ error: "invalid_request", error_description: "Valid PKCE S256 code_challenge is required" }, 400);
    }
    const client = this.db
      .query<{ client_id: string; redirect_uris: string }, [string]>(
        "SELECT client_id, redirect_uris FROM oauth_clients WHERE client_id = ?",
      )
      .get(clientId);
    if (!client) {
      return jsonResponse({ error: "invalid_client" }, 400);
    }
    if (
      !redirectUri ||
      !this.isAllowedRedirectUri(redirectUri) ||
      !this.isRegisteredRedirectUri(client.redirect_uris, redirectUri)
    ) {
      return jsonResponse({ error: "invalid_redirect_uri" }, 400);
    }

    if (req.method === "GET") {
      const csrfToken = randomToken(24);
      return this.renderConsentForm(
        { clientId, redirectUri, state, codeChallenge, codeChallengeMethod, scope, csrfToken, error: "" },
        200,
      );
    }

    if (Date.now() < this.consentLockedUntil) {
      return jsonResponse(
        { error: "temporarily_unavailable", error_description: "Too many failed authorization attempts; retry later" },
        429,
      );
    }

    const cookieCsrf = parseCookie(req, "vps_mcp_csrf");
    if (!cookieCsrf || !formCsrf || !safeEqual(cookieCsrf, formCsrf)) {
      const nextCsrf = randomToken(24);
      return this.renderConsentForm(
        { clientId, redirectUri, state, codeChallenge, codeChallengeMethod, scope, csrfToken: nextCsrf, error: "Invalid session token. Reload and try again." },
        403,
      );
    }

    if (!safeEqual(passphrase, this.config.adminSecret)) {
      this.consentFailures++;
      if (this.consentFailures >= MAX_CONSENT_FAILURES) {
        this.consentLockedUntil = Date.now() + CONSENT_LOCKOUT_MS;
        this.consentFailures = 0;
      }
      const nextCsrf = randomToken(24);
      return this.renderConsentForm(
        { clientId, redirectUri, state, codeChallenge, codeChallengeMethod, scope, csrfToken: nextCsrf, error: "Invalid admin secret." },
        403,
      );
    }

    this.consentFailures = 0;
    this.pruneExpired();

    const code = randomToken(32);
    const expiresAt = Math.floor(Date.now() / 1000) + CODE_TTL_SEC;
    this.db
      .query(
        `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, scope, expires_at, used)
         VALUES (?, ?, ?, ?, ?, ?, 0)`,
      )
      .run(sha256Hex(code), clientId, redirectUri, codeChallenge, scope, expiresAt);

    const dest = new URL(redirectUri);
    dest.searchParams.set("code", code);
    if (state) dest.searchParams.set("state", state);
    console.info(`[oauth] authorize approved client=${clientId} redirect=${dest.origin}`);
    return new Response(null, {
      status: 302,
      headers: {
        location: dest.toString(),
        "cache-control": "no-store",
      },
    });
  }

  private renderConsentForm(
    p: {
      clientId: string;
      redirectUri: string;
      state: string;
      codeChallenge: string;
      codeChallengeMethod: string;
      scope: string;
      csrfToken: string;
      error: string;
    },
    status = 200,
  ): Response {
    const isHttps = this.config.publicUrl.startsWith("https://");
    const cookie = `vps_mcp_csrf=${p.csrfToken}; HttpOnly; SameSite=Strict; Path=/oauth/authorize; Max-Age=600${isHttps ? "; Secure" : ""}`;
    const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Authorize vps-mcp</title>
<style>body{font-family:system-ui,sans-serif;max-width:420px;margin:48px auto;padding:0 16px;color:#111}
input,button{width:100%;padding:10px;margin-top:8px;box-sizing:border-box;font-size:15px}
button{background:#111;color:#fff;border:0;border-radius:6px;cursor:pointer}.err{color:#b91c1c}</style>
</head><body>
<h2>Authorize vps-mcp</h2>
<p>Client: <code>${escapeHtml(p.clientId)}</code><br>Scope: <code>${escapeHtml(p.scope)}</code></p>
${p.error ? `<p class="err">${escapeHtml(p.error)}</p>` : ""}
<form method="POST" action="/oauth/authorize">
<input type="hidden" name="client_id" value="${escapeHtml(p.clientId)}">
<input type="hidden" name="redirect_uri" value="${escapeHtml(p.redirectUri)}">
<input type="hidden" name="state" value="${escapeHtml(p.state)}">
<input type="hidden" name="code_challenge" value="${escapeHtml(p.codeChallenge)}">
<input type="hidden" name="code_challenge_method" value="${escapeHtml(p.codeChallengeMethod)}">
<input type="hidden" name="scope" value="${escapeHtml(p.scope)}">
<input type="hidden" name="response_type" value="code">
<input type="hidden" name="csrf_token" value="${escapeHtml(p.csrfToken)}">
<label>Admin Secret<input type="password" name="passphrase" required autofocus></label>
<button type="submit">Approve Access</button>
</form></body></html>`;
    // Omit form-action: Chromium enforces form-action across the entire post-submit 302 redirect
    // chain, blocking Google's secondary redirect from oauth-redirect.googleusercontent.com back to Gemini.
    return new Response(html, {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'self'; frame-ancestors 'none'",
        "set-cookie": cookie,
      },
    });
  }

  private async parseFormOrJson(req: Request): Promise<Record<string, string> | null> {
    try {
      const ct = req.headers.get("content-type") ?? "";
      if (ct.includes("application/json")) {
        const obj = (await req.json()) as unknown;
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(obj as Record<string, unknown>)) out[k] = String(v ?? "");
        return out;
      }
      const text = await req.text();
      const params = new URLSearchParams(text);
      const out: Record<string, string> = {};
      for (const [k, v] of params.entries()) out[k] = v;
      return out;
    } catch {
      return null;
    }
  }

  private extractClientAuth(req: Request, body: Record<string, string>): { clientId: string; clientSecret: string } | null {
    const auth = req.headers.get("authorization") ?? "";
    if (auth.startsWith("Basic ")) {
      try {
        const decoded = Buffer.from(auth.slice(6), "base64").toString("utf8");
        const idx = decoded.indexOf(":");
        if (idx === -1) return null;
        return {
          clientId: decodeURIComponent(decoded.slice(0, idx)),
          clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
        };
      } catch {
        return null;
      }
    }
    return {
      clientId: body.client_id ?? "",
      clientSecret: body.client_secret ?? "",
    };
  }

  private verifyClient(clientId: string, clientSecret: string): boolean {
    const row = this.db
      .query<{ client_secret_hash: string | null }, [string]>(
        "SELECT client_secret_hash FROM oauth_clients WHERE client_id = ?",
      )
      .get(clientId);
    if (!row) return false;
    if (row.client_secret_hash) {
      return Boolean(clientSecret) && safeEqual(sha256Hex(clientSecret), row.client_secret_hash);
    }
    return !clientSecret;
  }

  private issueTokens(clientId: string, scope: string): { accessToken: string; refreshToken: string } {
    const now = Math.floor(Date.now() / 1000);
    const accessToken = randomToken(32);
    const refreshToken = randomToken(40);
    this.db
      .query(
        `INSERT INTO oauth_tokens (token_hash, kind, client_id, scope, expires_at, revoked, revoked_at)
         VALUES (?, 'access', ?, ?, ?, 0, NULL)`,
      )
      .run(sha256Hex(accessToken), clientId, scope, now + this.config.accessTokenTtlSec);
    this.db
      .query(
        `INSERT INTO oauth_tokens (token_hash, kind, client_id, scope, expires_at, revoked, revoked_at)
         VALUES (?, 'refresh', ?, ?, ?, 0, NULL)`,
      )
      .run(sha256Hex(refreshToken), clientId, scope, now + this.config.refreshTokenTtlSec);
    return { accessToken, refreshToken };
  }

  private async handleToken(req: Request): Promise<Response> {
    const body = await this.parseFormOrJson(req);
    if (!body) return jsonResponse({ error: "invalid_request" }, 400);

    const auth = this.extractClientAuth(req, body);
    if (!auth || !auth.clientId || !this.verifyClient(auth.clientId, auth.clientSecret)) {
      console.warn(`[oauth] token rejected: invalid_client client=${auth?.clientId ?? "none"}`);
      return jsonResponse({ error: "invalid_client" }, 401);
    }
    const { clientId } = auth;
    const grantType = body.grant_type ?? "";
    const now = Math.floor(Date.now() / 1000);

    if (grantType === "authorization_code") {
      const code = body.code ?? "";
      const redirectUri = body.redirect_uri ?? "";
      const verifier = body.code_verifier ?? "";
      if (!code || !redirectUri || !verifier || !PKCE_VERIFIER_RE.test(verifier)) {
        return jsonResponse(
          { error: "invalid_request", error_description: "code, redirect_uri, and valid PKCE code_verifier required" },
          400,
        );
      }

      const codeHash = sha256Hex(code);
      const row = this.db
        .query<
          { client_id: string; redirect_uri: string; code_challenge: string; scope: string; expires_at: number; used: number },
          [string]
        >("SELECT * FROM oauth_codes WHERE code_hash = ?")
        .get(codeHash);

      if (!row || row.client_id !== clientId || row.redirect_uri !== redirectUri || row.expires_at <= now) {
        return jsonResponse({ error: "invalid_grant" }, 400);
      }
      if (!safeEqual(sha256Base64Url(verifier), row.code_challenge)) {
        return jsonResponse({ error: "invalid_grant", error_description: "PKCE verification failed" }, 400);
      }

      // Single atomic consumption prevents concurrent replay of the same authorization code.
      const consume = this.db
        .query("UPDATE oauth_codes SET used = 1 WHERE code_hash = ? AND used = 0 AND expires_at > ?")
        .run(codeHash, now);
      if (consume.changes !== 1) {
        // Code replay detected: revoke existing tokens for this client.
        this.db.query("UPDATE oauth_tokens SET revoked = 1 WHERE client_id = ?").run(clientId);
        console.warn(`[oauth] token rejected: code_replay client=${clientId}`);
        return jsonResponse({ error: "invalid_grant" }, 400);
      }

      const { accessToken, refreshToken } = this.issueTokens(clientId, row.scope);
      console.info(`[oauth] token issued grant=authorization_code client=${clientId} ttl=${this.config.accessTokenTtlSec}s`);
      return jsonResponse({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: this.config.accessTokenTtlSec,
        refresh_token: refreshToken,
        scope: row.scope,
      });
    }

    if (grantType === "refresh_token") {
      const refresh = body.refresh_token ?? "";
      if (!refresh) return jsonResponse({ error: "invalid_request" }, 400);
      const hash = sha256Hex(refresh);
      const row = this.db
        .query<{ client_id: string; scope: string; expires_at: number; revoked: number; revoked_at: number | null }, [string]>(
          "SELECT client_id, scope, expires_at, revoked, revoked_at FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'",
        )
        .get(hash);
      if (!row || row.client_id !== clientId || row.expires_at <= now) {
        return jsonResponse({ error: "invalid_grant" }, 400);
      }
      if (row.revoked !== 0) {
        const withinGrace =
          this.config.refreshGraceSec > 0 &&
          row.revoked_at !== null &&
          now - row.revoked_at <= this.config.refreshGraceSec;
        if (withinGrace) {
          console.warn(`[oauth] concurrent refresh ignored within grace window client=${clientId}`);
          return jsonResponse({ error: "invalid_grant" }, 400);
        }
        // Delayed replay of rotated/revoked refresh token: revoke entire client token family.
        console.warn(`[oauth] refresh replay detected; revoking token family client=${clientId}`);
        this.db.query("UPDATE oauth_tokens SET revoked = 1, revoked_at = ? WHERE client_id = ? AND revoked = 0").run(now, clientId);
        return jsonResponse({ error: "invalid_grant" }, 400);
      }

      const rotate = this.db
        .query("UPDATE oauth_tokens SET revoked = 1, revoked_at = ? WHERE token_hash = ? AND revoked = 0")
        .run(now, hash);
      if (rotate.changes !== 1) {
        console.warn(`[oauth] concurrent refresh race on rotate client=${clientId}`);
        return jsonResponse({ error: "invalid_grant" }, 400);
      }

      const { accessToken, refreshToken } = this.issueTokens(clientId, row.scope);
      console.info(`[oauth] token issued grant=refresh_token client=${clientId} ttl=${this.config.accessTokenTtlSec}s`);
      return jsonResponse({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: this.config.accessTokenTtlSec,
        refresh_token: refreshToken,
        scope: row.scope,
      });
    }

    return jsonResponse({ error: "unsupported_grant_type" }, 400);
  }

  private async handleRevoke(req: Request): Promise<Response> {
    const body = await this.parseFormOrJson(req);
    if (!body) return jsonResponse({ error: "invalid_request" }, 400);
    const auth = this.extractClientAuth(req, body);
    if (!auth || !auth.clientId || !this.verifyClient(auth.clientId, auth.clientSecret)) {
      return jsonResponse({ error: "invalid_client" }, 401);
    }
    const token = body.token ?? "";
    if (token) {
      this.db
        .query("UPDATE oauth_tokens SET revoked = 1 WHERE token_hash = ? AND client_id = ?")
        .run(sha256Hex(token), auth.clientId);
    }
    return new Response(null, { status: 200 });
  }
}
