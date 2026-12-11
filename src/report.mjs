// Weekly report from the ledger: Markdown for people, JSON for scripts.
// Weeks are ISO weeks (Monday to Sunday) in UTC.

import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { effectiveRecords, safeText } from "./ledger.mjs";
import { formatUsd, nanoToUsd, usdToNano } from "./money.mjs";

const DAY = 86_400_000;
const CAP_REASONS = new Set(["monthly cap", "daily cap"]);

/** ISO week of a date: { year, week }. */
export function isoWeek(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dow = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dow);
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  return { year: d.getUTCFullYear(), week: Math.ceil(((d - yearStart) / DAY + 1) / 7) };
}

/** Monday 00:00 UTC of an ISO week. */
export function weekStart(year, week) {
  const jan4 = Date.UTC(year, 0, 4);
  const dow = new Date(jan4).getUTCDay() || 7;
  return new Date(jan4 - (dow - 1) * DAY + (week - 1) * 7 * DAY);
}

export function weekLabel({ year, week }) {
  return `${year}-W${String(week).padStart(2, "0")}`;
}

/** Parse "2026-W50", "this" or "last" (relative to `now`). */
export function parseWeek(text, now = new Date()) {
  if (!text || text === "last") return isoWeek(new Date(now.getTime() - 7 * DAY));
  if (text === "this") return isoWeek(now);
  const m = /^(\d{4})-W(\d{1,2})$/.exec(text);
  if (!m) throw new Error(`Week must look like 2026-W50, "this" or "last" (got "${String(text).slice(0, 40)}")`);
  const w = { year: Number(m[1]), week: Number(m[2]) };
  const check = isoWeek(weekStart(w.year, w.week));
  if (w.week < 1 || check.year !== w.year || check.week !== w.week) throw new Error(`${text} is not a week of ${w.year}`);
  return w;
}

function bump(map, key, init) {
  if (!map.has(key)) map.set(key, init());
  return map.get(key);
}

/** Collect the numbers for one week. */
export function buildReport(cfg, records, w) {
  const from = weekStart(w.year, w.week);
  const to = new Date(from.getTime() + 7 * DAY);
  const lastDay = new Date(to.getTime() - 1);
  const monthStart = new Date(Date.UTC(lastDay.getUTCFullYear(), lastDay.getUTCMonth(), 1));

  const projects = new Map();
  for (const [name, p] of Object.entries(cfg.projects)) {
    projects.set(name, { name, spentNano: 0, requests: 0, paid: 0, local: 0, fallback: 0, blocked: 0, rejected: 0, estimated: 0, savedNano: 0, monthToDateNano: 0, monthlyCapNano: usdToNano(p.monthlyUsd) });
  }
  const models = new Map();
  const members = new Map();

  for (const r of records) {
    const t = new Date(r.ts).getTime();
    if (!Number.isFinite(t)) continue;
    if (r.project && r.type === "request" && t >= monthStart.getTime() && t < to.getTime()) {
      const p = projects.get(r.project);
      if (p) p.monthToDateNano += r.costNano ?? 0;
    }
    if (t < from.getTime() || t >= to.getTime()) continue;

    if (r.project) {
      const p = bump(projects, r.project, () => ({ name: r.project, spentNano: 0, requests: 0, paid: 0, local: 0, fallback: 0, blocked: 0, rejected: 0, estimated: 0, savedNano: 0, monthToDateNano: 0, monthlyCapNano: null }));
      if (r.type === "blocked") {
        if (CAP_REASONS.has(r.reason)) p.blocked++;
        continue;
      }
      if (r.type === "rejected") {
        p.rejected++;
        continue;
      }
      if (r.type !== "request") continue;
      p.requests++;
      p.spentNano += r.costNano ?? 0;
      p.savedNano += r.savedNano ?? 0;
      if (r.estimated) p.estimated++;
      if (r.route === "local") p.local++;
      else if (r.route === "fallback") p.fallback++;
      else p.paid++;
      const key = `${r.route === "local" ? r.servedModel ?? r.model : r.model}|${r.route}`;
      const m = bump(models, key, () => ({ model: r.route === "local" ? r.servedModel ?? r.model : r.model, route: r.route, requests: 0, input: 0, output: 0, costNano: 0 }));
      m.requests++;
      m.input += (r.input ?? 0) + (r.cacheRead ?? 0) + (r.cacheWrite ?? 0);
      m.output += r.output ?? 0;
      m.costNano += r.costNano ?? 0;
    } else if (r.member && (r.type === "request" || r.type === "blocked")) {
      const m = bump(members, r.member, () => ({ member: r.member, requests: 0, input: 0, output: 0, busy: 0 }));
      if (r.type === "blocked") m.busy++;
      else {
        m.requests++;
        m.input += r.input ?? 0;
        m.output += r.output ?? 0;
      }
    }
  }

  const projectList = [...projects.values()].sort((a, b) => b.spentNano - a.spentNano || a.name.localeCompare(b.name));
  const modelList = [...models.values()].sort((a, b) => b.costNano - a.costNano || b.requests - a.requests);
  const memberList = [...members.values()].sort((a, b) => b.requests - a.requests || a.member.localeCompare(b.member));
  const totals = projectList.reduce(
    (t, p) => ({ spentNano: t.spentNano + p.spentNano, savedNano: t.savedNano + p.savedNano, requests: t.requests + p.requests, local: t.local + p.local, blocked: t.blocked + p.blocked, rejected: t.rejected + p.rejected, estimated: t.estimated + p.estimated }),
    { spentNano: 0, savedNano: 0, requests: 0, local: 0, blocked: 0, rejected: 0, estimated: 0 },
  );
  return { week: weekLabel(w), from: from.toISOString().slice(0, 10), to: new Date(to.getTime() - DAY).toISOString().slice(0, 10), monthOf: monthStart.toISOString().slice(0, 7), projects: projectList, models: modelList, members: memberList, totals };
}

