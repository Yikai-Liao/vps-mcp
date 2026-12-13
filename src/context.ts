import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { resolveTargetPath } from "./config.ts";
import { type TargetTransport, shellPathExpr, shellQuote } from "./transport.ts";

/**
 * Authoritative resolver for per-VPS AGENTS.md chains and Skill catalogs.
 *
 * Invariants:
 * - Always reads directly from the target VPS filesystem via TargetTransport.
 * - Uses per-call random boundary markers so file content cannot forge entries.
 * - Enforces both lexical and realpath containment inside a skill's directory.
 */

export interface AgentsFile {
  path: string;
  content: string;
}

export interface AgentsResult {
  target: string;
  cwd: string;
  files: AgentsFile[];
}

export interface SkillSummary {
  name: string;
  description: string;
  dir: string;
  skillFile: string;
}

export interface SkillDocument {
  target: string;
  name: string;
  dir: string;
  path: string;
  content: string;
}

const MAX_AGENTS_FILE_CHARS = 24_000;

function parseSkillFrontmatter(raw: string, fallbackName: string): { name: string; description: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) {
    const firstLine = raw
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("#"));
    return { name: fallbackName, description: firstLine ?? "" };
  }
  const fm = match[1]!;
  const nameMatch = fm.match(/^name:\s*(.+)$/m);
  const descMatch = fm.match(/^description:\s*(.+)$/m);
  const stripQuotes = (s: string) => s.trim().replace(/^["']|["']$/g, "");
  return {
    name: nameMatch ? stripQuotes(nameMatch[1]!) : fallbackName,
    description: descMatch ? stripQuotes(descMatch[1]!) : "",
  };
}

export class ContextResolver {
  async readAgents(transport: TargetTransport, cwd?: string): Promise<AgentsResult> {
    const resolvedCwd = resolveTargetPath(transport.config, cwd ?? transport.config.defaultCwd);
    const marker = `___VPS_MCP_BOUNDARY_${randomUUID()}___`;
    const script = [
      `dir=${shellPathExpr(resolvedCwd)}`,
      'if [ ! -d "$dir" ]; then dir="$(dirname -- "$dir")"; fi',
      'if [ -d "$dir" ]; then dir="$(cd -- "$dir" 2>/dev/null && pwd || printf %s "$dir")"; fi',
      'declare -a rev_paths=()',
      'cur="$dir"',
      'while true; do',
      '  if [ -f "$cur/AGENTS.md" ]; then rev_paths+=("$cur/AGENTS.md"); fi',
      '  if [ "$cur" = "/" ] || [ -z "$cur" ]; then break; fi',
      '  parent="$(dirname -- "$cur")"',
      '  if [ "$parent" = "$cur" ]; then break; fi',
      '  cur="$parent"',
      'done',
      'declare -a ordered=()',
      'has_home=0',
      'for ((i=${#rev_paths[@]}-1; i>=0; i--)); do',
      '  p="${rev_paths[$i]}"',
      '  ordered+=("$p")',
      '  if [ -n "$HOME" ] && [ "$p" = "$HOME/AGENTS.md" ]; then has_home=1; fi',
      'done',
      'if [ "$has_home" -eq 0 ] && [ -n "$HOME" ] && [ -f "$HOME/AGENTS.md" ]; then',
      '  ordered=("$HOME/AGENTS.md" "${ordered[@]}")',
      'fi',
      'for p in "${ordered[@]}"; do',
      `  printf '%s%s\n' ${shellQuote(marker)} "$p"`,
      '  cat -- "$p"',
      '  printf "\n"',
      'done',
    ].join("\n");

    const res = await transport.exec(script, { cwd: transport.config.defaultCwd, timeoutSec: 10 });
    const files: AgentsFile[] = [];
    if (res.stdout.includes(marker)) {
      const chunks = res.stdout.split(marker).slice(1);
      for (const chunk of chunks) {
        const nl = chunk.indexOf("\n");
        if (nl === -1) continue;
        const filePath = chunk.slice(0, nl).trim();
        let content = chunk.slice(nl + 1).trimEnd();
        if (content.length > MAX_AGENTS_FILE_CHARS) {
          content = `${content.slice(0, MAX_AGENTS_FILE_CHARS)}\n...[truncated]`;
        }
        files.push({ path: filePath, content });
      }
    }
    return { target: transport.config.name, cwd: resolvedCwd, files };
  }

  async listSkills(transport: TargetTransport, cwd?: string): Promise<SkillSummary[]> {
    const resolvedCwd = resolveTargetPath(transport.config, cwd ?? transport.config.defaultCwd);
    const marker = `___VPS_MCP_SKILL_${randomUUID()}___`;
    const extraDirs = (transport.config.skillDirs ?? []).map(shellPathExpr).join(" ");
    const script = [
      `cwd=${shellPathExpr(resolvedCwd)}`,
      'if [ ! -d "$cwd" ]; then cwd="$(dirname -- "$cwd")"; fi',
      'if [ -d "$cwd" ]; then cwd="$(cd -- "$cwd" 2>/dev/null && pwd || printf %s "$cwd")"; fi',
      'declare -a dirs=()',
      'cur="$cwd"',
      'while true; do',
      '  if [ -d "$cur/.agents/skills" ]; then dirs+=("$cur/.agents/skills"); fi',
      '  if [ "$cur" = "/" ] || [ -z "$cur" ]; then break; fi',
      '  parent="$(dirname -- "$cur")"',
      '  if [ "$parent" = "$cur" ]; then break; fi',
      '  cur="$parent"',
      'done',
      `dirs+=("$HOME/.pi/agent/skills" "$HOME/.agents/skills" ${extraDirs})`,
      'for d in "${dirs[@]}"; do',
      '  [ -n "$d" ] && [ -d "$d" ] || continue',
      '  for f in "$d"/*/SKILL.md; do',
      '    [ -f "$f" ] || continue',
      `    printf '%s%s\n' ${shellQuote(marker)} "$f"`,
      '    head -n 30 -- "$f"',
      '    printf "\n"',
      '  done',
      'done',
    ].join("\n");

    const res = await transport.exec(script, { cwd: transport.config.defaultCwd, timeoutSec: 10 });
    const seen = new Set<string>();
    const skills: SkillSummary[] = [];
    if (!res.stdout.includes(marker)) return skills;

    for (const chunk of res.stdout.split(marker).slice(1)) {
      const nl = chunk.indexOf("\n");
      if (nl === -1) continue;
      const skillFile = chunk.slice(0, nl).trim();
      const head = chunk.slice(nl + 1);
      const dir = posix.dirname(skillFile);
      const fallbackName = posix.basename(dir);
      const parsed = parseSkillFrontmatter(head, fallbackName);
      if (seen.has(parsed.name)) continue;
      seen.add(parsed.name);
      skills.push({
        name: parsed.name,
        description: parsed.description,
        dir,
        skillFile,
      });
    }
    return skills;
  }

  async readSkill(
    transport: TargetTransport,
    name: string,
    relPath?: string,
    cwd?: string,
  ): Promise<SkillDocument> {
    const skills = await this.listSkills(transport, cwd);
    const found = skills.find((s) => s.name === name);
    if (!found) {
      const available = skills.map((s) => s.name).join(", ") || "(none)";
      throw new Error(
        `Skill "${name}" not found on target "${transport.config.name}". Available: [${available}]`,
      );
    }

    let targetFile = found.skillFile;
    if (relPath !== undefined && relPath !== "") {
      if (relPath.startsWith("/") || relPath.startsWith("~")) {
        throw new Error(`Invalid skill reference path "${relPath}": must be relative to skill directory`);
      }
      const normalized = posix.normalize(relPath);
      if (normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
        throw new Error(`Invalid skill reference path "${relPath}": must stay inside skill directory`);
      }
      targetFile = posix.join(found.dir, normalized);

      // Verify realpath containment on target to prevent symlink escapes.
      const checkRes = await transport.exec(
        `base="$(realpath -e -- ${shellPathExpr(found.dir)})" && tgt="$(realpath -e -- ${shellPathExpr(targetFile)})" && case "$tgt" in "$base"|"$base"/*) printf OK ;; *) exit 42 ;; esac`,
        { cwd: transport.config.defaultCwd, timeoutSec: 8 },
      );
      if (checkRes.exitCode !== 0 || checkRes.stdout.trim() !== "OK") {
        throw new Error(`Skill reference path "${relPath}" escapes skill directory or does not exist`);
      }
    }

    const res = await transport.readFile(targetFile, { limit: 2000 });
    return {
      target: transport.config.name,
      name: found.name,
      dir: found.dir,
      path: res.path,
      content: res.content,
    };
  }
}
