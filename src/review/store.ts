import type { DatabaseSync } from "node:sqlite";
import type { Billing, Usage } from "../providers/types.js";
import { estimateCarbon } from "./carbon.js";

export interface FindingRecord {
  path: string;
  line: number;
  severity: string;
  title: string;
  placed: boolean;
  /** Texte complet de la remarque ; null pour une revue antérieure à WEB-12 (non conservé). */
  body?: string | null;
  /** Correction proposée, s'il y en a une. */
  suggestion?: string | null;
}

/** Plafond d'un texte de remarque conservé en base : un modèle bavard ne fait pas grossir la base sans limite. */
const MAX_FINDING_TEXT = 20_000;
const clip = (s: string | null | undefined) => (s ? s.slice(0, MAX_FINDING_TEXT) : null);

/** Nombre de remarques par gravité (échelle de `SEVERITIES`), pour juger une revue d'un coup d'œil. */
export interface SeverityCounts {
  critical: number;
  major: number;
  minor: number;
  nit: number;
}

/** Restriction aux revues des dépôts d'un compte (USR-02). */
export interface Scope {
  ownerId: number;
}

/** Historique des revues, des constats et des livraisons de webhooks. */
export class ReviewStore {
  constructor(private readonly db: DatabaseSync) {}

  /** true la première fois qu'un identifiant de livraison est vu (GitHub peut rejouer). */
  claimDelivery(id: string): boolean {
    if (!id) return true;
    return Number(this.db.prepare("INSERT OR IGNORE INTO deliveries (id, done) VALUES (?, 0)").run(id).changes) > 0;
  }

  /** Marque une livraison comme traitée jusqu'au bout. */
  completeDelivery(id: string): void {
    if (id) this.db.prepare("UPDATE deliveries SET done=1 WHERE id=?").run(id);
  }

  /** Oublie une livraison dont le traitement a échoué : une redistribution depuis GitHub sera traitée. */
  releaseDelivery(id: string): void {
    if (id) this.db.prepare("DELETE FROM deliveries WHERE id=?").run(id);
  }

  /**
   * Au démarrage : une revue restée « running » a été interrompue (arrêt du processus, la file est en mémoire).
   * Elle passe en échec pour que le commit redevienne relisible, et les livraisons inachevées sont oubliées
   * pour qu'une redistribution depuis GitHub soit traitée. Retourne le nombre de revues concernées.
   */
  failInterrupted(): number {
    this.db.prepare("DELETE FROM deliveries WHERE done=0").run();
    return Number(
      this.db
        .prepare("UPDATE reviews SET status='failed', error='interrompue (redémarrage du serveur)', finished_at=datetime('now') WHERE status='running'")
        .run().changes,
    );
  }

  /** Démarre une revue ; undefined si ce commit est déjà relu ou en cours (sauf `force`). */
  begin(
    repo: string,
    pr: number,
    sha: string,
    trigger: string,
    force: boolean,
    kind: "review" | "question" = "review",
    ownerId: number | null = null,
  ): number | undefined {
    if (!force) {
      const dup = this.db
        .prepare("SELECT id FROM reviews WHERE kind='review' AND repo=? AND pr_number=? AND head_sha=? AND status IN ('running','done')")
        .get(repo, pr, sha);
      if (dup) return undefined;
    }
    const r = this.db
      .prepare("INSERT INTO reviews (repo, pr_number, head_sha, trigger, status, kind, owner_id) VALUES (?,?,?,?, 'running', ?, ?)")
      .run(repo, pr, sha, trigger, kind, ownerId);
    return Number(r.lastInsertRowid);
  }

  /** Enregistre fournisseur, jetons et coût dès la réponse du modèle : une publication GitHub ratée ne les perd pas. */
  recordUsage(id: number, o: { provider: string; model: string; usage: Usage; billing?: Billing }): void {
    this.db
      .prepare("UPDATE reviews SET provider=?, model=?, input_tokens=?, output_tokens=?, cost_usd=?, key_owner_id=?, share_id=? WHERE id=?")
      .run(o.provider, o.model, o.usage.inputTokens, o.usage.outputTokens, o.usage.costUsd, o.billing?.keyOwnerId ?? null, o.billing?.shareId ?? null, id);
  }

  finish(id: number, o: { provider: string; model: string; usage: Usage; summary: string }): void {
    this.db
      .prepare(
        `UPDATE reviews SET status='done', provider=?, model=?, input_tokens=?, output_tokens=?, cost_usd=?, summary=?, finished_at=datetime('now') WHERE id=?`,
      )
      .run(o.provider, o.model, o.usage.inputTokens, o.usage.outputTokens, o.usage.costUsd, o.summary, id);
  }

