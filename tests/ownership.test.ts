import { describe, expect, it, vi } from "vitest";
import { OwnershipStore } from "../src/accounts/ownership.js";
import { openDb } from "../src/db/index.js";
import type { InstallationApi } from "../src/github/app.js";
import { loadEnv } from "../src/config/env.js";
import { ReviewService } from "../src/review/service.js";
import { ReviewStore } from "../src/review/store.js";
import { globalSettings, RepoSettingsStore } from "../src/review/settings.js";
import { parseRepoForm } from "../src/web/repos.js";
import { DIFF } from "./fixtures.js";
import { Browser, csrfOf, enroll, makeApp, masterKey } from "./web-helpers.js";

type Db = ReturnType<typeof openDb>;
const addUser = (db: Db, login: string, status = "active", role = "member") =>
  Number(db.prepare("INSERT INTO users (login, github_id, role, status) VALUES (?,?,?,?)").run(login, Math.floor(Math.random() * 1e9), role, status).lastInsertRowid);

describe("OwnershipStore (USR-02)", () => {
  it("la personne qui installe l'app devient propriétaire, sinon le compte du même nom", () => {
    const db = openDb(":memory:");
    const o = new OwnershipStore(db);
    const alice = addUser(db, "alice");
    const acme = addUser(db, "acme");
    expect(o.record(1, "Acme", "Alice").ownerId).toBe(alice);
    expect(o.record(2, "acme", "inconnu").ownerId).toBe(acme);
    expect(o.record(3, "personne").ownerId).toBeNull();
    // Un propriétaire fixé n'est pas remplacé par un nouvel événement.
    expect(o.record(1, "acme", "acme").ownerId).toBe(alice);
  });

  it("compte inscrit après l'installation : rattaché par le nom du compte GitHub ; compte en attente ignoré", () => {
    const db = openDb(":memory:");
    const o = new OwnershipStore(db);
    o.record(5, "bob");
    addUser(db, "bob", "pending");
    expect(o.ownerOf(5, "bob")).toBeNull();
    db.prepare("UPDATE users SET status='active' WHERE login='bob'").run();
    const bob = (db.prepare("SELECT id FROM users WHERE login='bob'").get() as { id: number }).id;
    expect(o.ownerOf(5, "bob")).toBe(bob);
    expect(o.ownerOfRepo("Bob/projet")).toBe(bob);
    expect(o.ownerOfRepo("autre/projet")).toBeUndefined();
  });

  it("compte GitHub renommé : nouveau nom enregistré, propriétaire conservé", () => {
    const db = openDb(":memory:");
    const o = new OwnershipStore(db);
    const alice = addUser(db, "alice");
    o.record(5, "acme", "alice");
    expect(o.ownerOf(5, "Acme-Corp")).toBe(alice);
    expect(o.get(5)?.accountLogin).toBe("acme-corp");
    expect(o.ownerOfRepo("acme-corp/r")).toBe(alice);
  });

  it("un choix d'administrateur n'est jamais remplacé, même « instance »", () => {
    const db = openDb(":memory:");
    const o = new OwnershipStore(db);
    addUser(db, "bob");
    o.record(5, "bob");
    o.assign(5, null);
    expect(o.ownerOf(5, "bob")).toBeNull();
    expect(o.record(5, "bob", "bob").ownerId).toBeNull();
    o.remove(5);
    expect(o.get(5)).toBeUndefined();
  });
});

