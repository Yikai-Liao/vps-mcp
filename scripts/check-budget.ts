import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

// Budget v0.5 (versioned from v0.4 MAX_TOTAL_LINES = 3050; baseline 7a3bc55 was 3,389 / 3,050).
// Preserves MAX_CORE_LINES = 3050 on all core MCP + Bun Agent + Scheme A Mesh modules, while
// adding an explicit 1,000-line budget for the v0.5 Zone-0/1/2 Net Policy, Mihomo Agent Net
// driver, and Zero-CDN LAN-Rescue /fleet Web Control Plane authorized by the user.
const MAX_COL = 100;
const MAX_CORE_LINES = 3050;
const MAX_CONTROL_PLANE_LINES = 1000;
const MAX_TOTAL_LINES = MAX_CORE_LINES + MAX_CONTROL_PLANE_LINES;
const CONTROL_PLANE_FILES = new Set(["agent-net.ts", "enroll.ts", "net-policy.ts"]);

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walk(full, out);
    } else if (/\.(ts|sh)$/.test(entry) && entry !== "check-budget.ts") {
      out.push(full);
    }
  }
  return out;
}

const runtimeFiles = walk("src").sort();
const files = [...runtimeFiles, ...walk("scripts")].sort();
let coreTotal = 0, controlTotal = 0;
const violations: string[] = [];

for (const f of files) {
  const lines = readFileSync(f, "utf8").split("\n");
  const count = lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
  if (runtimeFiles.includes(f)) {
    if (CONTROL_PLANE_FILES.has(basename(f))) controlTotal += count;
    else coreTotal += count;
  }
  const over = lines
    .map((l, i) => ({ col: l.length, line: i + 1 }))
    .filter((x) => x.col > MAX_COL);
  if (over.length > 0) {
    violations.push(
      `${f}: ${over.length} lines > ${MAX_COL} cols (first: L${over[0]!.line}=${over[0]!.col})`,
    );
  }
  console.log(`${f.padEnd(28)} ${String(count).padStart(4)} lines  (>${MAX_COL}c: ${over.length})`);
}

const total = coreTotal + controlTotal;
console.log(`CORE RUNTIME LINES:          ${coreTotal} / ${MAX_CORE_LINES}`);
console.log(`CONTROL PLANE (v0.5) LINES:  ${controlTotal} / ${MAX_CONTROL_PLANE_LINES}`);
console.log(`TOTAL RUNTIME LINES:         ${total} / ${MAX_TOTAL_LINES}`);
if (coreTotal > MAX_CORE_LINES) {
  violations.push(`Core runtime lines ${coreTotal} exceeds v0.4 budget ${MAX_CORE_LINES}`);
}
if (controlTotal > MAX_CONTROL_PLANE_LINES) {
  violations.push(
    `Control-plane lines ${controlTotal} exceeds v0.5 budget ${MAX_CONTROL_PLANE_LINES}`,
  );
}
if (violations.length > 0) {
  console.error("BUDGET CHECK FAILED:\n" + violations.join("\n"));
  process.exit(1);
}
console.log("BUDGET CHECK PASSED");