  fail(id: number, error: string): void {
    this.db.prepare("UPDATE reviews SET status='failed', error=?, finished_at=datetime('now') WHERE id=?").run(error.slice(0, 1000), id);
  }

  /** Dernier commit relu avec succès pour cette PR. */
  lastReviewedSha(repo: string, pr: number): string | undefined {
    const row = this.db
      .prepare("SELECT head_sha FROM reviews WHERE kind='review' AND repo=? AND pr_number=? AND status='done' ORDER BY id DESC LIMIT 1")
      .get(repo, pr) as { head_sha: string } | undefined;
    return row?.head_sha;
  }

  addFindings(reviewId: number, findings: FindingRecord[]): void {
    const st = this.db.prepare("INSERT INTO findings (review_id, path, line, severity, title, placed, body, suggestion) VALUES (?,?,?,?,?,?,?,?)");
    for (const f of findings) st.run(reviewId, f.path, f.line, f.severity, f.title, f.placed ? 1 : 0, clip(f.body), clip(f.suggestion));
  }

  /** Constats déjà signalés sur cette PR (pour éviter les doublons aux revues suivantes). */
  previousFindings(repo: string, pr: number): FindingRecord[] {
    const rows = this.db
      .prepare(
        `SELECT f.path, f.line, f.severity, f.title, f.placed FROM findings f JOIN reviews r ON r.id=f.review_id
         WHERE r.repo=? AND r.pr_number=? AND r.status='done' ORDER BY f.id DESC LIMIT 100`,
      )
      .all(repo, pr) as { path: string; line: number; severity: string; title: string; placed: number }[];
    return rows.map((r) => ({ ...r, placed: r.placed === 1 }));
  }

  // ---------- Lecture pour le site (WEB-07, WEB-08) ----------
  // `scope` (USR-02) : revues des dépôts d'un compte ; undefined = tout (administrateur).

