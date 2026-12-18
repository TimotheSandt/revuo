import type { FastifyInstance, FastifyRequest } from "fastify";
import { estimateCarbon, formatCo2e, formatWh, GRID_G_PER_KWH, PUE } from "../review/carbon.js";
import { explainFailure } from "../review/failure.js";
import { SEVERITIES } from "../review/schema.js";
import { ReviewStore, type ReviewRow, type FindingRecord, type SeverityCounts, type UsageRow } from "../review/store.js";
import { badge, csrfField, esc } from "./html.js";
import type { AuthedRequest, WebContext } from "./index.js";
import { providerNamer } from "./providers.js";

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
/** Estimation carbone d'un appel (WEB-16) ; « — » sans appel au modèle. Méthode : docs/CARBONE.md. */
const carbon = (r: { model: string | null; inputTokens: number | null; outputTokens: number | null }) => {
  const c = estimateCarbon(r.model, r.inputTokens, r.outputTokens);
  return c ? `<span title="Estimation : ${esc(formatWh(c.energyWh))}, ${esc(c.profile.basis)}">≈ ${esc(formatCo2e(c.co2eG))}</span>` : "—";
};
/** Ligne « Impact carbone » de la page d'une revue : émissions, énergie et hypothèse de taille du modèle. */
const carbonDetail = (r: { model: string | null; inputTokens: number | null; outputTokens: number | null }) => {
  const c = estimateCarbon(r.model, r.inputTokens, r.outputTokens);
  return c
    ? `≈ ${esc(formatCo2e(c.co2eG))} (${esc(formatWh(c.energyWh))}) <span class="hint">estimation, ${esc(c.profile.basis)} · <a href="/app/usage#carbone">méthode</a></span>`
    : "—";
};
/** Gravités du schéma des remarques (`SEVERITIES`), libellé et couleur de pastille. */
const SEVERITY: Record<(typeof SEVERITIES)[number], { label: string; plural: string; kind: "bad" | "warn" | "off" }> = {
  critical: { label: "critique", plural: "critiques", kind: "bad" },
  major: { label: "majeure", plural: "majeures", kind: "warn" },
  minor: { label: "mineure", plural: "mineures", kind: "off" },
  nit: { label: "détail", plural: "détails", kind: "off" },
};
const severityBadge = (s: string) => (Object.hasOwn(SEVERITY, s) ? badge(SEVERITY[s as keyof typeof SEVERITY].label, SEVERITY[s as keyof typeof SEVERITY].kind) : badge(s));

/** Remarques par gravité d'une revue publiée, de la plus grave à la plus légère ; rien pour une revue en cours, en échec ou une question. */
function severitySummary(r: ReviewRow & { counts: SeverityCounts }): string {
  if (r.kind !== "review" || r.status !== "done") return "";
  const parts = SEVERITIES.filter((k) => r.counts[k] > 0).map((k) => {
    const c = r.counts[k];
    const sv = SEVERITY[k];
    return `<span class="badge ${sv.kind} sev-${k}" title="${c} remarque(s) ${sv.label}">${c} ${c > 1 ? sv.plural : sv.label}</span>`;
  });
  return `<span class="sev">${parts.length ? parts.join("") : badge("aucune remarque", "ok")}</span>`;
}

/** Statut d'une revue ; un échec porte sa raison lisible en info-bulle. */
function statusLabel(r: ReviewRow, labels: Record<string, string>): string {
  const label = labels[r.status] ?? esc(r.status);
  if (r.status !== "failed" || !r.error) return label;
  const why = explainFailure(r.error)?.reason ?? r.error.split("\n")[0]!;
  return `<span title="${esc(why)}">${label}</span>`;
}

/** Bloc « Erreur » d'une revue en échec : raison lisible, piste d'action, puis message technique. */
function errorBlock(error: string): string {
  const x = explainFailure(error);
  return (
    `<h2>Erreur</h2>` +
    (x ? `<div class="card"><p class="error"><strong>${esc(x.reason)}</strong></p><p><strong>Que faire :</strong> ${esc(x.hint)}</p></div><h3>Détail technique</h3>` : "") +
    `<pre class="error">${esc(error)}</pre>`
  );
}

