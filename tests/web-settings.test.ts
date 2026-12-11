import { describe, expect, it, vi } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { openDb } from "../src/db/index.js";
import type { InstallationApi } from "../src/github/app.js";
import { instanceSecretName, providerKeysFrom as keysFrom } from "../src/accounts/credentials.js";
import type { SecretStore } from "../src/db/index.js";
import { buildProviders, PROVIDER_IDS } from "../src/providers/index.js";
import { ReviewService } from "../src/review/service.js";
import { RepoSettingsStore } from "../src/review/settings.js";
import { ReviewStore } from "../src/review/store.js";
import { parseHeaders, parseOrder } from "../src/web/providers.js";

const providerKeysFrom = (secrets: SecretStore) => keysFrom(secrets, instanceSecretName);
import { parseRepoForm } from "../src/web/repos.js";
import { DIFF } from "./fixtures.js";
import { Browser, csrfOf, enroll, makeApp, masterKey } from "./web-helpers.js";

const baseEnv = loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: masterKey, REVIEW_LANGUAGE: "français" });

describe("formulaire de dépôt", () => {
  it("champ vide = valeur globale, listes normalisées", () => {
    const r = parseRepoForm({ enabled: "on", allowed_authors: "Bob, carol  dave", target_branches: "main dev", language: "", instructions: " ", publish_mode: "" });
    expect(r.overrides).toEqual({ enabled: true, allowedAuthors: ["bob", "carol", "dave"], targetBranches: ["main", "dev"], language: null, instructions: null, publishMode: null, reviewStrategy: null, providerOrder: null });
    expect(parseRepoForm({}).overrides).toMatchObject({ enabled: false, allowedAuthors: null, targetBranches: null });
    expect(parseRepoForm({ allowed_authors: " , ," }).overrides?.allowedAuthors).toBeNull();
    expect(parseRepoForm({ target_branches: "release,stable main" }).overrides?.targetBranches).toEqual(["release,stable", "main"]); // virgule permise dans un nom de branche // pas de liste vide qui bloquerait tout
  });

  it("refuse les valeurs invalides", () => {
    expect(parseRepoForm({ allowed_authors: "<script>" }).errors).toHaveLength(1);
    expect(parseRepoForm({ target_branches: "a..b~1" }).errors).toHaveLength(1);
    expect(parseRepoForm({ publish_mode: "approve" }).errors).toHaveLength(1);
    expect(parseRepoForm({ review_strategy: "shell" }).errors).toHaveLength(1);
    expect(parseRepoForm({ instructions: "x".repeat(4001) }).errors).toHaveLength(1);
    expect(parseRepoForm({ provider_order: "gemini gpt-4" }).errors[0]).toMatch(/identifiants possibles/);
    expect(parseRepoForm({ provider_order: "gemini, gemini" }).errors[0]).toMatch(/une seule fois/);
  });

  it("ordre des fournisseurs (PRV-08) : normalisé, vide = valeur globale", () => {
    expect(parseRepoForm({ provider_order: " Gemini, claude-api  ollama " }).overrides?.providerOrder).toEqual(["gemini", "claude-api", "ollama"]);
    expect(parseRepoForm({ provider_order: " , " }).overrides?.providerOrder).toBeNull();
  });
});

describe("réglages effectifs", () => {
  it("surcharges par dépôt, sinon valeurs du compte puis environnement, insensible à la casse", () => {
    const s = new RepoSettingsStore(openDb(":memory:"), baseEnv);
    expect(s.effective("o/r").allowedAuthors).toEqual([]);
    expect(s.effective("o/r").providerOrder).toEqual([...PROVIDER_IDS]);
    expect(s.effective("o/r", { allowedAuthors: ["alice"] }).allowedAuthors).toEqual(["alice"]);
    s.save("O/R", { enabled: true, allowedAuthors: ["bob"], targetBranches: null, language: "English", instructions: null, publishMode: "request-changes", reviewStrategy: null, providerOrder: null });
    expect(s.effective("o/r")).toMatchObject({ allowedAuthors: ["bob"], targetBranches: ["*"], language: "English", publishMode: "request-changes", reviewStrategy: "simple" });
    s.reset("o/R");
    expect(s.effective("o/r").language).toBe("français");
  });
});

