import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomicFile } from "./config.ts";
import type { EgressLane, EgressPolicy, EgressRule, LaneStrategy, RuleType } from "./types.ts";

export const PROTECTED_DIRECT_CIDRS = [
  "0.0.0.0/8", "127.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10",
  "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16",
] as const;
const LANE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{1,31}$/;
const STRATEGIES = new Set<LaneStrategy>(["url-test", "fallback", "select", "load-balance"]);
const RULE_TYPES = new Set<RuleType>([
  "DOMAIN", "DOMAIN-SUFFIX", "DOMAIN-KEYWORD", "IP-CIDR", "GEOSITE", "GEOIP", "PROCESS-NAME",
]);
const RESERVED_TARGETS = new Set(["DIRECT", "REJECT"]);
const LOCAL_SUFFIX_RE =
  /(?:^|\.)(localhost|local|lan|internal|home\.arpa|nip\.io|sslip\.io|xip\.io)$/i;
const Z0_SFX = "localhost,local,lan,internal,home.arpa,nip.io,sslip.io,xip.io".split(",");
const RESERVED_KW_HOSTS = Z0_SFX.map((s) => (s === "localhost" ? s : "." + s));

export function parseIpv4(raw: string): number | null {
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(raw)) return null;
  const p = raw.split(".").map(Number);
  return p.some((n) => n > 255) ? null
    : (((p[0]! << 24) | (p[1]! << 16) | (p[2]! << 8) | p[3]!) >>> 0);
}
export function parseIpv4Cidr(raw: string): [number, number] | null {
  const slash = raw.indexOf("/");
  if (slash <= 0) return null;
  const ip = parseIpv4(raw.slice(0, slash)), bitsStr = raw.slice(slash + 1);
  if (ip === null || !/^(?:0|[1-9]|[12]\d|3[0-2])$/.test(bitsStr)) return null;
  const bits = Number(bitsStr), mask = bits === 0 ? 0 : ((~0 << (32 - bits)) >>> 0);
  const lo = (ip & mask) >>> 0;
  return [lo, (lo | (~mask >>> 0)) >>> 0];
}
const ZONE0_RANGES = PROTECTED_DIRECT_CIDRS.map((c) => parseIpv4Cidr(c)!);
export const cidrOverlapsZone0 = (rng: [number, number]): boolean =>
  ZONE0_RANGES.some(([a, b]) => rng[0] <= b && a <= rng[1]);
export function isZone0Host(raw: string, allowSingleLabel = false): boolean {
  const t = raw.trim().toLowerCase(), h = t.replace(/\.$/, "");
  if (!h || t.includes("..") || h.endsWith(".") || h.includes(":") || h.startsWith(".") ||
    LOCAL_SUFFIX_RE.test(h)) return true;
  const ip = parseIpv4(h);
  if (ip !== null) return cidrOverlapsZone0([ip, ip]);
  if (/^(?:0x[\da-f]+|\d+)$/i.test(h.split(".").at(-1) ?? "")) return true;
  return !allowSingleLabel && !h.includes(".");
}

