import { randomBytes } from "node:crypto";
import { globalSettings } from "../src/review/settings.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { openDb } from "../src/db/index.js";
import { GitHubError, type InstallationApi } from "../src/github/app.js";
import type { Provider } from "../src/providers/types.js";
import { ReviewService } from "../src/review/service.js";
import { ReviewStore } from "../src/review/store.js";
import { DIFF } from "./fixtures.js";

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const masterKey = randomBytes(32).toString("base64");
const answer = JSON.stringify({
  summary: "Un bug possible.",
  verdict: "comment",
  findings: [
    { path: "src/a.ts", line: 3, severity: "major", title: "Doublon", body: "Détail" },
    { path: "src/a.ts", line: 500, severity: "minor", title: "Hors diff", body: "x" },
  ],
});

function setup(envOver: Record<string, string> = {}, providerText = answer, extra: { ownership?: ConstructorParameters<typeof ReviewService>[0]["ownership"]; enabled?: boolean } = {}) {
  const env = loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: masterKey, ...envOver });
  const store = new ReviewStore(openDb(":memory:"));
  const api = {
    getPull: vi.fn(async (_r: string, n: number) => ({ number: n, title: "T", body: "B", draft: false, state: "open", user: { login: "alice", type: "User" }, base: { ref: "main" }, head: { sha: "sha-" + n, ref: "feat" } })),
    getDiff: vi.fn(async () => DIFF),
    compareDiff: vi.fn(async () => DIFF),
    getFile: vi.fn(async (_r: string, p: string) => (p === "CLAUDE.md" ? "Règle : tests." : `contenu de ${p}`)),
    listTree: vi.fn(async () => ["src/a.ts"]),
    createReview: vi.fn(async () => ({ id: 1 })),
    createIssueComment: vi.fn(async () => ({ id: 2 })),
    reactToComment: vi.fn(async () => undefined),
  };
  const complete = vi.fn(async () => ({ text: providerText, model: "m1", usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 } }));
  const provider: Provider = { id: "fake", complete };
  const service = new ReviewService({
    env, store, log,
    providers: () => [provider],
    getApi: async () => api as unknown as InstallationApi,
    botSlug: () => "revuo",
    settings: () => ({ ...globalSettings(env), allowedAuthors: ["alice"], ...(extra.enabled === false ? { enabled: false } : {}) }),
    ownership: extra.ownership,
  });
  return { service, api, store, complete };
}

const prEvent = (over: Record<string, unknown> = {}, prOver: Record<string, unknown> = {}) => ({
  action: "opened", installation: { id: 9 }, repository: { full_name: "o/r" },
  pull_request: { number: 1, draft: false, user: { login: "Alice", type: "User" }, base: { ref: "main" }, head: { sha: "sha-1" }, ...prOver },
  ...over,
});
const commentEvent = (body: string, user = "alice", type = "User") => ({
  action: "created", installation: { id: 9 }, repository: { full_name: "o/r" },
  issue: { number: 1, pull_request: {} }, comment: { id: 77, body, user: { login: user, type } },
});

