import { describe, expect, it, vi } from "vitest";
import { Credentials, instanceSecretName, userSecretName } from "../src/accounts/credentials.js";
import { monthStart, withinLimits } from "../src/accounts/shares.js";
import { loadEnv } from "../src/config/env.js";
import { openDb, SecretStore } from "../src/db/index.js";
import type { InstallationApi } from "../src/github/app.js";
import { ReviewService } from "../src/review/service.js";
import { ReviewStore } from "../src/review/store.js";
import { parseLimits } from "../src/web/sharing.js";
import { DIFF } from "./fixtures.js";
import { Browser, csrfOf, enroll, makeApp, masterKey } from "./web-helpers.js";

const NOW = Date.parse("2026-12-15T12:00:00Z");
const ORDER = ["claude-api", "gemini"];

function setup() {
  const db = openDb(":memory:");
  const env = loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: masterKey, ADMIN_LOGINS: "timothe" });
  const secrets = new SecretStore(db, masterKey);
  secrets.set(instanceSecretName("claude-api"), "cle-instance-123");
  const add = (login: string, status = "active") =>
    Number(db.prepare("INSERT INTO users (login, github_id, role, status) VALUES (?,?, 'member', ?)").run(login, Math.floor(Math.random() * 1e9), status).lastInsertRowid);
  const creds = new Credentials(db, env, secrets, () => NOW);
  /** Appel déjà payé ce mois-ci. */
  const call = (ownerId: number, shareId: number | null, cost: number | null, startedAt = "2026-12-10 08:00:00") =>
    db
      .prepare("INSERT INTO reviews (repo, pr_number, head_sha, trigger, status, kind, owner_id, share_id, provider, cost_usd, started_at) VALUES ('o/r',1,'s','t','done','review',?,?,'p',?,?)")
      .run(ownerId, shareId, cost, startedAt);
  return { db, env, secrets, add, creds, shares: creds.shares, call };
}

