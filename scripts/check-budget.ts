import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const MAX_COL = 100;
const MAX_TOTAL_LINES = 3050;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walk(full, out);
    } else if (/\.(ts|go|sh)$/.test(entry) && !entry.endsWith("_test.go") && entry !== "check-budget.ts") {
      out.push(full);
    }
  }
  return out;
}

const runtimeFiles = [...walk("src"), ...walk("agent")].sort();
const files = [...runtimeFiles, ...walk("scripts")].sort();
let total = 0;
const violations: string[] = [];

for (const f of files) {
  const lines = readFileSync(f, "utf8").split("\n");
  const count = lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
  if (runtimeFiles.includes(f)) total += count;
  const over = lines
    .map((l, i) => ({ col: l.length, line: i + 1 }))
    .filter((x) => x.col > MAX_COL);
  if (over.length > 0) {
    violations.push(`${f}: ${over.length} lines > ${MAX_COL} cols (first: L${over[0].line}=${over[0].col})`);
  }
  console.log(`${f.padEnd(28)} ${String(count).padStart(4)} lines  (>${MAX_COL}c: ${over.length})`);
}

const gofmt = Bun.spawnSync(["gofmt", "-l", "agent"]);
const unformatted = gofmt.stdout.toString().trim();
if (unformatted) {
  violations.push("Unformatted Go files (run gofmt -w agent):\n" + unformatted);
}

console.log(`TOTAL RUNTIME LINES: ${total} / ${MAX_TOTAL_LINES}`);
if (total > MAX_TOTAL_LINES) {
  violations.push(`Total production lines ${total} exceeds budget ${MAX_TOTAL_LINES}`);
}
if (violations.length > 0) {
  console.error("BUDGET CHECK FAILED:\n" + violations.join("\n"));
  process.exit(1);
}
console.log("BUDGET CHECK PASSED");