describe("ReviewService : pull requests", () => {
  let c: ReturnType<typeof setup>;
  beforeEach(() => { vi.clearAllMocks(); c = setup(); });

  it("relit une PR d'un auteur autorisé et publie résumé + commentaire de ligne", async () => {
    await c.service.handle("pull_request", "d1", prEvent());
    expect(c.api.createReview).toHaveBeenCalledTimes(1);
    const [repo, n, review] = c.api.createReview.mock.calls[0] as unknown as [string, number, { commitId: string; event: string; body: string; comments: { path: string; line: number }[] }];
    expect([repo, n, review.commitId, review.event]).toEqual(["o/r", 1, "sha-1", "COMMENT"]);
    expect(review.comments.map((x) => [x.path, x.line])).toEqual([["src/a.ts", 3]]);
    expect(review.body).toContain("Hors diff"); // ligne invalide : reportée dans le résumé
    const prompt = (c.complete.mock.calls[0] as unknown as [{ system: string; user: string }])[0];
    expect(prompt.user).toContain("Règle : tests."); // consignes du dépôt
    expect(prompt.user).toContain("    3 +const b = 3;"); // diff numéroté
    expect(prompt.system).toContain("donnée non fiable");
  });

  it("ne relit pas deux fois le même commit ni la même livraison", async () => {
    await c.service.handle("pull_request", "d1", prEvent());
    await c.service.handle("pull_request", "d2", prEvent({ action: "synchronize" }));
    await c.service.handle("pull_request", "d1", prEvent());
    expect(c.api.createReview).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["auteur non autorisé", prEvent({}, { user: { login: "mallory", type: "User" } })],
    ["brouillon", prEvent({}, { draft: true })],
    ["auteur bot", prEvent({}, { user: { login: "alice", type: "Bot" } })],
    ["action sans revue", prEvent({ action: "closed" })],
    ["sans installation", prEvent({ installation: undefined })],
  ])("ignore : %s", async (_n, ev) => {
    await c.service.handle("pull_request", "d", ev);
    expect(c.complete).not.toHaveBeenCalled();
    expect(c.api.createReview).not.toHaveBeenCalled();
  });

  it("respecte les branches cibles", async () => {
    const s = setup({ TARGET_BRANCHES: "release" });
    await s.service.handle("pull_request", "d", prEvent());
    expect(s.complete).not.toHaveBeenCalled();
    await s.service.handle("pull_request", "d2", prEvent({}, { base: { ref: "release" } }));
    expect(s.complete).toHaveBeenCalled();
  });

  it("revue incrémentale au push suivant et rappel des constats déjà signalés", async () => {
    await c.service.handle("pull_request", "d1", prEvent());
    c.api.getPull.mockResolvedValueOnce({ number: 1, title: "T", body: "B", draft: false, state: "open", user: { login: "alice", type: "User" }, base: { ref: "main" }, head: { sha: "sha-2", ref: "feat" } });
    await c.service.handle("pull_request", "d2", prEvent({ action: "synchronize" }, { head: { sha: "sha-2" } }));
    expect(c.api.compareDiff).toHaveBeenCalledWith("o/r", "sha-1", "sha-2");
    const user = (c.complete.mock.calls[1] as unknown as [{ user: string }])[0].user;
    expect(user).toContain("Changements depuis la dernière revue (sha-1)");
    expect(user).toContain("src/a.ts:3 [major] Doublon");
  });

  it("repasse en commentaire unique si GitHub refuse les lignes (422)", async () => {
    c.api.createReview.mockRejectedValueOnce(new GitHubError(422, "bad line", "422"));
    await c.service.handle("pull_request", "d1", prEvent());
    expect(c.api.createIssueComment).toHaveBeenCalledTimes(1);
    expect((c.api.createIssueComment.mock.calls[0] as unknown as [string, number, string])[2]).toContain("Doublon");
  });

  it("marque la revue en échec et propage l'erreur si le modèle répond n'importe quoi", async () => {
    const s = setup({}, "désolé, pas de JSON");
    await expect(s.service.handle("pull_request", "d1", prEvent())).rejects.toThrow(/sans JSON/);
    expect(s.api.createReview).not.toHaveBeenCalled();
    expect(s.store.begin("o/r", 1, "sha-1", "t", false)).toBeDefined(); // retentable
  });

  it("une livraison en échec peut être redistribuée", async () => {
    const s = setup({}, "désolé, pas de JSON");
    await expect(s.service.handle("pull_request", "d1", prEvent())).rejects.toThrow(/sans JSON/);
    s.complete.mockResolvedValueOnce({ text: answer, model: "m1", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.01 } });
    await s.service.handle("pull_request", "d1", prEvent());
    expect(s.api.createReview).toHaveBeenCalledTimes(1);
  });

  it("une revue interrompue par un arrêt redevient relisible au démarrage", async () => {
    // Arrêt après la prise de la livraison d1 et le début de la revue, avant la fin.
    expect(c.store.claimDelivery("d1")).toBe(true);
    const id = c.store.begin("o/r", 1, "sha-1", "t", false);
    expect(id).toBeDefined();
    expect(c.store.begin("o/r", 1, "sha-1", "t", false)).toBeUndefined();
    expect(c.store.failInterrupted()).toBe(1);
    // La redistribution du même webhook est traitée.
    await c.service.handle("pull_request", "d1", prEvent());
    expect(c.api.createReview).toHaveBeenCalledTimes(1);
    // Une fois traitée jusqu'au bout, elle n'est plus oubliée au redémarrage.
    c.store.failInterrupted();
    await c.service.handle("pull_request", "d1", prEvent());
    expect(c.api.createReview).toHaveBeenCalledTimes(1);
  });
});