  /** Revues les plus récentes d'abord, filtrables par dépôt et statut. */
  list(f: { repo?: string; status?: string; limit: number; offset: number; scope?: Scope }): { rows: (ReviewRow & { counts: SeverityCounts })[]; total: number } {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (f.scope) {
      where.push("owner_id = ?");
      args.push(f.scope.ownerId);
    }
    if (f.repo) {
      where.push("lower(repo) = ?");
      args.push(f.repo.toLowerCase());
    }
    if (f.status) {
      where.push("status = ?");
      args.push(f.status);
    }
    const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM reviews ${w}`).get(...args) as { n: number }).n);
    const rows = this.db
      .prepare(`SELECT ${REVIEW_COLS}, ${COUNT_COLS} FROM reviews ${w} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...args, f.limit, f.offset) as unknown as (ReviewRow & SeverityCounts)[];
    return {
      rows: rows.map(({ critical, major, minor, nit, ...r }) => ({ ...r, counts: { critical, major, minor, nit } })),
      total,
    };
  }

  get(id: number, scope?: Scope): (ReviewRow & { findings: FindingRecord[] }) | undefined {
    const row = (scope
      ? this.db.prepare(`SELECT ${REVIEW_COLS} FROM reviews WHERE id = ? AND owner_id = ?`).get(id, scope.ownerId)
      : this.db.prepare(`SELECT ${REVIEW_COLS} FROM reviews WHERE id = ?`).get(id)) as ReviewRow | undefined;
    if (!row) return undefined;
    const findings = (this.db
      .prepare("SELECT path, line, severity, title, placed, body, suggestion FROM findings WHERE review_id = ? ORDER BY id")
      .all(id) as { path: string; line: number; severity: string; title: string; placed: number; body: string | null; suggestion: string | null }[]).map((r) => ({
      ...r,
      placed: r.placed === 1,
    }));
    return { ...row, findings };
  }

  /**
   * Empreinte de l'état des revues visibles (WEB-14) : change dès qu'une revue arrive, se termine ou échoue.
   * Lue toutes les quelques secondes par les pages qui se mettent à jour seules : une seule requête agrégée.
   */
  liveStamp(scope?: Scope): string {
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n, coalesce(MAX(id), 0) AS last, coalesce(MAX(finished_at), '') AS fin, coalesce(SUM(status = 'running'), 0) AS running
         FROM reviews${scope ? " WHERE owner_id = ?" : ""}`,
      )
      .get(...(scope ? [scope.ownerId] : [])) as { n: number; last: number; fin: string; running: number };
    return `${r.n}.${r.last}.${r.running}.${r.fin.replace(/\D/g, "")}`;
  }

  repos(scope?: Scope): string[] {
    const rows = scope
      ? this.db.prepare("SELECT DISTINCT repo FROM reviews WHERE owner_id = ? ORDER BY repo").all(scope.ownerId)
      : this.db.prepare("SELECT DISTINCT repo FROM reviews ORDER BY repo").all();
    return (rows as { repo: string }[]).map((r) => r.repo);
  }

  /**
   * Usage agrégé depuis `since` (format SQLite « AAAA-MM-JJ HH:MM:SS », UTC ; undefined = tout).
   * `cost` ne somme que les coûts connus, y compris ceux d'appels dont la publication a échoué ;
   * `unknownCost` compte les appels au fournisseur sans coût (abonnement, tarifs absents).
   */
  usage(by: "provider" | "repo" | "month", since?: string, scope?: Scope): UsageRow[] {
    const key = by === "provider" ? "coalesce(provider, '(aucun)')" : by === "repo" ? "repo" : "substr(started_at, 1, 7)";
    // Groupé aussi par modèle : l'estimation carbone (WEB-16) dépend du modèle, puis les groupes sont fusionnés par clé.
    const parts = this.db
      .prepare(
        `SELECT ${key} AS key, model, COUNT(*) AS calls,
           SUM(status = 'done') AS done, SUM(status = 'failed') AS failed,
           SUM(kind = 'review') AS reviews, SUM(kind = 'question') AS questions,
           coalesce(SUM(input_tokens), 0) AS inputTokens, coalesce(SUM(output_tokens), 0) AS outputTokens,
           coalesce(SUM(cost_usd), 0) AS cost, SUM(provider IS NOT NULL AND cost_usd IS NULL) AS unknownCost
         FROM reviews WHERE started_at >= ?${scope ? " AND owner_id = ?" : ""} GROUP BY key, model`,
      )
      .all(...[since ?? "0000", ...(scope ? [scope.ownerId] : [])]) as unknown as (Omit<UsageRow, "co2eG" | "energyWh"> & { model: string | null })[];
    const byKey = new Map<string, UsageRow>();
    for (const { model, ...p } of parts) {
      const c = estimateCarbon(model, p.inputTokens, p.outputTokens);
      const a = byKey.get(p.key);
      if (!a) {
        byKey.set(p.key, { ...p, calls: Number(p.calls), energyWh: c?.energyWh ?? 0, co2eG: c?.co2eG ?? 0 });
        continue;
      }
      for (const f of ["calls", "done", "failed", "reviews", "questions", "inputTokens", "outputTokens", "cost", "unknownCost"] as const) a[f] += Number(p[f]);
      a.energyWh += c?.energyWh ?? 0;
      a.co2eG += c?.co2eG ?? 0;
    }
    return [...byKey.values()].sort((x, y) => (by === "month" ? (x.key < y.key ? 1 : -1) : y.calls - x.calls || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0)));
  }
}

const REVIEW_COLS =
  "id, repo, pr_number AS prNumber, head_sha AS headSha, trigger, kind, status, provider, model, input_tokens AS inputTokens, output_tokens AS outputTokens, cost_usd AS costUsd, summary, error, started_at AS startedAt, finished_at AS finishedAt, key_owner_id AS keyOwnerId, share_id AS shareId";

/** Remarques par gravité d'une revue (sous-requêtes servies par l'index `idx_findings_review`). */
const COUNT_COLS = (["critical", "major", "minor", "nit"] as const)
  .map((k) => `(SELECT COUNT(*) FROM findings f WHERE f.review_id = reviews.id AND f.severity = '${k}') AS ${k}`)
  .join(", ");

export interface ReviewRow {
  id: number;
  repo: string;
  prNumber: number;
  headSha: string;
  trigger: string;
  kind: "review" | "question";
  status: "running" | "done" | "failed";
  provider: string | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  summary: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  /** Compte dont les identifiants ont servi (null = instance, ou revue antérieure à cette provenance). */
  keyOwnerId: number | null;
  /** Partage utilisé, s'il y en a un. */
  shareId: number | null;
}

export interface UsageRow {
  key: string;
  calls: number;
  done: number;
  failed: number;
  reviews: number;
  questions: number;
  inputTokens: number;
  outputTokens: number;
  cost: number;
  unknownCost: number;
  /** Estimation carbone (WEB-16, src/review/carbon.ts) des appels au modèle : énergie en Wh, émissions en g CO₂e. */
  energyWh: number;
  co2eG: number;
}
