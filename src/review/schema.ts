import { z } from "zod";

export const SEVERITIES = ["critical", "major", "minor", "nit"] as const;

export const reviewOutputSchema = z.object({
  summary: z.string().min(1),
  verdict: z.enum(["approve", "comment", "request_changes"]).default("comment"),
  findings: z
    .array(
      z.object({
        path: z.string().min(1),
        line: z.coerce.number().int().positive(),
        severity: z.enum(SEVERITIES).default("minor"),
        title: z.string().min(1),
        body: z.string().min(1),
        suggestion: z.string().optional(),
      }),
    )
    .default([]),
});

export type ReviewOutput = z.infer<typeof reviewOutputSchema>;
export type Finding = ReviewOutput["findings"][number];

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
  const parsed = reviewOutputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`JSON du modèle non conforme : ${parsed.error.issues.map((i) => i.path.join(".") + " " + i.message).join("; ")}`);
  }
  return parsed.data;
}
