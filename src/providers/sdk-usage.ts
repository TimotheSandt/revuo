import type { Usage } from "./types.js";

/** Sous-ensemble du message de résultat du Claude Agent SDK utilisé pour l'usage. */
export interface SdkResultUsage {
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
  modelUsage?: Record<string, unknown>;
}

interface ModelUsageEntry {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);

/**
 * Modèle et usage d'un appel au Claude Agent SDK.
 *
 * - Modèle : Claude Code fait aussi de petits appels annexes (souvent à Haiku) ; `modelUsage` liste alors
 *   plusieurs modèles, dans un ordre quelconque. Le modèle retenu est celui demandé s'il y figure, sinon
 *   celui qui a produit le plus de jetons de sortie.
 * - Jetons d'entrée : avec le cache de prompt, `input_tokens` ne compte que la petite partie hors cache
 *   (parfois 2 ou 3). Les lectures et écritures de cache sont ajoutées pour donner le vrai volume lu.
 */
export function sdkModelAndUsage(result: SdkResultUsage, requestedModel: string): { model: string; usage: Usage } {
  const entries = Object.entries(result.modelUsage ?? {}).map(([k, v]) => [k, (v ?? {}) as ModelUsageEntry] as const);
  const req = requestedModel.toLowerCase();
  const match =
    entries.find(([k]) => k.toLowerCase() === req) ??
    entries.find(([k]) => k.toLowerCase().startsWith(req) || (req.length > 0 && k.toLowerCase().includes(req))) ??
    [...entries].sort((a, b) => num(b[1].outputTokens) - num(a[1].outputTokens))[0];
  const model = match?.[0] ?? requestedModel;

  // Somme sur tous les modèles (appels annexes compris : c'est la consommation réelle), champ par champ ;
  // repli sur `usage` global quand `modelUsage` ne donne rien pour ce champ.
  const u = result.usage ?? {};
  const detailedIn = entries.reduce((a, [, v]) => a + num(v.inputTokens) + num(v.cacheReadInputTokens) + num(v.cacheCreationInputTokens), 0);
  const detailedOut = entries.reduce((a, [, v]) => a + num(v.outputTokens), 0);
  const inputTokens = detailedIn || num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens);
  const outputTokens = detailedOut || num(u.output_tokens);
  return { model, usage: { inputTokens, outputTokens, costUsd: typeof result.total_cost_usd === "number" ? result.total_cost_usd : null } };
}
