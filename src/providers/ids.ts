/** Identifiants des fournisseurs d'IA reconnus (PROVIDER_ORDER, ordre par dépôt). */
export const PROVIDER_IDS = [
  "claude-subscription",
  "claude-api",
  "mistral",
  "gemini",
  "openai",
  "openrouter",
  "ollama",
  "openai-compatible",
] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

export const isProviderId = (v: string): v is ProviderId => (PROVIDER_IDS as readonly string[]).includes(v);
