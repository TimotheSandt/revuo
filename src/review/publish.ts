import type { ReviewComment } from "../github/app.js";
import { commentableLines, type DiffFile } from "./diff.js";
import type { Finding, ReviewOutput } from "./schema.js";

const ICON: Record<string, string> = { critical: "🔴", major: "🟠", minor: "🟡", nit: "⚪" };
export const MAX_INLINE = 30;
export const REVIEW_MARKER = "<!-- revuo:review -->";

export interface PublishPlan {
  event: "COMMENT" | "REQUEST_CHANGES";
  body: string;
  comments: ReviewComment[];
  placed: Finding[];
  unplaced: Finding[];
}

function commentBody(f: Finding, file: DiffFile | undefined): string {
  const lines = [`${ICON[f.severity] ?? ""} **${f.title}** _(${f.severity})_`, "", f.body];
  const line = file?.lines.find((l) => l.newLine === f.line);
  // Une suggestion GitHub remplace la ligne commentée : seulement pour une ligne ajoutée.
  if (f.suggestion !== undefined && line?.kind === "add") {
    // Clôture plus longue que toute suite de backticks de la suggestion, sinon le bloc se ferme trop tôt.
    const longest = Math.max(0, ...(f.suggestion.match(/`+/g) ?? []).map((r) => r.length));
    const fence = "`".repeat(Math.max(3, longest + 1));
    lines.push("", `${fence}suggestion`, f.suggestion, fence);
  }
  return lines.join("\n");
}

/** Sépare les constats plaçables sur une ligne du diff des autres et prépare la revue. */
export function planPublication(
  out: ReviewOutput,
  diff: DiffFile[],
  opts: { mode: "comment" | "request-changes"; sha: string; model: string; provider: string; botName: string },
): PublishPlan {
  const byPath = new Map(diff.map((f) => [f.path, f]));
  const valid = new Map([...byPath].map(([p, f]) => [p, commentableLines(f)]));
  const seen = new Set<string>();
  const placed: Finding[] = [];
  const unplaced: Finding[] = [];
  for (const f of out.findings) {
    const key = `${f.path}:${f.line}:${f.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (valid.get(f.path)?.has(f.line) && placed.length < MAX_INLINE) placed.push(f);
    else unplaced.push(f);
  }

  const comments: ReviewComment[] = placed.map((f) => ({
    path: f.path,
    line: f.line,
    side: "RIGHT",
    body: commentBody(f, byPath.get(f.path)),
  }));

  const blocking = out.verdict === "request_changes" || out.findings.some((f) => f.severity === "critical");
  const event = opts.mode === "request-changes" && blocking ? "REQUEST_CHANGES" : "COMMENT";

  const verdictLine: Record<string, string> = {
    approve: "✅ Rien de bloquant.",
    comment: "💬 Quelques remarques.",
    request_changes: "⛔ Des changements sont recommandés.",
  };
  const body = [
    REVIEW_MARKER,
    `## Revue de ${opts.botName}`,
    "",
    out.summary,
    "",
    `**Verdict** : ${verdictLine[out.verdict]}`,
    ...(unplaced.length
      ? [
          "",
          "### Autres remarques",
          ...unplaced.map((f) => `- ${ICON[f.severity] ?? ""} \`${f.path}:${f.line}\` **${f.title}** : ${f.body}`),
        ]
      : []),
    "",
    `<sub>Commit \`${opts.sha.slice(0, 7)}\` · ${opts.provider} · ${opts.model}</sub>`,
  ].join("\n");

  return { event, body, comments, placed, unplaced };
}
