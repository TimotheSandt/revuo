import { describe, expect, it, vi } from "vitest";
import { instanceSecretName, userSecretName } from "../src/accounts/credentials.js";
import { globalSettings } from "../src/review/settings.js";
import { loadEnv } from "../src/config/env.js";
import { openDb } from "../src/db/index.js";
import type { InstallationApi } from "../src/github/app.js";
import { ReviewService } from "../src/review/service.js";
import { estimateCarbon, formatCo2e, formatWh } from "../src/review/carbon.js";
import { ReviewStore } from "../src/review/store.js";
import { DIFF } from "./fixtures.js";
import { Browser, csrfOf, enroll, makeApp, masterKey } from "./web-helpers.js";

type Db = ReturnType<typeof openDb>;
function seed(db: Db) {
  const ins = db.prepare(
    `INSERT INTO reviews (repo, pr_number, head_sha, trigger, status, provider, model, input_tokens, output_tokens, cost_usd, summary, error, started_at, finished_at, kind)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  // Horloge des tests : 2026-12-02 10:00 UTC.
  ins.run("o/a", 1, "aaa111", "pull_request:opened", "done", "claude-api", "m", 1000, 200, 0.5, "Résumé <b>gras</b>", null, "2026-12-01 09:00:00", "2026-12-01 09:01:00", "review");
  ins.run("o/a", 1, "aaa222", "mention:question", "done", "claude-api", "m", 100, 20, 0.05, "Question : pourquoi ?", null, "2026-11-28 09:00:00", null, "question");
  ins.run("o/b", 2, "bbb111", "pull_request:opened", "done", "claude-subscription", "m", 3000, 500, null, "OK", null, "2026-11-20 09:00:00", null, "review");
  ins.run("o/b", 3, "bbb222", "pull_request:opened", "failed", null, null, null, null, null, null, "quota <atteint>", "2026-11-30 09:00:00", null, "review");
  ins.run("o/c", 4, "ccc111", "pull_request:opened", "done", "claude-api", "m", 10, 10, 9, "vieux", null, "2026-06-01 09:00:00", null, "review");
  db.prepare("INSERT INTO findings (review_id, path, line, severity, title, placed) VALUES (1,'src/x.ts',3,'minor','Petit',1),(1,'src/y.ts',9,'critical','Grave',0)").run();
}

describe("ReviewStore : lecture et agrégats", () => {
  it("liste filtrée et paginée, détail avec remarques", () => {
    const db = openDb(":memory:");
    seed(db);
    const s = new ReviewStore(db);
    expect(s.list({ limit: 2, offset: 0 })).toMatchObject({ total: 5, rows: [{ id: 5 }, { id: 4 }] });
    expect(s.list({ repo: "O/B", limit: 10, offset: 0 }).rows.map((r) => r.id)).toEqual([4, 3]);
    expect(s.list({ status: "failed", limit: 10, offset: 0 }).rows.map((r) => r.error)).toEqual(["quota <atteint>"]);
    expect(s.get(1)?.findings).toHaveLength(2);
    expect(s.get(99)).toBeUndefined();
    expect(s.repos()).toEqual(["o/a", "o/b", "o/c"]);
  });

  it("compte les remarques par gravité et garde le texte complet et la suggestion (WEB-12)", () => {
    const db = openDb(":memory:");
    seed(db);
    const s = new ReviewStore(db);
    s.addFindings(3, [
      { path: "a.ts", line: 1, severity: "major", title: "M1", placed: true, body: "Corps <i>complet</i>", suggestion: "const x = 1;" },
      { path: "a.ts", line: 2, severity: "major", title: "M2", placed: false, body: "B", suggestion: undefined },
      { path: "a.ts", line: 3, severity: "nit", title: "N", placed: true, body: "x".repeat(30_000) },
    ]);
    const rows = s.list({ limit: 10, offset: 0 }).rows;
    expect(rows.find((r) => r.id === 1)!.counts).toEqual({ critical: 1, major: 0, minor: 1, nit: 0 });
    expect(rows.find((r) => r.id === 3)!.counts).toEqual({ critical: 0, major: 2, minor: 0, nit: 1 });
    expect(rows.find((r) => r.id === 5)!.counts).toEqual({ critical: 0, major: 0, minor: 0, nit: 0 });
    const f = s.get(3)!.findings;
    expect(f[0]).toMatchObject({ body: "Corps <i>complet</i>", suggestion: "const x = 1;", placed: true });
    expect(f[1]).toMatchObject({ suggestion: null });
    expect(f[2]!.body).toHaveLength(20_000);
    // Revue antérieure : détails absents.
    expect(s.get(1)!.findings[0]).toMatchObject({ body: null, suggestion: null });
  });

  it("agrège par fournisseur, dépôt et mois, avec les appels sans coût", () => {
    const db = openDb(":memory:");
    seed(db);
    const s = new ReviewStore(db);
    const p = s.usage("provider", "2026-11-02 10:00:00");
    expect(p.find((r) => r.key === "claude-api")).toMatchObject({ calls: 2, reviews: 1, questions: 1, inputTokens: 1100, outputTokens: 220, cost: 0.55, unknownCost: 0 });
    expect(p.find((r) => r.key === "claude-subscription")).toMatchObject({ calls: 1, cost: 0, unknownCost: 1 });
    expect(p.find((r) => r.key === "(aucun)")).toMatchObject({ calls: 1, failed: 1 });
    expect(s.usage("repo").map((r) => r.key).sort()).toEqual(["o/a", "o/b", "o/c"]);
    expect(s.usage("month").map((r) => r.key)).toEqual(["2026-12", "2026-11", "2026-06"]);
  });

  it("estime le carbone par modèle puis l'additionne par clé (WEB-16)", () => {
    const db = openDb(":memory:");
    seed(db);
    // Même fournisseur, autre modèle : estimé avec sa propre taille avant l'addition.
    db.prepare("INSERT INTO reviews (repo, pr_number, head_sha, trigger, status, provider, model, input_tokens, output_tokens, cost_usd, started_at, kind) VALUES ('o/a', 5, 'x', 't', 'done', 'claude-api', 'claude-haiku-5-5', 50000, 1000, 0.1, '2026-12-01 10:00:00', 'review')").run();
    const s = new ReviewStore(db);
    const api = s.usage("provider", "2026-11-02 10:00:00").find((r) => r.key === "claude-api")!;
    const expected = estimateCarbon("m", 1100, 220)!.co2eG + estimateCarbon("claude-haiku-5-5", 50000, 1000)!.co2eG;
    expect(api).toMatchObject({ calls: 3, inputTokens: 51100, outputTokens: 1220 });
    expect(api.co2eG).toBeCloseTo(expected, 10);
    expect(api.energyWh).toBeGreaterThan(0);
    expect(s.usage("provider").find((r) => r.key === "(aucun)")).toMatchObject({ co2eG: 0, energyWh: 0 });
    expect(s.usage("provider").map((r) => r.key)).toEqual(["claude-api", "(aucun)", "claude-subscription"]);
  });
});

describe("pages Historique et Coûts (WEB-07, WEB-08)", () => {
  async function ready() {
    const t = makeApp();
    seed(t.db);
    const b = new Browser(t.app);
    await enroll(b, t.clock);
    return { ...t, b };
  }

  it("le tableau de bord résume la semaine et le mois", async () => {
    const { b } = await ready();
    const r = await b.get("/app");
    expect(r.body).toContain("Dernières revues");
    expect(r.body).toContain("o/a");
    expect(r.body).toMatch(/7 derniers jours : <strong>3<\/strong> tentative/);
    expect(r.body).toContain("0.5500 $");
  });

  it("l'historique se filtre et pagine, le détail échappe le contenu", async () => {
    const { b } = await ready();
    const all = await b.get("/app/reviews");
    expect(all.body).toContain("5 résultat(s)");
    expect(all.body).toContain('href="https://github.com/o/b/pull/3"');
    const failed = await b.get("/app/reviews?status=failed");
    expect(failed.body).toContain("1 résultat(s)");
    expect((await b.get("/app/reviews?repo=o/c")).body).toContain("1 résultat(s)");
    const d = await b.get("/app/reviews/1");
    expect(d.body).toContain("Résumé &lt;b&gt;gras&lt;/b&gt;");
    expect(d.body.indexOf("Grave")).toBeLessThan(d.body.indexOf("Petit"));
    // WEB-16 : impact carbone estimé, à côté du coût, dans le détail et l'historique.
    const c = estimateCarbon("m", 1000, 200)!;
    expect(d.body).toContain(`<tr><th>Impact carbone</th><td>≈ ${formatCo2e(c.co2eG)} (${formatWh(c.energyWh)})`);
    expect(all.body).toContain(`>≈ ${formatCo2e(c.co2eG)}</span></td></tr>`);
    expect((await b.get("/app/reviews/4")).body).toContain("<tr><th>Impact carbone</th><td>—</td></tr>");
    expect((await b.get("/app/reviews/4")).body).toContain("quota &lt;atteint&gt;");
    expect((await b.get("/app/reviews/999")).statusCode).toBe(404);
    expect((await b.get("/app/reviews/abc")).statusCode).toBe(404);
  });

  it("une revue en échec montre la raison lisible et la piste d'action, puis le message technique", async () => {
    const { b, db } = await ready();
    db.prepare("UPDATE reviews SET error=? WHERE id=4").run("GET /repos/o/b/pulls/3 : 406");
    const d = await b.get("/app/reviews/4");
    expect(d.body).toContain("GitHub refuse de rendre le diff de cette PR");
    expect(d.body).toContain("<strong>Que faire :</strong>");
    expect(d.body).toContain("Détail technique");
    expect(d.body).toContain('<pre class="error">GET /repos/o/b/pulls/3 : 406</pre>');
    // Dans les listes, la raison est en info-bulle du statut.
    expect((await b.get("/app/reviews")).body).toMatch(/<span title="GitHub refuse de rendre le diff[^"]*"><span class="error">échec<\/span><\/span>/);
    expect((await b.get("/app")).body).toMatch(/<span title="GitHub refuse de rendre le diff[^"]*"><span class="badge bad">Échec<\/span>/);
  });

  it("chaque remarque a ses détails repliés, les listes montrent les gravités (WEB-12)", async () => {
    const { b, db } = await ready();
    new ReviewStore(db).addFindings(3, [
      { path: "src/z.ts", line: 4, severity: "major", title: "Fuite", placed: true, body: "Le <script>fichier</script> reste ouvert.", suggestion: "fd.close();" },
    ]);
    const d = await b.get("/app/reviews/3");
    expect(d.body).toContain("<details><summary>Détails</summary>");
    expect(d.body).not.toContain("<details open");
    expect(d.body).toContain("Le &lt;script&gt;fichier&lt;/script&gt; reste ouvert.");
    expect(d.body).toContain("fd.close();");
    expect(d.body).toContain('<span class="badge warn">majeure</span>');
    // Revue antérieure : le bouton existe et explique l'absence de détails.
    expect((await b.get("/app/reviews/1")).body).toContain("Détails non conservés");
    const hist = await b.get("/app/reviews");
    expect(hist.body).toContain("<th>Remarques</th>");
    expect(hist.body).toContain('class="badge bad sev-critical" title="1 remarque(s) critique">1 critique</span>');
    expect(hist.body).toContain("1 mineure</span>");
    expect(hist.body).toContain("1 majeure</span>");
    expect(hist.body).toContain("aucune remarque"); // revue publiée sans remarque (o/c)
    const dash = await b.get("/app");
    expect(dash.body).toContain("l'impact carbone estimé de");
    expect(dash.body).toContain("1 critique</span>");
    expect(dash.body).toContain("1 majeure</span>");
  });

  it("la page Coûts respecte la période", async () => {
    const { b } = await ready();
    const m = await b.get("/app/usage");
    expect(m.body).toContain("Claude (abonnement)");
    expect(m.body).not.toContain("claude-subscription");
    expect(m.body).not.toContain("o/c");
    const all = await b.get("/app/usage?period=all");
    expect(all.body).toContain("o/c");
    expect(all.body).toContain("9.55 $");
    expect(all.body).toContain("CO₂e estimé");
    expect(all.body).toContain('id="carbone"');
    const week = await b.get("/app/usage?period=7");
    expect(week.body).not.toContain("Claude (abonnement)");
    for (const p of ["toString", "__proto__", "inconnu"]) {
      const r = await b.get(`/app/usage?period=${p}`);
      expect(r.statusCode).toBe(200); // repli sur 30 jours
      expect(r.body).toContain("<strong>30 jours</strong>");
    }
  });

  it("relance une revue depuis sa page, jeton CSRF exigé", async () => {
    const rerunReview = vi.fn<(repo: string, pr: number, by: string) => "queued" | "disabled" | "no-installation">(() => "queued");
    const t = makeApp({}, undefined, { rerunReview });
    seed(t.db);
    t.secrets.set("github_app_slug", "revuo-test");
    const b = new Browser(t.app);
    await enroll(b, t.clock);
    const page = await b.get("/app/reviews/4");
    expect(page.body).toContain('action="/app/reviews/4/rerun"');
    expect(page.body).toContain("@revuo-test review");
    expect((await b.post("/app/reviews/4/rerun", {})).statusCode).toBe(403);
    const r = await b.post("/app/reviews/4/rerun", { _csrf: csrfOf(page.body) });
    expect(r.body).toContain("Revue relancée");
    expect(rerunReview).toHaveBeenCalledWith("o/b", 3, "timothe");
    expect((await b.post("/app/reviews/999/rerun", { _csrf: csrfOf(page.body) })).statusCode).toBe(404);
    rerunReview.mockReturnValueOnce("disabled");
    expect((await b.post("/app/reviews/4/rerun", { _csrf: csrfOf(page.body) })).body).toContain("désactivée");
  });

  it("affiche le nom lisible du fournisseur, pas son identifiant (WEB-13)", async () => {
    const { b, secrets, db } = await ready();
    secrets.set(instanceSecretName("claude-api", "name"), "Claude équipe");
    const hist = (await b.get("/app/reviews")).body;
    expect(hist).toContain("<td>Claude équipe</td>");
    expect(hist).toContain("<td>Claude (abonnement)</td>");
    expect(hist).not.toContain("<td>claude-api</td>");
    expect((await b.get("/app")).body).toContain(" · Claude équipe · ");
    expect((await b.get("/app/reviews/1")).body).toContain("<td>Claude équipe · m</td>");
    expect((await b.get("/app/usage?period=all")).body).toContain("<td>Claude équipe</td>");
    // Identifiants d'un autre compte (partage) : nommé d'après ce compte.
    const bob = Number(db.prepare("INSERT INTO users (login, github_id, role, status) VALUES ('bob', 4242, 'member', 'active')").run().lastInsertRowid);
    db.prepare("UPDATE reviews SET key_owner_id = ? WHERE id = 1").run(bob);
    secrets.set(userSecretName(bob, "claude-api", "name"), "Claude de Bob");
    expect((await b.get("/app/reviews/1")).body).toContain("<td>Claude de Bob · m</td>");
  });

  it("sans relance câblée, pas de bouton ; coût d'abonnement marqué équivalent API", async () => {
    const { b, db } = await ready();
    db.prepare("INSERT INTO reviews (repo, pr_number, head_sha, trigger, status, provider, model, cost_usd, kind) VALUES ('o/a', 9, 'x', 't', 'done', 'claude-subscription-2', 'm', 0.25, 'review')").run();
    expect((await b.get("/app/reviews/6")).body).toContain("≈ 0.2500 $ (équiv. API)");
    expect((await b.get("/app/reviews/4")).body).not.toContain("/rerun");
  });

  it("les listes se mettent à jour seules : empreinte, zones et script (WEB-14)", async () => {
    const { b, db } = await ready();
    const s = new ReviewStore(db);
    const stamp = async () => {
      const r = await b.get("/app/reviews/live");
      expect(r.statusCode).toBe(200);
      expect(r.headers["cache-control"]).toBe("no-store");
      return (JSON.parse(r.body) as { stamp: string }).stamp;
    };
    const first = await stamp();
    expect(first).toBe(s.liveStamp());
    // Les pages embarquent l'empreinte courante (pas de rechargement inutile au premier passage) et le script.
    const hist = await b.get("/app/reviews?status=done");
    expect(hist.body).toContain(`id="live-reviews" data-live data-live-stamp="${first}"`);
    expect(hist.body).toContain('<script src="/static/live.js" defer></script>');
    expect(hist.body.indexOf('id="live-reviews"')).toBeGreaterThan(hist.body.indexOf("</form>")); // filtres hors de la zone remplacée
    expect((await b.get("/app")).body).toContain(`id="live-dashboard" data-live data-live-stamp="${first}"`);
    const done = (await b.get("/app/reviews/1")).body;
    expect(done).not.toContain("data-live"); // revue terminée : rien à suivre
    expect(done).toContain('<div id="live-review">'); // mais la zone existe, pour remplacer une page ouverte pendant la revue
    expect(done).not.toContain("/static/live.js");
    // Nouvelle revue : l'empreinte change, la revue en cours suit sa fin.
    db.prepare("INSERT INTO reviews (repo, pr_number, head_sha, trigger, status, kind) VALUES ('o/a', 7, 'x', 't', 'running', 'review')").run();
    const second = await stamp();
    expect(second).not.toBe(first);
    expect((await b.get("/app/reviews/6")).body).toContain(`id="live-review" data-live data-live-stamp="${second}"`);
    // Fin de la revue : l'empreinte change encore.
    db.prepare("UPDATE reviews SET status='done', finished_at='2026-12-02 10:00:05' WHERE id=6").run();
    const third = await stamp();
    expect(third).not.toBe(second);
    // La page rechargée par le script contient la zone, sans suivi : remplacement de « en cours » par le résultat.
    const finished = (await b.get("/app/reviews/6")).body;
    expect(finished).toContain('<div id="live-review">');
    expect(finished).not.toContain("data-live");
    expect(finished).toContain("publiée");
    // Échec d'une revue déjà terminée à la même seconde : le décompte des revues en cours la distingue aussi.
    db.prepare("INSERT INTO reviews (repo, pr_number, head_sha, trigger, status, kind) VALUES ('o/a', 8, 'y', 't', 'running', 'review')").run();
    const fourth = await stamp();
    s.fail(7, "boom");
    expect(await stamp()).not.toBe(fourth);
    const js = await b.get("/static/live.js");
    expect(js.headers["content-type"]).toContain("text/javascript");
    expect(js.body).toContain("/app/reviews/live");
  });

  it("l'empreinte reste limitée aux revues du compte (WEB-14)", () => {
    const db = openDb(":memory:");
    seed(db);
    db.prepare("INSERT INTO users (github_id, login, role, status) VALUES (1, 'alice', 'member', 'active')").run();
    const s = new ReviewStore(db);
    const alice = { ownerId: 1 };
    const before = s.liveStamp(alice);
    const all = s.liveStamp();
    db.prepare("INSERT INTO reviews (repo, pr_number, head_sha, trigger, status, kind) VALUES ('o/z', 1, 'x', 't', 'running', 'review')").run();
    expect(s.liveStamp(alice)).toBe(before); // revue d'un autre compte : rien ne change pour alice
    expect(s.liveStamp()).not.toBe(all);
    db.prepare("INSERT INTO reviews (repo, pr_number, head_sha, trigger, status, kind, owner_id) VALUES ('o/y', 1, 'x', 't', 'running', 'review', 1)").run();
    expect(s.liveStamp(alice)).not.toBe(before);
  });

  it("exige la connexion complète", async () => {
    const { app } = makeApp();
    for (const u of ["/app", "/app/reviews", "/app/reviews/1", "/app/reviews/live", "/app/usage"]) expect((await new Browser(app).get(u)).headers.location).toBe("/login");
  });
});

describe("les réponses aux mentions sont tracées sans gêner l'incrémental", () => {
  it("enregistre la question (coût) et garde la dernière revue comme base", async () => {
    const env = loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: masterKey });
    const db = openDb(":memory:");
    const store = new ReviewStore(db);
    let sha = "s1";
    const api = {
      getPull: vi.fn(async () => ({ number: 1, title: "T", body: "", draft: false, state: "open", user: { login: "alice", type: "User" }, base: { ref: "main" }, head: { sha, ref: "f" } })),
      getDiff: vi.fn(async () => DIFF), compareDiff: vi.fn(async () => DIFF), getFile: vi.fn(async () => undefined), listTree: vi.fn(async () => []),
      createReview: vi.fn(async () => ({ id: 1 })), createIssueComment: vi.fn(async () => ({ id: 2 })), reactToComment: vi.fn(async () => undefined),
    };
    const review = JSON.stringify({ summary: "S", verdict: "comment", findings: [] });
    const complete = vi.fn(async (r: { system: string }) => ({
      text: r.system.includes("JSON") ? review : "Réponse.", model: "m", usage: { inputTokens: 5, outputTokens: 3, costUsd: 0.01 },
    }));
    const svc = new ReviewService({ env, store, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, providers: () => [{ id: "p", complete }], getApi: async () => api as unknown as InstallationApi, botSlug: () => "revuo", settings: () => ({ ...globalSettings(env), allowedAuthors: ["alice"] }) });
    const ev = { action: "opened", installation: { id: 1 }, repository: { full_name: "o/r" }, pull_request: { number: 1, draft: false, user: { login: "alice", type: "User" }, base: { ref: "main" }, head: { sha: "s1" } } };
    await svc.handle("pull_request", "d1", ev);
    sha = "s2";
    await svc.handle("issue_comment", "d2", {
      action: "created", installation: { id: 1 }, repository: { full_name: "o/r" },
      issue: { number: 1, pull_request: {} }, comment: { id: 9, body: "@revuo pourquoi ce changement ?", user: { login: "alice", type: "User" } },
    });
    const rows = store.list({ limit: 10, offset: 0 }).rows;
    expect(rows[0]).toMatchObject({ kind: "question", status: "done", headSha: "s2", costUsd: 0.01 });
    expect(rows[0]!.summary).toContain("pourquoi ce changement");
    expect(store.lastReviewedSha("o/r", 1)).toBe("s1");
    // Le commit s2 n'est pas considéré comme relu : la revue suivante le traite.
    await svc.handle("pull_request", "d3", { ...ev, action: "synchronize", pull_request: { ...ev.pull_request, head: { sha: "s2" } } });
    expect(api.createReview).toHaveBeenCalledTimes(2);
  });

  it("garde les jetons et le coût quand la publication GitHub échoue", async () => {
    const env = loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: masterKey });
    const store = new ReviewStore(openDb(":memory:"));
    const api = {
      getPull: vi.fn(async () => ({ number: 1, title: "T", body: "", draft: false, state: "open", user: { login: "alice", type: "User" }, base: { ref: "main" }, head: { sha: "s1", ref: "f" } })),
      getDiff: vi.fn(async () => DIFF), compareDiff: vi.fn(async () => DIFF), getFile: vi.fn(async () => undefined), listTree: vi.fn(async () => []),
      createReview: vi.fn(async () => { throw new Error("GitHub 500"); }), createIssueComment: vi.fn(async () => ({ id: 2 })), reactToComment: vi.fn(async () => undefined),
    };
    const complete = vi.fn(async () => ({ text: JSON.stringify({ summary: "S", verdict: "comment", findings: [] }), model: "m", usage: { inputTokens: 7, outputTokens: 2, costUsd: 0.05 } }));
    const svc = new ReviewService({ env, store, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, providers: () => [{ id: "p", complete }], getApi: async () => api as unknown as InstallationApi, botSlug: () => "revuo", settings: () => ({ ...globalSettings(env), allowedAuthors: ["alice"] }) });
    await expect(svc.reviewPull(1, "o/r", 1, "pull_request:opened", false)).rejects.toThrow("GitHub 500");
    expect(store.list({ limit: 1, offset: 0 }).rows[0]).toMatchObject({ status: "failed", provider: "p", inputTokens: 7, costUsd: 0.05 });
    expect(store.usage("provider")[0]).toMatchObject({ key: "p", failed: 1, cost: 0.05 });
  });

  it("enregistre le texte complet et la suggestion des remarques publiées (WEB-12)", async () => {
    const env = loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: masterKey });
    const store = new ReviewStore(openDb(":memory:"));
    const api = {
      getPull: vi.fn(async () => ({ number: 1, title: "T", body: "", draft: false, state: "open", user: { login: "alice", type: "User" }, base: { ref: "main" }, head: { sha: "s1", ref: "f" } })),
      getDiff: vi.fn(async () => DIFF), compareDiff: vi.fn(async () => DIFF), getFile: vi.fn(async () => undefined), listTree: vi.fn(async () => []),
      createReview: vi.fn(async () => ({ id: 1 })), createIssueComment: vi.fn(async () => ({ id: 2 })), reactToComment: vi.fn(async () => undefined),
    };
    const out = { summary: "S", verdict: "comment", findings: [{ path: "src/a.ts", line: 2, severity: "high", title: "T", body: "Corps long", suggestion: "const a = 3;" }] };
    const complete = vi.fn(async () => ({ text: JSON.stringify(out), model: "m", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }));
    const svc = new ReviewService({ env, store, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, providers: () => [{ id: "p", complete }], getApi: async () => api as unknown as InstallationApi, botSlug: () => "revuo", settings: () => ({ ...globalSettings(env), allowedAuthors: ["alice"] }) });
    await svc.reviewPull(1, "o/r", 1, "pull_request:opened", false);
    const row = store.list({ limit: 1, offset: 0 }).rows[0]!;
    expect(row.counts).toEqual({ critical: 0, major: 1, minor: 0, nit: 0 });
    expect(store.get(row.id)!.findings).toEqual([{ path: "src/a.ts", line: 2, severity: "major", title: "T", placed: true, body: "Corps long", suggestion: "const a = 3;" }]);
  });
});