describe("pipeline : propriétaire des revues (USR-02)", () => {
  function setup() {
    const db = openDb(":memory:");
    const env = loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: masterKey });
    const store = new ReviewStore(db);
    const ownership = new OwnershipStore(db);
    const api = {
      getPull: vi.fn(async (_r: string, n: number) => ({ number: n, title: "T", body: "", draft: false, state: "open", user: { login: "alice", type: "User" }, base: { ref: "main" }, head: { sha: "sha-" + n, ref: "f" } })),
      getDiff: vi.fn(async () => DIFF),
      compareDiff: vi.fn(async () => DIFF),
      getFile: vi.fn(async () => undefined),
      listTree: vi.fn(async () => []),
      createReview: vi.fn(async () => ({ id: 1 })),
      createIssueComment: vi.fn(async () => ({ id: 2 })),
      reactToComment: vi.fn(async () => undefined),
    };
    const complete = vi.fn(async () => ({ text: '{"summary":"ok","verdict":"comment","findings":[]}', model: "m", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }));
    const deps: ConstructorParameters<typeof ReviewService>[0] = {
      env, store, ownership,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      providers: () => [{ id: "fake", complete }],
      getApi: async () => api as unknown as InstallationApi,
      botSlug: () => "revuo",
      settings: () => ({ ...globalSettings(env), allowedAuthors: ["alice"] }),
    };
    const svc = new ReviewService(deps);
    return { db, env, svc, store, ownership, deps };
  }

  it("événement installation : rattachement puis suppression ; la revue porte le propriétaire", async () => {
    const t = setup();
    const alice = addUser(t.db, "alice");
    await t.svc.handle("installation", "d1", { action: "created", installation: { id: 9, account: { login: "acme" } }, sender: { login: "alice" } });
    expect(t.ownership.get(9)?.ownerId).toBe(alice);
    await t.svc.handle("pull_request", "d2", {
      action: "opened", installation: { id: 9 }, repository: { full_name: "acme/r" },
      pull_request: { number: 1, draft: false, user: { login: "alice", type: "User" }, base: { ref: "main" }, head: { sha: "sha-1" } },
    });
    expect(t.store.list({ limit: 10, offset: 0, scope: { ownerId: alice } }).total).toBe(1);
    expect(t.store.list({ limit: 10, offset: 0, scope: { ownerId: alice + 1 } }).total).toBe(0);
    await t.svc.handle("installation", "d3", { action: "deleted", installation: { id: 9, account: { login: "acme" } }, sender: { login: "alice" } });
    expect(t.ownership.get(9)).toBeUndefined();
  });

  it("auteur retiré de la liste pendant l'attente dans la file : revue abandonnée", async () => {
    const t = setup();
    const repoSettings = new RepoSettingsStore(t.db, t.env);
    const svc = new ReviewService({ ...t.deps, settings: (r) => repoSettings.effective(r, { allowedAuthors: ["alice"] }) });
    await svc.reviewPull(4, "zed/r", 2, "pull_request:opened", false);
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM reviews").get()).toEqual({ n: 1 });
    // La liste du dépôt ne contient plus alice : sa PR encore en file n'est pas relue.
    repoSettings.save("zed/r", { ...parseRepoForm({ enabled: "on", allowed_authors: "bob" }).overrides! });
    await svc.reviewPull(4, "zed/r", 3, "pull_request:synchronize", false);
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM reviews").get()).toEqual({ n: 1 });
  });

  it("installation inconnue : créée à la volée, revue rattachée à l'instance", async () => {
    const t = setup();
    await t.svc.reviewPull(4, "zed/r", 2, "pull_request:opened", false);
    expect(t.ownership.get(4)).toMatchObject({ accountLogin: "zed", ownerId: null });
    expect(t.db.prepare("SELECT owner_id FROM reviews").get()).toEqual({ owner_id: null });
  });
});

