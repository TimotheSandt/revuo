import { describe, expect, it } from "vitest";
import { Credentials, instanceSecretName, userSecretName } from "../src/accounts/credentials.js";
import { ProviderOrderStore } from "../src/accounts/orders.js";
import { RepoModeStore } from "../src/accounts/repo-mode.js";
import { loadEnv } from "../src/config/env.js";
import { openDb, SecretStore } from "../src/db/index.js";
import { RepoSettingsStore } from "../src/review/settings.js";
import { fetchModels } from "../src/web/models.js";
import { fallbackProviderName } from "../src/web/providers.js";
import { Browser, csrfOf, enroll, makeApp, masterKey } from "./web-helpers.js";

describe("ajouter un fournisseur (PRV-09)", () => {
  it("choix du type, nom libre, clé et modèle ; renommage et suppression", async () => {
    const { app, clock, secrets } = makeApp();
    const b = new Browser(app);
    await enroll(b, clock);
    const empty = await b.get("/app/providers");
    expect(empty.body).toContain("Aucun fournisseur");
    expect(empty.body).toContain('href="/app/providers/new"');
    const form = await b.get("/app/providers/new?type=mistral");
    expect(form.body).toContain('<select id="m-new" name="model">');
    expect(form.body).toContain('name="model_custom"');
    const claude = (await b.get("/app/providers/new?type=claude-api")).body;
    for (const m of ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]) expect(claude).toContain(`<option value="${m}">`);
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
    expect((await b.get("/app/providers/new")).body).toContain("1 déjà ajouté");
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
    const emptied = (await b.get("/app/providers")).body;
    expect(emptied).toContain('<input type="hidden" name="op" value="add"><button type="submit" class="chip" title="+ Claude"');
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

describe("plusieurs fournisseurs du même type (PRV-10)", () => {
  it("identifiants distincts, fournisseur par défaut, choix par dépôt avec ou sans repli", async () => {
    const { app, clock, db, secrets, env } = makeApp({}, undefined, { listRepos: async () => [{ fullName: "Timothe/alpha", private: false }] });
    const b = new Browser(app);
    await enroll(b, clock);
    const csrf = csrfOf((await b.get("/app/providers")).body);
    await b.post("/app/providers/add", { _csrf: csrf, type: "ollama", name: "GPU maison", url: "https://gpu.exemple.fr/v1", model: "qwen3-coder" });
    const second = await b.post("/app/providers/add", { _csrf: csrf, type: "ollama", name: "GPU bureau", url: "https://gpu2.exemple.fr/v1", model: "devstral" });
    expect(second.body).toContain("GPU bureau");
    expect(second.body).toContain("<code>ollama-2</code>");
    expect(secrets.get(instanceSecretName("ollama-2", "url"))).toBe("https://gpu2.exemple.fr/v1");
    expect(secrets.get(instanceSecretName("ollama-2", "type"))).toBe("ollama");
    expect(secrets.get(instanceSecretName("ollama", "url"))).toBe("https://gpu.exemple.fr/v1");
    const creds = new Credentials(db, env, secrets);
    const orders = new ProviderOrderStore(db, env);
    expect(creds.providers(null, orders.defaultFor(null)).map((p) => p.id)).toEqual(["ollama", "ollama-2"]);
    // Page du second fournisseur, et réglage qui ne touche que lui.
    expect((await b.get("/app/providers/ollama-2")).body).toContain("gpu2.exemple.fr");
    await b.post("/app/providers/ollama-2/model", { _csrf: csrf, model: "devstral", model_custom: "gpt-oss:20b" });
    expect(secrets.get(instanceSecretName("ollama-2", "model"))).toBe("gpt-oss:20b"); // « Autre modèle » prime
    expect((await b.get("/app/providers/ollama-2")).body).toContain('<option value="gpt-oss:20b" selected>');
    expect(secrets.get(instanceSecretName("ollama", "model"))).toBe("qwen3-coder");
    expect((await b.get("/app/providers/ollama-9")).statusCode).toBe(404);
    // Fournisseur par défaut : le premier de l'ordre.
    await b.post("/app/providers/order/move", { _csrf: csrf, id: "ollama-2", op: "top" });
    expect(orders.saved(null)).toEqual(["ollama-2", "ollama"]);
    expect(creds.providers(null, orders.defaultFor(null)).map((p) => p.id)).toEqual(["ollama-2", "ollama"]);
    // Dépôt : un fournisseur choisi, avec repli sur l'ordre du compte ou seul.
    const page = await b.get("/app/repos/Timothe/alpha");
    expect(page.body).toContain('<option value="ollama-2">GPU bureau</option>');
    expect(page.body).toContain("Par défaut du compte : GPU bureau</option>");
    await b.post("/app/repos/Timothe/alpha", { _csrf: csrf, enabled: "on", provider_main: "ollama", provider_fallback: "on" });
    const store = new RepoSettingsStore(db, env);
    expect(store.get("timothe/alpha")?.providerOrder).toEqual(["ollama", "*"]);
    expect(store.effective("timothe/alpha", { providerOrder: orders.defaultFor(null) }).providerOrder).toEqual(["ollama", "ollama-2"]);
    expect((await b.get("/app/repos/Timothe/alpha")).body).toContain('<option value="ollama" selected>');
    await b.post("/app/repos/Timothe/alpha", { _csrf: csrf, enabled: "on", provider_main: "ollama-2" });
    expect(store.effective("timothe/alpha", { providerOrder: orders.defaultFor(null) }).providerOrder).toEqual(["ollama-2"]);
    expect((await b.post("/app/repos/Timothe/alpha", { _csrf: csrf, enabled: "on", provider_main: "ollama-7" })).statusCode).toBe(400);
    // Fournisseur du dépôt devenu inutilisable (modèle retiré) : toujours proposé et sélectionné, pour ne pas être perdu.
    secrets.delete(instanceSecretName("ollama-2", "model"));
    expect((await b.get("/app/repos/Timothe/alpha")).body).toContain('<option value="ollama-2" selected>GPU bureau (indisponible)</option>');
    // Suppression : seul ce fournisseur disparaît.
    await b.post("/app/providers/ollama-2/remove", { _csrf: csrf });
    expect(secrets.get(instanceSecretName("ollama-2", "url"))).toBeUndefined();
    expect(secrets.get(instanceSecretName("ollama", "url"))).toBe("https://gpu.exemple.fr/v1");
    expect(orders.saved(null)).toEqual(["ollama"]);
  });

  it("ordre personnalisé d'un dépôt : puces à ajouter, monter, retirer, noms lisibles (WEB-13)", async () => {
    const { app, clock, db, env } = makeApp({}, undefined, { listRepos: async () => [{ fullName: "Timothe/alpha", private: false }] });
    const b = new Browser(app);
    await enroll(b, clock);
    const csrf = csrfOf((await b.get("/app/providers")).body);
    await b.post("/app/providers/add", { _csrf: csrf, type: "ollama", name: "GPU maison", url: "https://gpu.exemple.fr/v1", model: "qwen3-coder" });
    await b.post("/app/providers/add", { _csrf: csrf, type: "ollama", name: "GPU bureau", url: "https://gpu2.exemple.fr/v1", model: "devstral" });
    const store = new RepoSettingsStore(db, env);
    const page = (await b.get("/app/repos/Timothe/alpha")).body;
    // Enter : le premier bouton du formulaire est « Enregistrer », pas une puce.
    expect(page).toMatch(/<form method="post" action="\/app\/repos\/Timothe\/alpha" class="card"><input[^>]+><button type="submit" class="sr"/);
    expect(page).toContain('name="order_op" value="add:ollama-2" class="chip"');
    expect(page).toContain(">+ GPU bureau</button>");
    expect(page).toContain(">+ Suite de l&#39;ordre du compte</button>");
    const post = (order: string, op: string) => b.post("/app/repos/Timothe/alpha", { _csrf: csrf, enabled: "on", provider_order: order, order_op: op });
    let r = await post("", "add:ollama-2");
    expect(store.get("timothe/alpha")?.providerOrder).toEqual(["ollama-2"]);
    // L'ordre reste dans l'éditeur (pas replié dans la liste simple), le choix simple est désactivé.
    expect(r.body).toContain('<details open><summary>Ordre personnalisé</summary>');
    expect(r.body).toContain('<select id="provider_main" name="provider_main" disabled>');
    expect(r.body).toContain("<li><span class=\"grow\"><strong>GPU bureau</strong></span>");
    expect(r.body).not.toContain('value="add:ollama-2"');
    await post("ollama-2", "add:*");
    r = await post("ollama-2 *", "add:ollama");
    expect(store.get("timothe/alpha")?.providerOrder).toEqual(["ollama-2", "*", "ollama"]);
    expect(r.body).toContain("<strong>Suite de l&#39;ordre du compte</strong>");
    await post("ollama-2 * ollama", "up:ollama");
    expect(store.get("timothe/alpha")?.providerOrder).toEqual(["ollama-2", "ollama", "*"]);
    await post("ollama-2 ollama *", "down:ollama-2");
    expect(store.get("timothe/alpha")?.providerOrder).toEqual(["ollama", "ollama-2", "*"]);
    // Opérations refusées : rien n'est enregistré.
    expect((await post("ollama ollama-2 *", "add:ollama")).statusCode).toBe(400);
    expect((await post("ollama ollama-2 *", "remove:gemini")).statusCode).toBe(400);
    expect((await post("ollama ollama-2 *", "vider:ollama")).statusCode).toBe(400);
    expect((await post("ollama ollama-2 *", "add:inconnu")).statusCode).toBe(400);
    expect(store.get("timothe/alpha")?.providerOrder).toEqual(["ollama", "ollama-2", "*"]);
    // Choix simple enregistré : une première puce s'y ajoute au lieu de le remplacer.
    await b.post("/app/repos/Timothe/alpha", { _csrf: csrf, enabled: "on", provider_main: "ollama", provider_fallback: "on" });
    await b.post("/app/repos/Timothe/alpha", { _csrf: csrf, enabled: "on", provider_main: "ollama", provider_fallback: "on", provider_order: "", order_op: "add:ollama-2" });
    expect(store.get("timothe/alpha")?.providerOrder).toEqual(["ollama", "*", "ollama-2"]);
    await b.post("/app/repos/Timothe/alpha", { _csrf: csrf, enabled: "on", provider_main: "ollama-2", provider_order: "", order_op: "add:ollama" });
    expect(store.get("timothe/alpha")?.providerOrder).toEqual(["ollama-2", "ollama"]);
    // Liste soumise démesurée : éditeur sans doublon (formulaire refusé, rien d'enregistré).
    const big = await b.post("/app/repos/Timothe/alpha", { _csrf: csrf, enabled: "on", provider_order: "ollama ".repeat(5000) });
    expect(big.statusCode).toBe(400);
    expect(big.body.match(/<strong>GPU maison<\/strong>/g)).toHaveLength(1);
    await b.post("/app/repos/Timothe/alpha", { _csrf: csrf, enabled: "on", provider_order: "ollama ollama-2 *" });
    // Tout retirer : retour au fournisseur par défaut du compte.
    await post("ollama ollama-2 *", "remove:ollama");
    await post("ollama-2 *", "remove:*");
    r = await post("ollama-2", "remove:ollama-2");
    expect(store.get("timothe/alpha")?.providerOrder).toBeNull();
    expect(r.body).toContain('<select id="provider_main" name="provider_main">');
  });

  it("nom de repli d'un fournisseur sans nom enregistré", () => {
    expect(fallbackProviderName("ollama")).toBe("Ollama");
    expect(fallbackProviderName("ollama-3")).toBe("Ollama 3");
    expect(fallbackProviderName("claude-subscription-2")).toBe("Claude (abonnement) 2");
    expect(fallbackProviderName("inconnu-2")).toBe("inconnu-2");
  });

  it("partage : l'ordre d'un compte désigne les fournisseurs du même type chez celui qui partage", () => {
    const db = openDb(":memory:");
    const env = loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: masterKey, ADMIN_LOGINS: "root" });
    const secrets = new SecretStore(db, masterKey);
    for (const login of ["alice", "bob"]) db.prepare("INSERT INTO users (login, github_id, role, status) VALUES (?, ?, 'member', 'active')").run(login, login.length);
    const id = (login: string) => (db.prepare("SELECT id FROM users WHERE login = ?").get(login) as { id: number }).id;
    const [alice, bob] = [id("alice"), id("bob")];
    // Bob a un second Gemini sans clé ; Alice partage ses deux Gemini.
    secrets.set(userSecretName(bob, "gemini-2", "type"), "gemini");
    secrets.set(userSecretName(alice, "gemini"), "cle-gemini-alice-1");
    secrets.set(userSecretName(alice, "gemini-2", "type"), "gemini");
    secrets.set(userSecretName(alice, "gemini-2"), "cle-gemini-alice-2");
    const creds = new Credentials(db, env, secrets);
    creds.shares.upsert(alice, "bob", { maxCalls: null, maxCostUsd: null });
    const ps = creds.providers(bob, ["gemini-2"]);
    expect(ps.map((p) => [p.id, p.billing?.keyOwnerId])).toEqual([
      ["gemini", alice],
      ["gemini-2", alice],
    ]);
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
    // Réponse mal formée : erreur courte, pas d'exception.
    expect(await fetchModels({ type: "mistral", key: "k" }, fake({ data: [null, 3, { id: "ok" }] }))).toEqual({ models: ["ok"] });
    expect(await fetchModels({ type: "mistral", key: "k" }, fake({ data: {} }))).toEqual({ error: "aucun modèle renvoyé" });
    expect((await fetchModels({ type: "gemini", key: "g" }, fake({ models: "x" }))).error).toBeDefined();
    // Paramètres de l'URL conservés.
    await fetchModels({ type: "openai-compatible", baseUrl: "https://api.example/v1?tenant=x" }, fake({ data: [{ id: "m" }] }));
    expect(calls.at(-1)!.url).toBe("https://api.example/v1/models?tenant=x");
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