/** Adresse du script de mise à jour automatique des listes (WEB-14). */
const LIVE_SCRIPT = "/static/live.js";
/** Intervalle d'interrogation, en secondes : une requête agrégée légère par onglet visible. */
const LIVE_INTERVAL_S = 10;
/**
 * Zone d'une page qui se met à jour seule (WEB-14) : le script compare l'empreinte `data-live-stamp`
 * à celle de /app/reviews/live et, si elle a changé, remplace la zone par celle de la page rechargée en arrière-plan.
 */
const liveZone = (id: string, stamp: string, inner: string, active = true) =>
  active ? `<div id="${id}" data-live data-live-stamp="${esc(stamp)}" data-live-every="${LIVE_INTERVAL_S}">${inner}</div>` : `<div id="${id}">${inner}</div>`;

const sqlDate = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

/** Nom affiché du fournisseur d'une revue (WEB-13), d'après le compte propriétaire du dépôt. */
type RowName = (r: ReviewRow) => string;

function reviewTable(rows: (ReviewRow & { counts: SeverityCounts })[], providerOf: RowName): string {
  if (!rows.length) return `<p class="muted">Aucune revue pour l'instant.</p>`;
  return (
    `<div class="card table-card"><table><thead><tr><th>Date (UTC)</th><th>Dépôt</th><th>PR</th><th>Type</th><th>Statut</th><th>Remarques</th><th>Fournisseur</th><th class="num">Coût</th><th class="num" title="Estimation de l'impact carbone, voir « Coûts et usage »">CO₂e</th></tr></thead><tbody>` +
    rows
      .map(
        (r) =>
          `<tr><td><a href="/app/reviews/${r.id}">${esc(r.startedAt.slice(0, 16))}</a></td><td>${esc(r.repo)}</td>` +
          `<td><a href="https://github.com/${esc(r.repo)}/pull/${r.prNumber}">#${r.prNumber}</a></td>` +
          `<td>${r.kind === "question" ? "question" : "revue"}</td><td>${statusLabel(r, STATUS_LABEL)}</td>` +
          `<td>${severitySummary(r)}</td><td>${esc(providerOf(r))}</td><td class="num">${cost(r)}</td><td class="num">${carbon(r)}</td></tr>`,
      )
      .join("") +
    `</tbody></table></div>`
  );
}

/** Liste compacte des revues (tableau de bord). */
function reviewList(rows: (ReviewRow & { counts: SeverityCounts })[], providerOf: RowName): string {
  if (!rows.length) return `<p class="muted">Aucune revue pour l'instant.</p>`;
  const st: Record<string, string> = { done: '<span class="badge ok">Publiée</span>', failed: '<span class="badge bad">Échec</span>', running: '<span class="badge warn">En cours</span>' };
  return (
    `<ul class="reviews">` +
    rows
      .map(
        (r) =>
          `<li><div class="what"><a href="/app/reviews/${r.id}">${esc(r.repo)} #${r.prNumber}</a>` +
          `<div class="meta">${r.kind === "question" ? "réponse à une mention" : "revue"}${r.provider ? ` · ${esc(providerOf(r))}` : ""} · ${cost(r)}${r.inputTokens || r.outputTokens ? ` · ${carbon(r)}` : ""}</div>${severitySummary(r)}</div>` +
          `${statusLabel(r, { ...st, [r.status]: st[r.status] ?? `<span class="badge">${esc(r.status)}</span>` })}<span class="meta">${esc(r.startedAt.slice(0, 16))} UTC</span></li>`,
      )
      .join("") +
    `</ul>`
  );
}