describe("le pipeline applique les réglages du dépôt (WEB-05/06)", () => {
  function service() {
    const db = openDb(":memory:");
    const settings = new RepoSettingsStore(db, baseEnv);
    const api = {
      getPull: vi.fn(async (_r: string, n: number) => ({ number: n, title: "T", body: "B", draft: false, state: "open", user: { login: "bob", type: "User" }, base: { ref: "main" }, head: { sha: "s" + n, ref: "f" } })),
      getDiff: vi.fn(async () => DIFF), compareDiff: vi.fn(async () => DIFF), getFile: vi.fn(async () => undefined), listTree: vi.fn(async () => []),
      createReview: vi.fn(async () => ({ id: 1 })), createIssueComment: vi.fn(async () => ({ id: 2 })), reactToComment: vi.fn(async () => undefined),
    };
    const out = JSON.stringify({ summary: "S", verdict: "request_changes", findings: [{ path: "src/a.ts", line: 3, severity: "critical", title: "Bug", body: "x" }] });
    const complete = vi.fn(async () => ({ text: out, model: "m", usage: { inputTokens: 1, outputTokens: 1, costUsd: null } }));
    const providers = vi.fn<(order: readonly string[]) => { id: string; complete: typeof complete }[]>(() => [{ id: "fake", complete }]);
    const agent = vi.fn<(order: readonly string[]) => undefined>(() => undefined);
    const svc = new ReviewService({
      env: baseEnv, store: new ReviewStore(db), log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      providers, agent, getApi: async () => api as unknown as InstallationApi, botSlug: () => "revuo",
      settings: (repo) => settings.effective(repo),
    });
    const ev = (n: number, login = "bob", base = "main") => ({
      action: "opened", installation: { id: 1 }, repository: { full_name: "o/r" },
      pull_request: { number: n, draft: false, user: { login, type: "User" }, base: { ref: base }, head: { sha: "s" + n } },
    });
    return { svc, settings, api, complete, providers, agent, ev };
  }

  it("ordre de repli propre au dépôt pour la revue, le mode agent et les mentions (PRV-08)", async () => {
    const t = service();
    const base = { enabled: true, allowedAuthors: ["bob"], targetBranches: null, language: null, instructions: null, publishMode: null };
    t.settings.save("o/r", { ...base, reviewStrategy: null, providerOrder: null });
    await t.svc.handle("pull_request", "d1", t.ev(1));
    expect(t.providers).toHaveBeenLastCalledWith([...PROVIDER_IDS], null); // ordre implicite, instance
    t.settings.save("o/r", { ...base, reviewStrategy: "agent", providerOrder: ["gemini", "claude-api"] });
    await t.svc.handle("pull_request", "d2", t.ev(2));
    expect(t.agent).toHaveBeenLastCalledWith(["gemini", "claude-api"], null);
    expect(t.providers).toHaveBeenLastCalledWith(["gemini", "claude-api"], null);
    await t.svc.handle("issue_comment", "d3", {
      action: "created", installation: { id: 1 }, repository: { full_name: "o/r" },
      issue: { number: 2, pull_request: {} }, comment: { id: 5, body: "@revuo pourquoi ?", user: { login: "bob", type: "User" } },
    });
    await vi.waitFor(() => expect(t.api.createIssueComment).toHaveBeenCalled());
    expect(t.providers).toHaveBeenLastCalledWith(["gemini", "claude-api"], null);
  });

  it("auteurs, branches, langue, consignes et mode de publication propres au dépôt", async () => {
    const t = service();
    await t.svc.handle("pull_request", "d1", t.ev(1));
    expect(t.api.createReview).not.toHaveBeenCalled(); // bob non autorisé globalement
    t.settings.save("o/r", { enabled: true, allowedAuthors: ["bob"], targetBranches: ["dev"], language: "English", instructions: "Focus on SQL.", publishMode: "request-changes", reviewStrategy: null, providerOrder: null });
    await t.svc.handle("pull_request", "d2", t.ev(2));
    expect(t.api.createReview).not.toHaveBeenCalled(); // branche main non relue
    await t.svc.handle("pull_request", "d3", t.ev(3, "bob", "dev"));
    expect(t.api.createReview).toHaveBeenCalledTimes(1);
    const sys = (t.complete.mock.calls[0] as unknown as [{ system: string }])[0].system;
    expect(sys).toContain("English");
    expect(sys).toContain("Focus on SQL.");
    expect((t.api.createReview.mock.calls[0] as unknown as [string, number, { event: string }])[2].event).toBe("REQUEST_CHANGES");
  });

  it("un dépôt désactivé n'est jamais relu, mentions comprises", async () => {
    const t = service();
    t.settings.save("o/r", { enabled: false, allowedAuthors: ["bob"], targetBranches: null, language: null, instructions: null, publishMode: null, reviewStrategy: null, providerOrder: null });
    await t.svc.handle("pull_request", "d1", t.ev(1));
    await t.svc.handle("issue_comment", "d2", {
      action: "created", installation: { id: 1 }, repository: { full_name: "o/r" },
      issue: { number: 1, pull_request: {} }, comment: { id: 5, body: "@revuo", user: { login: "bob", type: "User" } },
    });
    expect(t.api.createReview).not.toHaveBeenCalled();
    expect(t.api.reactToComment).not.toHaveBeenCalled();
  });

  it("une revue en file n'est ni lancée ni publiée si le dépôt est désactivé entre-temps", async () => {
    const t = service();
    t.settings.save("o/r", { enabled: true, allowedAuthors: ["bob"], targetBranches: null, language: null, instructions: null, publishMode: null, reviewStrategy: null, providerOrder: null });
    t.settings.save("o/r", { enabled: false, allowedAuthors: ["bob"], targetBranches: null, language: null, instructions: null, publishMode: null, reviewStrategy: null, providerOrder: null });
    await t.svc.reviewPull(1, "o/r", 1, "pull_request:opened", false); // ce que la file exécute
    expect(t.api.getPull).not.toHaveBeenCalled();
    expect(t.complete).not.toHaveBeenCalled();
    expect(t.api.createReview).not.toHaveBeenCalled();
  });
});

