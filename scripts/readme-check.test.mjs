import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkReadme, stripCodeFences, main } from "./readme-check.mjs";

const GOOD = `# my-tool

A small command-line tool that checks your website for broken links in seconds.

![Screenshot of the report](docs/report.png)

## Quick start

\`\`\`bash
npx my-tool https://example.com
\`\`\`

## Usage

Run it with a URL. It prints every broken link and the page where it was found.
You can also pass a sitemap, a list of pages, or a local folder of HTML files.
The tool exits with code 1 when it finds a broken link, so you can use it in CI.

## License

MIT. See [LICENSE](LICENSE).
`;

const existsAll = () => true;
const byId = (report, id) => report.results.find((r) => r.id === id);

test("a complete README scores 100", () => {
  const report = checkReadme(GOOD, { exists: existsAll });
  assert.equal(report.score, 100, JSON.stringify(report.results.filter((r) => !r.ok)));
  assert.ok(report.results.every((r) => r.fix === null));
});

test("missing title, description and sections are reported with fixes", () => {
  const report = checkReadme("Some text only.\n", { exists: existsAll });
  for (const id of ["title", "quick-start", "code-block", "usage", "license"]) {
    const r = byId(report, id);
    assert.equal(r.ok, false, id);
    assert.ok(r.fix.length > 10, id);
  }
  assert.ok(report.score < 50);
});

test("badges and images under the title do not count as the description", () => {
  const md = "# x\n\n[![CI](https://x/badge.svg)](https://x)\n![logo](logo.png)\n\n## Install\n";
  assert.equal(byId(checkReadme(md, { exists: existsAll }), "description").ok, false);
});

test("a too-long first paragraph fails with a shorten hint", () => {
  const md = `# x\n\n${"word ".repeat(80)}\n`;
  const r = byId(checkReadme(md, { exists: existsAll }), "description");
  assert.equal(r.ok, false);
  assert.match(r.fix, /Shorten/);
});

test("leftover placeholders are listed once each", () => {
  const open = "{{";
  const md = GOOD + `\n${open}REPO_NAME}} and ${open} REPO_NAME }} and ${open}YEAR}}\n`;
  const r = byId(checkReadme(md, { exists: existsAll }), "placeholders");
  assert.equal(r.ok, false);
  assert.match(r.message, /\{\{REPO_NAME\}\}/);
  assert.match(r.message, /\{\{YEAR\}\}/);
});

test("broken relative links fail; web links, anchors and mailto are ignored", () => {
  const md = GOOD + "\n[a](docs/missing.md) [b](https://example.com) [c](#usage) [d](mailto:a@b.c) [e](LICENSE#L1)\n";
  const exists = (p) => !p.replace(/\\/g, "/").endsWith("docs/missing.md");
  const r = byId(checkReadme(md, { exists }), "relative-links");
  assert.equal(r.ok, false);
  assert.match(r.message, /docs\/missing\.md/);
  assert.doesNotMatch(r.message, /LICENSE|example\.com|mailto/);
});

test("images without alt text fail, for markdown and html", () => {
  const md = GOOD + '\n![](a.png)\n<img src="b.png">\n<img src="c.png" alt="ok">\n';
  const r = byId(checkReadme(md, { exists: existsAll }), "image-alt");
  assert.equal(r.ok, false);
  assert.match(r.message, /a\.png/);
  assert.match(r.message, /b\.png/);
  assert.doesNotMatch(r.message, /c\.png/);
});

test("headings and links inside code fences are ignored", () => {
  const md = "# x\n\n```md\n## Usage\n[a](missing.md)\n```\n";
  const report = checkReadme(md, { exists: () => false });
  assert.equal(byId(report, "usage").ok, false);
  assert.equal(byId(report, "relative-links").ok, true);
  assert.doesNotMatch(stripCodeFences(md), /Usage/);
});

test("CLI: exit codes and JSON output", () => {
  const logs = [];
  const out = { log: (s) => logs.push(s), error: (s) => logs.push(s) };
  assert.equal(main(["no-such-file.md"], out), 2);
  assert.equal(main(["--min", "abc"], out), 2);
  assert.equal(main(["--help"], out), 0);
  logs.length = 0;
  const dir = mkdtempSync(join(tmpdir(), "readme-check-"));
  const file = join(dir, "README.md");
  writeFileSync(file, GOOD);
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "docs", "report.png"), "");
  writeFileSync(join(dir, "LICENSE"), "MIT");
  const code = main([file, "--json", "--min", "0"], out);
  rmSync(dir, { recursive: true, force: true });
  assert.equal(code, 0);
  const parsed = JSON.parse(logs[0]);
  assert.equal(typeof parsed.score, "number");
  assert.equal(parsed.passed, true);
});

