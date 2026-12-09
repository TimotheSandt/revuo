import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync } from "node:fs";
import { sdkModelAndUsage, type SdkResultUsage } from "./sdk-usage.js";
import { ProviderError, type CompleteRequest, type CompleteResult, type Provider } from "./types.js";

/** Sous-ensemble du message de résultat du SDK utilisé ici. */
interface ResultMessage extends SdkResultUsage {
  type: "result";
  subtype: string;
  result?: string;
  is_error?: boolean;
}

export type QueryFn = (params: { prompt: string; options: Record<string, unknown> }) => AsyncIterable<unknown>;

export interface ClaudeSubscriptionOptions {
  /** Jeton généré par `claude setup-token`. */
  oauthToken: string;
  model: string;
  /** Dossier de travail et HOME isolés du sous-processus Claude Code. */
  workDir: string;
  queryFn?: QueryFn;
}

/**
 * Claude via l'abonnement (jeton OAuth) avec le Claude Agent SDK.
 * Aucun outil n'est autorisé : le modèle ne fait que répondre au texte fourni.
 */
export class ClaudeSubscriptionProvider implements Provider {
  readonly id = "claude-subscription";
  private readonly queryFn: QueryFn;

  constructor(private readonly o: ClaudeSubscriptionOptions) {
    this.queryFn = o.queryFn ?? (sdkQuery as unknown as QueryFn);
  }

  async complete(req: CompleteRequest): Promise<CompleteResult> {
    mkdirSync(this.o.workDir, { recursive: true });
    const abort = new AbortController();
    req.signal?.addEventListener("abort", () => abort.abort(), { once: true });
    const stream = this.queryFn({
      prompt: req.user,
      options: {
        systemPrompt: req.system,
        model: this.o.model,
        tools: [],
        maxTurns: 1,
        persistSession: false,
        settingSources: [],
        cwd: this.o.workDir,
        abortController: abort,
        // Environnement minimal : aucun secret du serveur n'est transmis au sous-processus.
        env: {
          PATH: process.env.PATH,
          HOME: this.o.workDir,
          CLAUDE_CODE_OAUTH_TOKEN: this.o.oauthToken,
        },
      },
    });
    let result: ResultMessage | undefined;
    for await (const m of stream) {
      if ((m as { type?: string }).type === "result") result = m as ResultMessage;
    }
    if (!result) throw new ProviderError(this.id, "aucune réponse du SDK");
    if (result.subtype !== "success" || result.is_error) {
      throw new ProviderError(this.id, `échec (${result.subtype}) : ${String(result.result ?? "").slice(0, 300)}`);
    }
    // Abonnement : pas de facturation à l'usage, le coût calculé par le SDK est l'équivalent API, indicatif.
    return { text: result.result ?? "", ...sdkModelAndUsage(result, this.o.model) };
  }
}