describe("pages Dépôts", () => {
  it("liste les dépôts installés, enregistre et réinitialise des réglages, échappe le contenu", async () => {
    const listRepos = vi.fn(async () => [{ fullName: "Timothe/revuo", private: true }]);
    const { app, clock, db } = makeApp({ ALLOWED_AUTHORS: "timothe" }, undefined, { listRepos });
    const b = new Browser(app);
    await enroll(b, clock);
    const list = await b.get("/app/repos");
    expect(list.body).toContain('href="/app/repos/Timothe/revuo"');
    expect(list.body).toContain("Valeurs globales");
    const page = await b.get("/app/repos/Timothe/revuo");
    expect(page.statusCode).toBe(200);
    const csrf = csrfOf(page.body);
    const bad = await b.post("/app/repos/Timothe/revuo", { _csrf: csrf, allowed_authors: "pas valide!", instructions: "Mes consignes", review_strategy: "agent" });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).toContain("Mes consignes"); // saisie conservée après l'erreur
    expect(bad.body).toContain('value="pas valide!"');
    expect(bad.body).toContain('<option value="agent" selected>');
    const ok = await b.post("/app/repos/Timothe/revuo", { _csrf: csrf, enabled: "on", allowed_authors: "timothe, bob", instructions: "</textarea><script>alert(1)</script>", publish_mode: "request-changes" });
    expect(ok.body).toContain("Réglages enregistrés");
    expect(ok.body).not.toContain("<script>alert(1)");
    expect(ok.body).toContain("&lt;script&gt;");
    const s = new RepoSettingsStore(db, loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: masterKey }));
    expect(s.effective("timothe/revuo")).toMatchObject({ allowedAuthors: ["timothe", "bob"], publishMode: "request-changes" });
    expect((await b.get("/app/repos")).body).toContain("Réglages propres");
    await b.post("/app/repos/Timothe/revuo/reset", { _csrf: csrf });
    expect(s.get("timothe/revuo")).toBeUndefined();
  });

  it("ordre des fournisseurs : liste des identifiants, enregistrement, alerte si aucun n'est configuré (PRV-08)", async () => {
    const { app, clock, db, secrets } = makeApp({}, undefined, { listRepos: async () => [] });
    secrets.set(instanceSecretName("claude-api"), "k-123456789");
    const b = new Browser(app);
    await enroll(b, clock);
    const page = await b.get("/app/repos/o/r");
    expect(page.body).toContain("Claude (clé API) : <code>claude-api</code>, ");
    expect(page.body).toContain("<code>gemini</code> (non configuré)");
    const csrf = csrfOf(page.body);
    const none = await b.post("/app/repos/o/r", { _csrf: csrf, enabled: "on", provider_order: "gemini mistral" });
    expect(none.body).toContain("Aucun fournisseur de cet ordre n'est configuré");
    expect(none.body).toContain('value="gemini mistral"');
    const ok = await b.post("/app/repos/o/r", { _csrf: csrf, enabled: "on", provider_order: "gemini claude-api" });
    expect(ok.body).not.toContain("Aucun fournisseur de cet ordre");
    const s = new RepoSettingsStore(db, loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: masterKey }));
    expect(s.effective("o/r").providerOrder).toEqual(["gemini", "claude-api"]);
    expect((await b.post("/app/repos/o/r", { _csrf: csrf, provider_order: "gpt" })).statusCode).toBe(400);
  });

  it("signale une liste indisponible et refuse les noms de dépôt invalides", async () => {
    const { app, clock } = makeApp({}, undefined, { listRepos: async () => { throw new Error("pas d'app"); } });
    const b = new Browser(app);
    await enroll(b, clock);
    expect((await b.get("/app/repos")).body).toContain("Impossible de lister");
    expect((await b.get("/app/repos/a..b/c%20d")).statusCode).toBe(404);
  });

  it("exige la connexion complète", async () => {
    const { app } = makeApp();
    expect((await new Browser(app).get("/app/repos")).headers.location).toBe("/login");
  });
});

