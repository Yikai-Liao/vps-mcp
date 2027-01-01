import { mkdir, rm, stat } from "node:fs/promises";
import { homedir, hostname as osHostname } from "node:os";
import { dirname, join } from "node:path";
import { execOut, num, str, writeAtomicBytes, type Params } from "./agent-fs.ts";

type MihomoCtx = { base: string; headers: Record<string, string>; cfgPath: string };
const runText = async (argv: string[], timeoutMs = 3000) => {
  const r = await execOut(argv, { timeoutMs });
  return { code: r.code, out: (r.stdout || r.stderr).trim() };
};

export function parseYamlSecret(txt: string): string {
  const raw = /^secret:[ \t]*(.+)$/m.exec(txt)?.[1]?.trim() ?? "";
  if (!raw || raw.startsWith("#")) return "";
  if (raw.startsWith('"')) {
    const m = /^"(?:\\.|[^"\\])*"/.exec(raw);
    if (m) try { return JSON.parse(m[0]) as string; } catch {}
  }
  if (raw.startsWith("'")) {
    const m = /^'((?:''|[^'])*)'/.exec(raw);
    if (m) return m[1]!.replace(/''/g, "'");
  }
  return raw.split(/\s+#/)[0]!.trim();
}
async function mihomoAuth(): Promise<MihomoCtx> {
  const home = homedir();
  const candidates = [
    process.env.MIHOMO_CONFIG_PATH || "",
    join(home, ".config", "vps-fleet", "mihomo.yaml"),
    join(home, ".config", "mihomo", "config.yaml"),
    "/etc/mihomo/config.yaml",
  ].filter(Boolean);
  let cfgPath = candidates[0]!, secret = "";
  for (const p of candidates) {
    const txt = await Bun.file(p).text().catch(() => "");
    if (!txt) continue;
    cfgPath = p; secret = parseYamlSecret(txt); break;
  }
  const base = process.env.MIHOMO_API_URL || "http://127.0.0.1:9090";
  return { base, headers: secret ? { authorization: `Bearer ${secret}` } : {}, cfgPath };
}
function parseProxyMeta(name: string): { multiplier: number; region: string } {
  const rm = /(?:倍率|rate|x)\s*[:=]?\s*(\d+(?:\.\d+)?)/i.exec(name);
  const region = /(HK|Hong Kong|香港|深港)/i.test(name) ? "HK"
    : /(JP|Japan|日本|东京|大阪)/i.test(name) ? "JP"
    : /(US|USA|美国|硅谷|洛杉矶|西雅图)/i.test(name) ? "US"
    : /(SG|Singapore|新加坡|狮城)/i.test(name) ? "SG" : "OTHER";
  return { multiplier: rm ? Number(rm[1]) : 1, region };
}

async function fetchMihomoSummary() {
  const { base, headers, cfgPath } = await mihomoAuth();
  try {
    const [verRes, cfgRes, proxRes] = await Promise.all([
      fetch(`${base}/version`, { headers, signal: AbortSignal.timeout(1500) }),
      fetch(`${base}/configs`, { headers, signal: AbortSignal.timeout(1500) }),
      fetch(`${base}/proxies`, { headers, signal: AbortSignal.timeout(1800) }),
    ]);
    if (!proxRes.ok) return { running: false, cfgPath };
    const ver = (await verRes.json().catch(() => ({}))) as Record<string, unknown>;
    const cfg = (await cfgRes.json().catch(() => ({}))) as Record<string, any>;
    const raw = ((await proxRes.json()) as { proxies?: Record<string, any> }).proxies ?? {};
    const groupTypes = new Set(["Selector", "URLTest", "Fallback", "LoadBalance"]);
    const groups = Object.entries(raw).filter(([, v]) => v && groupTypes.has(String(v.type)))
      .map(([name, v]) => {
        const now = String(v.now ?? ""), hist = Array.isArray((raw[now] ?? v)?.history)
          ? (raw[now] ?? v).history : [];
        const delayMs = hist.length ? Number(hist[hist.length - 1]?.delay || 0) || null : null;
        const candidates = (Array.isArray(v.all) ? v.all : []).slice(0, 80).map((cName: string) => {
          const ch = Array.isArray(raw[cName]?.history) ? raw[cName].history : [];
          const d = ch.length ? Number(ch[ch.length - 1]?.delay || 0) || null : null;
          return { name: cName, delayMs: d, ...parseProxyMeta(cName) };
        });
        return { name, type: String(v.type), now, delayMs, ...parseProxyMeta(now),
          candidateCount: Array.isArray(v.all) ? v.all.length : 0, candidates };
      });
    return {
      running: true, version: String(ver.version ?? ""), cfgPath, mode: String(cfg.mode ?? "rule"),
      mixedPort: Number(cfg["mixed-port"] ?? 0), allowLan: Boolean(cfg["allow-lan"]),
      tunEnabled: Boolean(cfg.tun?.enable), tunStack: String(cfg.tun?.stack ?? ""), groups,
    };
  } catch { return { running: false, cfgPath }; }
}

