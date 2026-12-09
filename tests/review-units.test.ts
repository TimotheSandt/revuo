import { describe, expect, it } from "vitest";
import { annotateDiff, commentableLines, parseDiff } from "../src/review/diff.js";
import { userPrompt } from "../src/review/prompt.js";
import { KeyedQueue } from "../src/review/queue.js";
import { planPublication, MAX_INLINE } from "../src/review/publish.js";
import { sdkModelAndUsage } from "../src/providers/sdk-usage.js";
import { parseReviewOutput } from "../src/review/schema.js";
import { openDb } from "../src/db/index.js";
import { ReviewStore } from "../src/review/store.js";
import { DIFF } from "./fixtures.js";


describe("parseDiff", () => {
  const files = parseDiff(DIFF);
  it("détecte fichiers, statuts et binaires", () => {
    expect(files.map((f) => [f.path, f.status, f.binary])).toEqual([
      ["src/a.ts", "modified", false],
      ["img.png", "added", true],
      ["old.ts", "deleted", false],
      ["new.ts", "added", false],
    ]);
  });
  it("décode les chemins entre guillemets (non ASCII, espaces, renommages)", () => {
    const quoted = [
      'diff --git "a/caf\\303\\251 \\"x\\".md" "b/caf\\303\\251 \\"x\\".md"',
      "index 1..2 100644",
      '--- "a/caf\\303\\251 \\"x\\".md"',
      '+++ "b/caf\\303\\251 \\"x\\".md"',
      "@@ -1 +1 @@",
      "-a",
      "+b",
      'diff --git a/vieux.md "b/\\360\\237\\232\\200.md"',
      "similarity index 100%",
      "rename from vieux.md",
      'rename to "\\360\\237\\232\\200.md"',
      "diff --git a/a b.txt b/a b.txt",
      "deleted file mode 100644",
      "--- a/a b.txt",
      "+++ /dev/null",
    ].join("\n");
    expect(parseDiff(quoted).map((f) => [f.path, f.status])).toEqual([
      ['café "x".md', "modified"],
      ["🚀.md", "renamed"],
      ["a b.txt", "deleted"],
    ]);
  });
  it("numérote les lignes du nouveau fichier", () => {
    const a = files[0]!;
    expect(a.lines.map((l) => [l.kind, l.newLine])).toEqual([["ctx", 1], ["del", undefined], ["add", 2], ["add", 3], ["ctx", 4]]);
    expect([...commentableLines(a)]).toEqual([1, 2, 3, 4]);
    expect([...commentableLines(files[3]!)]).toEqual([1, 2]);
  });
  it("annote avec numéros et omet les binaires ou trop gros", () => {
    const { text, omitted } = annotateDiff(files, 100_000);
    expect(text).toContain("=== src/a.ts (modified) ===");
    expect(text).toContain("    2 +const a = 2;");
    expect(text).toContain("      -const a = 1;");
    expect(omitted).toEqual(["img.png (binaire)"]);
    expect(annotateDiff(files, 10).omitted).toContain("src/a.ts (trop volumineux)");
  });
});

describe("parseReviewOutput", () => {
  const ok = { summary: "ok", verdict: "comment", findings: [{ path: "a", line: 2, severity: "major", title: "t", body: "b" }] };
  it("accepte du JSON brut, en bloc de code ou entouré de texte", () => {
    expect(parseReviewOutput(JSON.stringify(ok)).findings).toHaveLength(1);
    expect(parseReviewOutput("```json\n" + JSON.stringify(ok) + "\n```").summary).toBe("ok");
    expect(parseReviewOutput("Voici :\n" + JSON.stringify(ok) + "\nFin").summary).toBe("ok");
    // Un bloc de code dans une chaîne JSON n'est pas pris pour l'enveloppe.
    const inner = { summary: "s", findings: [{ path: "a.ts", line: 1, title: "t", body: "```ts\nconst x = 1;\n```" }] };
    expect(parseReviewOutput(JSON.stringify(inner)).findings[0]!.body).toContain("const x");
    expect(parseReviewOutput("```json\n" + JSON.stringify(inner) + "\n```").findings).toHaveLength(1);
    expect(parseReviewOutput("Note {a} :\n```json\n" + JSON.stringify(ok) + "\n```").summary).toBe("ok");
  });
  it("applique les défauts et rejette l'invalide", () => {
    expect(parseReviewOutput('{"summary":"s"}')).toEqual({ summary: "s", verdict: "comment", findings: [] });
    expect(() => parseReviewOutput("pas de json")).toThrow(/sans JSON/);
    expect(() => parseReviewOutput("{oups}")).toThrow(/illisible/);
    expect(() => parseReviewOutput('{"findings":[]}')).toThrow(/non conforme/);
  });
  it("tolère null et les champs facultatifs mal remplis (réponse réelle de Haiku)", () => {
    const raw = {
      summary: "s",
      verdict: "Request_Changes",
      findings: [
        { path: "a.ts", line: "3", severity: "HIGH", title: "t", body: "b", suggestion: null },
        { path: "b.ts", line: 4, severity: null, title: "", body: "Corps seul\nsuite", suggestion: "  " },
        { path: "c.ts", line: 5, severity: "constructor", title: "Titre seul" },
        { path: "d.ts", line: null, title: "sans ligne", body: "b" },
        "pas un objet",
      ],
    };
    const out = parseReviewOutput(JSON.stringify(raw));
    expect(out.verdict).toBe("request_changes");
    expect(out.findings).toEqual([
      { path: "a.ts", line: 3, severity: "major", title: "t", body: "b" },
      { path: "b.ts", line: 4, severity: "minor", title: "Corps seul", body: "Corps seul\nsuite" },
      { path: "c.ts", line: 5, severity: "minor", title: "Titre seul", body: "Titre seul" },
    ]);
    expect(out.dropped).toHaveLength(2);
    expect(out.dropped![0]).toMatch(/^findings\.3 : line/);
    expect(parseReviewOutput('{"summary":"s","verdict":null,"findings":null}')).toEqual({ summary: "s", verdict: "comment", findings: [] });
    expect(parseReviewOutput(JSON.stringify({ findings: [{ path: "a", line: 1, title: "t", body: "b" }] })).summary).toMatch(/pas fourni de résumé/);
  });
});