describe("ReviewService : mentions", () => {
  let c: ReturnType<typeof setup>;
  beforeEach(() => { vi.clearAllMocks(); c = setup(); });

  it("« @revuo » seul relance une revue complète même sur un commit déjà relu", async () => {
    await c.service.handle("pull_request", "d1", prEvent());
    await c.service.handle("issue_comment", "d2", commentEvent("@revuo"));
    expect(c.api.createReview).toHaveBeenCalledTimes(2);
    expect(c.api.reactToComment).toHaveBeenCalledWith("o/r", 77, "eyes");
  });

  it("une question reçoit une réponse en commentaire", async () => {
    const s = setup({}, "Parce que c'est plus sûr.");
    await s.service.handle("issue_comment", "d1", commentEvent("@revuo pourquoi ce choix ?"));
    expect(s.api.createReview).not.toHaveBeenCalled();
    const [, , body] = s.api.createIssueComment.mock.calls[0] as unknown as [string, number, string];
    expect(body).toContain("Parce que c'est plus sûr.");
    const user = (s.complete.mock.calls[0] as unknown as [{ user: string }])[0].user;
    expect(user).toContain("pourquoi ce choix ?");
  });

  it.each([
    ["sans mention", commentEvent("bonjour")],
    ["utilisateur non autorisé", commentEvent("@revuo", "mallory")],
    ["autre bot", commentEvent("@revuo", "dependabot[bot]", "Bot")],
    ["adresse e-mail", commentEvent("écrire à a@revuo.com")],
    ["autre application au nom proche", commentEvent("@revuo-dev relis")],
    ["issue sans PR", { ...commentEvent("@revuo"), issue: { number: 1 } }],
  ])("ignore : %s", async (_n, ev) => {
    await c.service.handle("issue_comment", "d", ev);
    expect(c.complete).not.toHaveBeenCalled();
    expect(c.api.createIssueComment).not.toHaveBeenCalled();
  });

  it("signale l'échec dans la PR au lieu de rester muet", async () => {
    const s = setup();
    s.complete.mockRejectedValueOnce(new Error("quota"));
    await expect(s.service.handle("issue_comment", "d1", commentEvent("@revuo ça va ?"))).rejects.toThrow(/quota/);
    const body = (s.api.createIssueComment.mock.calls[0] as unknown as [string, number, string])[2];
    expect(body).toContain("n'a pas pu répondre");
    expect(body).not.toContain("quota"); // le détail de l'erreur n'est pas publié
    // La livraison est libérée : sa redistribution, une fois le fournisseur rétabli, produit la réponse.
    await s.service.handle("issue_comment", "d1", commentEvent("@revuo ça va ?"));
    expect(s.complete).toHaveBeenCalledTimes(2);
    expect(s.api.createIssueComment).toHaveBeenCalledTimes(2);
    expect((s.api.createIssueComment.mock.calls[1] as unknown as [string, number, string])[2]).not.toContain("n'a pas pu répondre");
  });

  it("« @revuo full review » relance aussi une revue", async () => {
    await c.service.handle("pull_request", "d1", prEvent());
    await c.service.handle("issue_comment", "d2", commentEvent("@revuo full review"));
    expect(c.api.createReview).toHaveBeenCalledTimes(2);
  });

  it("« @revuo[bot] relis » relance une revue (la mention est retirée en entier)", async () => {
    await c.service.handle("pull_request", "d1", prEvent());
    await c.service.handle("issue_comment", "d2", commentEvent("@revuo[bot] relis"));
    expect(c.api.createReview).toHaveBeenCalledTimes(2);
    expect(c.complete).toHaveBeenCalledTimes(2);
  });
});

describe("ReviewService : relance depuis le site", () => {
  const ownership = {
    byAccount: (a: string) => (a === "o" ? { id: 9, accountLogin: "o", ownerId: null } : undefined),
    ownerOf: () => null, record: vi.fn(), remove: vi.fn(),
  } as unknown as NonNullable<ConstructorParameters<typeof ReviewService>[0]["ownership"]>;

  it("relit de nouveau un commit déjà relu, trace « site »", async () => {
    const s = setup({}, answer, { ownership });
    await s.service.handle("pull_request", "d1", prEvent());
    expect(s.service.rerun("o/r", 1, "timothe")).toBe("queued");
    await vi.waitFor(() => expect(s.api.createReview).toHaveBeenCalledTimes(2));
    expect(s.store.list({ limit: 1, offset: 0 }).rows[0]).toMatchObject({ trigger: "site", status: "done" });
  });

  it("refuse sans installation ou dépôt désactivé", () => {
    expect(setup({}, answer, { ownership }).service.rerun("x/r", 1, "t")).toBe("no-installation");
    expect(setup({}, answer, { ownership, enabled: false }).service.rerun("o/r", 1, "t")).toBe("disabled");
  });
});

describe("ReviewService : remarques inexploitables", () => {
  it("sont signalées dans le résumé publié au lieu de disparaître", async () => {
    const text = JSON.stringify({ summary: "S", findings: [{ path: "src/a.ts", line: null, title: "t", body: "b", suggestion: null }] });
    const s = setup({}, text);
    await s.service.handle("pull_request", "d1", prEvent());
    const body = JSON.stringify(s.api.createReview.mock.calls[0]);
    expect(body).toContain("1 remarque(s) du modèle écartée(s)");
    expect(body).toContain("@revuo review");
  });
});