test("placeholders in code, inline code and comments are allowed; links in comments are ignored", () => {
  const open = "{{";
  const md = GOOD + `\nUse \`${open}REPO_NAME}}\` in your files.\n\n\`\`\`text\n${open}YEAR}}\n\`\`\`\n<!-- ${open}AUTHOR}} see [x](docs/nope.md) -->\n`;
  const report = checkReadme(md, { exists: (p) => !p.replace(/\\/g, "/").endsWith("docs/nope.md") });
  assert.equal(byId(report, "placeholders").ok, true);
  assert.equal(byId(report, "relative-links").ok, true);
});

test("code fences: longer fences, unclosed blocks and indented blocks", () => {
  const four = "# x\n\n````md\n```\n## Usage\n```\n[a](gone.md)\n````\n";
  const r1 = checkReadme(four, { exists: () => false });
  assert.equal(byId(r1, "usage").ok, false);
  assert.equal(byId(r1, "relative-links").ok, true);
  const unclosed = "# x\n\n```\n## Usage\n";
  assert.equal(byId(checkReadme(unclosed, { exists: existsAll }), "usage").ok, false);
  const indented = "# x\n\n1. Step:\n\n   ```bash\n   [a](gone.md)\n   ```\n";
  const r3 = checkReadme(indented, { exists: () => false });
  assert.equal(byId(r3, "code-block").ok, true);
  assert.equal(byId(r3, "relative-links").ok, true);
  const crlf = "# x\r\n\r\n```\r\n## Usage\r\n```\r\n";
  assert.equal(byId(checkReadme(crlf, { exists: existsAll }), "usage").ok, false);
});

test("comments do not count as headings, description or words", () => {
  const md = "# x\n\n<!-- badges: start, see the CI workflow -->\n\n<!--\n## Usage\n## License\n" + "word ".repeat(100) + "\n-->\n";
  const report = checkReadme(md, { exists: existsAll });
  assert.equal(byId(report, "description").ok, false);
  assert.equal(byId(report, "usage").ok, false);
  assert.equal(byId(report, "license").ok, false);
  assert.equal(byId(report, "length").ok, false);
});

test("other title styles are recognised", () => {
  assert.equal(byId(checkReadme("Tool\n====\n", {}), "title").ok, true);
  assert.equal(byId(checkReadme('<h1 align="center">Tool</h1>\n', {}), "title").ok, true);
  assert.match(byId(checkReadme("# Tools for C#\n", {}), "title").message, /C#/);
});

test("links: root-relative, parentheses, titles, reference links and bad escapes", () => {
  const md = GOOD + '\n[a](/LICENSE) [b](docs/a_(b).md) [c](docs/t.md "Title") [d][ref] [e](100%.md)\n\n[ref]: gone.md\n';
  const exists = (p) => {
    const n = p.replace(/\\/g, "/");
    return n === "/repo/LICENSE" || n.endsWith("docs/a_(b).md") || n.endsWith("docs/t.md") || n.endsWith("/README-dir/LICENSE") || n.endsWith("docs/report.png");
  };
  const r = byId(checkReadme(md, { baseDir: "/repo/README-dir", root: "/repo", exists }), "relative-links");
  assert.equal(r.ok, false);
  assert.match(r.message, /gone\.md/);
  assert.match(r.message, /100%\.md/);
  assert.doesNotMatch(r.message, /LICENSE|a_\(b\)|t\.md/);
});

test("TODO notes and placeholders fail the check whatever the score", () => {
  const md = GOOD + "\n- TODO: write this.\n";
  const report = checkReadme(md, { exists: existsAll });
  assert.ok(report.score >= 80);
  assert.deepEqual(report.blockers, ["todo"]);
  assert.equal(checkReadme(GOOD + "\nUse `TODO` markers.\n", { exists: existsAll }).blockers.length, 0);
});

test("CLI: rejects an empty --min and two files", () => {
  const out = { log() {}, error() {} };
  assert.equal(main(["--min="], out), 2);
  assert.equal(main(["a.md", "b.md"], out), 2);
});
