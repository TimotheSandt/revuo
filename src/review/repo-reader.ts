import { Worker } from "node:worker_threads";
import type { InstallationApi } from "../github/app.js";

export const READER_LIMITS = {
  listMax: 500,
  readMaxLines: 800,
  readMaxChars: 60_000,
  searchMaxFiles: 120,
  searchMaxHits: 60,
  totalReadChars: 600_000,
  /** Temps total accordé aux expressions régulières d'une recherche (motif à retours arrière exponentiels). */
  searchTimeoutMs: 2_000,
};

/**
 * Le motif vient du modèle : il est appliqué dans un worker qu'on peut arrêter,
 * pour qu'un motif à retours arrière exponentiels ne bloque pas le serveur.
 */
const SEARCH_WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const re = new RegExp(workerData.pattern, "i");
parentPort.on("message", ({ file, text, max }) => {
  const hits = [];
  const lines = text.split("\\n");
  for (let i = 0; i < lines.length && hits.length < max; i++) {
    if (re.test(lines[i])) hits.push(file + ":" + (i + 1) + ": " + lines[i].slice(0, 200));
  }
  parentPort.postMessage(hits);
});
`;

/** Lecture refusée faute de budget : rendue au modèle comme un message, pas comme une panne. */
class ReadBudgetError extends Error {}

class SearchTimeout extends Error {}

function nextMessage<T>(w: Worker, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      w.off("message", onMessage);
      w.off("error", onError);
    };
    const onMessage = (m: T) => (done(), resolve(m));
    const onError = (e: Error) => (done(), reject(e));
    const timer = setTimeout(() => (done(), reject(new SearchTimeout())), Math.max(0, ms));
    w.on("message", onMessage);
    w.on("error", onError);
  });
}

/**
 * Lecture du dépôt à un commit donné, pour le mode agent.
 * Seuls les fichiers de l'arbre du commit sont accessibles, via l'API GitHub :
 * aucun accès au système de fichiers du serveur.
 */
export class RepoReader {
  private tree?: Set<string>;
  private readonly cache = new Map<string, string | undefined>();
  private readChars = 0;

  constructor(
    private readonly api: Pick<InstallationApi, "listTree" | "getFile">,
    readonly repo: string,
    readonly sha: string,
    private readonly searchTimeoutMs = READER_LIMITS.searchTimeoutMs,
  ) {}

  private async files(): Promise<Set<string>> {
    this.tree ??= new Set(await this.api.listTree(this.repo, this.sha));
    return this.tree;
  }

  /** Normalise un chemin relatif ; undefined s'il sort du dépôt. */
  static normalize(p: string): string | undefined {
    const parts: string[] = [];
    for (const seg of p.replace(/\\/g, "/").split("/")) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") return undefined;
      parts.push(seg);
    }
    return parts.length ? parts.join("/") : undefined;
  }

  private async content(path: string): Promise<string | undefined> {
    if (this.cache.has(path)) return this.cache.get(path);
    if (this.readChars >= READER_LIMITS.totalReadChars) throw new ReadBudgetError("budget de lecture épuisé pour cette revue");
    const text = await this.api.getFile(this.repo, path, this.sha);
    const ok = text !== undefined && !text.includes("\u0000") ? text : undefined;
    // Un contenu qui dépasse le budget restant n'est ni gardé ni compté : les fichiers déjà lus restent accessibles.
    if (ok && this.readChars + ok.length > READER_LIMITS.totalReadChars) {
      throw new ReadBudgetError(`budget de lecture insuffisant pour ${path} (${ok.length} caractères, reste ${READER_LIMITS.totalReadChars - this.readChars})`);
    }
    this.readChars += ok?.length ?? 0;
    this.cache.set(path, ok);
    return ok;
  }

  async listFiles(prefix = ""): Promise<string> {
    const norm = prefix ? RepoReader.normalize(prefix) : "";
    if (norm === undefined) return "Chemin invalide.";
    const all = [...(await this.files())].filter((f) => !norm || f === norm || f.startsWith(`${norm}/`)).sort();
    const shown = all.slice(0, READER_LIMITS.listMax);
    return all.length === 0
      ? "Aucun fichier."
      : shown.join("\n") + (all.length > shown.length ? `\n… ${all.length - shown.length} autres fichiers (précisez un préfixe)` : "");
  }

  async readFile(path: string, startLine = 1, endLine?: number): Promise<string> {
    const norm = RepoReader.normalize(path);
    if (!norm || !(await this.files()).has(norm)) return `Fichier introuvable dans le dépôt : ${path}`;
    let text: string | undefined;
    try {
      text = await this.content(norm);
    } catch (e) {
      if (e instanceof ReadBudgetError) return `Lecture refusée : ${e.message}.`;
      throw e;
    }
    if (text === undefined) return `Fichier binaire ou illisible : ${norm}`;
    const lines = text.split("\n");
    const start = Math.max(1, Math.floor(startLine));
    const end = Math.min(lines.length, Math.floor(endLine ?? start + READER_LIMITS.readMaxLines - 1), start + READER_LIMITS.readMaxLines - 1);
    let out = "";
    for (let i = start; i <= end; i++) {
      let l = `${String(i).padStart(5)}  ${lines[i - 1]}\n`;
      if (!out && l.length > READER_LIMITS.readMaxChars) {
        // Une ligne seule trop longue : on en montre le début, la reprise passe à la ligne suivante.
        l = `${l.slice(0, READER_LIMITS.readMaxChars - 80)}… (ligne ${i} tronquée : ${lines[i - 1]!.length} caractères)\n`;
      }
      if (out.length + l.length > READER_LIMITS.readMaxChars) {
        out += `… (tronqué, reprenez à la ligne ${i})\n`;
        return out;
      }
      out += l;
    }
    if (end < lines.length) out += `… (${lines.length} lignes au total, reprenez à la ligne ${end + 1})\n`;
    return out || "Fichier vide.";
  }

  /** Recherche d'une expression régulière dans les fichiers sous `prefix` (nombre de fichiers borné). */
  async search(pattern: string, prefix = ""): Promise<string> {
    try {
      if (pattern.length > 200) throw new Error();
      new RegExp(pattern, "i"); // validation seulement : le motif s'exécute dans le worker
    } catch {
      return "Expression régulière invalide.";
    }
    const norm = prefix ? RepoReader.normalize(prefix) : "";
    if (norm === undefined) return "Chemin invalide.";
    const candidates = [...(await this.files())].filter((f) => !norm || f === norm || f.startsWith(`${norm}/`)).sort();
    const scanned = candidates.slice(0, READER_LIMITS.searchMaxFiles);
    const hits: string[] = [];
    const skipped: string[] = [];
    const worker = new Worker(SEARCH_WORKER, { eval: true, workerData: { pattern } });
    // Seul le temps passé dans le worker compte : les téléchargements GitHub ne consomment pas ce budget.
    let left = this.searchTimeoutMs;
    try {
      for (const f of scanned) {
        let text: string | undefined;
        try {
          text = await this.content(f);
        } catch (e) {
          // Un fichier hors budget est sauté : la recherche continue sur les autres.
          if (!(e instanceof ReadBudgetError)) throw e;
          // Pas d'arrêt : les fichiers déjà en cache restent lisibles, les autres sont refusés sans téléchargement.
          skipped.push(f);
          continue;
        }
        if (!text) continue;
        worker.postMessage({ file: f, text, max: READER_LIMITS.searchMaxHits - hits.length });
        const t0 = Date.now();
        hits.push(...(await nextMessage<string[]>(worker, left)));
        left -= Date.now() - t0;
        if (hits.length >= READER_LIMITS.searchMaxHits) break;
      }
    } catch (e) {
      if (!(e instanceof SearchTimeout)) throw e;
      return "Recherche interrompue : motif trop coûteux, simplifiez l'expression." + (hits.length ? `\n${hits.join("\n")}` : "");
    } finally {
      await worker.terminate();
    }
    let note = candidates.length > scanned.length ? `\n(${candidates.length - scanned.length} fichiers non parcourus : précisez un préfixe)` : "";
    if (skipped.length) note += `\n(non lus, budget de lecture insuffisant : ${skipped.slice(0, 10).join(", ")}${skipped.length > 10 ? "…" : ""})`;
    return (hits.length ? hits.join("\n") : "Aucun résultat.") + note;
  }
}
