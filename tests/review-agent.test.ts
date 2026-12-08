import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { openDb } from "../src/db/index.js";
import type { InstallationApi } from "../src/github/app.js";
import { AGENT_TOOLS, AgentReviewer, type AgentQueryFn } from "../src/review/agent.js";
import { READER_LIMITS, RepoReader } from "../src/review/repo-reader.js";
import { ReviewService } from "../src/review/service.js";
import { agentCredentials } from "../src/providers/index.js";
import { RepoSettingsStore } from "../src/review/settings.js";
import { ReviewStore } from "../src/review/store.js";
import { parseRepoForm } from "../src/web/repos.js";
import { DIFF } from "./fixtures.js";

const FILES: Record<string, string> = {
  "src/a.ts": "import x from 'x';\nexport const a = 2;\nexport function f() {\n  return a;\n}",
  "src/b.ts": "import { a } from './a';\nconsole.log(a);",
  "docs/readme.md": "Doc",
  "bin/img.png": "\u0000PNG",
};

function reader() {
  const api = {
    listTree: vi.fn(async () => Object.keys(FILES)),
    getFile: vi.fn(async (_r: string, p: string) => FILES[p]),
  };
  return { api, r: new RepoReader(api, "o/r", "sha1") };
}

describe("RepoReader : lecture confinée au dépôt", () => {
  it("refuse de sortir du dépôt et ne lit que les fichiers de l'arbre du commit", async () => {
    const { r, api } = reader();
    expect(RepoReader.normalize("../etc/passwd")).toBeUndefined();
    expect(RepoReader.normalize("./src//a.ts")).toBe("src/a.ts");
    expect(await r.readFile("../../data/revuo.sqlite")).toContain("introuvable");
    expect(await r.readFile("/proc/self/environ")).toContain("introuvable");
    expect(await r.readFile("/src/a.ts")).toContain("export const a = 2;");
    expect(api.getFile).toHaveBeenCalledTimes(1);
    expect(api.getFile).toHaveBeenCalledWith("o/r", "src/a.ts", "sha1");
    expect(await r.listFiles("..")).toBe("Chemin invalide.");
  });

  it("lit avec numéros de ligne et plages, signale le binaire", async () => {
    const { r } = reader();
    expect(await r.readFile("src/a.ts", 2, 3)).toBe("    2  export const a = 2;\n    3  export function f() {\n… (5 lignes au total, reprenez à la ligne 4)\n");
    expect(await r.readFile("bin/img.png")).toContain("binaire");
  });

  it("liste par préfixe et cherche une expression", async () => {
    const { r } = reader();
    expect(await r.listFiles("src")).toBe("src/a.ts\nsrc/b.ts");
    expect(await r.search("console\\.log")).toBe("src/b.ts:2: console.log(a);");
    expect(await r.search("export", "docs")).toBe("Aucun résultat.");
    expect(await r.search("(")).toBe("Expression régulière invalide.");
  });

  it("borne le volume lu par revue, sans garder un contenu qui dépasse le budget restant", async () => {
    const sizes: Record<string, number> = { a: READER_LIMITS.totalReadChars - 10_000, b: 500_000, c: 5_000 };
    const api = { listTree: vi.fn(async () => Object.keys(sizes)), getFile: vi.fn(async (_r: string, p: string) => "x".repeat(sizes[p]!)) };
    const r = new RepoReader(api, "o/r", "s");
    await r.readFile("a");
    expect(await r.readFile("b")).toMatch(/^Lecture refusée : budget de lecture insuffisant pour b/);
    expect(await r.readFile("c")).toContain("xxxx"); // tient dans le reste du budget
    expect(await r.readFile("a")).toContain("xxxx"); // déjà en cache
    expect(api.getFile).toHaveBeenCalledTimes(3);
  });

  it("une recherche saute un fichier hors budget au lieu d'échouer", async () => {
    const files: Record<string, string> = { "a.ts": "foo ici", "package-lock.json": "x".repeat(READER_LIMITS.totalReadChars + 1), "z.ts": "foo là" };
    const api = { listTree: vi.fn(async () => Object.keys(files)), getFile: vi.fn(async (_r: string, p: string) => files[p]) };
    const out = await new RepoReader(api, "o/r", "s").search("foo");
    expect(out).toContain("a.ts:1: foo ici");
    expect(out).toContain("z.ts:1: foo là");
    expect(out).toContain("non lus, budget de lecture insuffisant : package-lock.json");
  });

  it("budget épuisé : la recherche lit encore les fichiers en cache, sans nouveau téléchargement", async () => {
    const files: Record<string, string> = { "a.ts": "rien", "z.ts": "needle" + "x".repeat(READER_LIMITS.totalReadChars - 6) };
    const api = { listTree: vi.fn(async () => Object.keys(files)), getFile: vi.fn(async (_r: string, p: string) => files[p]) };
    const r = new RepoReader(api, "o/r", "s");
    await r.readFile("z.ts"); // remplit exactement le budget
    const out = await r.search("needle");
    expect(out).toContain("z.ts:1: needle");
    expect(out).toContain("non lus, budget de lecture insuffisant : a.ts");
    expect(api.getFile).toHaveBeenCalledTimes(1);
  });

  it("une ligne seule trop longue est tronquée et la reprise avance", async () => {
    const long = "y".repeat(READER_LIMITS.readMaxChars + 100);
    const api = { listTree: vi.fn(async () => ["min.js"]), getFile: vi.fn(async () => `${long}\n${long}`) };
    const r = new RepoReader(api, "o/r", "s");
    const out = await r.readFile("min.js");
    expect(out.length).toBeLessThanOrEqual(READER_LIMITS.readMaxChars + 200);
    expect(out).toContain(`(ligne 1 tronquée : ${long.length} caractères)`);
    expect(out).toContain("reprenez à la ligne 2");
    expect(await r.readFile("min.js", 2)).toContain("    2  yyyy"); // la reprise avance
  });

  it("le temps de téléchargement ne compte pas dans le budget de la recherche", async () => {
    const api = {
      listTree: vi.fn(async () => ["a.ts", "b.ts"]),
      getFile: vi.fn(async (_r: string, p: string) => {
        await new Promise((r) => setTimeout(r, 150));
        return `const x = 1; // ${p}`;
      }),
    };
    const r = new RepoReader(api, "o/r", "s", 200);
    expect(await r.search("const x")).toBe("a.ts:1: const x = 1; // a.ts\nb.ts:1: const x = 1; // b.ts");
  });

  it("interrompt une recherche à retours arrière exponentiels sans bloquer le processus", async () => {
    const api = { listTree: vi.fn(async () => ["evil.txt"]), getFile: vi.fn(async () => `${"a".repeat(40)}!`) };
    const r = new RepoReader(api, "o/r", "s", 200);
    const t0 = Date.now();
    let ticks = 0;
    const tick = setInterval(() => ticks++, 20);
    const out = await r.search("(a+)+$");
    clearInterval(tick);
    expect(out).toContain("Recherche interrompue");
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(ticks).toBeGreaterThan(3); // la boucle d'événements a continué pendant la recherche
  });
});

