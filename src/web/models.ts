import { publicFetch } from "../providers/public-fetch.js";

/** Réglages utiles pour interroger la liste des modèles d'un fournisseur. */
export interface ModelQuery {
  type: string;
  key?: string;
  /** URL de base (Ollama, API compatible) ; `publicOnly` : saisie sur le site, jointe seulement si publique. */
  baseUrl?: string;
  publicOnly?: boolean;
  headers?: Record<string, string>;
}

const MODEL_ID = /^[\w.:/@+-]{1,200}$/;
const MAX_MODELS = 500;

/**
 * Demande au fournisseur la liste de ses modèles, avec la clé enregistrée. Retourne les identifiants triés,
 * ou une erreur courte, sans jamais reprendre la réponse du serveur ni l'URL (qui peut porter un jeton).
 */
export async function fetchModels(q: ModelQuery, f: typeof fetch = fetch): Promise<{ models?: string[]; error?: string }> {
  let url: string;
  const headers: Record<string, string> = { accept: "application/json" };
  let fetcher = f;
  let pick: (body: unknown) => string[] = (body) =>
    ((body as { data?: { id?: unknown }[] }).data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");
  switch (q.type) {
    case "claude-api":
      if (!q.key) return { error: "clé absente" };
      url = "https://api.anthropic.com/v1/models?limit=100";
      headers["x-api-key"] = q.key;
      headers["anthropic-version"] = "2023-06-01";
      break;
    case "mistral":
    case "openai":
      if (!q.key) return { error: "clé absente" };
      url = q.type === "mistral" ? "https://api.mistral.ai/v1/models" : "https://api.openai.com/v1/models";
      headers.authorization = `Bearer ${q.key}`;
      break;
    case "openrouter":
      url = "https://openrouter.ai/api/v1/models";
      break;
    case "gemini":
      if (!q.key) return { error: "clé absente" };
      url = "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000";
      headers["x-goog-api-key"] = q.key;
      pick = (body) =>
        ((body as { models?: { name?: unknown; supportedGenerationMethods?: unknown }[] }).models ?? [])
          .filter((m) => !Array.isArray(m.supportedGenerationMethods) || m.supportedGenerationMethods.includes("generateContent"))
          .map((m) => (typeof m.name === "string" ? m.name.replace(/^models\//, "") : undefined))
          .filter((id): id is string => id !== undefined);
      break;
    case "ollama":
    case "openai-compatible":
      if (!q.baseUrl) return { error: "URL absente" };
      url = `${q.baseUrl.replace(/\/+$/, "")}/models`;
      Object.assign(headers, q.headers ?? {});
      if (q.key) headers.authorization = `Bearer ${q.key}`;
      if (q.publicOnly) fetcher = publicFetch;
      break;
    default:
      return { error: "ce fournisseur ne publie pas la liste de ses modèles" };
  }
  let res: Response;
  try {
    res = await fetcher(url, { headers, redirect: "manual", signal: AbortSignal.timeout(10_000) });
  } catch {
    return { error: "fournisseur injoignable" };
  }
  if (!res.ok) return { error: `réponse ${res.status}` };
  const body = await res.json().catch(() => undefined);
  if (!body) return { error: "réponse illisible" };
  const models = [...new Set(pick(body).filter((id) => MODEL_ID.test(id)))].sort().slice(0, MAX_MODELS);
  return models.length ? { models } : { error: "aucun modèle renvoyé" };
}
