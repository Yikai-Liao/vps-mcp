import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  bearerToken, escapeHtml as escHtml, jsonRes, safeEqual, sha256Hex, type AppConfig,
} from "./config.ts";

const b64 = (value: string): string => createHash("sha256").update(value).digest("base64url");
const token = (): string => randomBytes(32).toString("base64url");
const nowSeconds = (): number => Math.floor(Date.now() / 1000);
const json = (value: unknown, status = 200): Response =>
  jsonRes(value, status, { "cache-control": "no-store" });

export class OAuthProvider {
  private readonly db: Database;

  constructor(private readonly config: AppConfig) {
    mkdirSync(config.dataDir, { recursive: true });
    this.db = new Database(join(config.dataDir, "oauth.sqlite"));
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("CREATE TABLE IF NOT EXISTS oauth_clients (client_id TEXT PRIMARY KEY, " +
      "client_secret_hash TEXT, client_name TEXT, redirect_uris TEXT NOT NULL, " +
      "created_at INTEGER NOT NULL)");
    this.db.run("CREATE TABLE IF NOT EXISTS oauth_codes (code_hash TEXT PRIMARY KEY, " +
      "client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, " +
      "scope TEXT NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0)");
    this.db.run("CREATE TABLE IF NOT EXISTS oauth_tokens (token_hash TEXT PRIMARY KEY, " +
      "kind TEXT NOT NULL, client_id TEXT NOT NULL, scope TEXT NOT NULL, " +
      "expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, revoked_at INTEGER)");
  }

  close(): void { this.db.close(); }

  verifyBearer(req: Request): boolean {
    if (this.config.authMode === "none") return true;
    const value = bearerToken(req);
    if (!value) return false;
    const row = this.db.query("SELECT expires_at FROM oauth_tokens WHERE token_hash = ? " +
      "AND kind = 'access' AND revoked = 0").get(sha256Hex(value)) as
      { expires_at: number } | null;
    return Boolean(row && row.expires_at > nowSeconds());
  }