describe("planPublication", () => {
  const files = parseDiff(DIFF);
  const base = { sha: "abcdef1234", model: "m", provider: "p", botName: "Revuo" };
  const f = (path: string, line: number, severity = "minor") => ({ path, line, severity: severity as "minor", title: `t${line}`, body: "b" });

  it("sépare lignes valides et invalides, ajoute les suggestions sur lignes ajoutées seulement", () => {
    const out = {
      summary: "S", verdict: "comment" as const,
      findings: [{ ...f("src/a.ts", 2), suggestion: "const a = 22;" }, { ...f("src/a.ts", 1), suggestion: "x" }, f("src/a.ts", 99), f("inconnu.ts", 1)],
    };
    const plan = planPublication(out, files, { ...base, mode: "comment" });
    expect(plan.comments.map((c) => c.line)).toEqual([2, 1]);
    expect(plan.comments[0]!.body).toContain("```suggestion\nconst a = 22;\n```");
    expect(plan.comments[1]!.body).not.toContain("suggestion");
    const fenced = planPublication({ ...out, findings: [{ ...f("src/a.ts", 2), suggestion: "x = `a` + ```b```" }] }, files, { ...base, mode: "comment" });
    expect(fenced.comments[0]!.body).toContain("````suggestion\nx = `a` + ```b```\n````");
    expect(plan.unplaced).toHaveLength(2);
    expect(plan.body).toContain("### Autres remarques");
    expect(plan.body).toContain("`abcdef1`");
    expect(plan.event).toBe("COMMENT");
  });

  it("ne demande des changements qu'en mode request-changes et problème grave", () => {
    const out = { summary: "S", verdict: "request_changes" as const, findings: [f("src/a.ts", 2, "critical")] };
    expect(planPublication(out, files, { ...base, mode: "comment" }).event).toBe("COMMENT");
    expect(planPublication(out, files, { ...base, mode: "request-changes" }).event).toBe("REQUEST_CHANGES");
    expect(planPublication({ ...out, verdict: "comment", findings: [f("src/a.ts", 2)] }, files, { ...base, mode: "request-changes" }).event).toBe("COMMENT");
  });

  it("plafonne les commentaires de ligne et supprime les doublons", () => {
    const many = Array.from({ length: MAX_INLINE + 5 }, (_, i) => f("new.ts", (i % 2) + 1, "nit")).map((x, i) => ({ ...x, title: `t${i}` }));
    const plan = planPublication({ summary: "S", verdict: "comment", findings: [...many, many[0]!] }, files, { ...base, mode: "comment" });
    expect(plan.comments).toHaveLength(MAX_INLINE);
    expect(plan.unplaced).toHaveLength(5);
  });
});

describe("KeyedQueue", () => {
  it("sérialise une même clé et limite la concurrence globale", async () => {
    const q = new KeyedQueue(2);
    const log: string[] = [];
    let active = 0;
    let peak = 0;
    const job = (name: string, ms: number) => async () => {
      active++; peak = Math.max(peak, active);
      log.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, ms));
      log.push(`end ${name}`);
      active--;
    };
    await Promise.all([q.enqueue("k1", job("a", 20)), q.enqueue("k1", job("b", 5)), q.enqueue("k2", job("c", 5)), q.enqueue("k3", job("d", 5)), q.enqueue("k4", job("e", 5))]);
    expect(log.indexOf("end a")).toBeLessThan(log.indexOf("start b"));
    expect(peak).toBeLessThanOrEqual(2);
    expect(log.filter((l) => l.startsWith("end"))).toHaveLength(5);
  });
  it("continue après une erreur", async () => {
    const q = new KeyedQueue(1);
    await expect(q.enqueue("k", async () => { throw new Error("x"); })).rejects.toThrow("x");
    await expect(q.enqueue("k", async () => 7)).resolves.toBe(7);
  });
});