function usageTable(title: string, rows: UsageRow[], label: (key: string) => string = (k) => k): string {
  if (!rows.length) return `<section class="card"><h2 class="cap">${esc(title)}</h2><p class="muted">Aucune donnée sur la période.</p></section>`;
  const tot = rows.reduce(
    (a, r) => ({ calls: a.calls + r.calls, failed: a.failed + r.failed, inp: a.inp + r.inputTokens, out: a.out + r.outputTokens, cost: a.cost + r.cost, unk: a.unk + r.unknownCost, co2: a.co2 + r.co2eG }),
    { calls: 0, failed: 0, inp: 0, out: 0, cost: 0, unk: 0, co2: 0 },
  );
  const line = (k: string, r: { calls: number; failed: number; inp: number; out: number; cost: number; unk: number; co2: number }, strong = false) => {
    const td = (s: string, num = false) => `<td${num ? ' class="num"' : ""}>${strong ? `<strong>${s}</strong>` : s}</td>`;
    return `<tr>${td(k)}${td(n(r.calls), true)}${td(n(r.failed), true)}${td(n(r.inp), true)}${td(n(r.out), true)}${td(usd(r.cost), true)}${td(r.unk ? n(r.unk) : "", true)}${td(r.inp + r.out ? `≈ ${formatCo2e(r.co2)}` : "—", true)}</tr>`;
  };
  return (
    `<section class="card table-card"><h2 class="cap">${esc(title)}</h2><table><thead><tr><th></th><th class="num" title="Revues et réponses lancées, y compris celles qui ont échoué avant l'appel au modèle">Tentatives</th><th class="num">Échecs</th><th class="num">Jetons entrée</th>` +
    `<th class="num">Jetons sortie</th><th class="num">Coût connu</th><th class="num">Sans coût</th><th class="num" title="Estimation de l'impact carbone des appels au modèle">CO₂e estimé</th></tr></thead><tbody>` +
    rows.map((r) => line(esc(label(r.key)), { calls: r.calls, failed: r.failed, inp: r.inputTokens, out: r.outputTokens, cost: r.cost, unk: r.unknownCost, co2: r.co2eG })).join("") +
    (rows.length > 1 ? line("Total", tot, true) : "") +
    `</tbody></table></section>`
  );
}

/** Une remarque de la page d'une revue : en-tête visible, texte complet et suggestion repliés derrière « Détails » (WEB-12). */
function findingItem(f: FindingRecord): string {
  const details =
    f.body || f.suggestion
      ? (f.body ? `<pre class="finding-body">${esc(f.body)}</pre>` : "") +
        (f.suggestion ? `<p class="cap">Suggestion</p><pre class="finding-suggestion"><code>${esc(f.suggestion)}</code></pre>` : "")
      : `<p class="muted">Détails non conservés : cette revue est antérieure à leur enregistrement. Consultez la PR sur GitHub.</p>`;
  return (
    `<li class="card"><div class="finding-head">${severityBadge(f.severity)}<strong>${esc(f.title)}</strong></div>` +
    `<div class="meta"><code>${esc(f.path)}:${f.line}</code> · ${f.placed ? "sur la ligne" : "dans le résumé"}</div>` +
    `<details><summary>Détails</summary>${details}</details></li>`
  );
}

