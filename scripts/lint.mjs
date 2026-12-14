import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const SRC_DIRS = [
  path.join(ROOT, "packages/sdk/src"),
  path.join(ROOT, "packages/ai-sdk/src"),
  path.join(ROOT, "tests"),
];

const errors = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".mjs")) {
      checkFile(full);
    }
  }
}

function checkFile(filePath) {
  const rel = path.relative(ROOT, filePath);
  const content = fs.readFileSync(filePath, "utf8");
  const lines = content.split("\n");

  lines.forEach((line, idx) => {
    const lineNo = idx + 1;
    if (line.includes("\u2014")) {
      errors.push(`${rel}:${lineNo}: em dash found (use '-' per AGENTS.md)`);
    }
    if (rel.startsWith("packages/")) {
      if (/\bconsole\.(log|debug|info|warn|error)\b/.test(line)) {
        errors.push(`${rel}:${lineNo}: console.* is forbidden in SDK library code`);
      }
      if (/:\s*any\b|\bas\s+any\b|<any>/.test(line) && !line.includes("flymyai-ai-schema-compat")) {
        errors.push(`${rel}:${lineNo}: explicit 'any' is forbidden (use 'unknown' or typed interfaces)`);
      }
      const relImport = line.match(/from\s+["'](\.[^"']+)["']/);
      if (relImport && !relImport[1].endsWith(".js")) {
        errors.push(`${rel}:${lineNo}: relative ESM import '${relImport[1]}' must end with '.js'`);
      }
    }
    if (rel.startsWith("tests/") && /\bconsole\.(log|debug)\b/.test(line)) {
      errors.push(`${rel}:${lineNo}: console.log/debug is forbidden in tests`);
    }
  });
}

for (const dir of SRC_DIRS) {
  if (fs.existsSync(dir)) {
    walk(dir);
  }
}

if (errors.length > 0) {
  process.stderr.write(`Lint failed (${errors.length} issue(s)):\n${errors.join("\n")}\n`);
  process.exit(1);
}
process.stdout.write("Lint passed (0 issues).\n");
