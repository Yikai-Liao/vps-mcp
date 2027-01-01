import { Database } from "bun:sqlite";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bearerToken, escapeHtml as escHtml, jsonRes, safeEqual, sha256Hex, writeAtomicFile,
  type AppConfig } from "./config.ts";
interface AuthStateFile {
  secret?: string; revokedBeforeSec?: number; revokedBeforeMs?: number;
  legacyOff?: boolean; ver?: number; updatedAt?: string;
}
interface SignedPayload {
  k: "client" | "code" | "access" | "refresh" |
    "memory-code" | "memory-refresh" | "memory-access"; iat: number; iatMs?: number; exp?: number;
  node?: string; cid?: string; uris?: string[]; uri?: string; cc?: string; sc?: string;
  jti?: string;
}
const b64u = (v: string): string => createHash("sha256").update(v).digest("base64url");
const nowSec = (): number => Math.floor(Date.now() / 1000);
const json = (v: unknown, st = 200): Response => jsonRes(v, st, { "cache-control": "no-store" });
const postSync = (u: string, sec: string, body: unknown) => fetch(u + "/oauth/internal-sync", {
  method: "POST", headers: { authorization: "Bearer " + sec, "content-type": "application/json" },
  body: JSON.stringify(body), signal: AbortSignal.timeout(3000),
}).catch(() => null);
const GOOGLE_RE =
  /^https:\/\/oauth-redirect(?:-[a-z0-9-]+)?\.googleusercontent\.com\/[ra]\/\w[\w.~-]*$/;
