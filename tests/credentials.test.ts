import { describe, expect, it, vi } from "vitest";
import { Credentials, instanceSecretName, userSecretName, withoutLocalServers } from "../src/accounts/credentials.js";
import { loadEnv } from "../src/config/env.js";
import { openDb, SecretStore } from "../src/db/index.js";
import type { InstallationApi } from "../src/github/app.js";
import { ReviewService } from "../src/review/service.js";
import { ReviewStore } from "../src/review/store.js";
import { DIFF } from "./fixtures.js";
import { Browser, csrfOf, enroll, makeApp, masterKey } from "./web-helpers.js";

const ENV = {
  PUBLIC_URL: "https://x.example",
  MASTER_KEY: masterKey,
  ADMIN_LOGINS: "timothe",
  OLLAMA_BASE_URL: "http://10.0.0.2:11434/v1",
  OLLAMA_MODEL: "qwen",
};
const ORDER = ["claude-subscription", "claude-api", "gemini", "ollama"];

function setup() {
  const db = openDb(":memory:");
  const env = loadEnv(ENV);
  const secrets = new SecretStore(db, masterKey);
  secrets.set(instanceSecretName("claude-api"), "cle-instance-123");
  const add = (login: string, role = "member") =>
    Number(db.prepare("INSERT INTO users (login, github_id, role, status) VALUES (?,?,?, 'active')").run(login, Math.floor(Math.random() * 1e9), role).lastInsertRowid);
  return { db, env, secrets, add, creds: new Credentials(db, env, secrets) };
}

describe("Credentials (USR-03)", () => {
  it("un membre n'utilise ni les clés de l'instance ni le serveur local de .env", () => {
    const t = setup();
    const bob = t.add("bob");
    expect(t.creds.providers(bob, ORDER)).toEqual([]);
    expect(t.creds.agent(bob, ORDER)).toBeUndefined();
    const e = withoutLocalServers(t.env);
    expect(e.OLLAMA_BASE_URL).toBeUndefined();
    expect(e.CLAUDE_MODEL).toBe(t.env.CLAUDE_MODEL);
  });

  it("un membre utilise ses propres clés, attribuées à son compte", () => {
    const t = setup();
    const bob = t.add("bob");
    t.secrets.set(userSecretName(bob, "gemini"), "cle-gemini-bob");
    t.secrets.set(userSecretName(bob, "claude-subscription"), "jeton-bob-123");
    const ps = t.creds.providers(bob, ORDER);
    expect(ps.map((p) => p.id)).toEqual(["claude-subscription", "gemini"]);
    expect(ps.every((p) => p.source.keyOwnerId === bob && p.source.shareId === null)).toBe(true);
    expect(t.creds.agent(bob, ORDER)?.creds).toEqual({ oauthToken: "jeton-bob-123" });
    // Les clés d'un autre compte ne servent pas.
    expect(t.creds.providers(t.add("carol"), ORDER)).toEqual([]);
  });

  it("administrateurs et dépôts sans propriétaire : identifiants de l'instance (site, serveur local de .env)", () => {
    const t = setup();
    const admin = t.add("timothe", "member"); // rôle venu de ADMIN_LOGINS
    t.secrets.set(instanceSecretName("gemini"), "cle-gemini-instance");
    for (const owner of [null, admin, t.add("autre-admin", "admin"), 9999]) {
      const ps = t.creds.providers(owner, ORDER);
      expect(ps.map((p) => p.id)).toEqual(["claude-api", "gemini", "ollama"]);
      expect(ps[0]!.source.keyOwnerId).toBeNull();
    }
  });
});

describe("pipeline sans identifiant (USR-03)", () => {
  it("la revue échoue avec un message qui renvoie à la page Fournisseurs", async () => {
    const db = openDb(":memory:");
    const store = new ReviewStore(db);
    const api = {
      getPull: vi.fn(async () => ({ number: 1, title: "T", body: "", draft: false, state: "open", user: { login: "bob", type: "User" }, base: { ref: "main" }, head: { sha: "s1", ref: "f" } })),
      getDiff: vi.fn(async () => DIFF), compareDiff: vi.fn(async () => DIFF), getFile: vi.fn(async () => undefined), listTree: vi.fn(async () => []),
      createReview: vi.fn(), createIssueComment: vi.fn(), reactToComment: vi.fn(),
    };
    const svc = new ReviewService({
      env: loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: masterKey }),
      store,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      providers: () => [],
      ownership: { record: vi.fn(), remove: vi.fn(), ownerOf: () => 3 } as never,
      getApi: async () => api as unknown as InstallationApi,
      botSlug: () => "revuo",
    });
    await expect(svc.reviewPull(1, "bob/r", 1, "t", false)).rejects.toThrow(/pages Fournisseurs et Partages/);
    expect(db.prepare("SELECT status, error, owner_id FROM reviews").get()).toMatchObject({ status: "failed", owner_id: 3 });
    expect(api.createReview).not.toHaveBeenCalled();
  });
});