async function fetchEasyTierPeers() {
  for (const bin of ["/opt/easytier/easytier-cli", "/usr/local/bin/easytier-cli", "easytier-cli"]) {
    const { code, out } = await runText([bin, "peer"], 2000);
    if (code !== 0 || !out.includes("|")) continue;
    const rows = out.split("\n").filter((l) => l.startsWith("|") && !l.includes("---"));
    if (rows.length < 2) continue;
    const headers = rows[0]!.split("|").map((s) => s.trim().toLowerCase()).filter(Boolean);
    return rows.slice(1).map((line) => {
      const parts = line.split("|").map((s) => s.trim());
      const cols = parts.slice(1, Math.max(1, parts.length - 1)), rec: Record<string, string> = {};
      headers.forEach((h, idx) => { rec[h] = cols[idx] ?? ""; });
      return {
        ipv4: rec.ipv4 ?? "", hostname: rec.hostname ?? "", cost: rec.cost ?? "",
        latMs: rec["lat(ms)"] && rec["lat(ms)"] !== "-" ? Number(rec["lat(ms)"]) : null,
        lossPct: rec.loss && rec.loss !== "-" ? Number(rec.loss.replace("%", "")) : 0,
        tunnel: rec.tunnel ?? "", nat: rec.nat ?? "", version: rec.version ?? "",
      };
    });
  }
  return [];
}

async function collectNodeNetStatus() {
  const [mihomo, peers, ipRes, ssRes, cfRes, rmemRes] = await Promise.all([
    fetchMihomoSummary(), fetchEasyTierPeers(),
    runText(["ip", "-j", "addr"], 2000), runText(["ss", "-tuln"], 2000),
    runText(["pgrep", "-fa", "cloudflared"], 1500),
    Bun.file("/proc/sys/net/core/rmem_max").text().catch(() => "0"),
  ]);
  let interfaces: Array<{ name: string; mtu: number; ipv4: string[] }> = [];
  try {
    interfaces = (JSON.parse(ipRes.out) as Array<Record<string, any>>)
      .filter((i) => i.ifname !== "lo").map((i) => ({
        name: String(i.ifname), mtu: Number(i.mtu ?? 0),
        ipv4: (Array.isArray(i.addr_info) ? i.addr_info : [])
          .filter((a: any) => a.family === "inet").map((a: any) => `${a.local}/${a.prefixlen}`),
      })).filter((i) => i.ipv4.length > 0 || i.name.startsWith("et") || i.name.includes("tun"));
  } catch {}
  const rmemMax = Number(rmemRes.trim()) || 0;
  const findings: Array<{ severity: "high" | "medium" | "low"; code: string; detail: string }> = [];
  const addF = (severity: "high" | "medium" | "low", code: string, detail: string) =>
    findings.push({ severity, code, detail });
  if (/^tcp\s+LISTEN\s+.*\s0\.0\.0\.0:15888\b/m.test(ssRes.out)) {
    addF("high", "ET_RPC_EXPOSED", "EasyTier admin RPC :15888 bound to 0.0.0.0; bind 127.0.0.1.");
  }
  for (const p of peers) if (p.lossPct >= 1) {
    addF("high", "ET_PEER_LOSS", `Peer ${p.hostname} (${p.ipv4}): ${p.lossPct}% loss/${p.tunnel}.`);
  }
  const roaming = process.env.FLEET_NET_PROFILE === "roaming";
  if (!roaming && !interfaces.some((i) => /^et\d+$/.test(i.name))) {
    addF("medium", "ET_MESH_MISSING", "No EasyTier virtual interface active on this node.");
  }
  if (/^(?:tcp|udp)\s+\S+\s+.*\s(?:0\.0\.0\.0|\*|\[::\]):7890\b/m.test(ssRes.out)) {
    addF("medium", "MIHOMO_LAN_OPEN", "Port 7890 listens on all interfaces; check LAN access.");
  }
  for (const g of mihomo.running ? mihomo.groups ?? [] : []) {
    if (!roaming && ["PROXY", "FLEET_A", "FLEET_B"].includes(g.name) && g.multiplier >= 2) {
      addF("medium", "HIGH_RATE_EXIT", `Group ${g.name} selected ${g.multiplier}x (${g.now}).`);
    }
    if (g.name.startsWith("AI_") && (g.region === "HK" || g.region === "SG")) {
      addF("high", "AI_REGION_DRIFT", `${g.name} resolved to prohibited ${g.region} (${g.now}).`);
    }
  }
  if (peers.some(p => /udp|quic/i.test(p.tunnel)) && rmemMax > 0 && rmemMax < 8 * 1024 * 1024) {
    addF("low", "SMALL_UDP_RMEM", `net.core.rmem_max is ${rmemMax} (<8 MiB); limits UDP BDP.`);
  }
  const cfLines = cfRes.out.split("\n").filter((l) => l && !l.includes("pgrep"));
  return {
    hostname: osHostname(), timestamp: new Date().toISOString(), rmemMax,
    cloudflaredRunning: cfRes.code === 0 && cfLines.length > 0,
    interfaces, easytierPeers: peers, mihomo, findings,
  };
}

