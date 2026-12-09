import { describe, expect, it } from "vitest";
import { instanceSecretName } from "../src/accounts/credentials.js";
import { ProviderOrderStore } from "../src/accounts/orders.js";
import { RepoModeStore } from "../src/accounts/repo-mode.js";
import { loadEnv } from "../src/config/env.js";
import { openDb } from "../src/db/index.js";
import { RepoSettingsStore } from "../src/review/settings.js";
import { fetchModels } from "../src/web/models.js";
import { Browser, csrfOf, enroll, makeApp, masterKey } from "./web-helpers.js";

describe("ajouter un fournisseur (PRV-09)", () => {
  it("choix du type, nom libre, clé et modèle ; doublon refusé ; renommage et suppression", async () => {
    const { app, clock, secrets } = makeApp();
    const b = new Browser(app);
    await enroll(b, clock);
    const empty = await b.get("/app/providers");
    expect(empty.body).toContain("Aucun fournisseur");
    expect(empty.body).toContain('href="/app/providers/new"');
    const form = await b.get("/app/providers/new?type=mistral");
    expect(form.body).toContain('<datalist id="models-mistral">');
    expect(form.body).toContain('value="mistral-large-latest"');
    const csrf = csrfOf(form.body);
    expect((await b.post("/app/providers/add", { _csrf: csrf, type: "inconnu", name: "x", key: "cle-mistral-123" })).statusCode).toBe(400);
    expect((await b.post("/app/providers/add", { _csrf: csrf, type: "mistral", name: "", key: "cle-mistral-123" })).statusCode).toBe(400);
    expect((await b.post("/app/providers/add", { _csrf: csrf, type: "mistral", name: "Perso", key: "court" })).statusCode).toBe(400);
    const ok = await b.post("/app/providers/add", { _csrf: csrf, type: "mistral", name: "Mistral perso", key: "cle-mistral-123", model: "codestral-latest" });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain("Mistral perso");
    expect(ok.body).toContain("Prêt");
    expect(ok.body).not.toContain("cle-mistral-123");
    expect(secrets.get(instanceSecretName("mistral"))).toBe("cle-mistral-123");
    expect(secrets.get(instanceSecretName("mistral", "model"))).toBe("codestral-latest");
    expect(secrets.get(instanceSecretName("mistral", "name"))).toBe("Mistral perso");
    expect((await b.get("/app/providers/new")).body).toContain("Déjà ajouté");
    expect((await b.post("/app/providers/add", { _csrf: csrf, type: "mistral", name: "Bis", key: "cle-mistral-456" })).statusCode).toBe(400);
    // Ollama : URL publique exigée à l'ajout, clé facultative.
    expect((await b.post("/app/providers/add", { _csrf: csrf, type: "ollama", name: "GPU", url: "https://10.0.0.2/v1" })).statusCode).toBe(400);
    expect((await b.post("/app/providers/add", { _csrf: csrf, type: "ollama", name: "GPU", url: "https://gpu.exemple.fr/v1", model: "qwen3-coder" })).statusCode).toBe(200);
    expect(secrets.get(instanceSecretName("ollama", "url"))).toBe("https://gpu.exemple.fr/v1");
    await b.post("/app/providers/mistral/name", { _csrf: csrf, name: "Mistral équipe" });
    expect((await b.get("/app/providers")).body).toContain("Mistral équipe");
    const removed = await b.post("/app/providers/mistral/remove", { _csrf: csrf });
    expect(removed.body).toContain("supprimé");
    for (const item of ["key", "model", "name"] as const) expect(secrets.get(instanceSecretName("mistral", item))).toBeUndefined();
  });

  it("ordre de repli : ajout en fin d'ordre, monter, retirer, vider", async () => {
    const { app, clock, db } = makeApp();
    const b = new Browser(app);
    await enroll(b, clock);
    const csrf = csrfOf((await b.get("/app/providers")).body);
    await b.post("/app/providers/add", { _csrf: csrf, type: "claude-api", name: "Claude", key: "cle-claude-123" });
    await b.post("/app/providers/order", { _csrf: csrf, order: "claude-api" });
    await b.post("/app/providers/add", { _csrf: csrf, type: "gemini", name: "Gemini", key: "cle-gemini-123" });
    const orders = new ProviderOrderStore(db, loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: masterKey, WEB_ALLOWED_LOGINS: "timothe" }));
    expect(orders.saved(null)).toEqual(["claude-api", "gemini"]);
    await b.post("/app/providers/order/move", { _csrf: csrf, id: "gemini", op: "up" });
    expect(orders.saved(null)).toEqual(["gemini", "claude-api"]);
    expect((await b.post("/app/providers/order/move", { _csrf: csrf, id: "openai", op: "up" })).statusCode).toBe(400);
    await b.post("/app/providers/gemini/remove", { _csrf: csrf });
    expect(orders.saved(null)).toEqual(["claude-api"]);
    await b.post("/app/providers/order/move", { _csrf: csrf, id: "claude-api", op: "remove" });
    expect(orders.saved(null)).toEqual([]);
    expect(orders.defaultFor(null)).toEqual([]);
    expect((await b.get("/app/providers")).body).toContain("Ajouter à l&#39;ordre");
    await b.post("/app/providers/order/move", { _csrf: csrf, id: "claude-api", op: "add" });
    expect(orders.saved(null)).toEqual(["claude-api"]);
  });

  it("liste des modèles : demandée au fournisseur, erreur sans détail", async () => {
    const { app, clock } = makeApp();
    const b = new Browser(app);
    await enroll(b, clock);
    const csrf = csrfOf((await b.get("/app/providers")).body);
    const r = await b.post("/app/providers/mistral/models", { _csrf: csrf });
    expect(r.statusCode).toBe(502);
    expect(r.body).toContain("clé absente");
  });
});

