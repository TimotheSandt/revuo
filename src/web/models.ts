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

/** Éléments d'une liste qui sont des objets ; rien si la réponse n'est pas une liste. */
const objects = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x)) : [];
const field = (list: Record<string, unknown>[], k: string): string[] => list.map((m) => m[k]).filter((x): x is string => typeof x === "string");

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
  let pick: (body: unknown) => string[] = (body) => field(objects((body as { data?: unknown }).data), "id");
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
        field(
          objects((body as { models?: unknown }).models).filter(
            (m) => !Array.isArray(m.supportedGenerationMethods) || m.supportedGenerationMethods.includes("generateContent"),
          ),
          "name",
        ).map((name) => name.replace(/^models\//, ""));
      break;
    case "ollama":
    case "openai-compatible":
      if (!q.baseUrl) return { error: "URL absente" };
      try {
        // Paramètres de l'URL conservés (`/v1?tenant=x` → `/v1/models?tenant=x`), comme pour les complétions.
        const u = new URL(q.baseUrl);
        u.pathname = `${u.pathname.replace(/\/+$/, "")}/models`;
        url = u.toString();
      } catch {
        return { error: "URL invalide" };
      }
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