export class OAuthProvider {
  private readonly authFile: string;
  private readonly sqlitePath: string;
  private readonly codeDb: Database;
  private readonly knownSecrets = new Set<string>();
  private lastIatMs = 0;
  private lease: { tx: string; expMs: number } | null = null;
  private dirtySync = false;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  constructor(private readonly config: AppConfig) {
    mkdirSync(config.dataDir, { recursive: true });
    this.authFile = join(config.dataDir, "auth-config.json");
    this.sqlitePath = join(config.dataDir, "oauth.sqlite");
    this.codeDb = new Database(join(config.dataDir, "oauth-codes.sqlite"));
    // Hub and Fleet may perform first boot concurrently. Reserve the write lock before
    // inspecting the schema; upgrading two simultaneous read locks can bypass busy_timeout.
    this.codeDb.exec("PRAGMA busy_timeout = 3000");
    this.codeDb.transaction(() => {
      this.codeDb.run(
        "CREATE TABLE IF NOT EXISTS used_codes (jti TEXT PRIMARY KEY, exp INTEGER NOT NULL)",
      );
    }).immediate();
    if (config.adminSecret) this.knownSecrets.add(config.adminSecret);
    this.checkDistinct(this.activeSecret());
  }
  private checkDistinct(secret: string): void {
    if (secret && (secret === this.config.memory?.passphrase ||
      secret === this.config.memory?.token)) throw Error("Memory requires separate credentials");
  }
  close(): void {
    if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = null; }
    try { this.codeDb.close(); } catch {}
  }
  private nodeId(): string { return this.config.localNodeId || "local"; }
  private isCodeUsed(jti: string): boolean {
    return Boolean(this.codeDb.query("SELECT 1 FROM used_codes WHERE jti = ?").get(jti));
  }
  private consumeCodeJti(jti: string, exp: number): boolean {
    this.codeDb.query("DELETE FROM used_codes WHERE exp < ?").run(nowSec());
    return this.codeDb.query("INSERT OR IGNORE INTO used_codes (jti, exp) VALUES (?, ?)")
      .run(jti, exp).changes === 1;
  }
  private revokeTokenHash(th: string, exp: number): void {
    this.codeDb.query("DELETE FROM used_codes WHERE exp < ?").run(nowSec());
    this.codeDb.query("INSERT OR REPLACE INTO used_codes (jti, exp) VALUES (?, ?)")
      .run("rev:" + th, exp);
  }
  private listRevs(): Array<{ jti: string; exp: number }> {
    return this.codeDb.query("SELECT jti, exp FROM used_codes WHERE jti LIKE 'rev:%' AND exp >= ?")
      .all(nowSec()) as Array<{ jti: string; exp: number }>;
  }
  private markDirty(): void {
    this.dirtySync = true;
    if (this.syncTimer || !(this.config.replicaUrls?.length)) return;
    this.syncTimer = setInterval(() => { void this.pushReconcile(); }, 150);
    (this.syncTimer as { unref?: () => void }).unref?.();
  }
  async pushReconcile(): Promise<boolean> {
    const peers = this.config.replicaUrls ?? [], st = this.loadState();
    if (!peers.length) { this.dirtySync = false; return true; }
    const payload = { op: "reconcile", ver: st.ver, secret: st.secret,
      revokedBeforeMs: st.revokedBeforeMs, legacyOff: st.legacyOff, revs: this.listRevs() };
    const allOk = (await Promise.all(peers.map(async (u) => {
      let r = await postSync(u, st.secret, payload);
      if (r?.status === 403) for (const k of this.knownSecrets) if (k !== st.secret) {
        r = await postSync(u, k, payload); if (r?.ok) break;
      }
      return r;
    }))).every((r) => r?.ok);
    if (allOk) {
      this.dirtySync = false;
      if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = null; }
    }
    return allOk;
  }
  private applyReconcile(b: Record<string, unknown>): void {
    const cur = this.loadState(), inVer = Number(b.ver || 0);
    if (typeof b.secret === "string" && b.secret.length >= 12 && inVer > cur.ver) {
      this.writeState(b.secret, Number(b.revokedBeforeMs || 0), Boolean(b.legacyOff), inVer);
    }
    if (!Array.isArray(b.revs)) return;
    for (const it of b.revs as Array<{ jti?: string; exp?: number }>) {
      if (typeof it?.jti === "string" && it.jti.startsWith("rev:")) {
        this.revokeTokenHash(it.jti.slice(4), Number(it.exp || nowSec() + 31_536_000));
      }
    }
  }
  private async pullFromPeers(th?: string): Promise<void> {
    const peers = this.config.replicaUrls ?? [];
    if (!peers.length) return;
    if (this.dirtySync) await this.pushReconcile();
    const sec = this.activeSecret();
    await Promise.all(peers.map(async (u) => {
      const r = await postSync(u, sec, { op: "pull", th });
      if (r?.ok) this.applyReconcile((await r.json().catch(() => ({}))) as Record<string, unknown>);
    }));
  }
  private async consumeAcrossReplicas(node: string, jti: string, exp: number): Promise<boolean> {
    if (node === this.nodeId()) return this.consumeCodeJti(jti, exp);
    const peers = this.config.replicaUrls ?? [];
    if (!peers.length || this.isCodeUsed(jti)) return false;
    const sec = this.activeSecret();
    for (const base of peers) {
      const res = await postSync(base, sec, { op: "consume", node, jti, exp });
      if (!res?.ok) continue;
      const b = (await res.json().catch(() => ({}))) as { matchedNode?: boolean; consumed?: any };
      if (b.matchedNode) return b.consumed ? (this.consumeCodeJti(jti, exp), true) : false;
    }
    return false;
  }
  private loadState() {
    try {
      const raw = JSON.parse(readFileSync(this.authFile, "utf8")) as AuthStateFile;
      const custom = Boolean(raw.secret && raw.secret.length >= 12);
      const revMs = Number(raw.revokedBeforeMs || (raw.revokedBeforeSec ?? 0) * 1000);
      return { secret: custom ? raw.secret! : this.config.adminSecret, revokedBeforeMs: revMs,
        revokedBeforeSec: Math.floor(revMs / 1000), legacyOff: Boolean(raw.legacyOff),
        ver: Number(raw.ver || 0), source: (custom ? "vault" : "env") as "vault" | "env" };
    } catch {
      return { secret: this.config.adminSecret, revokedBeforeMs: 0, revokedBeforeSec: 0,
        legacyOff: false, ver: 0, source: "env" as const };
    }
  }
  activeSecret(): string { return this.loadState().secret; }
  isAdminSecret(cand: string): boolean {
    const active = this.activeSecret();
    return Boolean(active && cand && safeEqual(cand, active));
  }
  private isSyncSecret(tok: string): boolean {
    if (!tok) return false;
    if (this.isAdminSecret(tok)) return true;
    for (const s of this.knownSecrets) if (s && safeEqual(tok, s)) return true;
    return false;
  }
  authSummary() {
    const st = this.loadState();
    return { authMode: this.config.authMode, secretConfigured: st.secret.length >= 12,
      secretFingerprint: st.secret ? sha256Hex(st.secret).slice(0, 12) : "none",
      secretSource: st.source, revokedBeforeSec: st.revokedBeforeSec,
      revokedBeforeMs: st.revokedBeforeMs, accessTtlSec: this.config.accessTokenTtlSec ?? 2_592_000,
      refreshTtlSec: this.config.refreshTokenTtlSec ?? 31_536_000, statelessHmac: true,
      legacySqlitePresent: existsSync(this.sqlitePath) };
  }
  private writeState(sec: string, revMs: number, legOff: boolean, ver: number): void {
    this.checkDistinct(sec);
    const cur = this.loadState(), mergedMs = Math.max(revMs, cur.revokedBeforeMs);
    this.knownSecrets.add(cur.secret); this.knownSecrets.add(sec);
    this.lastIatMs = Math.max(this.lastIatMs, mergedMs);
    writeAtomicFile(this.authFile, JSON.stringify({
      secret: sec, revokedBeforeMs: mergedMs, revokedBeforeSec: Math.floor(mergedMs / 1000),
      legacyOff: cur.legacyOff || legOff, ver: Math.max(ver, cur.ver),
      updatedAt: new Date().toISOString(),
    }, null, 2));
  }
  updateSecret(opts: { newSecret?: string; revokeExisting?: boolean }) {
    const cur = this.loadState();
    const next = opts.newSecret !== undefined ? opts.newSecret.trim() : cur.secret;
    if (next.length < 12) throw new Error("OAuth secret must be at least 12 characters");
    const legOff = cur.legacyOff || Boolean(opts.revokeExisting || next !== cur.secret);
    const revMs = opts.revokeExisting
      ? (this.lastIatMs = Math.max(Date.now(), cur.revokedBeforeMs, this.lastIatMs))
      : cur.revokedBeforeMs;
    if (legOff && existsSync(this.sqlitePath)) {
      this.legacyExec("UPDATE oauth_tokens SET revoked = 1, revoked_at = 0", []);
    }
    this.writeState(next, revMs, legOff, cur.ver + 1);
    return this.authSummary();
  }
  async updateSecretCluster(opts: { newSecret?: string; revokeExisting?: boolean }) {
    const peers = this.config.replicaUrls ?? [];
    if (!peers.length) return this.updateSecret(opts);
    await this.pullFromPeers();
    const cur = this.loadState(), nowMs = Date.now();
    const next = opts.newSecret !== undefined ? opts.newSecret.trim() : cur.secret;
    if (next.length < 12) throw new Error("OAuth secret must be at least 12 characters");
    if (this.lease && this.lease.expMs > nowMs) throw new Error("Concurrent OAuth rotation");
    const tx = randomBytes(8).toString("hex");
    this.lease = { tx, expMs: nowMs + 5000 };
    const prep = await Promise.all(peers.map((u) =>
      postSync(u, cur.secret, { op: "prepare", tx, baseVer: cur.ver })));
    if (prep.some((r) => !r?.ok)) {
      this.lease = null;
      await Promise.allSettled(peers.map((u) => postSync(u, cur.secret, { op: "abort", tx })));
      throw new Error("Replica OAuth prepare failed");
    }
    const legOff = cur.legacyOff || Boolean(opts.revokeExisting || next !== cur.secret);
    const revMs = opts.revokeExisting
      ? (this.lastIatMs = Math.max(Date.now(), cur.revokedBeforeMs, this.lastIatMs))
      : cur.revokedBeforeMs;
    try {
      if (legOff && existsSync(this.sqlitePath)) {
        this.legacyExec("UPDATE oauth_tokens SET revoked = 1, revoked_at = 0", []);
      }
    } catch (e) {
      this.lease = null;
      await Promise.allSettled(peers.map((u) => postSync(u, cur.secret, { op: "abort", tx })));
      throw e;
    }
    const nextVer = cur.ver + 1;
    this.writeState(next, revMs, legOff, nextVer); this.lease = null;
    const cm = await Promise.all(peers.map((u) => postSync(u, cur.secret, {
      op: "commit", tx, ver: nextVer, secret: next, revokedBeforeMs: revMs, legacyOff: legOff,
    })));
    if (cm.some((r) => !r?.ok)) {
      this.markDirty(); throw new Error("Replica OAuth commit incomplete; anti-entropy scheduled");
    }
    return this.authSummary();
  }
  mintStaticAccessToken(ttlSec = 2_592_000, scope = "mcp"): string {
    const now = nowSec();
    return this.sign({ k: "access", cid: "static-cli", sc: scope, iat: now, exp: now + ttlSec });
  }
  private sign(payload: SignedPayload): string {
    const iatMs = (this.lastIatMs = Math.max(Date.now(), this.lastIatMs + 1));
    const body = Buffer.from(JSON.stringify({ ...payload, iatMs }), "utf8").toString("base64url");
    const mac = createHmac("sha256", "vps-mcp-oauth-v2:" + this.activeSecret())
      .update(body).digest("base64url");
    return `st_${body}.${mac}`;
  }
  private verifySigned(raw: string, kind: SignedPayload["k"]): SignedPayload | null {
    if (!raw.startsWith("st_")) return null;
    const dot = raw.indexOf(".", 3);
    if (dot <= 3) return null;
    const body = raw.slice(3, dot), sig = raw.slice(dot + 1);
    const expected = createHmac("sha256", "vps-mcp-oauth-v2:" + this.activeSecret())
      .update(body).digest("base64url");
    if (!safeEqual(sig, expected)) return null;
    try {
      const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as SignedPayload;
      const st = this.loadState(), now = nowSec(), tokMs = p.iatMs ?? p.iat * 1000;
      if (p.k !== kind || (p.exp !== undefined && p.exp <= now)) return null;
      if (kind !== "client" && st.revokedBeforeMs > 0 && tokMs <= st.revokedBeforeMs) return null;
      if (kind.startsWith("memory-") && !this.config.memory?.passphrase) return null;
      if ((kind.endsWith("access") || kind.endsWith("refresh")) &&
        this.isCodeUsed("rev:" + sha256Hex(raw))) {
        return null;
      }
      return p;
    } catch { return null; }
  }
  private legacyQuery<T>(sql: string, params: Array<string | number>): T | null {
    if (!existsSync(this.sqlitePath)) return null;
    let db: Database | undefined;
    try {
      db = new Database(this.sqlitePath); db.exec("PRAGMA busy_timeout = 500");
      return (db.query(sql).get(...params) as T) ?? null;
    } catch { return null; } finally { db?.close(); }
  }
  private legacyExec(sql: string, params: Array<string | number>): void {
    if (!existsSync(this.sqlitePath)) return;
    const db = new Database(this.sqlitePath);
    try { db.exec("PRAGMA busy_timeout = 100"); db.query(sql).run(...params); }
    finally { db.close(); }
  }
  verifyBearer(req: Request): boolean {
    if (this.config.authMode === "none") return true;
    const val = bearerToken(req);
    if (!val) return false;
    if (this.verifySigned(val, "access")) return true;
    if (this.loadState().legacyOff) return false;
    const th = sha256Hex(val);
    if (this.isCodeUsed("rev:" + th)) return false;
    const sql = "SELECT expires_at FROM oauth_tokens WHERE token_hash = ? " +
      "AND kind = 'access' AND revoked = 0";
    const row = this.legacyQuery<{ expires_at: number }>(sql, [th]);
    return Boolean(row && row.expires_at > nowSec());
  }
  async verifyBearerCluster(req: Request): Promise<boolean> {
    if (this.config.authMode === "none") return true;
    const val = bearerToken(req);
    if (!val) return false;
    if (this.config.replicaUrls?.length) await this.pullFromPeers(sha256Hex(val));
    return this.verifyBearer(req);
  }
  // Only the exact MCP route may opt into this role. Pull revocations once for both roles.
  async mcpRole(req: Request): Promise<"fleet" | "memory" | null> {
    if (await this.verifyBearerCluster(req)) return "fleet";
    if (!this.config.memory?.passphrase) return null;
    return this.verifySigned(bearerToken(req) ?? "", "memory-access") ? "memory" : null;
  }
  unauthorizedResponse(mcp = false): Response {
    const meta = this.config.publicUrl + "/.well-known/oauth-protected-resource" +
      (mcp ? "/mcp" : "");
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401, headers: { "content-type": "application/json",
        "www-authenticate": `Bearer resource_metadata="${meta}"` },
    });
  }
  private allowedRedirect(uri: string): boolean {
    if (GOOGLE_RE.test(uri)) return true;
    try { return this.config.extraRedirectOrigins.includes(new URL(uri).origin); }
    catch { return false; }
  }
  private resolveClientUris(clientId: string): string[] | null {
    const stateless = this.verifySigned(clientId, "client");
    if (stateless?.uris) return stateless.uris;
    const row = this.legacyQuery<{ redirect_uris: string }>(
      "SELECT redirect_uris FROM oauth_clients WHERE client_id = ?", [clientId]);
    if (!row) return null;
    try { return JSON.parse(row.redirect_uris) as string[]; } catch { return null; }
  }
  private handleSyncOp(b: Record<string, unknown>): Response {
    if (b.op === "consume") {
      if (String(b.node ?? "") !== this.nodeId()) return json({ ok: true, matchedNode: false });
      const consumed = this.consumeCodeJti(String(b.jti ?? ""), Number(b.exp || nowSec() + 60));
      return json({ ok: true, matchedNode: true, consumed });
    }
    if (b.op === "prepare") {
      const cur = this.loadState(), nowMs = Date.now(), tx = String(b.tx ?? "");
      if (Number(b.baseVer ?? -1) !== cur.ver ||
        (this.lease && this.lease.expMs > nowMs && this.lease.tx !== tx)) {
        return json({ error: "conflict" }, 409);
      }
      if (existsSync(this.sqlitePath)) {
        try { this.legacyExec("UPDATE oauth_tokens SET revoked = revoked WHERE 0", []); }
        catch { return json({ error: "db_locked" }, 503); }
      }
      this.lease = { tx, expMs: nowMs + 5000 }; return json({ ok: true });
    }
    if (b.op === "abort") {
      if (this.lease?.tx === String(b.tx ?? "")) this.lease = null;
      return json({ ok: true });
    }
    if (b.op === "commit" && typeof b.secret === "string" && b.secret.length >= 12) {
      if (b.legacyOff && existsSync(this.sqlitePath)) {
        try { this.legacyExec("UPDATE oauth_tokens SET revoked = 1, revoked_at = 0", []); }
        catch { return json({ error: "db_locked" }, 503); }
      }
      this.writeState(b.secret, Number(b.revokedBeforeMs || 0),
        Boolean(b.legacyOff), Number(b.ver || 1));
      if (this.lease?.tx === String(b.tx ?? "")) this.lease = null;
      return json({ ok: true });
    }
    if (b.op === "reconcile") { this.applyReconcile(b); return json({ ok: true }); }
    if (b.op === "pull") {
      const st = this.loadState(), th = typeof b.th === "string" ? b.th : "";
      const revs = th ? this.listRevs().filter((r) => r.jti === "rev:" + th) : this.listRevs();
      return json({ ver: st.ver, secret: st.secret, revokedBeforeMs: st.revokedBeforeMs,
        legacyOff: st.legacyOff, revs });
    }
    if (b.op === "revoke" && typeof b.th === "string" && b.th) {
      try {
        this.revokeTokenHash(b.th, Number(b.exp || nowSec() + 31_536_000));
        this.legacyExec("UPDATE oauth_tokens SET revoked = 1, revoked_at = 0 WHERE token_hash = ?",
          [b.th]);
        return json({ ok: true });
      } catch { return json({ error: "db_locked" }, 503); }
    }
    return json({ error: "bad_op" }, 400);
  }
  async handleRequest(req: Request, url: URL): Promise<Response | null> {
    const path = url.pathname, base = this.config.publicUrl;
    if (req.method === "GET" && path === "/.well-known/oauth-protected-resource/mcp") {
      return json({ resource: base + "/mcp", authorization_servers: [base] });
    }
    if (req.method === "GET" && path === "/.well-known/oauth-protected-resource") {
      return json({ resource: base, authorization_servers: [base] });
    }
    if (req.method === "GET" && path === "/.well-known/oauth-authorization-server") {
      return json({ issuer: base, authorization_endpoint: base + "/oauth/authorize",
        token_endpoint: base + "/oauth/token", registration_endpoint: base + "/oauth/register",
        revocation_endpoint: base + "/oauth/revoke", response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"] });
    }
    if (path === "/oauth/internal-sync" && req.method === "POST") {
      if (!this.isSyncSecret(bearerToken(req) ?? "")) return json({ error: "forbidden" }, 403);
      return this.handleSyncOp((await req.json().catch(() => ({}))) as Record<string, unknown>);
    }
    if (path === "/oauth/register" && req.method === "POST") {
      const uris = ((await req.json()) as { redirect_uris?: string[] }).redirect_uris ?? [];
      if (!uris.length || uris.some((u) => !this.allowedRedirect(u))) {
        return json({ error: "invalid_redirect_uri" }, 400);
      }
      const cid = this.sign({ k: "client", uris, iat: nowSec() });
      return json({ client_id: cid, redirect_uris: uris, token_endpoint_auth_method: "none" }, 201);
    }
    if (path === "/oauth/authorize") return this.authorize(req, url);
    if (path === "/oauth/token" && req.method === "POST") return this.exchange(req);
    if (path === "/oauth/revoke" && req.method === "POST") {
      const raw = String((await req.formData()).get("token") ?? "");
      if (raw) {
        const th = sha256Hex(raw), exp = nowSec() + (this.config.refreshTokenTtlSec ?? 31_536_000);
        try {
          this.revokeTokenHash(th, exp);
          const sql = "UPDATE oauth_tokens SET revoked = 1, revoked_at = 0 WHERE token_hash = ?";
          this.legacyExec(sql, [th]);
        } catch { return json({ error: "revoke_store_failed" }, 503); }
        const peers = this.config.replicaUrls ?? [], sec = this.activeSecret();
        const rs = await Promise.all(peers.map((u) => postSync(u, sec, { op: "revoke", th, exp })));
        if (rs.some((r) => !r?.ok)) {
          this.markDirty(); return json({ error: "replica_revoke_sync_failed" }, 503);
        }
      }
      return new Response(null, { status: 200 });
    }
    return null;
  }
  private async authorize(req: Request, url: URL): Promise<Response> {
    const memoryPass = this.config.memory?.passphrase;
    const form = req.method === "POST" ? await req.formData() : null;
    const get = (k: string): string => String(form?.get(k) ?? url.searchParams.get(k) ?? "");
    if (req.method === "GET") {
      const html = `<form method="post">` +
        `<input name="client_id" value="${escHtml(get("client_id"))}">` +
        `<input name="redirect_uri" value="${escHtml(get("redirect_uri"))}">` +
        `<input name="code_challenge" value="${escHtml(get("code_challenge"))}">` +
        `<input type="hidden" name="code_challenge_method" ` +
        `value="${escHtml(get("code_challenge_method") || "S256")}">` +
        `<input name="state" value="${escHtml(get("state"))}">` +
        "<label>Fleet admin secret (full access including code execution)" +
        (memoryPass ? " or memory-only passphrase (search, get, put)" : "") +
        '<input type="password" name="passphrase" autocomplete="off" required></label>' +
        "<button>Authorize</button></form>";
      return new Response(html, { headers: { "content-type": "text/html" } });
    }
    const pass = String(form?.get("passphrase") ?? "");
    const memory = memoryPass && safeEqual(pass, memoryPass);
    if (!memory && !this.isAdminSecret(pass)) return json({ error: "access_denied" }, 403);
    const cid = get("client_id"), uri = get("redirect_uri"), uris = this.resolveClientUris(cid);
    if (!uris || !uris.includes(uri) || get("code_challenge_method") !== "S256") {
      return json({ error: "invalid_request" }, 400);
    }
    const now = nowSec(), jti = randomBytes(12).toString("base64url"), dest = new URL(uri);
    dest.searchParams.set("code", this.sign({
      k: memory ? "memory-code" : "code", node: this.nodeId(), cid, uri,
      cc: get("code_challenge"), sc: memory ? "memory" : get("scope"),
      jti, iat: now, exp: now + 300 }));
    if (get("state")) dest.searchParams.set("state", get("state"));
    return Response.redirect(dest);
  }
  private async exchange(req: Request): Promise<Response> {
    const form = await req.formData();
    const grant = String(form.get("grant_type") ?? ""), cid = String(form.get("client_id") ?? "");
    const raw = String(form.get(grant === "refresh_token" ? "refresh_token" : "code") ?? "");
    let scope = "", memory = false;
    if (grant === "authorization_code") {
      await this.pullFromPeers();
      const p = this.verifySigned(raw, "code") ?? this.verifySigned(raw, "memory-code");
      memory = p?.k === "memory-code";
      if (!p || !p.node || p.cid !== cid || p.uri !== String(form.get("redirect_uri") ?? "") ||
        b64u(String(form.get("code_verifier") ?? "")) !== p.cc || !p.jti) {
        return json({ error: "invalid_grant" }, 400);
      }
      if (!(await this.consumeAcrossReplicas(p.node, p.jti, (p.exp ?? nowSec()) + 60))) {
        return json({ error: "invalid_grant" }, 400);
      }
      scope = p.sc ?? "";
    } else if (grant === "refresh_token") {
      const hash = sha256Hex(raw);
      await this.pullFromPeers(hash);
      const p = this.verifySigned(raw, "refresh") ?? this.verifySigned(raw, "memory-refresh");
      memory = p?.k === "memory-refresh";
      if (p) {
        if (p.cid !== cid) return json({ error: "invalid_grant" }, 400);
        scope = p.sc ?? "";
      } else {
        if (this.loadState().legacyOff || this.isCodeUsed("rev:" + hash)) {
          return json({ error: "invalid_grant" }, 400);
        }
        const now = nowSec(), grace = this.config.refreshGraceSec ?? 300;
        const row = this.legacyQuery<{
          expires_at: number; scope: string; revoked: number; revoked_at: number | null;
        }>("SELECT * FROM oauth_tokens WHERE token_hash = ? AND client_id = ? AND kind = 'refresh'",
          [hash, cid]);
        if (!row || row.expires_at < now ||
          (row.revoked && (row.revoked_at == null || row.revoked_at + grace < now))) {
          return json({ error: "invalid_grant" }, 400);
        }
        if (!row.revoked) {
          try {
            this.legacyExec(
              "UPDATE oauth_tokens SET revoked = 1, revoked_at = ? WHERE token_hash = ?",
              [now, hash],
            );
          } catch { return json({ error: "temporarily_unavailable" }, 503); }
        }
        scope = row.scope;
      }
    } else return json({ error: "unsupported_grant_type" }, 400);
    const now = nowSec(), aTtl = this.config.accessTokenTtlSec ?? 2_592_000;
    const rTtl = this.config.refreshTokenTtlSec ?? 31_536_000;
    return json({
      access_token: this.sign({ k: memory ? "memory-access" : "access",
        cid, sc: scope, iat: now, exp: now + aTtl }),
      refresh_token: this.sign({ k: memory ? "memory-refresh" : "refresh",
        cid, sc: scope, iat: now, exp: now + rTtl }),
      token_type: "Bearer", expires_in: aTtl, scope,
    });
  }
}
