#!/usr/bin/env node
// readme-check: score a README against a short checklist and print exact fixes.
// Zero dependencies. Node.js 22+.

import { readFileSync, existsSync, realpathSync } from "node:fs";
import { dirname, resolve, join, relative, isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SECTION_PATTERNS = {
  quickStart: /\b(install(ation|ing)?|quick ?start|getting started|setup|set up)\b/i,
  usage: /\b(usage|examples?|how to use)\b/i,
  license: /\blicen[cs]e\b/i,
};
const PLACEHOLDER_RE = /\{\{\s*[A-Z0-9_]+\s*\}\}/g;
const TODO_RE = /\bTODO\b/g;

/**
 * Remove fenced code blocks (``` or ~~~, any length, indented or not, closed or not).
 * Returns the remaining text and the number of blocks found.
 */
export function scanFences(text) {
  const out = [];
  let fence = null;
  let blocks = 0;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (!fence) {
      if (m && !(m[1][0] === "`" && m[2].includes("`"))) {
        fence = m[1];
        blocks++;
        // Keep a blank line in place of the block, so the text around it is not joined
        // (a "---" after a block must not turn the line before the block into a heading).
        out.push("");
        continue;
      }
      out.push(line);
    } else if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) {
      fence = null;
    }
  }
  return { text: out.join("\n"), blocks };
}

export function stripCodeFences(text) {
  return scanFences(text).text;
}

/** Remove HTML comments (author notes that readers never see). */
export function stripComments(text) {
  return text.replace(/<!--[\s\S]*?(-->|$)/g, "");
}

const INLINE_CODE_RE = /(`+)[^`\n]*?\1/g;

/**
 * Inline code shows its text as it is, so a link, image or "<!--" inside it is not markup.
 * Blank out the characters that would start markup; keep everything else.
 */
export function maskInlineCode(text) {
  return text.replace(INLINE_CODE_RE, (span) => span.replace(/[[\]()<>!]/g, " "));
}

/** What a reader sees: no code blocks and no comments. Inline code cannot hide markup. */
function visible(text) {
  return stripComments(maskInlineCode(stripCodeFences(text)));
}

/** Visible text without inline code either. */
function prose(text) {
  return visible(text).replace(INLINE_CODE_RE, "");
}

function headings(body) {
  const lines = body.split(/\r?\n/);
  const found = [];
  lines.forEach((line, i) => {
    const atx = line.match(/^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/);
    if (atx) return found.push({ level: atx[1].length, text: atx[2] });
    const setext = line.match(/^ {0,3}(=+|-+)\s*$/);
    const prev = lines[i - 1];
    if (setext && prev && prev.trim() && !/^\s*([-*+]|\d+\.)\s/.test(prev) && !/^ {0,3}#/.test(prev)) {
      found.push({ level: setext[1][0] === "=" ? 1 : 2, text: prev.trim() });
    }
  });
  for (const m of body.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    found.push({ level: Number(m[1]), text: m[2].replace(/<[^>]+>/g, "").trim() });
  }
  return found;
}

function firstDescription(body) {
  const lines = body.split(/\r?\n/);
  let start = lines.findIndex((l) => /^ {0,3}#\s+\S/.test(l) || /<h1\b/i.test(l));
  if (start !== -1 && /<h1\b/i.test(lines[start])) {
    while (start < lines.length - 1 && !/<\/h1>/i.test(lines[start])) start++;
  } else if (start === -1) {
    start = lines.findIndex((l, i) => i > 0 && /^ {0,3}=+\s*$/.test(l) && lines[i - 1].trim());
  }
  for (const raw of lines.slice(start + 1, start + 16)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#{1,6}\s/.test(line) || /^<h[1-6]\b/i.test(line)) return null;
    if (/^(=+|-+)$/.test(line)) continue;
    const rest = line
      .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, "")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/<img\b[^>]*>/gi, "")
      .replace(/<\/?(p|div|a|picture|source|br)\b[^>]*>/gi, "")
      .trim();
    if (!rest) continue;
    return rest.replace(/^>\s*/, "");
  }
  return null;
}

/** Read a link destination starting at body[i], allowing balanced parentheses and <...>. */
function readDestination(body, i) {
  while (body[i] === " " || body[i] === "\t") i++;
  if (body[i] === "<") {
    const end = body.indexOf(">", i);
    return end === -1 ? "" : body.slice(i + 1, end);
  }
  let depth = 0;
  let j = i;
  for (; j < body.length; j++) {
    const c = body[j];
    if (c === "\\") { j++; continue; }
    if (/\s/.test(c)) break;
    if (c === "(") depth++;
    else if (c === ")") {
      if (depth === 0) break;
      depth--;
    }
  }
  return body.slice(i, j);
}