  unauthorizedResponse(): Response {
    const meta = this.config.publicUrl + "/.well-known/oauth-protected-resource";
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401,
      headers: { "content-type": "application/json",
        "www-authenticate": `Bearer resource_metadata="${meta}"` } });
  }

  async handleRequest(req: Request, url: URL): Promise<Response | null> {
    const path = url.pathname;
    if (req.method === "GET" && path === "/.well-known/oauth-protected-resource") {
      return json({ resource: this.config.publicUrl,
        authorization_servers: [this.config.publicUrl] });
    }
    if (req.method === "GET" && path === "/.well-known/oauth-authorization-server") {
      const base = this.config.publicUrl;
      return json({ issuer: base, authorization_endpoint: base + "/oauth/authorize",
        token_endpoint: base + "/oauth/token", registration_endpoint: base + "/oauth/register",
        code_challenge_methods_supported: ["S256"] });
    }
    if (path === "/oauth/register" && req.method === "POST") {
      const body = await req.json() as { redirect_uris?: string[]; client_name?: string };
      const uris = body.redirect_uris ?? [];
      if (!uris.length || uris.some((uri) => !this.allowed(uri))) {
        return json({ error: "invalid_redirect_uri" }, 400);
      }
      const id = token();
      this.db.query("INSERT INTO oauth_clients " +
        "(client_id, client_secret_hash, client_name, redirect_uris, created_at) " +
        "VALUES (?, NULL, ?, ?, ?)").run(id, body.client_name ?? null, JSON.stringify(uris),
        nowSeconds());
      return json({ client_id: id, redirect_uris: uris }, 201);
    }
    if (path === "/oauth/authorize") return this.authorize(req, url);
    if (path === "/oauth/token" && req.method === "POST") return this.exchange(req);
    if (path === "/oauth/revoke" && req.method === "POST") {
      const form = await req.formData();
      this.db.query("UPDATE oauth_tokens SET revoked = 1, revoked_at = ? " +
        "WHERE token_hash = ?").run(nowSeconds(), sha256Hex(String(form.get("token") ?? "")));
      return new Response(null, { status: 200 });
    }
    return null;
  }

  private allowed(uri: string): boolean {
    const googleRedirect = new RegExp("^https://oauth-redirect(?:-[a-z0-9-]+)?" +
      "\\.googleusercontent\\.com/[ra]/\\w[\\w.~-]*$");
    if (googleRedirect.test(uri)) {
      return true;
    }
    try { return this.config.extraRedirectOrigins.includes(new URL(uri).origin); }
    catch { return false; }
  }

  private async authorize(req: Request, url: URL): Promise<Response> {
    const form = req.method === "POST" ? await req.formData() : null;
    const get = (key: string): string => String(form?.get(key) ?? url.searchParams.get(key) ?? "");
    if (req.method === "GET") {
      const html = `<form method="post">` +
        `<input name="client_id" value="${escHtml(get("client_id"))}">` +
        `<input name="redirect_uri" value="${escHtml(get("redirect_uri"))}">` +
        `<input name="code_challenge" value="${escHtml(get("code_challenge"))}">` +
        `<input type="hidden" name="code_challenge_method" ` +
        `value="${escHtml(get("code_challenge_method") || "S256")}">` +
        `<input name="state" value="${escHtml(get("state"))}"><input name="passphrase">` +
        "<button>Authorize</button></form>";
      return new Response(html, { headers: { "content-type": "text/html" } });
    }
    if (!safeEqual(get("passphrase"), this.config.adminSecret)) {
      return json({ error: "access_denied" }, 403);
    }
    const client = get("client_id");
    const uri = get("redirect_uri");
    const row = this.db.query("SELECT redirect_uris FROM oauth_clients WHERE client_id = ?")
      .get(client) as { redirect_uris: string } | null;
    if (!row || !(JSON.parse(row.redirect_uris) as string[]).includes(uri) ||
      get("code_challenge_method") !== "S256") return json({ error: "invalid_request" }, 400);
    const code = token();
    this.db.query("INSERT INTO oauth_codes " +
      "(code_hash, client_id, redirect_uri, code_challenge, scope, expires_at) " +
      "VALUES (?, ?, ?, ?, ?, ?)").run(sha256Hex(code), client, uri,
      get("code_challenge"), get("scope"), nowSeconds() + 300);
    const dest = new URL(uri);
    dest.searchParams.set("code", code);
    if (get("state")) dest.searchParams.set("state", get("state"));
    return Response.redirect(dest);
  }

  private async exchange(req: Request): Promise<Response> {
    const form = await req.formData();
    const grant = String(form.get("grant_type") ?? "");
    const client = String(form.get("client_id") ?? "");
    const value = String(form.get(grant === "refresh_token" ? "refresh_token" : "code") ?? "");
    const hash = sha256Hex(value);
    let scope = "";
    if (grant === "authorization_code") {
      const code = this.db.query("SELECT * FROM oauth_codes WHERE code_hash = ? " +
        "AND client_id = ? AND used = 0").get(hash, client) as {
          code_challenge: string; expires_at: number; scope: string } | null;
      if (!code || code.expires_at < nowSeconds() ||
        b64(String(form.get("code_verifier") ?? "")) !== code.code_challenge) {
        return json({ error: "invalid_grant" }, 400);
      }
      this.db.query("UPDATE oauth_codes SET used = 1 WHERE code_hash = ?").run(hash);
      scope = code.scope;
    } else if (grant === "refresh_token") {
      const refresh = this.db.query("SELECT * FROM oauth_tokens WHERE token_hash = ? " +
        "AND client_id = ? AND kind = 'refresh'").get(hash, client) as
        { expires_at: number; scope: string; revoked: number; revoked_at: number | null } | null;
      const now = nowSeconds(), grace = this.config.refreshGraceSec ?? 300;
      if (!refresh || refresh.expires_at < now ||
        (refresh.revoked && (refresh.revoked_at == null || refresh.revoked_at + grace < now))) {
        return json({ error: "invalid_grant" }, 400);
      }
      if (!refresh.revoked) {
        this.db.query("UPDATE oauth_tokens SET revoked = 1, revoked_at = ? WHERE token_hash = ?")
          .run(now, hash);
      }
      scope = refresh.scope;
    } else return json({ error: "unsupported_grant_type" }, 400);

    const access = token();
    const refresh = token();
    const insert = this.db.query("INSERT INTO oauth_tokens " +
      "(token_hash, kind, client_id, scope, expires_at) VALUES (?, ?, ?, ?, ?)");
    const now = nowSeconds();
    const accessTtl = this.config.accessTokenTtlSec ?? 2_592_000;
    const refreshTtl = this.config.refreshTokenTtlSec ?? 31_536_000;
    insert.run(sha256Hex(access), "access", client, scope, now + accessTtl);
    insert.run(sha256Hex(refresh), "refresh", client, scope, now + refreshTtl);
    return json({ access_token: access, refresh_token: refresh, token_type: "Bearer",
      expires_in: 3600, scope });
  }
}