describe("site : cloisonnement par compte (USR-02)", () => {
  async function twoAccounts() {
    const listRepos = vi.fn(async () => [
      { fullName: "Bob/projet", private: false, installationId: 2 },
      { fullName: "Timothe/revuo", private: true, installationId: 1 },
    ]);
    const t = makeApp({ ADMIN_LOGINS: "timothe", WEB_ALLOWED_LOGINS: "", SIGNUP_MODE: "open" }, undefined, { listRepos });
    const admin = new Browser(t.app);
    await enroll(admin, t.clock);
    t.setUser({ login: "bob", id: 8 });
    const bob = new Browser(t.app);
    await enroll(bob, t.clock);
    const id = (login: string) => (t.db.prepare("SELECT id FROM users WHERE login = ?").get(login) as { id: number }).id;
    const insert = t.db.prepare("INSERT INTO reviews (repo, pr_number, head_sha, trigger, status, kind, owner_id, cost_usd, provider) VALUES (?,?,?,?,?,?,?,?,?)");
    insert.run("Bob/projet", 1, "a", "t", "done", "review", id("bob"), 0.5, "p");
    insert.run("Timothe/revuo", 1, "b", "t", "done", "review", id("timothe"), 2, "p");
    insert.run("Ancien/depot", 1, "c", "t", "done", "review", null, 3, "p");
    return { ...t, admin, bob, id };
  }

  it("un membre ne voit que ses dépôts, ses revues et ses coûts", async () => {
    const t = await twoAccounts();
    const repos = await t.bob.get("/app/repos");
    expect(repos.body).toContain("Bob/projet");
    expect(repos.body).not.toContain("Timothe/revuo");
    expect((await t.bob.get("/app/repos/Timothe/revuo")).statusCode).toBe(404);
    expect((await t.bob.get("/app/repos/Bob/projet")).statusCode).toBe(200);
    const page = await t.bob.get("/app/repos/Bob/projet");
    expect((await t.bob.post("/app/repos/Timothe/revuo", { _csrf: csrfOf(page.body), enabled: "on" })).statusCode).toBe(404);
    expect((await t.bob.post("/app/repos/Timothe/revuo/reset", { _csrf: csrfOf(page.body) })).statusCode).toBe(404);

    const history = await t.bob.get("/app/reviews");
    expect(history.body).toContain("Bob/projet");
    expect(history.body).not.toContain("Timothe/revuo");
    expect(history.body).not.toContain("Ancien/depot");
    const ids = t.db.prepare("SELECT id, repo FROM reviews").all() as { id: number; repo: string }[];
    expect((await t.bob.get(`/app/reviews/${ids.find((r) => r.repo === "Timothe/revuo")!.id}`)).statusCode).toBe(404);
    const usage = await t.bob.get("/app/usage?period=all");
    expect(usage.body).toContain("0.5000 $");
    expect(usage.body).not.toContain("2.00 $");
  });

  it("l'administrateur voit tout et peut changer le propriétaire d'une installation", async () => {
    const t = await twoAccounts();
    const repos = await t.admin.get("/app/repos");
    expect(repos.body).toContain("Bob/projet");
    expect(repos.body).toContain("Timothe/revuo");
    const history = await t.admin.get("/app/reviews");
    expect(history.body).toContain("Ancien/depot");

    const page = await t.admin.get("/app/admin/users");
    expect(page.body).toContain("Installations de l'app");
    const r = await t.admin.post("/app/admin/installations/2", { _csrf: csrfOf(page.body), owner: String(t.id("timothe")) });
    expect(r.body).toContain("bob rattachée à timothe");
    expect((await t.bob.get("/app/repos")).body).not.toContain("Bob/projet");
    const bad = await t.admin.post("/app/admin/installations/2", { _csrf: csrfOf(page.body), owner: "999" });
    expect(bad.statusCode).toBe(400);
    expect((await t.admin.post("/app/admin/installations/2", { _csrf: csrfOf(page.body), owner: "" })).statusCode).toBe(400);
    // Propriétaire suspendu : affiché et sélectionné, renvoyé tel quel sans erreur.
    t.db.prepare("UPDATE users SET status='suspended' WHERE login='timothe'").run();
    t.db.prepare("UPDATE users SET role='admin' WHERE login='timothe'").run();
    const after = await t.admin.get("/app/admin/users");
    expect(after.body).toMatch(/<option value="\d+" selected>timothe \(inactif\)<\/option>/);
    expect((await t.admin.post("/app/admin/installations/2", { _csrf: csrfOf(page.body), owner: String(t.id("timothe")) })).statusCode).toBe(200);
    expect((await t.admin.post("/app/admin/installations/2", { _csrf: csrfOf(page.body), owner: "instance" })).body).toContain("rattachée à l&#39;instance");
    // Un membre ne peut pas changer de propriétaire.
    expect((await t.bob.post("/app/admin/installations/2", { _csrf: csrfOf(page.body), owner: String(t.id("bob")) })).statusCode).toBe(403);
  });
});