describe("AgentReviewer : aucun outil intégré, environnement minimal", () => {
  it("n'expose que les trois outils du dépôt et refuse tout le reste", async () => {
    process.env.MASTER_KEY = "secret-du-serveur";
    let options: Record<string, unknown> = {};
    const queryFn = vi.fn<AgentQueryFn>((p) => {
      options = p.options;
      return (async function* () {
        yield { type: "result", subtype: "success", result: '{"summary":"ok","findings":[]}', usage: { input_tokens: 50, output_tokens: 7 }, total_cost_usd: 0.02, modelUsage: { "claude-x": {} } };
      })();
    });
    const a = new AgentReviewer({ oauthToken: "tok", model: "m", workDir: `${process.env.TMPDIR ?? "/tmp"}/revuo-agent-${randomBytes(4).toString("hex")}`, queryFn });
    const res = await a.review({ system: "sys", user: "diff", reader: reader().r });
    expect(res).toEqual({ providerId: "claude-agent-subscription", text: '{"summary":"ok","findings":[]}', model: "claude-x", usage: { inputTokens: 50, outputTokens: 7, costUsd: 0.02 } });
    expect(options.tools).toEqual([]);
    expect(options.allowedTools).toEqual(AGENT_TOOLS);
    expect((options.mcpServers as { repo: { type: string; name: string } }).repo).toMatchObject({ type: "sdk", name: "repo" });
    expect(options.settingSources).toEqual([]);
    const env = options.env as Record<string, string>;
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("tok");
    expect(Object.values(env)).not.toContain("secret-du-serveur");
    expect(Object.keys(env).sort()).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "HOME", "PATH"]);
    const can = options.canUseTool as (n: string, i: Record<string, unknown>) => Promise<{ behavior: string }>;
    for (const t of ["Bash", "Read", "Write", "WebFetch", "mcp__other__x"]) expect((await can(t, {})).behavior).toBe("deny");
    expect((await can("mcp__repo__read_file", { path: "a" })).behavior).toBe("allow");
  });

  it("utilise la clé API à défaut de jeton, échoue proprement", async () => {
    let env: Record<string, string> = {};
    const queryFn = vi.fn<AgentQueryFn>((p) => {
      env = p.options.env as Record<string, string>;
      return (async function* () {
        yield { type: "result", subtype: "error_max_turns", is_error: true };
      })();
    });
    const a = new AgentReviewer({ apiKey: "sk", model: "m", workDir: `${process.env.TMPDIR ?? "/tmp"}/revuo-agent-${randomBytes(4).toString("hex")}`, queryFn });
    expect(a.id).toBe("claude-agent-api");
    await expect(a.review({ system: "s", user: "u", reader: reader().r })).rejects.toThrow(/error_max_turns/);
    expect(env.ANTHROPIC_API_KEY).toBe("sk");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(() => new AgentReviewer({ model: "m", workDir: "/tmp/x" })).toThrow(/identifiant/);
  });
});

