import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

// v0.6: one runtime pool, including Workspace, Code Mode and external jobs.
// 6000 is a design signal; 7000 is the agreed hard ceiling. Keep the breakdown visible.
const MAX_COL = 100;
const TARGET = 6000;
const MAX_TOTAL_LINES = 7000;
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
console.log(`CORE RUNTIME LINES:          ${coreTotal}`);
console.log(`CONTROL PLANE LINES:         ${controlTotal}`);
console.log(`TOTAL RUNTIME LINES:         ${total} / ${MAX_TOTAL_LINES}`);
if (total > MAX_TOTAL_LINES) {
  violations.push(`runtime lines ${total} exceed hard ceiling ${MAX_TOTAL_LINES}`);
} else if (total > TARGET) {
  console.warn(`Above design target ${TARGET}: review shared operations and duplication.`);
}
if (violations.length > 0) {
  console.error("BUDGET CHECK FAILED:\n" + violations.join("\n"));
  process.exit(1);
}
console.log("BUDGET CHECK PASSED");