function links(body) {
  const found = [];
  for (const m of body.matchAll(/(!?)\[((?:[^\][]|\[[^\]]*\])*)\]\(/g)) {
    found.push({ image: m[1] === "!", alt: m[2], target: readDestination(body, m.index + m[0].length) });
  }
  for (const m of body.matchAll(/^ {0,3}\[[^\]]+\]:\s*<?([^\s>]+)>?/gm)) {
    found.push({ image: false, alt: "", target: m[1] });
  }
  for (const m of body.matchAll(/<a\b([^>]*)>/gi)) {
    const href = m[1].match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (href) found.push({ image: false, alt: "", target: href[1] });
  }
  for (const m of body.matchAll(/<img\b([^>]*)>/gi)) {
    const src = m[1].match(/\bsrc\s*=\s*["']([^"']+)["']/i);
    const alt = m[1].match(/\balt\s*=\s*["']([^"']*)["']/i);
    found.push({ image: true, alt: alt ? alt[1] : "", target: src ? src[1] : "" });
  }
  return found;
}

function isLocal(target) {
  return target && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(target);
}

function safeDecode(p) {
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
}

/** The repository root: the nearest folder above `dir` that holds .git or package.json. */
export function findRoot(dir, exists = existsSync) {
  let current = resolve(dir);
  for (;;) {
    if (exists(join(current, ".git")) || exists(join(current, "package.json"))) return current;
    const parent = dirname(current);
    if (parent === current) return resolve(dir);
    current = parent;
  }
}

/**
 * Check README text.
 * @param {string} text
 * @param {{ baseDir?: string, root?: string, exists?: (path: string) => boolean }} [options]
 */