describe("ReviewStore", () => {
  it("dédoublonne livraisons et commits, suit le dernier commit relu", () => {
    const s = new ReviewStore(openDb(":memory:"));
    expect(s.claimDelivery("d1")).toBe(true);
    expect(s.claimDelivery("d1")).toBe(false);
    const id = s.begin("o/r", 1, "sha1", "t", false)!;
    expect(s.begin("o/r", 1, "sha1", "t", false)).toBeUndefined(); // en cours
    expect(s.begin("o/r", 1, "sha1", "t", true)).toBeDefined(); // forcé
    expect(s.lastReviewedSha("o/r", 1)).toBeUndefined();
    s.addFindings(id, [{ path: "a", line: 1, severity: "minor", title: "t", placed: true }]);
    s.finish(id, { provider: "p", model: "m", usage: { inputTokens: 1, outputTokens: 2, costUsd: 0.5 }, summary: "s" });
    expect(s.lastReviewedSha("o/r", 1)).toBe("sha1");
    expect(s.previousFindings("o/r", 1)).toEqual([{ path: "a", line: 1, severity: "minor", title: "t", placed: true }]);
    const failed = s.begin("o/r", 2, "shaX", "t", false)!;
    s.fail(failed, "boom");
    expect(s.begin("o/r", 2, "shaX", "t", false)).toBeDefined(); // un échec peut être retenté
  });
});

describe("userPrompt : diff incrémental", () => {
  const pr = { number: 1, title: "T", body: "", draft: false, state: "open", user: { login: "a", type: "User" }, base: { ref: "main" }, head: { sha: "abcdef1", ref: "f" } };
  const big = { path: "gros.ts", status: "modified" as const, binary: false, lines: [{ kind: "add" as const, newLine: 1, text: "x".repeat(5_000) }] };
  const ctx = (inc: typeof big[]) => ({ repo: "o/r", pr, diff: [big], incremental: { since: "1234567", diff: inc }, files: [], guidance: [], tree: [] });
  it("distingue un diff omis d'une absence de changements", () => {
    const omitted = userPrompt(ctx([big]), [], 4_000);
    expect(omitted).not.toContain("(aucun changement de code)");
    expect(omitted).toContain("Fichiers modifiés non inclus ici : gros.ts (trop volumineux)");
    expect(userPrompt(ctx([]), [], 4_000)).toContain("(aucun changement de code)");
  });
});

describe("migrations : base d'une branche du jalon 3 antérieure à l'intégration de dev", () => {
  it("ajoute deliveries.done et garde provider_order quand le numéro 7 désignait provider_order", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "revuo-mig-"));
    try {
      const path = join(dir, "revuo.sqlite");
      const db = openDb(path);
      // Ancienne numérotation : identifiant 6 = provider_order (fait), deliveries.done absente, identifiant 7 inconnu.
      db.exec("ALTER TABLE deliveries DROP COLUMN done; DELETE FROM migrations WHERE id = 7");
      db.prepare("INSERT INTO repo_settings (repo, provider_order) VALUES ('o/r', '[\"gemini\"]')").run();
      db.close();
      const again = openDb(path);
      const cols = (t: string) => (again.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
      expect(cols("deliveries")).toContain("done");
      expect(cols("repo_settings")).toContain("provider_order");
      expect(again.prepare("SELECT provider_order FROM repo_settings").get()).toEqual({ provider_order: '["gemini"]' });
      expect(again.prepare("SELECT id FROM migrations WHERE id = 7").get()).toEqual({ id: 7 });
      again.close();
      expect(() => openDb(path).close()).not.toThrow(); // rejouable
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("sdkModelAndUsage", () => {
  it("choisit le modèle demandé, sinon celui qui a le plus produit, et ajoute le cache", () => {
    const mu = { "claude-haiku-5-5": { outputTokens: 10 }, "claude-sonnet-5-5-20261001": { outputTokens: 500 } };
    expect(sdkModelAndUsage({ modelUsage: mu }, "claude-sonnet-5-5").model).toBe("claude-sonnet-5-5-20261001");
    expect(sdkModelAndUsage({ modelUsage: mu }, "sonnet").model).toBe("claude-sonnet-5-5-20261001");
    expect(sdkModelAndUsage({ modelUsage: mu }, "claude-opus-5-5").model).toBe("claude-sonnet-5-5-20261001");
    expect(sdkModelAndUsage({}, "m")).toEqual({ model: "m", usage: { inputTokens: 0, outputTokens: 0, costUsd: null } });
    // modelUsage partiel (sortie seule) : l'entrée vient de `usage`.
    expect(sdkModelAndUsage({ modelUsage: mu, usage: { input_tokens: 2, cache_read_input_tokens: 98 } }, "m").usage).toEqual({ inputTokens: 100, outputTokens: 510, costUsd: null });
    expect(sdkModelAndUsage({ usage: { input_tokens: 2, cache_read_input_tokens: 5, cache_creation_input_tokens: 7, output_tokens: 3 } }, "m").usage).toEqual({ inputTokens: 14, outputTokens: 3, costUsd: null });
  });
});
