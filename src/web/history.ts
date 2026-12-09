import type { FastifyInstance } from "fastify";
import { ReviewStore, type ReviewRow, type UsageRow } from "../review/store.js";
import { csrfField, esc } from "./html.js";
import type { AuthedRequest, WebContext } from "./index.js";

const PAGE = 50;
const STATUS_LABEL: Record<string, string> = { done: '<span class="ok">publiée</span>', failed: '<span class="error">échec</span>', running: '<span class="muted">en cours</span>' };
const n = (x: number | null | undefined) => (x ?? 0).toLocaleString("fr-FR");
const usd = (x: number | null | undefined) => (x === null || x === undefined ? "—" : `${x.toFixed(x < 1 ? 4 : 2)} $`);
/** Abonnement Claude : pas de facturation à l'usage, le coût enregistré est l'équivalent API calculé par le SDK. */
// Fournisseurs supplémentaires du même type compris (`claude-subscription-2`…).
const isSubscription = (provider: string | null | undefined) => /^claude-(agent-)?subscription(-\d+)?$/.test(provider ?? "");
const cost = (r: { provider: string | null; costUsd: number | null }) =>
  isSubscription(r.provider) && r.costUsd !== null
    ? `<span title="Abonnement : non facturé à l'usage. Coût équivalent si l'appel avait été payé avec une clé API.">≈ ${usd(r.costUsd)} (équiv. API)</span>`
    : usd(r.costUsd);
const sqlDate = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

function reviewTable(rows: ReviewRow[]): string {
  if (!rows.length) return `<p class="muted">Aucune revue pour l'instant.</p>`;
  return (
    `<div class="card table-card"><table><thead><tr><th>Date (UTC)</th><th>Dépôt</th><th>PR</th><th>Type</th><th>Statut</th><th>Fournisseur</th><th class="num">Coût</th></tr></thead><tbody>` +
    rows
      .map(
        (r) =>
          `<tr><td><a href="/app/reviews/${r.id}">${esc(r.startedAt.slice(0, 16))}</a></td><td>${esc(r.repo)}</td>` +
          `<td><a href="https://github.com/${esc(r.repo)}/pull/${r.prNumber}">#${r.prNumber}</a></td>` +
          `<td>${r.kind === "question" ? "question" : "revue"}</td><td>${STATUS_LABEL[r.status] ?? esc(r.status)}</td>` +
          `<td>${esc(r.provider ?? "")}</td><td class="num">${cost(r)}</td></tr>`,
      )
      .join("") +
    `</tbody></table></div>`
  );
}

/** Liste compacte des revues (tableau de bord). */
function reviewList(rows: ReviewRow[]): string {
  if (!rows.length) return `<p class="muted">Aucune revue pour l'instant.</p>`;
  const st: Record<string, string> = { done: '<span class="badge ok">Publiée</span>', failed: '<span class="badge bad">Échec</span>', running: '<span class="badge warn">En cours</span>' };
  return (
    `<ul class="reviews">` +
    rows
      .map(
        (r) =>
          `<li><div class="what"><a href="/app/reviews/${r.id}">${esc(r.repo)} #${r.prNumber}</a>` +
          `<div class="meta">${r.kind === "question" ? "réponse à une mention" : "revue"}${r.provider ? ` · ${esc(r.provider)}` : ""} · ${cost(r)}</div></div>` +
          `${st[r.status] ?? `<span class="badge">${esc(r.status)}</span>`}<span class="meta">${esc(r.startedAt.slice(0, 16))} UTC</span></li>`,
      )
      .join("") +
    `</ul>`
  );
}

