export interface CompleteRequest {
  system: string;
  user: string;
  maxTokens: number;
  signal?: AbortSignal;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** null quand le coût n'est pas connu (ex. tarifs non renseignés). */
  costUsd: number | null;
}

export interface CompleteResult {
  text: string;
  model: string;
  usage: Usage;
}

export interface Billing {
  keyOwnerId: number | null;
  shareId: number | null;
}

/** Interface commune à tous les fournisseurs d'IA. */
export interface Provider {
  readonly id: string;
  /** Qui paie l'appel (USR-04) : compte dont ce sont les identifiants (null = instance) et partage utilisé. */
  readonly billing?: Billing;
  complete(req: CompleteRequest): Promise<CompleteResult>;
}

export class ProviderError extends Error {
  constructor(
    readonly providerId: string,
    message: string,
    readonly status?: number,
  ) {
    super(`[${providerId}] ${message}`);
  }
}