export async function handleNetRpc(method: string, m: Params): Promise<unknown> {
  if (method === "net.status") return collectNodeNetStatus();
  const { base, headers, cfgPath } = await mihomoAuth();
  if (method === "net.proxies") {
    const summary = await fetchMihomoSummary(), group = str(m, "group");
    return !summary.running || !group ? summary
      : (summary.groups ?? []).find((g) => g.name === group) ?? null;
  }
  if (method === "net.switch") {
    const group = str(m, "group"), name = str(m, "name");
    if (!group || !name) throw new Error("group and name required");
    const res = await fetch(`${base}/proxies/${encodeURIComponent(group)}`, {
      method: "PUT", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ name }), signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw new Error(`Mihomo switch failed (${res.status}): ${await res.text()}`);
    return { ok: true, group, now: name };
  }
  if (method === "net.probe") {
    const group = str(m, "group") || "PROXY";
    const probeUrl = str(m, "url") || "https://www.gstatic.com/generate_204";
    const timeout = Math.max(500, Math.min(8000, num(m.timeoutMs, 2500)));
    const u = `${base}/group/${encodeURIComponent(group)}/delay?url=` +
      `${encodeURIComponent(probeUrl)}&timeout=${timeout}`;
    const res = await fetch(u, { headers, signal: AbortSignal.timeout(timeout + 1500) });
    return { ok: res.ok, group, delays: await res.json().catch(() => ({})) };
  }
  if (method === "net.mode") {
    const patch: Record<string, unknown> = {}, mode = str(m, "mode");
    if (mode) {
      if (!["rule", "global", "direct"].includes(mode)) throw new Error("invalid mode");
      patch.mode = mode;
    }
    if (typeof m.tun === "boolean") patch.tun = { enable: m.tun };
    const res = await fetch(`${base}/configs`, {
      method: "PATCH", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(patch), signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw new Error(`Mihomo config patch failed (${res.status})`);
    return { ok: true, applied: patch };
  }
  if (method === "net.applyYaml") {
    const yaml = str(m, "yaml"), dryRun = m.dryRun === true;
    const noCtrl = !yaml.includes("external-controller:");
    if (noCtrl) throw new Error("refusing config without controller");
    const cfgDir = dirname(cfgPath);
    let mihomoBin = process.env.MIHOMO_BIN ?? "";
    if (!mihomoBin) {
      for (const b of [join(cfgDir, "mihomo"), "/usr/bin/mihomo", "mihomo"]) {
        if (b === "mihomo" || (await stat(b).then((s) => s.isFile()).catch(() => false))) {
          mihomoBin = b; break;
        }
      }
    }
    const stageDir = join(cfgDir, `.stage-${process.pid}-${Date.now()}`);
    await mkdir(stageDir, { recursive: true, mode: 0o700 });
    try {
      const subSrc = join(cfgDir, "sub.yaml");
      if (await Bun.file(subSrc).exists()) {
        await Bun.write(join(stageDir, "sub.yaml"), Bun.file(subSrc));
      }
      const prev = await Bun.file(cfgPath).text().catch(() => "");
      const prevSec = parseYamlSecret(prev);
      const secLine = `\nsecret: ${JSON.stringify(prevSec)}`;
      const finalYaml = prevSec && !parseYamlSecret(yaml)
        ? yaml.replace(/^external-controller:.*$/m, (l) => l + secLine) : yaml;
      const stageCfg = join(stageDir, "mihomo.yaml");
      await writeAtomicBytes(stageCfg, finalYaml, 0o600);
      if (mihomoBin && mihomoBin !== "none") {
        const chk = await runText([mihomoBin, "-d", stageDir, "-t", "-f", stageCfg], 6000);
        if (chk.code !== 0 && chk.code !== -1) {
          throw new Error(`mihomo -t rejected config: ${chk.out}`);
        }
      }
      if (dryRun) return { ok: true, dryRun: true, cfgPath };
      if (prev) await writeAtomicBytes(cfgPath + ".prev", prev, 0o600);
      await writeAtomicBytes(cfgPath, finalYaml, 0o600);
      const reload = await fetch(`${base}/configs?force=true`, {
        method: "PUT", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ path: cfgPath }), signal: AbortSignal.timeout(4000),
      }).catch(() => null);
      if (reload && !reload.ok) {
        if (prev) await writeAtomicBytes(cfgPath, prev, 0o600);
        throw new Error(`Mihomo reload failed (${reload.status}); rolled back`);
      }
      return { ok: true, dryRun: false, cfgPath, reloaded: Boolean(reload?.ok) };
    } finally { await rm(stageDir, { recursive: true, force: true }).catch(() => {}); }
  }
  throw new Error(`unsupported net method: ${method}`);
}