function usageTable(title: string, rows: UsageRow[]): string {
  if (!rows.length) return `<section class="card"><h2 class="cap">${esc(title)}</h2><p class="muted">Aucune donnée sur la période.</p></section>`;
  const tot = rows.reduce(
    (a, r) => ({ calls: a.calls + r.calls, failed: a.failed + r.failed, inp: a.inp + r.inputTokens, out: a.out + r.outputTokens, cost: a.cost + r.cost, unk: a.unk + r.unknownCost }),
    { calls: 0, failed: 0, inp: 0, out: 0, cost: 0, unk: 0 },
  );
  const line = (k: string, r: { calls: number; failed: number; inp: number; out: number; cost: number; unk: number }, strong = false) => {
    const td = (s: string, num = false) => `<td${num ? ' class="num"' : ""}>${strong ? `<strong>${s}</strong>` : s}</td>`;
    return `<tr>${td(k)}${td(n(r.calls), true)}${td(n(r.failed), true)}${td(n(r.inp), true)}${td(n(r.out), true)}${td(usd(r.cost), true)}${td(r.unk ? n(r.unk) : "", true)}</tr>`;
  };
  return (
    `<section class="card table-card"><h2 class="cap">${esc(title)}</h2><table><thead><tr><th></th><th class="num" title="Revues et réponses lancées, y compris celles qui ont échoué avant l'appel au modèle">Tentatives</th><th class="num">Échecs</th><th class="num">Jetons entrée</th>` +
    `<th class="num">Jetons sortie</th><th class="num">Coût connu</th><th class="num">Sans coût</th></tr></thead><tbody>` +
    rows.map((r) => line(esc(r.key), { calls: r.calls, failed: r.failed, inp: r.inputTokens, out: r.outputTokens, cost: r.cost, unk: r.unknownCost })).join("") +
    (rows.length > 1 ? line("Total", tot, true) : "") +
    `</tbody></table></section>`
  );
}