describe("ReviewService : mode agent par dépôt", () => {
  const out = JSON.stringify({ summary: "S", verdict: "comment", findings: [] });
  type AgentOut = { providerId: string; text: string; model: string; usage: { inputTokens: number; outputTokens: number; costUsd: number | null } };
  function setup(agentImpl?: (a: { signal?: AbortSignal }) => Promise<AgentOut>, envOver: Record<string, string> = {}) {
    const env = loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: randomBytes(32).toString("base64"), ALLOWED_AUTHORS: "alice", ...envOver });
    const db = openDb(":memory:");
    const settings = new RepoSettingsStore(db, env);
    const store = new ReviewStore(db);
    const api = {
      getPull: vi.fn(async () => ({ number: 1, title: "T", body: "", draft: false, state: "open", user: { login: "alice", type: "User" }, base: { ref: "main" }, head: { sha: "s1", ref: "f" } })),
      getDiff: vi.fn(async () => DIFF), compareDiff: vi.fn(async () => DIFF), getFile: vi.fn(async () => undefined), listTree: vi.fn(async () => []),
      createReview: vi.fn(async () => ({ id: 1 })), createIssueComment: vi.fn(async () => ({ id: 2 })), reactToComment: vi.fn(async () => undefined),
    };
    const complete = vi.fn(async () => ({ text: out, model: "simple-m", usage: { inputTokens: 1, outputTokens: 1, costUsd: null } }));
    const review = agentImpl ? vi.fn(agentImpl) : undefined;
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const svc = new ReviewService({
      env, store, log, providers: () => [{ id: "simple", complete }], getApi: async () => api as unknown as InstallationApi, botSlug: () => "revuo",
      settings: (r) => settings.effective(r), agent: () => (review ? { review } : undefined),
    });
    const ev = { action: "opened", installation: { id: 1 }, repository: { full_name: "o/r" }, pull_request: { number: 1, draft: false, user: { login: "alice", type: "User" }, base: { ref: "main" }, head: { sha: "s1" } } };
    const agentMode = () => settings.save("o/r", { ...parseRepoForm({ enabled: "on", review_strategy: "agent" }).overrides! });
    return { svc, store, complete, review, log, ev, agentMode };
  }

  it("le mode simple reste le défaut", async () => {
    const t = setup(async () => ({ providerId: "claude-agent-api", text: out, model: "a", usage: { inputTokens: 1, outputTokens: 1, costUsd: 1 } }));
    await t.svc.handle("pull_request", "d1", t.ev);
    expect(t.complete).toHaveBeenCalledTimes(1);
    expect(t.review).not.toHaveBeenCalled();
  });

  it("en mode agent, l'agent relit avec un lecteur du commit et la revue est tracée à son nom", async () => {
    const t = setup(async () => ({ providerId: "claude-agent-api", text: out, model: "a", usage: { inputTokens: 9, outputTokens: 2, costUsd: 0.3 } }));
    t.agentMode();
    await t.svc.handle("pull_request", "d1", t.ev);
    expect(t.complete).not.toHaveBeenCalled();
    const arg = (t.review!.mock.calls[0] as unknown as [{ reader: RepoReader; system: string }])[0];
    expect(arg.reader).toBeInstanceOf(RepoReader);
    expect([arg.reader.repo, arg.reader.sha]).toEqual(["o/r", "s1"]);
    expect(t.store.list({ limit: 1, offset: 0 }).rows[0]).toMatchObject({ provider: "claude-agent-api", costUsd: 0.3 });
  });

  it("une réponse de l'agent non conforme passe au mode simple au lieu d'échouer", async () => {
    const t = setup(async () => ({ providerId: "claude-agent-api", text: "Terminé", model: "a", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.1 } }));
    t.agentMode();
    await t.svc.handle("pull_request", "d1", t.ev);
    expect(t.review).toHaveBeenCalledTimes(1);
    expect(t.complete).toHaveBeenCalledTimes(1);
    const rows = t.store.list({ limit: 10, offset: 0 }).rows;
    expect(rows.find((r) => r.status === "done")).toMatchObject({ provider: "simple" });
    // L'appel rejeté a été payé : il reste tracé (revue en échec) avec son coût.
    expect(rows.find((r) => r.status === "failed")).toMatchObject({ provider: "claude-agent-api", costUsd: 0.1 });
    expect(rows).toHaveLength(2);
  });

  it("un agent trop lent laisse au mode simple sa part du délai", async () => {
    let agentAbortedAt = 0;
    const t0 = Date.now();
    const t = setup(
      ({ signal }) =>
        new Promise<AgentOut>((_, reject) =>
          signal!.addEventListener("abort", () => {
            agentAbortedAt = Date.now() - t0;
            reject(new Error("aborted"));
          }),
        ),
      { REVIEW_TIMEOUT_MS: "1000" },
    );
    t.agentMode();
    await t.svc.handle("pull_request", "d1", t.ev);
    expect(agentAbortedAt).toBeLessThan(900); // 60 % du délai, pas la totalité
    expect(t.complete).toHaveBeenCalledTimes(1);
    expect(t.store.list({ limit: 1, offset: 0 }).rows[0]).toMatchObject({ status: "done" });
  });

  it("repli sur le mode simple si l'agent échoue ou n'a pas d'identifiant", async () => {
    const t = setup(async () => { throw new Error("quota"); });
    t.agentMode();
    await t.svc.handle("pull_request", "d1", t.ev);
    expect(t.complete).toHaveBeenCalledTimes(1);
    expect(t.log.warn).toHaveBeenCalledWith(expect.objectContaining({ err: "quota" }), expect.stringContaining("repli"));
    const u = setup();
    u.agentMode();
    await u.svc.handle("pull_request", "d1", u.ev);
    expect(u.complete).toHaveBeenCalledTimes(1);
  });
});

describe("agentCredentials : même ordre que les fournisseurs", () => {
  const env = (o: Record<string, string>) => loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: randomBytes(32).toString("base64"), ...o });
  it("suit PROVIDER_ORDER, la clé du site remplaçant la variable du même type", () => {
    const e = env({ CLAUDE_CODE_OAUTH_TOKEN: "env-tok", PROVIDER_ORDER: "claude-api,claude-subscription" });
    expect(agentCredentials(e, { anthropicApiKey: "site-key" })).toEqual({ apiKey: "site-key" });
    expect(agentCredentials(e, {})).toEqual({ oauthToken: "env-tok" });
    const d = env({ CLAUDE_CODE_OAUTH_TOKEN: "env-tok" });
    expect(agentCredentials(d, { anthropicApiKey: "site-key", claudeOauthToken: "site-tok" })).toEqual({ oauthToken: "site-tok" });
    expect(agentCredentials(env({}), {})).toBeUndefined();
  });
});