describe("page Fournisseurs par compte (USR-03)", () => {
  it("un membre enregistre ses clés et son URL pour son compte, sans voir ni toucher celles de l'instance", async () => {
    const t = makeApp({ ...ENV, WEB_ALLOWED_LOGINS: "", SIGNUP_MODE: "open" });
    t.setUser({ login: "bob", id: 8 });
    const bob = new Browser(t.app);
    await enroll(bob, t.clock);
    const page = await bob.get("/app/providers");
    expect(page.body).toContain("Vos fournisseurs d'IA");
    expect(page.body).not.toContain("OLLAMA_BASE_URL"); // serveur interne de l'instance : ni affiché ni utilisable
    expect(page.body).not.toContain("/app/providers/ollama\""); // pas « ajouté » par l'URL interne de l'instance
    const ollamaPage = await bob.get("/app/providers/ollama");
    expect(ollamaPage.body).toContain('action="/app/providers/ollama/endpoint"');
    expect(ollamaPage.body).not.toContain("OLLAMA_BASE_URL");
    const csrf = csrfOf(page.body);
    const ok = await bob.post("/app/providers/claude-api", { _csrf: csrf, key: "cle-de-bob-123456" });
    expect(ok.body).toContain("Enregistrée pour votre compte");
    expect(ok.body).not.toContain("cle-de-bob-123456");
    const bobId = (t.db.prepare("SELECT id FROM users WHERE login='bob'").get() as { id: number }).id;
    expect(t.secrets.get(userSecretName(bobId, "claude-api"))).toBe("cle-de-bob-123456");
    expect(t.secrets.get(instanceSecretName("claude-api"))).toBeUndefined();
    await bob.post("/app/providers/ollama", { _csrf: csrf, key: "cle-ollama-123" });
    expect(t.secrets.get(userSecretName(bobId, "ollama"))).toBe("cle-ollama-123");
    expect((await bob.post("/app/providers/ollama/endpoint", { _csrf: csrf, url: "https://10.0.0.2:11434/v1" })).statusCode).toBe(400);
    await bob.post("/app/providers/ollama/endpoint", { _csrf: csrf, url: "https://ollama.bob.example/v1" });
    await bob.post("/app/providers/ollama/model", { _csrf: csrf, model: "qwen2.5-coder:32b" });
    expect(t.secrets.get(userSecretName(bobId, "ollama", "url"))).toBe("https://ollama.bob.example/v1");
    expect(t.secrets.get(instanceSecretName("ollama", "url"))).toBeUndefined();
    const ps = new Credentials(t.db, t.env, t.secrets).providers(bobId, ["claude-api", "ollama"]);
    expect(ps.map((p) => p.id)).toEqual(["claude-api", "ollama"]);
    await bob.post("/app/providers/claude-api/delete", { _csrf: csrf });
    expect(t.secrets.get(userSecretName(bobId, "claude-api"))).toBeUndefined();
  });

  it("un administrateur gère toujours les clés de l'instance", async () => {
    const t = makeApp({ ...ENV, WEB_ALLOWED_LOGINS: "" });
    const admin = new Browser(t.app);
    await enroll(admin, t.clock);
    const page = await admin.get("/app/providers");
    expect(page.body).toContain("Fournisseurs de l'instance");
    expect(page.body).toContain("<code>OLLAMA_BASE_URL</code>"); // ajouté d'office : URL interne de .env
    expect((await admin.get("/app/providers/ollama")).body).toContain("définie dans <code>OLLAMA_BASE_URL</code>");
    await admin.post("/app/providers/gemini", { _csrf: csrfOf(page.body), key: "cle-gemini-instance" });
    expect(t.secrets.get(instanceSecretName("gemini"))).toBe("cle-gemini-instance");
  });
});
