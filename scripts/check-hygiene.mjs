#!/usr/bin/env node
/**
 * Open-source & Store Hygiene Check for Agenda.
 * Ensures zero hardcoded personal tailnet URLs, tokens, or secrets are committed.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const IGNORE_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".expo",
  ".vite",
  "data",
]);

const FORBIDDEN_PATTERNS = [
  { name: "Personal tailnet domain", re: /\b[a-z0-9-]+\.tail[0-9a-f]{5,}\.ts\.net\b/i },
  { name: "Personal homelab hostname", re: /meu-homelab/i },
  { name: "Tailscale auth key", re: /\btskey-[a-z0-9-]{10,}/i },
  { name: "GitHub PAT", re: /\bgh[pousr]_[A-Za-z0-9]{20,}/ },
  { name: "Generic OpenAI/Anthropic key", re: /\bsk-(proj-|ant-)?[A-Za-z0-9]{20,}/ },
  { name: "Private key PEM block", re: /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

const violations = [];

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (IGNORE_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const rel = relative(ROOT, full);
    if (rel === join("mobile", "ios") || rel === join("mobile", "android")) continue;
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full);
      continue;
    }
    if (st.size > 1_000_000) continue;
    if (rel === "scripts/check-hygiene.mjs" || rel === "package-lock.json") continue;
    let content;
    try {
      content = readFileSync(full, "utf8");
    } catch {
      continue;
    }
    const lines = content.split(/\r?\n/);
    lines.forEach((line, idx) => {
      for (const rule of FORBIDDEN_PATTERNS) {
        if (rule.re.test(line)) {
          violations.push(`${rel}:${idx + 1} [${rule.name}]`);
        }
      }
    });
  }
}

walk(ROOT);

if (violations.length > 0) {
  console.error("Hygiene check FAILED:\n" + violations.map((v) => `  - ${v}`).join("\n"));
  process.exit(1);
}

console.log("Hygiene check passed: zero personal tailnet URLs or secrets found.");