export function checkReadme(text, options = {}) {
  text = String(text).replace(/^\uFEFF/, "");
  const baseDir = options.baseDir ?? process.cwd();
  const exists = options.exists ?? existsSync;
  const root = options.root ?? findRoot(baseDir, exists);
  const { blocks } = scanFences(text);
  const body = visible(text);
  const hs = headings(body);
  const all = links(body);
  const results = [];
  const add = (id, weight, ok, message, fix, blocking = false) =>
    results.push({ id, weight, blocking, ok, message, fix: ok ? null : fix });

  const title = hs.find((h) => h.level === 1);
  add("title", 10, Boolean(title), title ? `Title: "${title.text}"` : "No top-level title",
    'Start the README with a "# Project name" line.');

  const desc = firstDescription(body);
  const descOk = Boolean(desc) && desc.length >= 20 && desc.length <= 250;
  add("description", 15, descOk,
    desc ? `One-line description (${desc.length} characters)` : "No description under the title",
    desc && desc.length > 250
      ? "Shorten the first paragraph to one sentence (under 250 characters)."
      : "Under the title, add one sentence (20 to 250 characters) that says what the project does and for whom.");

  const qs = hs.find((h) => SECTION_PATTERNS.quickStart.test(h.text));
  add("quick-start", 15, Boolean(qs), qs ? `Quick start section: "${qs.text}"` : "No install or quick start section",
    'Add a "## Quick start" section with the fewest steps needed to try the project.');

  add("code-block", 10, blocks > 0, blocks > 0 ? `${blocks} code block(s)` : "No code block",
    "Show the exact command or code to run in a fenced code block.");

  const usage = hs.find((h) => SECTION_PATTERNS.usage.test(h.text));
  add("usage", 10, Boolean(usage), usage ? `Usage section: "${usage.text}"` : "No usage or example section",
    'Add a "## Usage" section with one realistic example.');

  const license = hs.find((h) => SECTION_PATTERNS.license.test(h.text));
  add("license", 10, Boolean(license), license ? "License section present" : "No license section",
    'Add a "## License" section that names the license and links to the LICENSE file.');

  const proseText = prose(text);
  const placeholders = [...new Set(proseText.match(PLACEHOLDER_RE) ?? [])];
  add("placeholders", 10, placeholders.length === 0,
    placeholders.length ? `Leftover placeholders: ${placeholders.join(", ")}` : "No leftover placeholders",
    "Replace every placeholder in double curly braces with real text.", true);

  const todos = (proseText.match(TODO_RE) ?? []).length;
  add("todo", 0, todos === 0, todos ? `${todos} TODO note(s) left` : "No TODO notes left",
    'Write the missing text and remove every "TODO".', true);

  const broken = all
    .filter((l) => isLocal(l.target))
    .map((l) => safeDecode(l.target.split(/[?#]/)[0]))
    .filter((p) => {
      if (!p) return false;
      const full = p.startsWith("/") ? join(root, p) : resolve(baseDir, p);
      // A file outside the repository is not published with it, so the link breaks on GitHub.
      const rel = relative(resolve(root), resolve(full));
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return true;
      return !exists(full);
    });
  const uniqueBroken = [...new Set(broken)];
  add("relative-links", 10, uniqueBroken.length === 0,
    uniqueBroken.length ? `Broken relative links: ${uniqueBroken.join(", ")}` : "All relative links point to existing files",
    "Fix or remove links to files that do not exist in the repository.");

  const noAlt = all.filter((l) => l.image && !l.alt.trim()).map((l) => l.target || "(no src)");
  add("image-alt", 5, noAlt.length === 0,
    noAlt.length ? `Images without alt text: ${noAlt.join(", ")}` : "All images have alt text",
    "Describe every image in its alt text, for example: ![Screenshot of the report](docs/report.png).");

  const words = body.split(/\s+/).filter(Boolean).length;
  add("length", 5, words >= 80, `${words} words outside code blocks and comments`,
    "Explain a bit more: what problem it solves, and what the user gets (aim for at least 80 words).");

  const total = results.reduce((s, r) => s + r.weight, 0);
  const earned = results.reduce((s, r) => s + (r.ok ? r.weight : 0), 0);
  const blockers = results.filter((r) => r.blocking && !r.ok).map((r) => r.id);
  return { score: Math.round((earned / total) * 100), blockers, results };
}

function parseArgs(argv) {
  const opts = { file: null, min: 80, json: false, help: false };
  const readMin = (v) => {
    if (v === undefined || v.trim() === "" || !Number.isFinite(Number(v)) || Number(v) < 0 || Number(v) > 100) {
      throw new Error("--min must be a number from 0 to 100");
    }
    return Number(v);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--min") opts.min = readMin(argv[++i]);
    else if (a.startsWith("--min=")) opts.min = readMin(a.slice(6));
    else if (a.startsWith("-")) throw new Error(`Unknown option: ${a}`);
    else if (opts.file) throw new Error("Give one file at a time.");
    else opts.file = a;
  }
  opts.file ??= "README.md";
  return opts;
}

const HELP = `Usage: node scripts/readme-check.mjs [file] [--min 80] [--json]

Scores a README from 0 to 100 and lists what to fix.
  file      README to check (default: README.md)
  --min N   fail when the score is below N (default: 80)
  --json    print the result as JSON

The check also fails, whatever the score, when a placeholder in double
curly braces or a "TODO" note is left in the visible text.`;

export function main(argv = process.argv.slice(2), out = console) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    out.error(`${err.message}\n\n${HELP}`);
    return 2;
  }
  if (opts.help) {
    out.log(HELP);
    return 0;
  }
  const file = resolve(opts.file);
  if (!existsSync(file)) {
    out.error(`File not found: ${opts.file}`);
    return 2;
  }
  let text;
  try {
    // Notepad and some Windows editors start the file with a byte order mark.
    text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  } catch (err) {
    out.error(`Cannot read ${opts.file}: ${err.code ?? err.message}`);
    return 2;
  }
  const report = checkReadme(text, { baseDir: dirname(file), root: findRoot(dirname(file)) });
  const passed = report.score >= opts.min && report.blockers.length === 0;
  if (opts.json) {
    out.log(JSON.stringify({ file: opts.file, min: opts.min, passed, ...report }, null, 2));
  } else {
    out.log(`readme-check: ${opts.file}\n`);
    for (const r of report.results) {
      out.log(`${r.ok ? "PASS" : "FAIL"}  ${r.message}`);
      if (!r.ok) out.log(`      Fix: ${r.fix}`);
    }
    const why = report.blockers.length ? ` - must fix: ${report.blockers.join(", ")}` : "";
    out.log(`\nScore: ${report.score}/100 (minimum ${opts.min}) - ${passed ? "passed" : "failed"}${why}`);
  }
  return passed ? 0 : 1;
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = main();