export const defaultEgressPolicy = (): EgressPolicy => ({
  version: 1, updatedAt: new Date().toISOString(),
  mixedPort: 21003, allowLanMixed: false, defaultTarget: "PROXY",
  lanes: [
    { id: "PROXY", strategy: "url-test",
      excludeFilter: "(?i)(倍率:\\s*[2-9]|Traffic|Expire|剩余|到期)", intervalSec: 120 },
    { id: "AI_US_JP", strategy: "url-test", filter: "(?i)(US|USA|JP|Japan|美国|日本)",
      excludeFilter: "(?i)(HK|Hong Kong|SG|Singapore|香港|深港|港|新加坡|狮城|倍率:\\s*[2-9])",
      intervalSec: 90, localPort: 21006 },
    { id: "FLEET_A", strategy: "fallback",
      filter: "(?i)(HK|Hong Kong|CN2|IEPL|香港|深港|港|JP|Japan|日本)",
      excludeFilter: "(?i)(倍率:\\s*[2-9])", intervalSec: 30, localPort: 21004 },
    { id: "FLEET_B", strategy: "fallback", filter: "(?i)(JP|Japan|US|USA|日本|美国)",
      excludeFilter: "(?i)(倍率:\\s*[2-9])", intervalSec: 30, localPort: 21005 },
  ],
  rules: [
    { type: "DOMAIN-SUFFIX", match: "randallflare.com", target: "DIRECT", comment: "Direct CDN" },
    { type: "GEOSITE", match: "category-ai-!cn", target: "AI_US_JP", comment: "AI no HK" },
    { type: "GEOSITE", match: "google", target: "AI_US_JP" },
    { type: "DOMAIN", match: "daily-cloudcode-pa.googleapis.com", target: "AI_US_JP" },
    { type: "DOMAIN", match: "cloudcode-pa.googleapis.com", target: "AI_US_JP" },
    { type: "DOMAIN", match: "aicode.googleapis.com", target: "AI_US_JP" },
    { type: "DOMAIN", match: "jetski-webchannel.googleapis.com", target: "AI_US_JP" },
    { type: "DOMAIN-SUFFIX", match: "sidrune.ai", target: "AI_US_JP", comment: "US/JP AI" },
    { type: "DOMAIN-SUFFIX", match: "openai.com", target: "AI_US_JP" },
    { type: "DOMAIN-SUFFIX", match: "anthropic.com", target: "AI_US_JP" },
    { type: "DOMAIN-SUFFIX", match: "googleapis.com", target: "AI_US_JP" },
    { type: "DOMAIN-SUFFIX", match: "google.com", target: "AI_US_JP" },
    { type: "DOMAIN-SUFFIX", match: "gstatic.com", target: "AI_US_JP" },
    { type: "DOMAIN-SUFFIX", match: "googleusercontent.com", target: "AI_US_JP" },
  ],
});

