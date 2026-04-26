/**
 * Pure markdown renderer for `evolving retrospect` per spec §13.
 *
 * The Retrospector agent emits a structured `RetrospectorOutput`; this
 * module renders that into the human-review markdown artifact written
 * to `.evolving/retrospectives/<ISO-timestamp>.md`. The agent itself
 * cannot write files (its tool palette excludes `writeFile` per spec
 * §3); the CLI command writes the artifact, this module composes it.
 */

import type { RetrospectorOutput } from "../schema/agent-output.js";

export interface RetrospectiveMeta {
  /** ISO timestamp the artifact was generated at. */
  generatedAt: string;
  /** First/last cycle in the analyzed window, or null when the log was empty. */
  cycleRange: { first: number; last: number } | null;
  counts: { keep: number; discard: number; crash: number; idle: number };
}

export interface RenderRetrospectiveInput {
  output: RetrospectorOutput;
  meta: RetrospectiveMeta;
}

export function renderRetrospective(input: RenderRetrospectiveInput): string {
  return [
    renderHeader(input.meta, input.output),
    "",
    renderPatterns(input.output),
    "",
    renderSuggestions(input.output),
    "",
  ].join("\n");
}

function renderHeader(meta: RetrospectiveMeta, output: RetrospectorOutput): string {
  const lines = [
    "# Retrospective",
    "",
    `Generated: ${meta.generatedAt}`,
    `Window: ${output.windowSize} cycles`,
  ];
  if (meta.cycleRange) {
    lines.push(`Cycle range: ${meta.cycleRange.first}–${meta.cycleRange.last}`);
  }
  const c = meta.counts;
  lines.push(
    `Counts: keeps ${c.keep} · discards ${c.discard} · crashes ${c.crash} · idles ${c.idle}`,
  );
  return lines.join("\n");
}

function renderPatterns(output: RetrospectorOutput): string {
  const lines = ["## Observed Patterns", ""];
  if (output.patterns.length === 0) {
    lines.push("_no patterns identified in this window._");
    return lines.join("\n");
  }
  output.patterns.forEach((p, i) => {
    const cycles = p.cycles.length > 0 ? ` (cycles: ${p.cycles.join(", ")})` : "";
    lines.push(`${i + 1}. ${p.description}${cycles}`);
  });
  return lines.join("\n");
}

function renderSuggestions(output: RetrospectorOutput): string {
  const lines = ["## Suggested Prompt Edits", ""];
  if (output.suggestions.length === 0) {
    lines.push("_no edits suggested._");
    return lines.join("\n");
  }
  // Group suggestions by prompt file so a file with multiple edits gets one
  // heading, not several. Iteration order is the order suggestions arrive in.
  const order: string[] = [];
  const grouped = new Map<string, typeof output.suggestions>();
  for (const s of output.suggestions) {
    const existing = grouped.get(s.promptFile);
    if (existing) {
      existing.push(s);
    } else {
      order.push(s.promptFile);
      grouped.set(s.promptFile, [s]);
    }
  }
  for (const file of order) {
    lines.push(`### ${file}.md`);
    lines.push("");
    const items = grouped.get(file) ?? [];
    items.forEach((s, idx) => {
      if (idx > 0) lines.push("");
      lines.push(`**Rationale:** ${s.rationale}`);
      lines.push("");
      lines.push("```diff");
      lines.push(s.diff.replace(/\n+$/, ""));
      lines.push("```");
    });
    lines.push("");
  }
  return lines.join("\n");
}
