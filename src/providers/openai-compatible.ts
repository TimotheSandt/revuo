import { ProviderError, type CompleteRequest, type CompleteResult, type Provider } from "./types.js";

export interface OpenAiCompatibleOptions {
  /** Identifiant du fournisseur (mistral, openai, openrouter, ollama, openai-compatible). */
  id: string;
  /** URL de base de l'API, sans `/chat/completions` (ex. `https://api.mistral.ai/v1`). */
  baseUrl: string;
  /** Clé envoyée en `Authorization: Bearer` ; absente pour un serveur local sans authentification. */
  apiKey?: string;
  model: string;
  /** Tarifs en USD par million de jetons ; si absents, le coût vaut `defaultCost`. */
  pricePerMTok?: { input: number; output: number };
  /** Coût quand aucun tarif n'est connu : `null` (inconnu) ou `0` (modèle local, rien de facturé). */
  defaultCost?: number | null;
  /** Nom du champ de limite de sortie : `max_tokens` (défaut) ou `max_completion_tokens` (API OpenAI récente). */
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  /** En-têtes ajoutés à chaque requête (ex. identification de l'application auprès d'OpenRouter). */
  headers?: Record<string, string>;
  fetch?: typeof fetch;
}

/** Code d'erreur réseau sûr à afficher (jamais le message, qui peut contenir l'URL). */
function networkCode(e: unknown): string {
  const cause = (e as { cause?: { code?: unknown } } | undefined)?.cause;
  const code = cause && typeof cause.code === "string" ? cause.code : undefined;
  return code && /^[A-Z0-9_]{1,40}$/.test(code) ? code : "erreur réseau";
}

interface ChatCompletion {
  model?: string;
  choices?: { message?: { content?: string | { type: string; text?: string }[] | null }; finish_reason?: string }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
}

/**
 * Fournisseur pour toute API au format « chat completions » d'OpenAI :
 * Mistral, OpenAI, OpenRouter, Ollama (`/v1`), vLLM, LM Studio, etc.
 */
export class OpenAiCompatibleProvider implements Provider {
  readonly id: string;
  private readonly f: typeof fetch;

  constructor(private readonly o: OpenAiCompatibleOptions) {
    this.id = o.id;
    this.f = o.fetch ?? fetch;
  }

  async complete(req: CompleteRequest): Promise<CompleteResult> {
    // Suffixe ajouté au chemin, pas à la chaîne : une URL avec paramètres (`/v1?tenant=x`) les garde.
    const target = new URL(this.o.baseUrl);
    target.pathname = `${target.pathname.replace(/\/+$/, "")}/chat/completions`;
    const url = target.toString();
    // Noms en minuscules avant fusion : fetch ignore la casse et joindrait sinon deux valeurs (« Authorization » + « authorization »).
    const headers: Record<string, string> = { "content-type": "application/json" };
    for (const [k, v] of Object.entries(this.o.headers ?? {})) headers[k.toLowerCase()] = v;
    if (this.o.apiKey) headers.authorization = `Bearer ${this.o.apiKey}`;
    let res: Response;
    try {
      res = await this.f(url, {
        method: "POST",
        signal: req.signal,
        headers,
        body: JSON.stringify({
          model: this.o.model,
          [this.o.maxTokensField ?? "max_tokens"]: req.maxTokens,
          messages: [
            { role: "system", content: req.system },
            { role: "user", content: req.user },
          ],
        }),
      });
    } catch (e) {
      if (req.signal?.aborted) throw e;
      // Erreur réseau (serveur local éteint, tunnel coupé). Le message natif peut contenir l'URL (et ses identifiants)
      // et finir dans un commentaire GitHub : seul le code système (ECONNREFUSED, ETIMEDOUT…) est repris.
      throw new ProviderError(this.id, `injoignable (${networkCode(e)})`);
    }
    const raw = await res.text();
    if (!res.ok) throw new ProviderError(this.id, `HTTP ${res.status}: ${raw.slice(0, 300)}`, res.status);
    let json: ChatCompletion;
    try {
      json = JSON.parse(raw) as ChatCompletion;
    } catch {
      throw new ProviderError(this.id, `réponse non JSON : ${raw.slice(0, 200)}`);
    }
    const choice = json.choices?.[0];
    const content = choice?.message?.content;
    const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => c.text ?? "").join("") : "";
    if (!text) throw new ProviderError(this.id, `réponse vide (finish_reason : ${choice?.finish_reason ?? "inconnu"})`);
    // Réponse coupée par la limite de jetons : JSON incomplet, le fournisseur suivant doit être essayé.
    if (choice?.finish_reason === "length") throw new ProviderError(this.id, "réponse tronquée (limite de jetons atteinte)");
    const i = json.usage?.prompt_tokens ?? 0;
    const out = json.usage?.completion_tokens ?? 0;
    const p = this.o.pricePerMTok;
    const costUsd = p
      ? (i * p.input + out * p.output) / 1_000_000
      : typeof json.usage?.cost === "number"
        ? json.usage.cost
        : (this.o.defaultCost ?? null);
    return { text, model: json.model ?? this.o.model, usage: { inputTokens: i, outputTokens: out, costUsd } };
  }
}
