import type { ProviderId } from "./ids.js";

/**
 * Description des types de fournisseurs pour la page « Ajouter un fournisseur » : texte d'aide, lien vers la page de la clé,
 * et modèles suggérés. Les suggestions vieillissent vite : le champ reste libre, et la liste réelle peut être demandée
 * au fournisseur avec la clé enregistrée (src/web/models.ts).
 */
export interface ProviderType {
  id: ProviderId;
  /** Nom court du type, affiché dans le choix et à côté du nom libre. */
  title: string;
  description: string;
  /** Libellé du champ de clé (jeton pour l'abonnement Claude). */
  keyLabel: string;
  /** Page où créer la clé, si elle existe. */
  keyUrl?: string;
  /** Modèles suggérés (vérifiés en décembre 2026, voir docs/GAPS.md). */
  models: string[];
}

export const PROVIDER_TYPES: readonly ProviderType[] = [
  {
    id: "claude-subscription",
    title: "Claude (abonnement)",
    description: "Votre abonnement Claude Pro ou Max, avec le jeton de `claude setup-token`. Consomme le quota de l'abonnement.",
    keyLabel: "Jeton (`claude setup-token`)",
    models: ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
  },
  {
    id: "claude-api",
    title: "Claude (clé API)",
    description: "Clé API Anthropic, facturée à l'usage.",
    keyLabel: "Clé API Anthropic",
    keyUrl: "https://console.anthropic.com/settings/keys",
    models: ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
  },
  {
    id: "mistral",
    title: "Mistral",
    description: "API de Mistral AI (La Plateforme).",
    keyLabel: "Clé API Mistral",
    keyUrl: "https://console.mistral.ai/api-keys",
    models: ["mistral-large-latest", "mistral-medium-latest", "mistral-small-latest", "codestral-latest"],
  },
  {
    id: "gemini",
    title: "Google Gemini",
    description: "API Gemini de Google AI Studio, offre gratuite comprise.",
    keyLabel: "Clé API Gemini",
    keyUrl: "https://aistudio.google.com/apikey",
    models: ["gemini-3-flash-preview", "gemini-3.1-pro-preview", "gemini-2.5-flash", "gemini-2.5-pro"],
  },
  {
    id: "openai",
    title: "OpenAI",
    description: "API d'OpenAI.",
    keyLabel: "Clé API OpenAI",
    keyUrl: "https://platform.openai.com/api-keys",
    models: ["gpt-5.4", "gpt-5.4-mini", "gpt-5.3-codex"],
  },
  {
    id: "openrouter",
    title: "OpenRouter",
    description: "Une clé pour des centaines de modèles de fournisseurs différents.",
    keyLabel: "Clé API OpenRouter",
    keyUrl: "https://openrouter.ai/settings/keys",
    models: ["anthropic/claude-sonnet-5.5", "openai/gpt-5.4", "google/gemini-3-flash-preview", "mistralai/mistral-large", "qwen/qwen3-coder"],
  },
  {
    id: "ollama",
    title: "Ollama",
    description: "Un serveur Ollama à vous, joint par une adresse publique en HTTPS (tunnel ou reverse proxy).",
    keyLabel: "Jeton d'accès (facultatif)",
    models: ["qwen3-coder", "qwen2.5-coder:32b", "devstral", "gpt-oss:20b"],
  },
  {
    id: "openai-compatible",
    title: "Autre API compatible OpenAI",
    description: "vLLM, LM Studio, LiteLLM ou tout service qui parle l'API OpenAI.",
    keyLabel: "Clé API (facultative)",
    models: [],
  },
];

export const providerType = (id: string): ProviderType | undefined => PROVIDER_TYPES.find((t) => t.id === id);