describe("clés des fournisseurs (WEB-09)", () => {
  it("enregistre une clé chiffrée, ne la réaffiche jamais, la retire", async () => {
    const { app, clock, db, secrets, env } = makeApp();
    const b = new Browser(app);
    await enroll(b, clock);
    const page = await b.get("/app/providers/claude-api");
    expect(page.body).toContain("Absente");
    const key = "sk-ant-api03-SECRET-VALUE-123";
    const r = await b.post("/app/providers/claude-api", { _csrf: csrfOf(page.body), key });
    expect(r.body).toContain("Clé enregistrée");
    expect(r.body).not.toContain(key);
    expect((await b.get("/app/providers")).body).not.toContain(key);
    const raw = JSON.stringify(db.prepare("SELECT * FROM secrets").all());
    expect(raw).not.toContain(key);
    expect(providerKeysFrom(secrets)).toEqual({ anthropicApiKey: key });
    expect(buildProviders(env, providerKeysFrom(secrets), PROVIDER_IDS).map((p) => p.id)).toEqual(["claude-api"]);
    await b.post("/app/providers/claude-api/delete", { _csrf: csrfOf(page.body) });
    expect(providerKeysFrom(secrets)).toEqual({});
  });

  it("aucune clé lue dans .env ; clé invalide refusée ; CSRF exigé", async () => {
    const { app, clock, secrets } = makeApp({ CLAUDE_CODE_OAUTH_TOKEN: "env-token-123" });
    const b = new Browser(app);
    await enroll(b, clock);
    const page = await b.get("/app/providers");
    expect(page.body).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(providerKeysFrom(secrets).claudeOauthToken).toBeUndefined();
    expect((await b.post("/app/providers/claude-subscription", { _csrf: csrfOf(page.body), key: "court" })).statusCode).toBe(400);
    expect((await b.post("/app/providers/claude-subscription", { key: "site-token-12345" })).statusCode).toBe(403);
    await b.post("/app/providers/claude-subscription", { _csrf: csrfOf(page.body), key: "site-token-12345" });
    expect(providerKeysFrom(secrets).claudeOauthToken).toBe("site-token-12345");
  });

  it("liste les nouveaux fournisseurs avec leur modèle, sans réafficher l'URL (PRV-04..07)", async () => {
    const { app, clock, secrets, env } = makeApp({ OPENAI_COMPAT_BASE_URL: "http://vllm-interne:8000/v1" });
    const b = new Browser(app);
    await enroll(b, clock);
    const choice = await b.get("/app/providers/new");
    for (const label of ["Mistral", "Google Gemini", "OpenAI", "OpenRouter", "Ollama", "Autre API compatible OpenAI"]) expect(choice.body).toContain(label);
    expect(choice.body).toContain("1 déjà ajouté"); // l'API compatible, ajoutée d'office par son URL de .env
    expect((await b.get("/app/providers/new?type=gemini")).body).toContain('value="gemini-2.5-flash"');
    const page = await b.get("/app/providers");
    expect(page.body).toContain("<code>OPENAI_COMPAT_BASE_URL</code>");
    expect(page.body).toContain("aucun : choisissez-en un");
    expect((await b.get("/app/providers/openai-compatible")).body).toContain("définie dans <code>OPENAI_COMPAT_BASE_URL</code>");
    expect(page.body).not.toContain("vllm-interne");
    await b.post("/app/providers/gemini", { _csrf: csrfOf(page.body), key: "fausse-cle-gemini" });
    expect(providerKeysFrom(secrets)).toEqual({ geminiApiKey: "fausse-cle-gemini" });
    // OpenAI reste inactif tant qu'aucun modèle n'est choisi (site ou OPENAI_MODEL).
    await b.post("/app/providers/openai", { _csrf: csrfOf(page.body), key: "fausse-cle-openai" });
    expect(buildProviders(env, providerKeysFrom(secrets), ["gemini", "openai"]).map((p) => p.id)).toEqual(["gemini"]);
    expect((await b.post("/app/providers/openai/model", { _csrf: csrfOf(page.body), model: "gpt 5; rm" })).statusCode).toBe(400);
    await b.post("/app/providers/openai/model", { _csrf: csrfOf(page.body), model: "gpt-5.1" });
    expect(buildProviders(env, providerKeysFrom(secrets), ["gemini", "openai"]).map((p) => p.id)).toEqual(["gemini", "openai"]);
    expect((await b.get("/app/providers")).body).toContain("<code>gpt-5.1</code>");
    await b.post("/app/providers/openai/model", { _csrf: csrfOf(page.body), model: "" });
    expect(providerKeysFrom(secrets).models).toBeUndefined();
  });

  it("URL Ollama saisie sur le site : publique en HTTPS seulement, en-têtes chiffrés, jamais réaffichés", async () => {
    const { app, clock, secrets, db } = makeApp();
    const b = new Browser(app);
    await enroll(b, clock);
    const csrf = csrfOf((await b.get("/app/providers")).body);
    for (const url of ["http://ollama.exemple.fr/v1", "https://127.0.0.1/v1", "https://10.0.0.2:11434/v1", "https://[::1]/v1", "https://169.254.169.254/latest", "https://localhost/v1", "https://u:p@ollama.exemple.fr/v1"]) {
      expect((await b.post("/app/providers/ollama/endpoint", { _csrf: csrf, url })).statusCode, url).toBe(400);
    }
    expect((await b.post("/app/providers/ollama/endpoint", { _csrf: csrf, url: "https://ollama.exemple.fr/v1", headers: '{"Host":"x"}' })).statusCode).toBe(400);
    const ok = await b.post("/app/providers/ollama/endpoint", { _csrf: csrf, url: "https://ollama.exemple.fr/v1?jeton=secret-url", headers: '{"CF-Access-Client-Secret":"secret-entete"}' });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain("ollama.exemple.fr");
    expect(ok.body).not.toContain("secret-url");
    expect(ok.body).not.toContain("secret-entete");
    const raw = JSON.stringify(db.prepare("SELECT * FROM secrets").all());
    expect(raw).not.toContain("secret-entete");
    expect(providerKeysFrom(secrets)).toEqual({ urls: { ollama: "https://ollama.exemple.fr/v1?jeton=secret-url" }, headers: { ollama: { "CF-Access-Client-Secret": "secret-entete" } } });
    await b.post("/app/providers/ollama/endpoint/delete", { _csrf: csrf });
    expect(providerKeysFrom(secrets)).toEqual({});
  });

  it("ordre par défaut : celui de l'instance pour un administrateur, vide = tous", async () => {
    const { app, clock, db } = makeApp();
    const b = new Browser(app);
    await enroll(b, clock);
    const csrf = csrfOf((await b.get("/app/providers")).body);
    expect((await b.post("/app/providers/order", { _csrf: csrf, order: "gemini gpt" })).statusCode).toBe(400);
    await b.post("/app/providers/order", { _csrf: csrf, order: "Gemini, claude-api" });
    const row = db.prepare("SELECT value FROM instance_settings WHERE name = 'provider_order'").get() as { value: string };
    expect(JSON.parse(row.value)).toEqual(["gemini", "claude-api"]);
    await b.post("/app/providers/order", { _csrf: csrf, order: "" });
    expect(db.prepare("SELECT value FROM instance_settings WHERE name = 'provider_order'").get()).toBeUndefined();
  });
});

describe("validation des en-têtes et de l'ordre saisis sur le site", () => {
  it("parseHeaders", () => {
    expect(parseHeaders("")).toEqual({});
    expect(parseHeaders('{"X-A":"1"}')).toEqual({ headers: { "X-A": "1" } });
    for (const bad of ["x", "[]", '{"a b":"1"}', '{"X":"1\\n2"}', '{"Authorization":"x"}', '{"X":1}']) expect(parseHeaders(bad).error, bad).toBeDefined();
    expect(parseHeaders('{"X":"secret-\\u0000"}').error).not.toContain("secret");
  });
  it("parseOrder", () => {
    expect(parseOrder(" Gemini, ollama ")).toEqual({ order: ["gemini", "ollama"] });
    expect(parseOrder(" ")).toEqual({ order: null });
    expect(parseOrder("gemini gemini").error).toMatch(/une seule fois/);
    expect(parseOrder("gpt").error).toMatch(/identifiants possibles/);
  });
});
