import { describe, expect, it } from "vitest";
import { explainFailure } from "../src/review/failure.js";
import { diffFromFiles, parseDiff } from "../src/review/diff.js";

describe("explainFailure", () => {
  it("explique le 406 d'un diff trop gros, y compris un échec enregistré avant ce correctif", () => {
    const old = explainFailure("GET /repos/TimotheSandt/Orosmo/pulls/185 : 406");
    expect(old?.reason).toMatch(/300 fichiers ou 20 000 lignes/);
    expect(old?.hint).toMatch(/relancez la revue/);
    const now = explainFailure("GET /repos/o/r/pulls/3 : 406 (GitHub : Sorry, the diff exceeded the maximum number of files (300).)");
    expect(now?.reason).toBe(old?.reason);
    // Le 406 d'un diff incrémental ne promet pas une reconstruction qui n'existe pas.
    expect(explainFailure("GET /repos/o/r/compare/a...b : 406")?.reason).toBe("GitHub a répondu par une erreur 406.");
  });

  it("donne une raison et une piste par code GitHub", () => {
    expect(explainFailure("jeton d'installation refusé (401)")?.hint).toMatch(/clé privée/);
    expect(explainFailure("jeton d'installation refusé : 401 (GitHub : A JSON web token could not be decoded)")?.reason).toMatch(/authentification/);
    expect(explainFailure("GET /repos/o/r/pulls/1 : 403 (GitHub : API rate limit exceeded)")?.reason).toMatch(/quota/);
    expect(explainFailure("POST /repos/o/r/pulls/1/reviews : 403 (GitHub : Resource not accessible by integration)")?.hint).toMatch(/permissions/);
    expect(explainFailure("GET /repos/o/r/pulls/1 : 404")?.reason).toMatch(/ne trouve pas/);
    expect(explainFailure("POST /repos/o/r/pulls/1/reviews : 422 (GitHub : Unprocessable Entity)")?.hint).toMatch(/nouveau commit/);
    expect(explainFailure("GET /repos/o/r/pulls/1 : 502")?.reason).toMatch(/indisponible/);
  });

  it("reconnaît les échecs des fournisseurs, du délai et du serveur", () => {
    expect(explainFailure("[fallback] tous les fournisseurs ont échoué : [anthropic-api] HTTP 401: invalid x-api-key")?.hint).toMatch(/Fournisseurs/);
    expect(explainFailure("[openai] HTTP 429: rate")?.reason).toMatch(/limite/);
    expect(explainFailure("[ollama] injoignable (ECONNREFUSED)")?.hint).toMatch(/tunnel/);
    expect(explainFailure("[ollama] injoignable (ETIMEDOUT)")?.hint).toMatch(/tunnel/);
    expect(explainFailure("[gemini] réponse tronquée (limite de jetons atteinte)")?.reason).toMatch(/coupée/);
    expect(explainFailure("The operation was aborted due to timeout")?.hint).toMatch(/REVIEW_TIMEOUT_MS/);
    // Un 504 du fournisseur n'est pas le délai global de la revue.
    expect(explainFailure("[openai] HTTP 504: upstream request timed out")?.reason).toMatch(/indisponible/);
    expect(explainFailure("[fallback] tous les fournisseurs ont échoué : This operation was aborted")?.hint).toMatch(/REVIEW_TIMEOUT_MS/);
    expect(explainFailure("réponse de l'agent non conforme, repli sur le mode simple : x")?.hint).toMatch(/revue suivante/);
    expect(explainFailure("interrompue (redémarrage du serveur)")?.hint).toBe("Relancez la revue.");
    expect(explainFailure("Aucun fournisseur d'IA configuré")?.hint).toMatch(/Ajoutez/);
    expect(explainFailure("quelque chose d'inattendu")).toBeUndefined();
  });
});

describe("diffFromFiles", () => {
  it("reconstruit un diff que parseDiff lit comme celui de GitHub", () => {
    const text = diffFromFiles([
      { filename: "src/a.ts", status: "modified", patch: "@@ -1,2 +1,2 @@\n ctx\n-old\n+new" },
      { filename: "new file.ts", status: "added", patch: "@@ -0,0 +1 @@\n+x" },
      { filename: "gone.ts", status: "removed", patch: "@@ -1 +0,0 @@\n-y" },
      { filename: "b.ts", previous_filename: "a-old.ts", status: "renamed" },
      { filename: "img.png", status: "modified" },
    ]);
    const files = parseDiff(text);
    expect(files.map((f) => [f.path, f.status])).toEqual([
      ["src/a.ts", "modified"],
      ["new file.ts", "added"],
      ["gone.ts", "deleted"],
      ["b.ts", "renamed"],
      ["img.png", "modified"],
    ]);
    expect(files[0]!.lines).toEqual([
      { kind: "ctx", newLine: 1, text: "ctx" },
      { kind: "del", text: "old" },
      { kind: "add", newLine: 2, text: "new" },
    ]);
    expect(files[1]!.lines).toEqual([{ kind: "add", newLine: 1, text: "x" }]);
    expect(files[4]!.lines).toEqual([]);
    expect(files[4]!.binary).toBe(false); // sans `changes` connu : pas déclaré binaire
    expect(diffFromFiles([])).toBe("");
  });

  it("marque les binaires et garde lisibles les gros fichiers texte sans extrait", () => {
    const files = parseDiff(
      diffFromFiles([
        { filename: "model.bin", status: "modified", changes: 0 },
        { filename: "huge.sql", status: "modified", changes: 50_000 },
      ]),
    );
    expect(files.map((f) => [f.path, f.binary])).toEqual([
      ["model.bin", true],
      ["huge.sql", false],
    ]);
  });

  it("écrit les chemins atypiques comme Git, sans fausses lignes", () => {
    const names = ["dir/a b.ts", 'q"uote.ts', "é/ü.md", "a\nb.ts", "back\\slash.ts"];
    const files = parseDiff(diffFromFiles(names.map((n) => ({ filename: n, status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" }))));
    expect(files.map((f) => f.path)).toEqual(names);
    const renamed = parseDiff(diffFromFiles([{ filename: "new name.ts", previous_filename: "old\nname.ts", status: "renamed", patch: "@@ -1 +1 @@\n-a\n+b" }]));
    expect(renamed[0]).toMatchObject({ path: "new name.ts", status: "renamed" });
    expect(renamed[0]!.lines).toHaveLength(2);
  });
});