describe("limites et partages (USR-04)", () => {
  it("mois civil UTC, limites atteintes à égalité", () => {
    expect(monthStart(Date.parse("2026-12-31T23:59:59Z"))).toBe("2026-12-01 00:00:00");
    expect(monthStart(Date.parse("2027-01-01T00:00:00Z"))).toBe("2027-01-01 00:00:00");
    expect(withinLimits({ maxCalls: null, maxCostUsd: null }, { calls: 1e6, costUsd: 1e6 })).toBe(true);
    expect(withinLimits({ maxCalls: 3, maxCostUsd: null }, { calls: 3, costUsd: 0 })).toBe(false);
    expect(withinLimits({ maxCalls: null, maxCostUsd: 1 }, { calls: 9, costUsd: 0.99 })).toBe(true);
    expect(withinLimits({ maxCalls: 0, maxCostUsd: null }, { calls: 0, costUsd: 0 })).toBe(false);
  });

  it("partage : compte actif obligatoire, pas vers soi, mise à jour, retrait par l'un des deux seulement", () => {
    const t = setup();
    const alice = t.add("alice");
    const bob = t.add("bob");
    const carol = t.add("carol");
    t.add("dave", "pending");
    expect(() => t.shares.upsert(alice, "inconnu", { maxCalls: null, maxCostUsd: null })).toThrow(/Aucun compte actif/);
    expect(() => t.shares.upsert(alice, "dave", { maxCalls: null, maxCostUsd: null })).toThrow(/Aucun compte actif/);
    expect(() => t.shares.upsert(alice, "Alice", { maxCalls: null, maxCostUsd: null })).toThrow(/propres identifiants/);
    const s = t.shares.upsert(alice, "Bob", { maxCalls: 5, maxCostUsd: null });
    expect(t.shares.upsert(alice, "bob", { maxCalls: 2, maxCostUsd: 1.5 })).toMatchObject({ id: s.id, maxCalls: 2, maxCostUsd: 1.5 });
    expect(t.shares.received(bob).map((x) => x.ownerLogin)).toEqual(["alice"]);
    expect(t.shares.remove(s.id, carol)).toBe(false);
    expect(t.shares.remove(s.id, bob)).toBe(true);
    expect(t.shares.given(alice)).toEqual([]);
  });

  it("ses identifiants d'abord, puis les partages reçus, chacun dans sa limite", () => {
    const t = setup();
    const alice = t.add("alice");
    const bob = t.add("bob");
    t.secrets.set(userSecretName(bob, "gemini"), "cle-gemini-bob");
    t.secrets.set(userSecretName(alice, "claude-api"), "cle-claude-alice");
    const share = t.shares.upsert(alice, "bob", { maxCalls: 2, maxCostUsd: null });
    const ids = () => t.creds.providers(bob, ORDER).map((p) => `${p.id}:${p.billing?.keyOwnerId}:${p.billing?.shareId}`);
    expect(ids()).toEqual([`gemini:${bob}:null`, `claude-api:${alice}:${share.id}`]);

    t.shares.setSelfLimits(bob, { maxCalls: null, maxCostUsd: 1 });
    t.call(bob, null, 0.6);
    t.call(bob, null, null); // abonnement : ne compte que dans le nombre
    t.call(bob, null, 0.6, "2026-11-30 23:00:00"); // mois précédent
    expect(t.shares.selfUsage(bob)).toEqual({ calls: 2, costUsd: 0.6 });
    expect(ids()).toHaveLength(2);
    t.call(bob, null, 0.5);
    expect(ids()).toEqual([`claude-api:${alice}:${share.id}`]); // 1,10 $ ≥ 1 $ : ses clés sont mises de côté

    t.call(bob, share.id, 0.01);
    t.call(bob, share.id, 0.01);
    expect(t.shares.shareUsage(share.id)).toEqual({ calls: 2, costUsd: 0.02 });
    expect(ids()).toEqual([]);
    // La consommation par le partage ne compte pas dans la limite personnelle d'Alice.
    expect(t.shares.selfUsage(alice)).toEqual({ calls: 0, costUsd: 0 });
  });

  it("un administrateur partage les identifiants de l'instance ; partage ignoré si son auteur est suspendu", () => {
    const t = setup();
    const admin = t.add("timothe");
    const bob = t.add("bob");
    t.secrets.set(instanceSecretName("gemini"), "cle-gemini-instance");
    const share = t.shares.upsert(admin, "bob", { maxCalls: null, maxCostUsd: null });
    expect(t.creds.providers(bob, ORDER).map((p) => [p.id, p.billing])).toEqual([
      ["claude-api", { keyOwnerId: null, shareId: share.id }],
      ["gemini", { keyOwnerId: null, shareId: share.id }],
    ]);
    const alice = t.add("alice");
    t.secrets.set(userSecretName(alice, "gemini"), "cle-gemini-alice");
    t.shares.upsert(alice, "bob", { maxCalls: null, maxCostUsd: null });
    t.db.prepare("UPDATE users SET status='suspended' WHERE id = ?").run(alice);
    expect(t.creds.providers(bob, ORDER).every((p) => p.billing?.keyOwnerId === null)).toBe(true);
  });

  it("réservation atomique : les appels en cours comptent dans la limite", async () => {
    const t = setup();
    const bob = t.add("bob");
    t.secrets.set(userSecretName(bob, "gemini"), "cle-gemini-bob");
    t.shares.setSelfLimits(bob, { maxCalls: 2, maxCostUsd: null });
    const [own] = t.creds.setsFor(bob);
    expect(t.creds.reserve(own!)).toBe(true);
    expect(t.creds.reserve(own!)).toBe(true);
    expect(t.creds.reserve(own!)).toBe(false); // deux appels en vol = limite atteinte
    t.creds.release(own!);
    await new Promise((r) => setImmediate(r));
    expect(t.creds.reserve(own!)).toBe(true);
    for (let i = 0; i < 3; i++) t.creds.release(own!);
    await new Promise((r) => setImmediate(r));
    // Limite de coût : un seul appel à la fois.
    t.shares.setSelfLimits(bob, { maxCalls: null, maxCostUsd: 5 });
    const [set] = t.creds.setsFor(bob);
    let release!: () => void;
    const first = t.creds.guarded(set!, "gemini", () => new Promise<string>((r) => (release = () => r("ok"))));
    await expect(t.creds.guarded(set!, "gemini", async () => "deux")).rejects.toThrow(/limite mensuelle/);
    release();
    await expect(first).resolves.toBe("ok");
  });

  it("identifiants de l'instance partagés à un membre : sans les serveurs locaux", () => {
    const db = openDb(":memory:");
    const env = loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: masterKey, ADMIN_LOGINS: "timothe", OLLAMA_BASE_URL: "http://10.0.0.2:11434/v1", OLLAMA_MODEL: "qwen" });
    const add = (login: string) => Number(db.prepare("INSERT INTO users (login, github_id, role, status) VALUES (?,?, 'member', 'active')").run(login, Math.floor(Math.random() * 1e9)).lastInsertRowid);
    const secrets = new SecretStore(db, masterKey);
    secrets.set(instanceSecretName("gemini"), "cle-gemini");
    const creds = new Credentials(db, env, secrets);
    const admin = add("timothe");
    const bob = add("bob");
    creds.shares.upsert(admin, "bob", { maxCalls: null, maxCostUsd: null });
    expect(creds.providers(admin, ["gemini", "ollama"]).map((p) => p.id)).toEqual(["gemini", "ollama"]);
    expect(creds.providers(bob, ["gemini", "ollama"]).map((p) => p.id)).toEqual(["gemini"]);
  });

  it("le pipeline enregistre qui a payé l'appel", async () => {
    const t = setup();
    const alice = t.add("alice");
    const bob = t.add("bob");
    t.secrets.set(userSecretName(alice, "claude-api"), "cle-claude-alice");
    const share = t.shares.upsert(alice, "bob", { maxCalls: null, maxCostUsd: null });
    const api = {
      getPull: vi.fn(async () => ({ number: 1, title: "T", body: "", draft: false, state: "open", user: { login: "bob", type: "User" }, base: { ref: "main" }, head: { sha: "s1", ref: "f" } })),
      getDiff: vi.fn(async () => DIFF), compareDiff: vi.fn(async () => DIFF), getFile: vi.fn(async () => undefined), listTree: vi.fn(async () => []),
      createReview: vi.fn(async () => ({ id: 1 })), createIssueComment: vi.fn(), reactToComment: vi.fn(),
    };
    const answer = { text: '{"summary":"ok","verdict":"comment","findings":[]}', model: "m", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.02 } };
    const svc = new ReviewService({
      env: t.env,
      store: new ReviewStore(t.db),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      // Vrais jeux d'identifiants, appel au modèle simulé.
      providers: (order, ownerId) => t.creds.providers(ownerId, order).map((p) => ({ ...p, complete: async () => answer })),
      ownership: { record: vi.fn(), remove: vi.fn(), ownerOf: () => bob } as never,
      getApi: async () => api as unknown as InstallationApi,
      botSlug: () => "revuo",
    });
    await svc.reviewPull(1, "bob/r", 1, "t", false);
    expect(t.db.prepare("SELECT owner_id, key_owner_id, share_id, cost_usd FROM reviews").get()).toEqual({ owner_id: bob, key_owner_id: alice, share_id: share.id, cost_usd: 0.02 });
    expect(t.shares.shareUsage(share.id)).toEqual({ calls: 1, costUsd: 0.02 });
  });
});

