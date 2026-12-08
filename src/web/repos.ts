import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { buildProviders, isProviderId, PROVIDER_IDS } from "../providers/index.js";
import { globalSettings, RepoSettingsStore, type PublishMode, type RepoOverrides, type ReviewStrategy } from "../review/settings.js";
import { csrfField, esc } from "./html.js";
import type { AuthedRequest, WebContext } from "./index.js";
import { providerKeysFrom } from "./providers.js";

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const LOGIN = /^[a-z0-9](?:[a-z0-9-]{0,38})$/;
const BRANCH = /^(\*|[^\s~^:?*[\\]{1,200})$/;
const PUBLISH_LABELS: Record<PublishMode, string> = {
  comment: "Commentaires seulement (ne bloque jamais la fusion)",
  "request-changes": "Peut demander des changements",
};

const STRATEGY_LABELS: Record<ReviewStrategy, string> = {
  simple: "Simple : diff et fichiers liés, un seul appel",
  agent: "Agent : explore le dépôt en lecture seule (Claude, plus long et plus coûteux)",
};

const list = (s: string) => s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
/** Branches : séparées par des espaces seulement (Git autorise la virgule dans un nom de branche). */
const spaced = (s: string) => s.split(/\s+/).filter(Boolean);

/** Valide le formulaire ; retourne les surcharges ou la liste des erreurs. Champ vide = valeur globale. */
export function parseRepoForm(body: Record<string, unknown>): { overrides?: RepoOverrides; errors: string[] } {
  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : "").trim();
  const errors: string[] = [];
  const authors = list(str("allowed_authors").toLowerCase());
  if (authors.length > 100 || authors.some((a) => !LOGIN.test(a))) errors.push("Auteurs : logins GitHub invalides.");
  const branches = spaced(str("target_branches"));
  if (branches.length > 50 || branches.some((b) => !BRANCH.test(b))) errors.push("Branches : noms invalides.");
  const language = str("language");
  if (language.length > 40) errors.push("Langue : 40 caractères au plus.");
  const instructions = str("instructions").replace(/\r\n/g, "\n");
  if (instructions.length > 4000) errors.push("Consignes : 4000 caractères au plus.");
  const pm = str("publish_mode");
  if (pm !== "" && pm !== "comment" && pm !== "request-changes") errors.push("Mode de publication invalide.");
  const rs = str("review_strategy");
  if (rs !== "" && rs !== "simple" && rs !== "agent") errors.push("Mode de revue invalide.");
  const order = list(str("provider_order").toLowerCase());
  if (order.some((id) => !isProviderId(id))) errors.push(`Fournisseurs : identifiants possibles ${PROVIDER_IDS.join(", ")}.`);
  else if (new Set(order).size !== order.length) errors.push("Fournisseurs : chaque identifiant une seule fois.");
  if (errors.length) return { errors };
  return {
    errors,
    overrides: {
      enabled: body.enabled === "on",
      // Liste sans login (champ vide ou « , ») : héritage de la valeur globale, jamais une liste vide qui bloquerait tout.
      allowedAuthors: authors.length ? authors : null,
      targetBranches: branches.length ? branches : null,
      language: language || null,
      instructions: instructions || null,
      publishMode: (pm || null) as PublishMode | null,
      reviewStrategy: (rs || null) as ReviewStrategy | null,
      providerOrder: order.length ? order : null,
    },
  };
}

