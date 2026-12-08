import { ProviderError, type CompleteRequest, type CompleteResult, type Provider } from "./types.js";

export interface GeminiOptions {
  apiKey: string;
  model: string;
  /** Tarifs en USD par million de jetons ; si absents, le coût vaut null (l'offre gratuite ne facture rien). */
  pricePerMTok?: { input: number; output: number };
  fetch?: typeof fetch;
  baseUrl?: string;
}

interface GenerateContentResponse {
  modelVersion?: string;
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
}

/** Google Gemini via l'API `generateContent` (clé de Google AI Studio, offre gratuite incluse). */
export class GeminiProvider implements Provider {
  readonly id = "gemini";
  private readonly f: typeof fetch;

  constructor(private readonly o: GeminiOptions) {
    this.f = o.fetch ?? fetch;
  }

  async complete(req: CompleteRequest): Promise<CompleteResult> {
    const base = (this.o.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
    const res = await this.f(`${base}/models/${encodeURIComponent(this.o.model)}:generateContent`, {
      method: "POST",
      signal: req.signal,
      // Clé dans un en-tête, jamais dans l'URL (qui peut finir dans des logs).
      headers: { "x-goog-api-key": this.o.apiKey, "content-type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: req.system }] },
        contents: [{ role: "user", parts: [{ text: req.user }] }],
        generationConfig: { maxOutputTokens: req.maxTokens },
      }),
    });
    const raw = await res.text();
    if (!res.ok) throw new ProviderError(this.id, `HTTP ${res.status}: ${raw.slice(0, 300)}`, res.status);
    const json = JSON.parse(raw) as GenerateContentResponse;
    if (json.promptFeedback?.blockReason) throw new ProviderError(this.id, `requête bloquée : ${json.promptFeedback.blockReason}`);
    const cand = json.candidates?.[0];
    // Les parties « thought » (raisonnement) ne font pas partie de la réponse.
    const text = (cand?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? "").join("");
    if (!text) throw new ProviderError(this.id, `réponse vide (finishReason : ${cand?.finishReason ?? "inconnu"})`);
    // Réponse coupée par la limite de jetons : JSON incomplet, le fournisseur suivant doit être essayé.
    if (cand?.finishReason === "MAX_TOKENS") throw new ProviderError(this.id, "réponse tronquée (limite de jetons atteinte)");
    const u = json.usageMetadata ?? {};
    const i = u.promptTokenCount ?? 0;
    // Les jetons de raisonnement sont facturés comme des jetons de sortie.
    const out = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0);
    const p = this.o.pricePerMTok;
    return {
      text,
      model: json.modelVersion ?? this.o.model,
      usage: { inputTokens: i, outputTokens: out, costUsd: p ? (i * p.input + out * p.output) / 1_000_000 : null },
    };
  }
}
