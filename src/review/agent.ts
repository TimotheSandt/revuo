import { createSdkMcpServer, query as sdkQuery, tool } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync } from "node:fs";
import { z } from "zod";
import type { CompleteResult } from "../providers/index.js";
import { sdkModelAndUsage, type SdkResultUsage } from "../providers/sdk-usage.js";
import type { RepoReader } from "./repo-reader.js";

export type AgentQueryFn = (params: { prompt: string; options: Record<string, unknown> }) => AsyncIterable<unknown>;

export interface AgentOptions {
  /** Jeton `claude setup-token` (prioritaire) ou clé API Anthropic. */
  oauthToken?: string;
  apiKey?: string;
  model: string;
  workDir: string;
  maxTurns?: number;
  queryFn?: AgentQueryFn;
}

/** Outils exposés à l'agent : lecture seule, confinée au dépôt relu. */
export const AGENT_TOOLS = ["mcp__repo__list_files", "mcp__repo__read_file", "mcp__repo__search"];

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

/**
 * Mode de revue « agent » (WEB-06) : Claude Agent SDK, sans aucun outil intégré (ni shell, ni lecture
 * du disque, ni réseau). Le modèle explore le dépôt uniquement via trois outils qui lisent l'arbre du
 * commit par l'API GitHub (`RepoReader`).
 */
export class AgentReviewer {
  readonly id: string;
  private readonly queryFn: AgentQueryFn;

  constructor(private readonly o: AgentOptions) {
    if (!o.oauthToken && !o.apiKey) throw new Error("mode agent : aucun identifiant Claude");
    this.id = o.oauthToken ? "claude-agent-subscription" : "claude-agent-api";
    this.queryFn = o.queryFn ?? (sdkQuery as unknown as AgentQueryFn);
  }

  async review(req: { system: string; user: string; reader: RepoReader; signal?: AbortSignal }): Promise<CompleteResult & { providerId: string }> {
    mkdirSync(this.o.workDir, { recursive: true });
    const r = req.reader;
    const server = createSdkMcpServer({
      name: "repo",
      tools: [
        tool("list_files", "Liste les fichiers du dépôt au commit relu (préfixe de dossier optionnel).", { prefix: z.string().max(300).optional() }, async (a) =>
          text(await r.listFiles(a.prefix ?? "")),
        ),
        tool(
          "read_file",
          "Lit un fichier du dépôt au commit relu, avec numéros de ligne. Lignes de début et de fin optionnelles.",
          { path: z.string().max(500), start_line: z.number().int().min(1).optional(), end_line: z.number().int().min(1).optional() },
          async (a) => text(await r.readFile(a.path, a.start_line ?? 1, a.end_line)),
        ),
        tool(
          "search",
          "Cherche une expression régulière (insensible à la casse) dans les fichiers du dépôt, sous un préfixe optionnel.",
          { pattern: z.string().max(200), prefix: z.string().max(300).optional() },
          async (a) => text(await r.search(a.pattern, a.prefix ?? "")),
        ),
      ],
    });
    const abort = new AbortController();
    req.signal?.addEventListener("abort", () => abort.abort(), { once: true });
    const env: Record<string, string | undefined> = { PATH: process.env.PATH, HOME: this.o.workDir };
    if (this.o.oauthToken) env.CLAUDE_CODE_OAUTH_TOKEN = this.o.oauthToken;
    else env.ANTHROPIC_API_KEY = this.o.apiKey;
    const stream = this.queryFn({
      prompt: req.user,
      options: {
        systemPrompt:
          req.system +
          "\n\nMode agent : avant de conclure, utilise les outils list_files, read_file et search pour vérifier le contexte du diff " +
          "(appelants, définitions, tests). Ta réponse finale reste l'objet JSON demandé, sans texte autour.",
        model: this.o.model,
        // Aucun outil intégré : seuls les outils du serveur « repo » existent.
        tools: [],
        mcpServers: { repo: server },
        allowedTools: AGENT_TOOLS,
        // Seconde barrière : tout autre outil est refusé, même s'il apparaissait.
        canUseTool: async (name: string, input: Record<string, unknown>) =>
          AGENT_TOOLS.includes(name) ? { behavior: "allow" as const, updatedInput: input } : { behavior: "deny" as const, message: "outil non autorisé" },
        maxTurns: this.o.maxTurns ?? 30,
        persistSession: false,
        settingSources: [],
        cwd: this.o.workDir,
        abortController: abort,
        env,
      },
    });
    let result: (SdkResultUsage & { subtype?: string; result?: string; is_error?: boolean }) | undefined;
    for await (const m of stream) {
      if ((m as { type?: string }).type === "result") result = m as typeof result;
    }
    if (!result) throw new Error(`[${this.id}] aucune réponse du SDK`);
    if (result.subtype !== "success" || result.is_error) throw new Error(`[${this.id}] échec (${result.subtype}) : ${String(result.result ?? "").slice(0, 300)}`);
    // Abonnement : coût indicatif (équivalent API) ; clé API : coût réel calculé par le SDK.
    return { providerId: this.id, text: result.result ?? "", ...sdkModelAndUsage(result, this.o.model) };
  }
}