/** WEB-07 historique des revues, WEB-08 coûts et usage, tableau de bord. */
export function registerHistoryPages(app: FastifyInstance, ctx: WebContext): void {
  const { deps, render } = ctx;
  const store = new ReviewStore(deps.db);
  const now = deps.now ?? Date.now;

  app.get("/app", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const s = (req as AuthedRequest).session;
    const week = store.usage("provider", sqlDate(now() - 7 * 86_400_000), ctx.scopeOf(req));
    const month = store.usage("provider", sqlDate(now() - 30 * 86_400_000), ctx.scopeOf(req));
    const sum = (rows: UsageRow[], k: "calls" | "failed" | "cost") => rows.reduce((a, r) => a + r[k], 0);
    const recent = store.list({ limit: 10, offset: 0, scope: ctx.scopeOf(req) }).rows;
    const calls = sum(week, "calls");
    const failed = sum(week, "failed");
    const byProvider = week.length
      ? `<ul class="reviews">${week
          .map(
            (r) =>
              `<li><span class="what">${esc(r.key)}</span><span class="meta">${n(r.calls)} tentative(s)</span>` +
              (r.failed ? `<span class="badge bad">${n(r.failed)} échec(s)</span>` : `<span class="badge ok">sans échec</span>`) +
              `</li>`,
          )
          .join("")}</ul>`
      : `<p class="muted">Aucun appel cette semaine.</p>`;
    const body =
      `<div class="card"><p class="summary">Ces 7 derniers jours : <strong>${n(calls)}</strong> tentative(s) de revue ou de réponse, ` +
      `<span class="hl${failed ? " bad" : ""}">${n(failed)} échec(s)</span>. Sur 30 jours, le coût connu est de <span class="hl info">${usd(sum(month, "cost"))}</span>.</p>` +
      `<p class="hint">Connecté en tant que <strong>${esc(s.login)}</strong> · <a href="/app/usage">détail des coûts</a></p></div>` +
      `<div class="cols"><section class="card wide"><div class="card-head"><h2 class="cap">Dernières revues</h2><a href="/app/reviews">Tout l'historique</a></div>${reviewList(recent)}</section>` +
      `<div class="narrow"><section class="card"><h2 class="cap">Par fournisseur, 7 jours</h2>${byProvider}</section></div></div>`;
    return render(reply, "Tableau de bord", body, req);
  });

  app.get("/app/reviews", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const q = req.query as { repo?: string; status?: string; page?: string };
    const repo = typeof q.repo === "string" && q.repo.length <= 140 ? q.repo : "";
    const status = q.status === "done" || q.status === "failed" || q.status === "running" ? q.status : "";
    const page = Math.max(1, Math.min(10_000, Number.parseInt(q.page ?? "1", 10) || 1));
    const { rows, total } = store.list({ repo: repo || undefined, status: status || undefined, limit: PAGE, offset: (page - 1) * PAGE, scope: ctx.scopeOf(req) });
    const opt = (v: string, label: string, cur: string) => `<option value="${esc(v)}"${v === cur ? " selected" : ""}>${esc(label)}</option>`;
    const qs = (p: number) => `?${new URLSearchParams({ ...(repo ? { repo } : {}), ...(status ? { status } : {}), page: String(p) })}`;
    const pages = Math.max(1, Math.ceil(total / PAGE));
    const body =
      `<form method="get" action="/app/reviews"><label for="repo">Dépôt</label><select id="repo" name="repo">${opt("", "Tous", repo)}` +
      store.repos(ctx.scopeOf(req)).map((r) => opt(r, r, repo)).join("") +
      `</select> <label for="status">Statut</label><select id="status" name="status">${opt("", "Tous", status)}${opt("done", "Publiée", status)}${opt("failed", "Échec", status)}${opt("running", "En cours", status)}</select> ` +
      `<button type="submit" class="secondary">Filtrer</button></form>` +
      `<p class="muted">${n(total)} résultat(s), page ${page} / ${pages}</p>` +
      reviewTable(rows) +
      `<p>${page > 1 ? `<a href="/app/reviews${qs(page - 1)}">← Plus récentes</a> ` : ""}${page < pages ? `<a href="/app/reviews${qs(page + 1)}">Plus anciennes →</a>` : ""}</p>`;
    return render(reply, "Historique des revues", body, req);
  });

  app.get("/app/reviews/:id", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const r = Number.isSafeInteger(id) && id > 0 ? store.get(id, ctx.scopeOf(req)) : undefined;
    if (!r) return render(reply, "Revue introuvable", `<p><a href="/app/reviews">← Historique</a></p>`, req, { status: 404 });
    const sev: Record<string, number> = { critical: 0, major: 1, minor: 2, nit: 3 };
    const findings = [...r.findings].sort((a, b) => (sev[a.severity] ?? 9) - (sev[b.severity] ?? 9));
    const slug = deps.secrets.get("github_app_slug");
    const rerun =
      deps.rerunReview && ctx.canSeeRepo(req, r.repo)
        ? `<form method="post" action="/app/reviews/${r.id}/rerun" class="inline">${csrfField((req as AuthedRequest).session.csrf)}` +
          `<button type="submit"${r.status === "failed" ? "" : ' class="secondary"'} title="Revue de l'état actuel de la PR, même si ce commit a déjà été relu">Relancer la revue</button></form>`
        : "";
    const body =
      `<p><a href="/app/reviews">← Historique</a> · <a href="https://github.com/${esc(r.repo)}/pull/${r.prNumber}">${esc(r.repo)} #${r.prNumber} sur GitHub</a></p>` +
      (rerun ? `<p>${rerun}${slug ? ` <span class="hint">ou, sur GitHub, commentez <code>@${esc(slug)} review</code> dans la PR</span>` : ""}</p>` : "") +
      `<div class="card table-card"><table><tr><th>Type</th><td>${r.kind === "question" ? "réponse à une mention" : "revue"} (${esc(r.trigger)})</td></tr>` +
      `<tr><th>Statut</th><td>${STATUS_LABEL[r.status] ?? esc(r.status)}</td></tr>` +
      `<tr><th>Commit</th><td><code>${esc(r.headSha.slice(0, 12))}</code></td></tr>` +
      `<tr><th>Début / fin (UTC)</th><td>${esc(r.startedAt)} / ${esc(r.finishedAt ?? "—")}</td></tr>` +
      `<tr><th>Fournisseur</th><td>${esc(r.provider ?? "—")} · ${esc(r.model ?? "")}</td></tr>` +
      `<tr><th>Jetons</th><td>${n(r.inputTokens)} en entrée, ${n(r.outputTokens)} en sortie</td></tr>` +
      `<tr><th>Coût</th><td>${cost(r)}</td></tr></table></div>` +
      (r.error ? `<h2>Erreur</h2><pre class="error">${esc(r.error)}</pre>` : "") +
      (r.summary ? `<h2>Résumé</h2><pre>${esc(r.summary)}</pre>` : "") +
      (findings.length
        ? `<h2>Remarques (${findings.length})</h2><div class="card table-card"><table><thead><tr><th>Gravité</th><th>Emplacement</th><th>Titre</th><th>Placée</th></tr></thead><tbody>` +
          findings
            .map((f) => `<tr><td>${esc(f.severity)}</td><td><code>${esc(f.path)}:${f.line}</code></td><td>${esc(f.title)}</td><td>${f.placed ? "sur la ligne" : "dans le résumé"}</td></tr>`)
            .join("") +
          `</tbody></table></div>`
        : "");
    return render(reply, `Revue #${r.id}`, body, req);
  });

  app.post("/app/reviews/:id/rerun", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const r = Number.isSafeInteger(id) && id > 0 ? store.get(id, ctx.scopeOf(req)) : undefined;
    if (!r || !deps.rerunReview || !ctx.canSeeRepo(req, r.repo)) {
      return render(reply, "Revue introuvable", `<p><a href="/app/reviews">← Historique</a></p>`, req, { status: 404 });
    }
    const outcome = deps.rerunReview(r.repo, r.prNumber, (req as AuthedRequest).session.login);
    const back = `<p><a href="/app/reviews?${new URLSearchParams({ repo: r.repo })}">← Revues de ${esc(r.repo)}</a> · <a href="https://github.com/${esc(r.repo)}/pull/${r.prNumber}">PR #${r.prNumber} sur GitHub</a></p>`;
    if (outcome === "queued") {
      return render(reply, "Revue relancée", `<p class="ok">La demande de revue de ${esc(r.repo)} #${r.prNumber} est en file. Sa publication sur GitHub dépend de la réussite de la revue ; en cas d'échec, le détail est dans l'historique ou dans les journaux du serveur.</p>${back}`, req);
    }
    const why = outcome === "disabled" ? "la revue est désactivée pour ce dépôt (page Dépôts)" : "l'app GitHub n'est plus installée sur ce compte";
    return render(reply, "Revue non relancée", `<p class="error">Impossible de relancer : ${why}.</p>${back}`, req, { status: 409 });
  });

  const PERIODS: Record<string, [string, number | undefined]> = { "7": ["7 jours", 7], "30": ["30 jours", 30], "90": ["90 jours", 90], all: ["Tout", undefined] };

  app.get("/app/usage", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const p = (req.query as { period?: string }).period ?? "30";
    // Propriétés propres seulement : « toString » ou « __proto__ » retombent sur 30 jours.
    const [label, days] = (Object.hasOwn(PERIODS, p) ? PERIODS[p] : undefined) ?? PERIODS["30"]!;
    const since = days === undefined ? undefined : sqlDate(now() - days * 86_400_000);
    const links = Object.entries(PERIODS)
      .map(([k, [l]]) => (l === label ? `<strong>${esc(l)}</strong>` : `<a href="/app/usage?period=${k}">${esc(l)}</a>`))
      .join(" · ");
    const body =
      `<p>Période : ${links}</p>` +
      `<p class="muted">Tentatives : revues et réponses lancées, y compris celles qui ont échoué avant l'appel au modèle. Coût connu : calculé d'après les tarifs renseignés (clé API) ou estimé par le SDK Claude (abonnement, estimation et non facture). « Sans coût » : appels au modèle sans montant connu.</p>` +
      usageTable("Par fournisseur", store.usage("provider", since, ctx.scopeOf(req))) +
      usageTable("Par dépôt", store.usage("repo", since, ctx.scopeOf(req))) +
      usageTable("Par mois", store.usage("month", since, ctx.scopeOf(req)));
    return render(reply, "Coûts et usage", body, req);
  });
}