describe("page Partages (USR-04)", () => {
  it("formulaire de limites : vide = illimité, virgule décimale, valeurs invalides refusées", () => {
    expect(parseLimits({ max_calls: "", max_cost_usd: "" }).limits).toEqual({ maxCalls: null, maxCostUsd: null });
    expect(parseLimits({ max_calls: "10", max_cost_usd: "2,5" }).limits).toEqual({ maxCalls: 10, maxCostUsd: 2.5 });
    expect(parseLimits({ max_calls: "1.5" }).errors).toHaveLength(1);
    expect(parseLimits({ max_calls: "-1", max_cost_usd: "abc" }).errors).toHaveLength(2);
  });

  it("partager, voir le partage reçu, y renoncer", async () => {
    const t = makeApp({ ADMIN_LOGINS: "timothe", WEB_ALLOWED_LOGINS: "", SIGNUP_MODE: "open" });
    t.setUser({ login: "alice", id: 7 });
    const alice = new Browser(t.app);
    await enroll(alice, t.clock);
    t.setUser({ login: "bob", id: 8 });
    const bob = new Browser(t.app);
    await enroll(bob, t.clock);

    const page = await alice.get("/app/sharing");
    expect(page.body).toContain("Partager vos identifiants");
    const csrf = csrfOf(page.body);
    expect((await alice.post("/app/sharing/give", { login: "bob", max_calls: "", max_cost_usd: "" })).statusCode).toBe(403);
    expect((await alice.post("/app/sharing/give", { _csrf: csrf, login: "personne", max_calls: "", max_cost_usd: "" })).body).toContain("Aucun compte actif");
    expect((await alice.post("/app/sharing/give", { _csrf: csrf, login: "bob", max_calls: "x", max_cost_usd: "" })).statusCode).toBe(400);
    const ok = await alice.post("/app/sharing/give", { _csrf: csrf, login: "Bob", max_calls: "20", max_cost_usd: "5" });
    expect(ok.body).toContain("Partage avec bob enregistré");
    expect(ok.body).toContain("20 appel(s), 5.00 $");

    const seen = await bob.get("/app/sharing");
    expect(seen.body).toContain("Partagés avec vous");
    expect(seen.body).toContain("alice");
    const id = (t.db.prepare("SELECT id FROM key_shares").get() as { id: number }).id;
    const gone = await bob.post(`/app/sharing/${id}/delete`, { _csrf: csrfOf(seen.body) });
    expect(gone.body).toContain("Partage retiré");
    expect((await bob.post(`/app/sharing/${id}/delete`, { _csrf: csrfOf(seen.body) })).statusCode).toBe(404);

    const self = await alice.post("/app/sharing/self", { _csrf: csrf, max_calls: "100", max_cost_usd: "" });
    expect(self.body).toContain("Limites enregistrées");
    expect(t.db.prepare("SELECT max_calls, max_cost_usd FROM users WHERE login='alice'").get()).toEqual({ max_calls: 100, max_cost_usd: null });
  });
});