/** WEB-05 / WEB-06 : dépôts, auteurs autorisés, branches, langue, consignes, mode de publication. */
export function registerRepoPages(app: FastifyInstance, ctx: WebContext): RepoSettingsStore {
  const { deps, render } = ctx;
  const store = new RepoSettingsStore(deps.db, deps.env);
  const g = () => globalSettings(deps.env);

  app.get("/app/repos", { preHandler: ctx.requireAuth }, async (req, reply) => {
    let installed: { fullName: string; private: boolean }[] = [];
    let warning = "";
    if (deps.listRepos) {
      try {
        installed = await deps.listRepos();
      } catch (e) {
        req.log.warn({ err: e instanceof Error ? e.message : e }, "liste des dépôts indisponible");
        warning = `<p class="error">Impossible de lister les dépôts de l'app GitHub (app non créée ou GitHub injoignable).</p>`;
      }
    }
    const saved = store.all();
    const names = new Map<string, { fullName: string; installed: boolean; private: boolean }>();
    for (const r of installed) names.set(r.fullName.toLowerCase(), { fullName: r.fullName, installed: true, private: r.private });
    for (const k of saved.keys()) if (!names.has(k)) names.set(k, { fullName: k, installed: false, private: false });
    const rows = [...names.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, r]) => {
        const o = saved.get(key);
        const state = o && !o.enabled ? '<span class="muted">Désactivé</span>' : '<span class="ok">Actif</span>';
        const custom = o ? "Réglages propres" : '<span class="muted">Valeurs globales</span>';
        return (
          `<tr><td><a href="/app/repos/${esc(r.fullName)}">${esc(r.fullName)}</a>${r.private ? ' <span class="muted">(privé)</span>' : ""}` +
          `${r.installed ? "" : ' <span class="muted">(app non installée)</span>'}</td><td>${state}</td><td>${custom}</td></tr>`
        );
      })
      .join("");
    const gs = g();
    const body =
      warning +
      (rows
        ? `<table><thead><tr><th>Dépôt</th><th>État</th><th>Réglages</th></tr></thead><tbody>${rows}</tbody></table>`
        : `<p class="muted">Aucun dépôt : installez l'app GitHub sur vos dépôts.</p>`) +
      `<div class="card"><h2>Valeurs globales</h2><p class="muted">Définies dans <code>.env</code>, utilisées quand un dépôt n'a pas de réglage propre.</p><table>` +
      `<tr><th>Auteurs autorisés</th><td>${esc(gs.allowedAuthors.join(", ")) || '<span class="error">aucun</span>'}</td></tr>` +
      `<tr><th>Branches cibles</th><td>${esc(gs.targetBranches.join(", "))}</td></tr>` +
      `<tr><th>Langue</th><td>${esc(gs.language)}</td></tr>` +
      `<tr><th>Consignes</th><td>${gs.instructions ? `<pre>${esc(gs.instructions)}</pre>` : '<span class="muted">aucune</span>'}</td></tr>` +
      `<tr><th>Publication</th><td>${esc(PUBLISH_LABELS[gs.publishMode])}</td></tr>` +
      `<tr><th>Mode de revue</th><td>${esc(STRATEGY_LABELS[gs.reviewStrategy])}</td></tr>` +
      `<tr><th>Ordre des fournisseurs</th><td>${esc(gs.providerOrder.join(" → "))}</td></tr></table></div>`;
    return render(reply, "Dépôts", body, req);
  });

  const repoOf = (req: FastifyRequest) => {
    const { owner, name } = req.params as { owner: string; name: string };
    return OWNER.test(owner) && NAME.test(name) ? `${owner}/${name}` : undefined;
  };

  /** `form` : valeurs soumises, réaffichées telles quelles après une erreur de validation. */
  const editPage = (
    req: FastifyRequest,
    reply: FastifyReply,
    repo: string,
    o: RepoOverrides | undefined,
    notice = "",
    status = 200,
    form?: Record<string, unknown>,
  ) => {
    const csrf = (req as AuthedRequest).session.csrf;
    const gs = g();
    const raw = (k: string) => (form && typeof form[k] === "string" ? (form[k] as string) : undefined);
    const v = (x: string | null | undefined, k?: string) => esc((k && form ? raw(k) : x) ?? "");
    // Fournisseurs utilisables maintenant (clé, modèle et URL présents), quel que soit l'ordre.
    const configured = buildProviders(deps.env, providerKeysFrom(deps.secrets), PROVIDER_IDS).map((p) => p.id);
    const opt = (val: string, label: string, cur: string) => `<option value="${val}"${val === cur ? " selected" : ""}>${esc(label)}</option>`;
    const body =
      notice +
      `<p><a href="/app/repos">← Dépôts</a> · <a href="https://github.com/${esc(repo)}">Voir sur GitHub</a></p>` +
      `<p class="muted">Champ vide = valeur globale (indiquée en gris).</p>` +
      `<form method="post" action="/app/repos/${esc(repo)}">${csrfField(csrf)}` +
      `<label><input type="checkbox" name="enabled"${(form ? form.enabled === "on" : o?.enabled !== false) ? " checked" : ""}> Relire les PR de ce dépôt</label>` +
      `<label for="allowed_authors">Auteurs autorisés (logins GitHub, séparés par des virgules ou des espaces)</label>` +
      `<input id="allowed_authors" name="allowed_authors" size="60" value="${v(o?.allowedAuthors?.join(", "), "allowed_authors")}" placeholder="${esc(gs.allowedAuthors.join(", "))}">` +
      `<label for="target_branches">Branches cibles relues, séparées par des espaces (<code>*</code> = toutes)</label>` +
      `<input id="target_branches" name="target_branches" size="60" value="${v(o?.targetBranches?.join(" "), "target_branches")}" placeholder="${esc(gs.targetBranches.join(" "))}">` +
      `<label for="language">Langue des revues</label>` +
      `<input id="language" name="language" maxlength="40" value="${v(o?.language, "language")}" placeholder="${esc(gs.language)}">` +
      `<label for="instructions">Consignes de revue pour ce dépôt</label>` +
      `<textarea id="instructions" name="instructions" maxlength="4000" placeholder="${esc(gs.instructions ?? "")}">${v(o?.instructions, "instructions")}</textarea>` +
      `<label for="publish_mode">Publication</label><select id="publish_mode" name="publish_mode">` +
      opt("", `Valeur globale (${PUBLISH_LABELS[gs.publishMode]})`, (form ? raw("publish_mode") : o?.publishMode) ?? "") +
      opt("comment", PUBLISH_LABELS.comment, (form ? raw("publish_mode") : o?.publishMode) ?? "") +
      opt("request-changes", PUBLISH_LABELS["request-changes"], (form ? raw("publish_mode") : o?.publishMode) ?? "") +
      `</select>` +
      `<label for="review_strategy">Mode de revue</label><select id="review_strategy" name="review_strategy">` +
      opt("", `Valeur globale (${STRATEGY_LABELS[gs.reviewStrategy]})`, (form ? raw("review_strategy") : o?.reviewStrategy) ?? "") +
      opt("simple", STRATEGY_LABELS.simple, (form ? raw("review_strategy") : o?.reviewStrategy) ?? "") +
      opt("agent", STRATEGY_LABELS.agent, (form ? raw("review_strategy") : o?.reviewStrategy) ?? "") +
      `</select><p class="muted">Le mode agent exige un identifiant Claude (abonnement ou clé API) ; sinon, ou en cas d'échec, la revue repasse en mode simple.</p>` +
      `<label for="provider_order">Ordre des fournisseurs (repli sur le suivant en cas d'échec), séparés par des espaces ou des virgules</label>` +
      `<input id="provider_order" name="provider_order" size="60" value="${v(o?.providerOrder?.join(" "), "provider_order")}" placeholder="${esc(gs.providerOrder.join(" "))}">` +
      `<p class="muted">Identifiants : ${PROVIDER_IDS.map((id) => `<code>${id}</code>${configured.includes(id) ? "" : " (non configuré)"}`).join(", ")}. ` +
      `Un fournisseur non configuré est sauté.</p>` +
      `<p><button type="submit">Enregistrer</button></p></form>` +
      (o
        ? `<form method="post" action="/app/repos/${esc(repo)}/reset">${csrfField(csrf)}<button type="submit" class="secondary">Revenir aux valeurs globales</button></form>`
        : "");
    return render(reply, repo, body, req, { status });
  };

  app.get("/app/repos/:owner/:name", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const repo = repoOf(req);
    if (!repo) return reply.code(404).send();
    return editPage(req, reply, repo, store.get(repo));
  });

  app.post("/app/repos/:owner/:name", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const repo = repoOf(req);
    if (!repo) return reply.code(404).send();
    const body = req.body as Record<string, unknown>;
    const { overrides, errors } = parseRepoForm(body);
    if (!overrides) return editPage(req, reply, repo, store.get(repo), `<p class="error">${errors.map(esc).join("<br>")}</p>`, 400, body);
    store.save(repo, overrides);
    req.log.info({ repo, login: (req as AuthedRequest).session.login }, "réglages du dépôt enregistrés");
    const usable = buildProviders(deps.env, providerKeysFrom(deps.secrets), store.effective(repo).providerOrder);
    const warn = usable.length
      ? ""
      : `<p class="error">Aucun fournisseur de cet ordre n'est configuré : les revues de ce dépôt échoueront.</p>`;
    return editPage(req, reply, repo, store.get(repo), `<p class="ok">Réglages enregistrés.</p>${warn}`);
  });

  app.post("/app/repos/:owner/:name/reset", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const repo = repoOf(req);
    if (!repo) return reply.code(404).send();
    store.reset(repo);
    return reply.redirect(`/app/repos/${repo}`);
  });

  return store;
}