/** WEB-07 historique des revues, WEB-08 coûts et usage, tableau de bord. */
export function registerHistoryPages(app: FastifyInstance, ctx: WebContext): void {
  const { deps, render } = ctx;
  const store = new ReviewStore(deps.db);
  const now = deps.now ?? Date.now;
  const names = () => providerNamer(ctx);
  /**
   * Fournisseur d'une revue : nom donné par le compte dont les identifiants ont servi (`key_owner_id`, partage compris) ;
   * identifiants de l'instance par un partage : noms de l'instance ; sans provenance (revue ancienne) : propriétaire du dépôt.
   */
  const rowNamer = (): RowName => {
    const name = names();
    const ownerOfKey = (r: ReviewRow) => (r.keyOwnerId !== null ? r.keyOwnerId : r.shareId !== null ? null : (ctx.ownership.ownerOfRepo(r.repo) ?? null));
    return (r) => (r.provider ? name(ownerOfKey(r), r.provider) : "");
  };
  /**
   * Clé « fournisseur » d'un tableau d'usage : nom donné par le compte consulté (l'instance pour un administrateur,
   * dont les totaux regroupent tous les comptes par identifiant).
   */
  const keyNamer = (req: FastifyRequest) => {
    const name = names();
    const owner = ctx.scopeOf(req)?.ownerId ?? null;
    return (k: string) => (k === "(aucun)" ? k : name(owner, k));
  };

  app.get("/app", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const s = (req as AuthedRequest).session;
    const providerOf = rowNamer();
    const providerKey = keyNamer(req);
    const week = store.usage("provider", sqlDate(now() - 7 * 86_400_000), ctx.scopeOf(req));
    const month = store.usage("provider", sqlDate(now() - 30 * 86_400_000), ctx.scopeOf(req));
    const sum = (rows: UsageRow[], k: "calls" | "failed" | "cost" | "co2eG") => rows.reduce((a, r) => a + r[k], 0);
    const recent = store.list({ limit: 10, offset: 0, scope: ctx.scopeOf(req) }).rows;
    const calls = sum(week, "calls");
    const failed = sum(week, "failed");
    const byProvider = week.length
      ? `<ul class="reviews">${week
          .map(
            (r) =>
              `<li><span class="what">${esc(providerKey(r.key))}</span><span class="meta">${n(r.calls)} tentative(s)</span>` +
              (r.failed ? `<span class="badge bad">${n(r.failed)} échec(s)</span>` : `<span class="badge ok">sans échec</span>`) +
              `</li>`,
          )
          .join("")}</ul>`
      : `<p class="muted">Aucun appel cette semaine.</p>`;
    const body = liveZone(
      "live-dashboard",
      store.liveStamp(ctx.scopeOf(req)),
      `<div class="card"><p class="summary">Ces 7 derniers jours : <strong>${n(calls)}</strong> tentative(s) de revue ou de réponse, ` +
      `<span class="hl${failed ? " bad" : ""}">${n(failed)} échec(s)</span>. Sur 30 jours, le coût connu est de <span class="hl info">${usd(sum(month, "cost"))}</span> ` +
      `et l'impact carbone estimé de <span class="hl info">≈ ${formatCo2e(sum(month, "co2eG"))}</span>.</p>` +
      `<p class="hint">Connecté en tant que <strong>${esc(s.login)}</strong> · <a href="/app/usage">détail des coûts</a></p></div>` +
      `<div class="cols"><section class="card wide"><div class="card-head"><h2 class="cap">Dernières revues</h2><a href="/app/reviews">Tout l'historique</a></div>${reviewList(recent, providerOf)}</section>` +
      `<div class="narrow"><section class="card"><h2 class="cap">Par fournisseur, 7 jours</h2>${byProvider}</section></div></div>`,
    );
    return render(reply, "Tableau de bord", body, req, { scripts: [LIVE_SCRIPT] });
  });

  app.get("/app/reviews", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const q = req.query as { repo?: string; status?: string; page?: string };
    const providerOf = rowNamer();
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
      liveZone(
        "live-reviews",
        store.liveStamp(ctx.scopeOf(req)),
        `<p class="muted">${n(total)} résultat(s), page ${page} / ${pages} · <span class="hint">mise à jour automatique</span></p>` +
          reviewTable(rows, providerOf) +
          `<p>${page > 1 ? `<a href="/app/reviews${qs(page - 1)}">← Plus récentes</a> ` : ""}${page < pages ? `<a href="/app/reviews${qs(page + 1)}">Plus anciennes →</a>` : ""}</p>`,
      );
    return render(reply, "Historique des revues", body, req, { scripts: [LIVE_SCRIPT] });
  });

  // Empreinte lue par /static/live.js (WEB-14) ; jamais mise en cache, limitée au périmètre du compte.
  app.get("/app/reviews/live", { preHandler: ctx.requireAuth }, async (req, reply) =>
    reply.header("cache-control", "no-store").send({ stamp: store.liveStamp(ctx.scopeOf(req)) }),
  );

  app.get(LIVE_SCRIPT, async (_req, reply) => reply.type("text/javascript").header("cache-control", "no-cache").send(LIVE_JS));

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
      `<tr><th>Statut</th><td>${statusLabel(r, STATUS_LABEL)}</td></tr>` +
      `<tr><th>Commit</th><td><code>${esc(r.headSha.slice(0, 12))}</code></td></tr>` +
      `<tr><th>Début / fin (UTC)</th><td>${esc(r.startedAt)} / ${esc(r.finishedAt ?? "—")}</td></tr>` +
      `<tr><th>Fournisseur</th><td>${r.provider ? esc(rowNamer()(r)) : "—"} · ${esc(r.model ?? "")}</td></tr>` +
      `<tr><th>Jetons</th><td>${n(r.inputTokens)} en entrée, ${n(r.outputTokens)} en sortie</td></tr>` +
      `<tr><th>Coût</th><td>${cost(r)}</td></tr>` +
      `<tr><th>Impact carbone</th><td>${carbonDetail(r)}</td></tr></table></div>` +
      (r.error ? errorBlock(r.error) : "") +
      (r.summary ? `<h2>Résumé</h2><pre>${esc(r.summary)}</pre>` : "") +
      (findings.length
        ? `<h2>Remarques (${findings.length})</h2><ul class="findings">` +
          findings.map(findingItem).join("") +
          `</ul>`
        : "");
    // Revue en cours : la page se met à jour seule quand elle se termine (WEB-14). La zone est toujours rendue, sans
    // `data-live` une fois la revue terminée : le script la remplace par la version finale, puis s'arrête.
    const running = r.status === "running";
    return render(reply, `Revue #${r.id}`, liveZone("live-review", running ? store.liveStamp(ctx.scopeOf(req)) : "", body, running), req, running ? { scripts: [LIVE_SCRIPT] } : {});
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
      `<p class="muted" id="carbone">CO₂e estimé : ordre de grandeur calculé d'après le modèle et les jetons, pas une mesure (les fournisseurs ne publient ni la taille de leurs modèles ni leur matériel). ` +
      `Énergie d'un GPU H100 selon les paramètres actifs du modèle, plus le serveur et le centre de données (PUE ${String(PUE).replace(".", ",")}), ` +
      `multipliée par l'intensité carbone moyenne de l'électricité mondiale (${GRID_G_PER_KWH} g CO₂e/kWh, Ember 2025). Méthode et sources : docs/CARBONE.md du dépôt.</p>` +
      usageTable("Par fournisseur", store.usage("provider", since, ctx.scopeOf(req)), keyNamer(req)) +
      usageTable("Par dépôt", store.usage("repo", since, ctx.scopeOf(req))) +
      usageTable("Par mois", store.usage("month", since, ctx.scopeOf(req)));
    return render(reply, "Coûts et usage", body, req);
  });
}

