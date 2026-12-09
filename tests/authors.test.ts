import { describe, expect, it, vi } from "vitest";
import { AuthorStore } from "../src/accounts/authors.js";
import { OwnershipStore } from "../src/accounts/ownership.js";
import { loadEnv } from "../src/config/env.js";
import { openDb } from "../src/db/index.js";
import type { InstallationApi } from "../src/github/app.js";
import { ReviewService } from "../src/review/service.js";
import { RepoSettingsStore } from "../src/review/settings.js";
import { ReviewStore } from "../src/review/store.js";
import { DIFF } from "./fixtures.js";
import { Browser, csrfOf, enroll, makeApp, masterKey } from "./web-helpers.js";

function setup(over: Record<string, string> = {}) {
  const db = openDb(":memory:");
  const env = loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: masterKey, ADMIN_LOGINS: "timothe", ...over });
  const add = (login: string, role = "member") =>
    Number(db.prepare("INSERT INTO users (login, github_id, role, status) VALUES (?,?,?, 'active')").run(login, Math.floor(Math.random() * 1e9), role).lastInsertRowid);
  const authors = new AuthorStore(db, env);
  authors.saveInstance(["timothe", "ami"]);
  return { db, env, add, authors };
}

describe("AuthorStore (USR-05)", () => {
  it("valeurs par défaut : instance et administrateurs = liste de l'instance, membre = son login", () => {
    const t = setup();
    const admin = t.add("timothe");
    const bob = t.add("bob");
    expect(t.authors.defaultFor(null)).toEqual(["timothe", "ami"]);
    expect(t.authors.defaultFor(admin)).toEqual(["timothe", "ami"]);
    expect(t.authors.defaultFor(bob)).toEqual(["bob"]);
    t.authors.save(bob, ["bob", "carol"]);
    expect(t.authors.defaultFor(bob)).toEqual(["bob", "carol"]);
    expect(t.authors.fallbackFor(bob)).toEqual(["bob"]);
    t.authors.save(bob, null);
    expect(t.authors.saved(bob)).toBeUndefined();
    const vide = setup();
    vide.authors.saveInstance(null);
    expect(vide.authors.defaultFor(vide.add("timothe"))).toEqual(["timothe"]);
    expect(vide.authors.defaultFor(null)).toEqual([]);
  });

  it("le pipeline applique les auteurs du propriétaire, puis la surcharge du dépôt", async () => {
    const t = setup();
    const bob = t.add("bob");
    const ownership = new OwnershipStore(t.db);
    const settings = new RepoSettingsStore(t.db, t.env);
    const authorOf = new Map<number, string>();
    const api = {
      getPull: vi.fn(async (_r: string, n: number) => ({ number: n, title: "T", body: "", draft: false, state: "open", user: { login: authorOf.get(n) ?? "x", type: "User" }, base: { ref: "main" }, head: { sha: "s" + n, ref: "f" } })),
      getDiff: vi.fn(async () => DIFF), compareDiff: vi.fn(async () => DIFF), getFile: vi.fn(async () => undefined), listTree: vi.fn(async () => []),
      createReview: vi.fn(async () => ({ id: 1 })), createIssueComment: vi.fn(), reactToComment: vi.fn(),
    };
    const complete = vi.fn(async () => ({ text: '{"summary":"ok","verdict":"comment","findings":[]}', model: "m", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }));
    const svc = new ReviewService({
      env: t.env, store: new ReviewStore(t.db), log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, ownership,
      providers: () => [{ id: "fake", complete }],
      settings: (repo) => settings.effective(repo, { allowedAuthors: t.authors.defaultFor(ownership.ownerOfRepo(repo) ?? null) }),
      getApi: async () => api as unknown as InstallationApi,
      botSlug: () => "revuo",
    });
    let n = 0;
    const pr = (author: string) =>
      authorOf.set(n + 1, author) &&
      svc.handle("pull_request", `d${++n}`, {
        action: "opened", installation: { id: 3 }, repository: { full_name: "bob/projet" },
        pull_request: { number: n, draft: false, user: { login: author, type: "User" }, base: { ref: "main" }, head: { sha: "s" + n } },
      });
    await pr("Bob"); // installation inconnue : rattachée à bob avant la lecture des réglages
    expect(ownership.ownerOfRepo("bob/projet")).toBe(bob);
    expect(complete).toHaveBeenCalledTimes(1);
    await pr("timothe"); // ALLOWED_AUTHORS de l'instance ne s'applique pas aux dépôts de bob
    expect(complete).toHaveBeenCalledTimes(1);
    t.authors.save(bob, ["timothe"]);
    await pr("timothe");
    expect(complete).toHaveBeenCalledTimes(2);
    settings.save("bob/projet", { enabled: true, allowedAuthors: ["carol"], targetBranches: null, language: null, instructions: null, publishMode: null, reviewStrategy: null, providerOrder: null });
    await pr("timothe");
    await pr("carol");
    expect(complete).toHaveBeenCalledTimes(3);
  });
});