describe("fetchModels", () => {
  it("lit les listes OpenAI, Gemini et Anthropic, filtre les identifiants douteux", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fake = (body: unknown) =>
      (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), headers: init?.headers as Record<string, string> });
        return new Response(JSON.stringify(body), { status: 200 });
      }) as typeof fetch;
    expect(await fetchModels({ type: "mistral", key: "k" }, fake({ data: [{ id: "b" }, { id: "a" }, { id: "x y" }] }))).toEqual({ models: ["a", "b"] });
    expect(calls[0]!.headers.authorization).toBe("Bearer k");
    const gem = await fetchModels({ type: "gemini", key: "g" }, fake({ models: [{ name: "models/gemini-x", supportedGenerationMethods: ["generateContent"] }, { name: "models/emb", supportedGenerationMethods: ["embedContent"] }] }));
    expect(gem).toEqual({ models: ["gemini-x"] });
    expect(calls[1]!.headers["x-goog-api-key"]).toBe("g");
    expect(await fetchModels({ type: "claude-api", key: "c" }, fake({ data: [{ id: "claude-x" }] }))).toEqual({ models: ["claude-x"] });
    expect(calls[2]!.headers["x-api-key"]).toBe("c");
    expect(await fetchModels({ type: "ollama", baseUrl: "http://gpu:11434/v1/" }, fake({ data: [{ id: "qwen3-coder" }] }))).toEqual({ models: ["qwen3-coder"] });
    expect(calls[3]!.url).toBe("http://gpu:11434/v1/models");
    expect((await fetchModels({ type: "claude-subscription", key: "t" })).error).toBeDefined();
    const down = (async () => {
      throw new Error("https://secret@x");
    }) as typeof fetch;
    expect(await fetchModels({ type: "openai", key: "k" }, down)).toEqual({ error: "fournisseur injoignable" });
  });
});

describe("« Tous les dépôts » et activation par dépôt (REP-01)", () => {
  it("par défaut tout dépôt est relu ; sinon seulement ceux ajoutés ; un dépôt se désactive seul", async () => {
    const { app, clock, db } = makeApp({}, undefined, {
      listRepos: async () => [
        { fullName: "Timothe/alpha", private: false },
        { fullName: "Timothe/beta", private: true },
      ],
    });
    const env = loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: masterKey, WEB_ALLOWED_LOGINS: "timothe" });
    const modes = new RepoModeStore(db, env);
    const store = new RepoSettingsStore(db, env);
    const b = new Browser(app);
    await enroll(b, clock);
    const page = await b.get("/app/repos");
    expect(page.body).toContain('aria-current="page"');
    expect(page.body).toContain("Timothe/alpha");
    expect(page.body).toContain("Timothe/beta");
    expect(page.body).not.toContain("Ajouter un dépôt");
    expect(modes.allRepos(null)).toBe(true);
    const csrf = csrfOf(page.body);
    await b.post("/app/repos/Timothe/alpha/toggle", { _csrf: csrf, enabled: "off" });
    expect(store.get("timothe/alpha")?.enabled).toBe(false);
    expect(store.effective("timothe/alpha", { enabled: true }).enabled).toBe(false);
    expect((await b.get("/app/repos")).body).toContain("Valeurs globales"); // un interrupteur n'est pas un réglage propre
    await b.post("/app/repos/mode", { _csrf: csrf, all: "off" });
    expect(modes.allRepos(null)).toBe(false);
    // Sans réglage propre, le défaut suit « Tous les dépôts » (src/index.ts le passe à effective).
    expect(store.effective("timothe/beta", { enabled: false }).enabled).toBe(false);
    const manual = await b.get("/app/repos");
    expect(manual.body).toContain("Ajouter un dépôt");
    expect(manual.body).toContain('<option value="Timothe/beta">');
    await b.post("/app/repos/add", { _csrf: csrf, repo: "Timothe/beta" });
    expect(store.get("timothe/beta")?.enabled).toBe(true);
    expect((await b.post("/app/repos/add", { _csrf: csrf, repo: "../x" })).statusCode).toBe(400);
    const retire = await b.post("/app/repos/Timothe/beta/reset", { _csrf: csrf });
    expect(retire.headers.location).toBe("/app/repos");
    expect(store.get("timothe/beta")).toBeUndefined();
    await b.post("/app/repos/mode", { _csrf: csrf, all: "on" });
    expect(modes.allRepos(null)).toBe(true);
  });

  it("réglage propre à chaque compte membre", () => {
    const db = openDb(":memory:");
    const env = loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: masterKey, ADMIN_LOGINS: "root" });
    db.prepare("INSERT INTO users (login, github_id, role, status) VALUES ('bob', 8, 'member', 'active')").run();
    const bob = (db.prepare("SELECT id FROM users WHERE login = 'bob'").get() as { id: number }).id;
    const modes = new RepoModeStore(db, env);
    modes.setAllRepos(bob, false);
    expect(modes.allRepos(bob)).toBe(false);
    expect(modes.allRepos(null)).toBe(true);
  });
});