/** Text safe for one Markdown table cell. */
function cell(v) {
  return safeText(v, 100).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/[<>]/g, (c) => (c === "<" ? "&lt;" : "&gt;"));
}

function pct(part, whole) {
  if (!whole) return "-";
  return `${Math.round((part / whole) * 100)}%`;
}

/** Markdown version of a report. */
export function renderMarkdown(rep) {
  const L = [];
  L.push(`# LLM cost report ${rep.week}`, "");
  L.push(`${rep.from} to ${rep.to} (UTC). Total spent: **${formatUsd(rep.totals.spentNano)}** on ${rep.totals.requests} requests. Sent to the local model: ${rep.totals.local} (estimated saving ${formatUsd(rep.totals.savedNano)}). Blocked by a cap: ${rep.totals.blocked}.${rep.totals.rejected ? ` Rejected (no price, or a request the proxy cannot price): ${rep.totals.rejected}.` : ""}`, "");
  L.push("## Projects", "");
  L.push(`| Project | Spent this week | Month to date (${rep.monthOf}) | Monthly cap | Cap used | Requests | Local | Blocked | Rejected |`);
  L.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const p of rep.projects) {
    L.push(`| ${cell(p.name)} | ${formatUsd(p.spentNano)} | ${formatUsd(p.monthToDateNano)} | ${p.monthlyCapNano === null ? "-" : formatUsd(p.monthlyCapNano)} | ${pct(p.monthToDateNano, p.monthlyCapNano)} | ${p.requests} | ${p.local} | ${p.blocked} | ${p.rejected} |`);
  }
  L.push("");
  L.push("## Models", "");
  if (!rep.models.length) L.push("No requests this week.");
  else {
    L.push("| Model | Route | Requests | Input tokens | Output tokens | Cost |");
    L.push("|---|---|---:|---:|---:|---:|");
    for (const m of rep.models) L.push(`| ${cell(m.model)} | ${cell(m.route)} | ${m.requests} | ${m.input} | ${m.output} | ${formatUsd(m.costNano)} |`);
  }
  L.push("");
  if (rep.members.length) {
    L.push("## Shared Ollama", "");
    L.push("| Member | Requests | Input tokens | Output tokens | Turned away (busy) |");
    L.push("|---|---:|---:|---:|---:|");
    for (const m of rep.members) L.push(`| ${cell(m.member)} | ${m.requests} | ${m.input} | ${m.output} | ${m.busy} |`);
    L.push("");
  }
  L.push("## Notes", "");
  L.push(`- Costs use the prices in your config file. ${rep.totals.estimated} request(s) had no final usage from the provider (for example a cut stream, or a request still running when the proxy stopped) and were counted at their worst-case cost.`);
  L.push("- The saving is what the local requests would have cost at the paid model's price, using the local model's token counts.");
  return L.join("\n") + "\n";
}

/** JSON version (USD numbers instead of nano-dollars). */
export function renderJson(rep) {
  const usd = (o) => {
    const out = {};
    for (const [k, v] of Object.entries(o)) {
      if (k.endsWith("Nano")) out[k.slice(0, -4) + "Usd"] = v === null ? null : nanoToUsd(v);
      else out[k] = v;
    }
    return out;
  };
  return JSON.stringify({ ...rep, projects: rep.projects.map(usd), models: rep.models.map(usd), totals: usd(rep.totals) }, null, 2) + "\n";
}

/**
 * Write the reports for finished weeks that are not there yet: from the week of the first
 * ledger record up to last week, at most the last `maxWeeks`. A week is skipped while a request
 * that started before its end (`notBefore`, a time in ms) is still running. Returns the paths written.
 * Does nothing while the ledger is empty.
 */
export function writeMissingReports(cfg, ledger, now = new Date(), { maxWeeks = 8, openRids = new Set(), notBefore = Infinity } = {}) {
  const thisWeekStart = weekStart(isoWeek(now).year, isoWeek(now).week).getTime();
  const records = effectiveRecords(ledger.read({ since: new Date(thisWeekStart - maxWeeks * 7 * DAY) }), openRids);
  if (!records.length) return [];
  let first = Infinity;
  for (const r of records) {
    const t = new Date(r.ts).getTime();
    if (t < first) first = t;
  }
  if (!Number.isFinite(first)) return [];
  const written = [];
  const thisWeek = isoWeek(now);
  const thisStart = weekStart(thisWeek.year, thisWeek.week).getTime();
  for (let i = maxWeeks; i >= 1; i--) {
    const start = thisStart - i * 7 * DAY;
    if (start + 7 * DAY <= first) continue; // before any record
    if (start + 7 * DAY > notBefore) continue; // a request that started in this week is still running
    const w = isoWeek(new Date(start));
    const file = join(cfg.reportDir, `${weekLabel(w)}.md`);
    if (existsSync(file)) continue;
    mkdirSync(cfg.reportDir, { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, renderMarkdown(buildReport(cfg, records, w)));
    renameSync(tmp, file);
    written.push(file);
  }
  return written;
}