describe("page Dépôts : auteurs autorisés (USR-05)", () => {
  it("un membre règle ses auteurs par défaut, repris en indication sur ses dépôts", async () => {
    const listRepos = vi.fn(async () => [{ fullName: "bob/projet", private: false, installationId: 2 }]);
    const t = makeApp({ ADMIN_LOGINS: "timothe", WEB_ALLOWED_LOGINS: "", SIGNUP_MODE: "open" }, undefined, { listRepos });
    t.setUser({ login: "bob", id: 8 });
    const bob = new Browser(t.app);
    await enroll(bob, t.clock);
    const list = await bob.get("/app/repos");
    expect(list.body).toContain("Auteurs autorisés de vos dépôts");
    expect(list.body).toContain("<strong>bob</strong> <span class=\"muted\">(valeur par défaut)</span>");
    const csrf = csrfOf(list.body);
    expect((await bob.post("/app/repos/authors", { allowed_authors: "carol" })).statusCode).toBe(403);
    expect((await bob.post("/app/repos/authors", { _csrf: csrf, allowed_authors: "pas valide!" })).statusCode).toBe(400);
    const ok = await bob.post("/app/repos/authors", { _csrf: csrf, allowed_authors: "Bob, carol carol" });
    expect(ok.body).toContain("Auteurs autorisés enregistrés");
    expect(ok.body).toContain("<strong>bob, carol</strong>");
    expect(t.db.prepare("SELECT allowed_authors FROM users WHERE login='bob'").get()).toEqual({ allowed_authors: '["bob","carol"]' });
    const edit = await bob.get("/app/repos/bob/projet");
    expect(edit.body).toContain('placeholder="bob, carol"');
    await bob.post("/app/repos/authors", { _csrf: csrf, allowed_authors: "" });
    expect(t.db.prepare("SELECT allowed_authors FROM users WHERE login='bob'").get()).toEqual({ allowed_authors: null });
    // La liste de l'instance est réservée aux administrateurs.
    expect(list.body).not.toContain("Auteurs autorisés de l'instance");
    expect((await bob.post("/app/repos/instance-authors", { _csrf: csrf, allowed_authors: "bob" })).statusCode).toBe(403);
  });

  it("un administrateur règle la liste de l'instance (dépôts sans propriétaire)", async () => {
    const t = makeApp({ ADMIN_LOGINS: "timothe", WEB_ALLOWED_LOGINS: "" }, undefined, { listRepos: async () => [] });
    const admin = new Browser(t.app);
    await enroll(admin, t.clock);
    const list = await admin.get("/app/repos");
    expect(list.body).toContain("Auteurs autorisés de l'instance");
    const csrf = csrfOf(list.body);
    expect((await admin.post("/app/repos/instance-authors", { _csrf: csrf, allowed_authors: "pas valide!" })).statusCode).toBe(400);
    await admin.post("/app/repos/instance-authors", { _csrf: csrf, allowed_authors: "Timothe ami" });
    expect(new AuthorStore(t.db, t.env).defaultFor(null)).toEqual(["timothe", "ami"]);
    await admin.post("/app/repos/instance-authors", { _csrf: csrf, allowed_authors: "" });
    expect(new AuthorStore(t.db, t.env).defaultFor(null)).toEqual([]);
  });
});
