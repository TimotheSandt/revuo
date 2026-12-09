import { z } from "zod";

export const SEVERITIES = ["critical", "major", "minor", "nit"] as const;

/** null, chaîne vide ou blanche : champ absent. Les modèles écrivent souvent `null` pour un champ facultatif. */
const optionalText = z.preprocess((v) => (v === null || (typeof v === "string" && v.trim() === "") ? undefined : v), z.string().optional());

/** Gravité : casse ignorée, synonymes courants ramenés à l'échelle, valeur inconnue ou absente → minor. */
const SEVERITY_ALIASES: Record<string, (typeof SEVERITIES)[number]> = {
  blocker: "critical",
  high: "major",
  error: "major",
  medium: "minor",
  moderate: "minor",
  warning: "minor",
  low: "nit",
  info: "nit",
  trivial: "nit",
  style: "nit",
};
const severity = z.preprocess((v) => {
  if (typeof v !== "string") return "minor";
  const k = v.trim().toLowerCase();
  if ((SEVERITIES as readonly string[]).includes(k)) return k;
  // Propriétés propres seulement : « constructor » ou « __proto__ » retombent sur minor.
  return Object.hasOwn(SEVERITY_ALIASES, k) ? SEVERITY_ALIASES[k] : "minor";
}, z.enum(SEVERITIES));

const findingSchema = z.object({
  path: z.string().min(1),
  line: z.coerce.number().int().positive(),
  severity,
  title: z.string().min(1),
  body: z.string().min(1),
  suggestion: optionalText,
});

export const reviewOutputSchema = z.object({
  summary: z.string().min(1),
  verdict: z.preprocess(
    (v) => (typeof v === "string" ? v.trim().toLowerCase() : v),
    z.enum(["approve", "comment", "request_changes"]).catch("comment"),
  ),
  findings: z.preprocess((v) => (v === null || v === undefined ? [] : v), z.array(z.unknown())),
});

export type Finding = z.infer<typeof findingSchema>;
export interface ReviewOutput {
  summary: string;
  verdict: "approve" | "comment" | "request_changes";
  findings: Finding[];
  /** Remarques écartées parce qu'inexploitables (chemin ou ligne manquants…), avec la raison. */
  dropped?: string[];
}

/** Complète une remarque presque valide : titre tiré du corps, corps repris du titre. */
function repairFinding(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const f = { ...(raw as Record<string, unknown>) };
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const title = str(f.title);
  const body = str(f.body);
  if (!title && body) f.title = body.split("\n")[0]!.slice(0, 120);
  if (!body && title) f.body = title;
  return f;
}

/** Tente de lire l'objet JSON compris entre la première « { » et la dernière « } » du texte. */
function jsonObjectIn(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

/**
 * Extrait et valide le JSON de la réponse du modèle (brut, dans un bloc de code ou entouré de texte).
 * L'objet complet est essayé d'abord : un bloc de code à l'intérieur d'une chaîne JSON n'est pas pris pour l'enveloppe.
 */
export function parseReviewOutput(text: string): ReviewOutput {
  if (!text.includes("{")) throw new Error("réponse du modèle sans JSON");
  let raw = jsonObjectIn(text);
  if (raw === undefined) {
    for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) {
      raw = jsonObjectIn(m[1] ?? "");
      if (raw !== undefined) break;
    }
  }
  if (raw === undefined) throw new Error("JSON du modèle illisible");
  // Résumé absent mais remarques présentes : la revue reste utile, un résumé neutre est mis à la place.
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    const noSummary = typeof o.summary !== "string" || !o.summary.trim();
    if (noSummary && Array.isArray(o.findings) && o.findings.length) raw = { ...o, summary: "(Le modèle n'a pas fourni de résumé.)" };
  }
  const parsed = reviewOutputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`JSON du modèle non conforme : ${parsed.error.issues.map((i) => i.path.join(".") + " " + i.message).join("; ")}`);
  }
  // Une remarque inexploitable est écartée seule : elle ne fait pas échouer toute la revue.
  const findings: Finding[] = [];
  const dropped: string[] = [];
  parsed.data.findings.forEach((item, i) => {
    const f = findingSchema.safeParse(repairFinding(item));
    if (f.success) findings.push(f.data);
    else dropped.push(`findings.${i} : ${f.error.issues.map((x) => x.path.join(".") + " " + x.message).join("; ")}`);
  });
  return { summary: parsed.data.summary, verdict: parsed.data.verdict, findings, ...(dropped.length ? { dropped } : {}) };
}