/**
 * Mise à jour automatique des listes de revues (WEB-14), sans framework ni script en ligne (CSP `script-src 'self'`).
 * Toutes les `data-live-every` secondes, onglet visible seulement, le script lit l'empreinte de /app/reviews/live.
 * Si elle a changé, il recharge la page courante en arrière-plan (mêmes filtres, même page) et remplace chaque zone
 * `[data-live]` par la nouvelle. Session expirée ou erreur répétée : l'interrogation s'arrête, la page reste utilisable.
 */
const LIVE_JS = `"use strict";
(function () {
  var zones = document.querySelectorAll("[data-live]");
  if (!zones.length || !window.fetch || !window.DOMParser) return;
  var stamp = zones[0].getAttribute("data-live-stamp") || "";
  var every = Math.max(5, Number(zones[0].getAttribute("data-live-every")) || 10) * 1000;
  var busy = false, failures = 0, timer = null;
  function stop() { if (timer) clearInterval(timer); timer = null; }
  function fail() { if (++failures >= 5) stop(); }
  // Session expirée ou accès refusé : on s'arrête. Autre erreur (502 pendant un redémarrage…) : compte comme un échec.
  function bad(r) { if (r.redirected || r.status === 401 || r.status === 403) stop(); else fail(); }
  function refresh(next) {
    return fetch(location.href, { credentials: "same-origin", headers: { accept: "text/html" } }).then(function (r) {
      if (!r.ok || r.redirected) { bad(r); return; }
      return r.text().then(function (html) {
        var doc = new DOMParser().parseFromString(html, "text/html");
        document.querySelectorAll("[data-live]").forEach(function (el) {
          var fresh = el.id && doc.getElementById(el.id);
          if (fresh) el.replaceWith(document.importNode(fresh, true));
        });
        stamp = next;
        failures = 0; // remis à zéro seulement après un rechargement réussi
        // Plus aucune zone à suivre (revue terminée) : inutile de continuer à interroger.
        if (!document.querySelector("[data-live]")) stop();
      });
    });
  }
  function tick() {
    if (busy || document.hidden) return;
    busy = true;
    fetch("/app/reviews/live", { credentials: "same-origin", cache: "no-store", headers: { accept: "application/json" } })
      .then(function (r) {
        if (!r.ok || r.redirected) { bad(r); return; }
        return r.json().then(function (d) {
          if (d && typeof d.stamp === "string" && d.stamp !== stamp) return refresh(d.stamp);
          failures = 0;
        });
      })
      .catch(fail)
      .then(function () { busy = false; });
  }
  timer = setInterval(tick, every);
  document.addEventListener("visibilitychange", function () { if (!document.hidden && timer) tick(); });
})();
`;