export function validateEgressPolicy(input: unknown): EgressPolicy {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("object");
  const raw = input as Record<string, unknown>, mixedPort = Number(raw.mixedPort ?? 21003);
  if (raw.allowLanMixed === true) throw new Error("Zone-0 violation: allowLanMixed is forbidden");
  if (!Number.isInteger(mixedPort) || mixedPort < 1024 || mixedPort > 65535 || mixedPort === 9090) {
    throw new RangeError("mixedPort must be an integer in 1024..65535 (excluding 9090)");
  }
  if (!Array.isArray(raw.lanes) || !raw.lanes.length || raw.lanes.length > 24) {
    throw new RangeError("lanes must be 1..24 items");
  }
  const seenIds = new Set<string>(), seenUpper = new Set<string>();
  const seenPorts = new Set<number>([mixedPort, 9090]);
  const lanes: EgressLane[] = raw.lanes.map((item) => {
    const l = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const id = String(l.id ?? "").trim(), up = id.toUpperCase();
    if (!LANE_ID_RE.test(id) || RESERVED_TARGETS.has(up)) {
      throw new TypeError(`invalid lane id: ${id}`);
    }
    if (seenUpper.has(up)) throw new Error(`duplicate lane id: ${id}`);
    seenIds.add(id); seenUpper.add(up);
    const strategy = String(l.strategy ?? "url-test") as LaneStrategy;
    if (!STRATEGIES.has(strategy)) throw new TypeError(`invalid strategy for ${id}: ${strategy}`);
    const rawF = typeof l.filter === "string" ? l.filter : "";
    const rawE = typeof l.excludeFilter === "string" ? l.excludeFilter : "";
    if (/[\x00-\x1f\x7f]/.test(rawF) || /[\x00-\x1f\x7f]/.test(rawE)) {
      throw new TypeError(`ctrl char in filter of ${id}`);
    }
    const filter = rawF.trim() || undefined, excludeFilter = rawE.trim() || undefined;
    const intervalSec = l.intervalSec !== undefined ? Number(l.intervalSec) : 120;
    if (!Number.isInteger(intervalSec) || intervalSec < 10 || intervalSec > 3600) {
      throw new RangeError(`intervalSec for ${id} must be 10..3600`);
    }
    let localPort: number | undefined;
    if (l.localPort !== undefined && l.localPort !== null && l.localPort !== "") {
      localPort = Number(l.localPort);
      if (!Number.isInteger(localPort) || localPort < 21000 || localPort > 21099) {
        throw new RangeError(`localPort for ${id} must be inside isolated range 21000..21099`);
      }
      if (seenPorts.has(localPort)) throw new Error(`duplicate listener port: ${localPort}`);
      seenPorts.add(localPort);
    }
    let tunnelTarget: string | undefined;
    if (typeof l.tunnelTarget === "string" && l.tunnelTarget.trim()) {
      tunnelTarget = l.tunnelTarget.trim();
      const colon = tunnelTarget.lastIndexOf(":");
      const host = colon > 0 ? tunnelTarget.slice(0, colon) : "";
      const pStr = colon > 0 ? tunnelTarget.slice(colon + 1) : "";
      const port = /^[1-9]\d{0,4}$/.test(pStr) ? Number(pStr) : 0;
      if (!/^[A-Za-z0-9.-]+$/.test(host) || port < 1 || port > 65535 || isZone0Host(host)) {
        throw new Error(`Zone-0 violation: tunnelTarget for ${id} must be a public host:port`);
      }
      if (!localPort) throw new Error(`tunnelTarget for ${id} requires localPort`);
    }
    return {
      id, strategy, intervalSec, ...(filter ? { filter } : {}),
      ...(excludeFilter ? { excludeFilter } : {}),
      ...(localPort ? { localPort } : {}), ...(tunnelTarget ? { tunnelTarget } : {}),
    };
  });
  const validTargets = new Set<string>([...RESERVED_TARGETS, ...seenIds]);
  const defaultTarget = String(raw.defaultTarget ?? lanes[0]!.id);
  if (!validTargets.has(defaultTarget)) throw new Error(`unknown defaultTarget: ${defaultTarget}`);
  const rawRules = Array.isArray(raw.rules) ? raw.rules : [];
  if (rawRules.length > 200) throw new RangeError("rules capped at 200 entries");
  const rules: EgressRule[] = rawRules.map((item) => {
    const r = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const type = String(r.type ?? "") as RuleType, rawIn = String(r.match ?? "");
    const rawM = rawIn.trim();
    const match = type === "DOMAIN" || type === "DOMAIN-SUFFIX" ? rawM.replace(/\.$/, "") : rawM;
    const target = String(r.target ?? "").trim();
    if (!RULE_TYPES.has(type) || !match || rawM.includes("..") ||
      /[\x00-\x1f\x7f,#]/.test(rawIn) || /:\s/.test(rawM)) {
      throw new TypeError(`invalid rule: ${type},${rawM}`);
    }
    if (!validTargets.has(target)) throw new Error(`unknown rule target: ${target}`);
    if (type === "IP-CIDR") {
      const rng = parseIpv4Cidr(match);
      if (!rng) throw new TypeError(`invalid IPv4 CIDR: ${match}`);
      if (target !== "DIRECT" && cidrOverlapsZone0(rng)) {
        throw new Error(`Zone-0 violation: private/mesh CIDR ${match} cannot route to ${target}`);
      }
    } else if (target !== "DIRECT") {
      const low = rawM.toLowerCase().replace(/\.+$/, "");
      const badKw = !low || isZone0Host(low, true) ||
        RESERVED_KW_HOSTS.some((h) => h.includes(low)) || low.includes("localhost");
      if ((type === "DOMAIN" && isZone0Host(rawM, false)) ||
        (type === "DOMAIN-SUFFIX" && isZone0Host(rawM, true)) ||
        (type === "DOMAIN-KEYWORD" && badKw)) {
        throw new Error(`Zone-0 violation: local host rule ${rawM} cannot route to ${target}`);
      }
    }
    const comment = typeof r.comment === "string" && r.comment.trim()
      ? r.comment.trim().replace(/[\r\n]/g, " ").slice(0, 80) : undefined;
    return {
      type, match, target,
      ...(typeof r.noResolve === "boolean" ? { noResolve: r.noResolve } : {}),
      ...(comment ? { comment } : {}),
    };
  });
  return {
    version: 1, updatedAt: new Date().toISOString(),
    mixedPort, allowLanMixed: false, defaultTarget, lanes, rules,
  };
}

export const loadEgressPolicy = (dir: string): EgressPolicy => {
  try {
    return validateEgressPolicy(JSON.parse(readFileSync(join(dir, "egress-policy.json"), "utf8")));
  } catch { return defaultEgressPolicy(); }
};
export const saveEgressPolicy = (dataDir: string, input: unknown): EgressPolicy => {
  const policy = validateEgressPolicy(input);
  writeAtomicFile(join(dataDir, "egress-policy.json"), JSON.stringify(policy, null, 2));
  return policy;
};

export function compileMihomoYaml(
  policy: EgressPolicy,
  opts: { publicUrl: string; subUrl?: string; hasGeodata?: boolean; secret?: string },
): string {
  const pub = opts.publicUrl.replace(/\/+$/, ""), hasGeo = opts.hasGeodata ?? true;
  const listeners = policy.lanes.filter((l) => l.localPort).map((l) => l.tunnelTarget
    ? `  - { name: L_${l.id}, type: tunnel, port: ${l.localPort}, listen: 127.0.0.1, ` +
      `network: [tcp], target: ${JSON.stringify(l.tunnelTarget)}, proxy: ${l.id} }`
    : `  - { name: L_${l.id}, type: mixed, port: ${l.localPort}, listen: 127.0.0.1, ` +
      `proxy: ${l.id} }`);
  const groups = policy.lanes.map((l) => `  - { ` + [
    `name: ${l.id}`, `type: ${l.strategy}`, "use: [sub]",
    ...(l.filter ? [`filter: ${JSON.stringify(l.filter)}`] : []),
    ...(l.excludeFilter ? [`exclude-filter: ${JSON.stringify(l.excludeFilter)}`] : []),
    ...(l.strategy !== "select"
      ? ["url: https://www.gstatic.com/generate_204", `interval: ${l.intervalSec ?? 120}`] : []),
  ].join(", ") + ` }`);
  const userRules = policy.rules
    .filter((r) => hasGeo || (r.type !== "GEOSITE" && r.type !== "GEOIP"))
    .map((r) => {
    const nr = r.type === "IP-CIDR" || r.type === "GEOIP"
      ? (r.noResolve !== false ? ",no-resolve" : "") : "";
    return `  - ${JSON.stringify(`${r.type},${r.match},${r.target}${nr}`)}`;
  });
  return [
    "external-controller: 127.0.0.1:9090",
    ...(opts.secret ? [`secret: ${JSON.stringify(opts.secret)}`] : []),
    `mixed-port: ${policy.mixedPort}`, "bind-address: 127.0.0.1", "allow-lan: false",
    "mode: rule", "ipv6: false", ...(listeners.length ? ["listeners:", ...listeners] : []),
    "geodata-mode: true", "geox-url:",
    `  geoip: ${JSON.stringify(pub + "/enroll/bin/geoip.dat")}`,
    `  geosite: ${JSON.stringify(pub + "/enroll/bin/geosite.dat")}`,
    "dns:", "  enable: true", "  ipv6: false", "  default-nameserver: [223.5.5.5, 119.29.29.29]",
    "  nameserver: [https://doh.pub/dns-query, https://dns.alidns.com/dns-query]",
    "proxy-providers:", "  sub:", `    type: ${opts.subUrl ? "http" : "file"}`,
    "    path: ./sub.yaml",
    ...(opts.subUrl ? [`    url: ${JSON.stringify(opts.subUrl)}`, "    interval: 3600",
      "    health-check: { enable: true, url: https://www.gstatic.com/generate_204 }"] : []),
    "proxy-groups:", ...groups, "rules:",
    ...PROTECTED_DIRECT_CIDRS.map((cidr) => `  - "IP-CIDR,${cidr},DIRECT,no-resolve"`),
    '  - "DOMAIN,localhost,DIRECT"',
    ...Z0_SFX.map((s) => `  - "DOMAIN-SUFFIX,${s},DIRECT"`),
    ...(hasGeo ? ['  - "GEOSITE,private,DIRECT"', '  - "GEOSITE,category-ads-all,REJECT"'] : []),
    ...userRules,
    ...(hasGeo ? ['  - "GEOSITE,bilibili,DIRECT"', '  - "GEOSITE,steam@cn,DIRECT"',
      '  - "GEOSITE,microsoft@cn,DIRECT"', '  - "GEOSITE,apple@cn,DIRECT"',
      '  - "GEOSITE,cn,DIRECT"', '  - "GEOIP,CN,DIRECT,no-resolve"'] : []),
    `  - ${JSON.stringify(`MATCH,${policy.defaultTarget}`)}`, "",
  ].join("\n");
}
