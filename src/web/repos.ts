import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { PROVIDER_IDS } from "../providers/index.js";
import { AuthorStore } from "../accounts/authors.js";
import { globalSettings, REST_OF_DEFAULT, RepoSettingsStore, type PublishMode, type RepoOverrides, type ReviewStrategy } from "../review/settings.js";
import { badge, csrfField, esc, toggleForm } from "./html.js";
import type { AuthedRequest, WebContext } from "./index.js";
import { applyOrderOp, isOrderOp, opText, orderEditor, type OrderOp } from "./order-editor.js";
import { knownProviderIds, providerName } from "./providers.js";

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

/** Éléments affichés au plus dans l'éditeur d'ordre d'un dépôt. */
const MAX_ORDER = 50;
const list = (s: string) => s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
/** Branches : séparées par des espaces seulement (Git autorise la virgule dans un nom de branche). */
const spaced = (s: string) => s.split(/\s+/).filter(Boolean);

/** Valide le formulaire ; retourne les surcharges ou la liste des erreurs. Champ vide = valeur globale. */
export function parseRepoForm(body: Record<string, unknown>, known: readonly string[] = PROVIDER_IDS): { overrides?: RepoOverrides; errors: string[] } {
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
  // Ordre saisi (avancé), sinon fournisseur choisi dans la liste, suivi de l'ordre du compte (`*`) si le repli est coché.
  const main = str("provider_main").toLowerCase();
  let order = list(str("provider_order").toLowerCase());
  if (!order.length && main) order = body.provider_fallback === "on" ? [main, REST_OF_DEFAULT] : [main];
  if (order.some((id) => id !== REST_OF_DEFAULT && !known.includes(id))) errors.push(`Fournisseurs : identifiants possibles ${known.join(", ")} (et * pour la suite de l'ordre du compte).`);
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
  const authors = new AuthorStore(deps.db, deps.env);
  /** Valeurs par défaut d'un compte (null = instance) : celles de l'environnement, auteurs du compte (USR-05). */
  const defaultsFor = (ownerId: number | null) => ({
    ...globalSettings(deps.env),
    allowedAuthors: authors.defaultFor(ownerId),
    providerOrder: ctx.orders.defaultFor(ownerId),
  });
  const ownerOf = (repo: string) => ctx.ownership.ownerOfRepo(repo) ?? null;

  /** Auteurs par défaut d'un compte sans liste enregistrée. */
  const defaultsForEmpty = (userId: number) => authors.fallbackFor(userId);

  app.post("/app/repos/authors", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const r = req as AuthedRequest;
    const raw = String((req.body as { allowed_authors?: unknown }).allowed_authors ?? "").toLowerCase();
    const list = raw.split(/[\s,]+/).filter(Boolean);
    if (list.length > 100 || list.some((a) => !LOGIN.test(a))) return listPage(req, reply, `<p class="error">Auteurs : logins GitHub invalides.</p>`, 400);
    authors.save(r.user.id, list.length ? [...new Set(list)] : null);
    req.log.info({ login: r.user.login }, "auteurs autorisés par défaut enregistrés");
    return listPage(req, reply, `<p class="ok">Auteurs autorisés enregistrés.</p>`);
  });

  app.post("/app/repos/instance-authors", { preHandler: ctx.requireAdmin }, async (req, reply) => {
    const raw = String((req.body as { allowed_authors?: unknown }).allowed_authors ?? "").toLowerCase();
    const list = raw.split(/[\s,]+/).filter(Boolean);
    if (list.length > 100 || list.some((a) => !LOGIN.test(a))) return listPage(req, reply, `<p class="error">Auteurs : logins GitHub invalides.</p>`, 400);
    authors.saveInstance(list.length ? [...new Set(list)] : null);
    req.log.info({ login: (req as AuthedRequest).user.login }, "auteurs autorisés de l'instance enregistrés");
    return listPage(req, reply, `<p class="ok">Auteurs de l'instance enregistrés.</p>`);
  });

  app.get("/app/repos", { preHandler: ctx.requireAuth }, async (req, reply) => listPage(req, reply));

  /** « Tous les dépôts » du compte connecté (de l'instance pour un administrateur). */
  const scopeOfUser = (req: FastifyRequest) => {
    const u = (req as AuthedRequest).user;
    return u.role === "admin" ? null : u.id;
  };
  /** Un dépôt sans réglage propre est-il relu ? Selon « Tous les dépôts » de son compte (REP-01). */
  const allFor = (repo: string) => ctx.repoModes.allRepos(ownerOf(repo));
  const BLANK: RepoOverrides = {
    enabled: true,
    allowedAuthors: null,
    targetBranches: null,
    language: null,
    instructions: null,
    publishMode: null,
    reviewStrategy: null,
    providerOrder: null,
  };
  const hasCustom = (o: RepoOverrides) => Object.entries(o).some(([k, v]) => k !== "enabled" && v !== null);

  app.post("/app/repos/mode", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const on = (req.body as { all?: unknown }).all === "on";
    ctx.repoModes.setAllRepos(scopeOfUser(req), on);
    req.log.info({ login: (req as AuthedRequest).user.login, all: on }, "« Tous les dépôts » modifié");
    return reply.redirect("/app/repos");
  });

  app.post("/app/repos/add", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const full = String((req.body as { repo?: unknown }).repo ?? "");
    const [owner = "", name = "", ...rest] = full.split("/");
    if (rest.length || !OWNER.test(owner) || !NAME.test(name) || !ctx.canSeeRepo(req, full)) {
      return listPage(req, reply, `<p class="error">Dépôt inconnu.</p>`, 400);
    }
    store.save(full, { ...(store.get(full) ?? BLANK), enabled: true });
    req.log.info({ repo: full, login: (req as AuthedRequest).user.login }, "dépôt ajouté");
    return reply.redirect("/app/repos");
  });

  async function listPage(req: FastifyRequest, reply: FastifyReply, notice = "", status = 200) {
    let installed: { fullName: string; private: boolean; installationId?: number }[] = [];
    let warning = "";
    if (deps.listRepos) {
      try {
        installed = await deps.listRepos();
      } catch (e) {
        req.log.warn({ err: e instanceof Error ? e.message : e }, "liste des dépôts indisponible");
        warning = `<p class="error">Impossible de lister les dépôts de l'app GitHub (app non créée ou GitHub injoignable).</p>`;
      }
    }
    // Installations vues ici sans webhook (app installée avant les comptes) : rattachées par le nom du compte.
    // Installation inconnue, ou compte GitHub renommé depuis : enregistrée sous son nom actuel (propriétaire conservé).
    for (const r of installed) {
      const account = r.fullName.split("/")[0]!;
      if (r.installationId !== undefined && ctx.ownership.get(r.installationId)?.accountLogin !== account.toLowerCase()) ctx.ownership.record(r.installationId, account);
    }
    installed = installed.filter((r) => ctx.canSeeRepo(req, r.fullName));
    const saved = new Map([...store.all()].filter(([k]) => ctx.canSeeRepo(req, k)));
    const names = new Map<string, { fullName: string; installed: boolean; private: boolean }>();
    for (const r of installed) names.set(r.fullName.toLowerCase(), { fullName: r.fullName, installed: true, private: r.private });
    for (const k of saved.keys()) if (!names.has(k)) names.set(k, { fullName: k, installed: false, private: false });
    const me = (req as AuthedRequest).user;
    const csrf = (req as AuthedRequest).session.csrf;
    const myAll = ctx.repoModes.allRepos(scopeOfUser(req));
    const sorted = [...names.entries()].sort(([a], [b]) => a.localeCompare(b));
    // Mode manuel : seuls les dépôts ajoutés (ligne de réglages) sont listés ; les autres se choisissent dans « Ajouter ».
    const listed = sorted.filter(([key, r]) => allFor(r.fullName) || saved.has(key));
    const addable = sorted.filter(([key, r]) => !allFor(r.fullName) && !saved.has(key) && r.installed);
    const rows = listed
      .map(([key, r]) => {
        const o = saved.get(key);
        const active = o ? o.enabled : allFor(r.fullName);
        const manual = !allFor(r.fullName);
        return (
          `<tr><td><a class="repo-name" href="/app/repos/${esc(r.fullName)}">${esc(r.fullName)}</a> ` +
          (r.private ? badge("privé") : "") +
          (r.installed ? "" : ` ${badge("app non installée", "warn")}`) +
          `</td><td>${o && hasCustom(o) ? badge("Réglages propres", "ok") : '<span class="muted">Valeurs globales</span>'}</td>` +
          `<td>${toggleForm(`/app/repos/${r.fullName}/toggle`, csrf, active, active ? `Désactiver ${r.fullName}` : `Activer ${r.fullName}`)} ` +
          `<span class="${active ? "ok" : "muted"}">${active ? "Actif" : "Désactivé"}</span></td>` +
          `<td class="num"><a class="button secondary small" href="/app/repos/${esc(r.fullName)}">Réglages</a>` +
          (manual
            ? ` <form method="post" action="/app/repos/${esc(r.fullName)}/reset" class="inline">${csrfField(csrf)}<button type="submit" class="danger small" title="Retirer de la liste (ses réglages sont effacés)">Retirer</button></form>`
            : "") +
          `</td></tr>`
        );
      })
      .join("");
    const gs = defaultsFor(me.id);
    const mine = authors.saved(me.id);
    const modeCard =
      `<div class="card${myAll ? " banner" : ""}"><div class="switch-row"><div><h2>Tous les dépôts</h2>` +
      `<p class="hint">${
        myAll
          ? "Activé : chaque dépôt où l'app GitHub est installée est relu, y compris les nouveaux. Désactivez un dépôt avec son interrupteur."
          : "Désactivé : seuls les dépôts ajoutés ci-dessous sont relus. Un nouveau dépôt n'est relu qu'une fois ajouté."
      }${me.role === "admin" ? " Réglage de l'instance (vos dépôts et ceux rattachés à aucun compte)." : ""}</p></div>` +
      toggleForm("/app/repos/mode", csrf, myAll, myAll ? "Désactiver « Tous les dépôts »" : "Activer « Tous les dépôts »", "all") +
      `</div></div>`;
    const addCard = addable.length
      ? `<form method="post" action="/app/repos/add" class="card">${csrfField(csrf)}<h2>Ajouter un dépôt</h2>` +
        `<label for="add-repo">Dépôt où l'app est installée</label><select id="add-repo" name="repo">` +
        addable.map(([, r]) => `<option value="${esc(r.fullName)}">${esc(r.fullName)}</option>`).join("") +
        `</select><div class="actions"><button type="submit">Ajouter</button></div></form>`
      : "";
    const body =
      notice +
      warning +
      modeCard +
      addCard +
      (rows
        ? `<div class="card table-card"><table><thead><tr><th>Dépôt</th><th>Réglages</th><th>Revue</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
        : `<div class="card"><p class="muted">${
            names.size ? "Aucun dépôt ajouté : choisissez-en un ci-dessus, ou activez « Tous les dépôts »." : "Aucun dépôt : installez l'app GitHub sur vos dépôts."
          }</p></div>`) +
      `<div class="card"><h2>Auteurs autorisés de vos dépôts</h2>` +
      `<p>Seules les PR (et les mentions) de ces comptes GitHub sont relues, sauf réglage propre à un dépôt. ` +
      `Actuellement : <strong>${esc(gs.allowedAuthors.join(", ")) || "aucun"}</strong>${mine ? "" : ' <span class="muted">(valeur par défaut)</span>'}.</p>` +
      `<form method="post" action="/app/repos/authors">${csrfField(csrf)}<label for="default_authors">Logins GitHub, séparés par des virgules ou des espaces (vide = valeur par défaut)</label>` +
      `<input id="default_authors" name="allowed_authors" size="60" value="${esc(mine?.join(", ") ?? "")}" placeholder="${esc(defaultsForEmpty(me.id).join(", "))}">` +
      `<div class="actions"><button type="submit">Enregistrer</button></div></form></div>` +
      (me.role === "admin"
        ? `<div class="card"><h2>Auteurs autorisés de l'instance</h2>` +
          `<p>Pour les dépôts rattachés à aucun compte, et valeur par défaut des administrateurs sans liste propre. ` +
          `Actuellement : <strong>${esc(authors.instanceList().join(", ")) || "aucun"}</strong>.</p>` +
          `<form method="post" action="/app/repos/instance-authors">${csrfField(csrf)}<label for="instance_authors">Logins GitHub, séparés par des virgules ou des espaces (vide = aucun)</label>` +
          `<input id="instance_authors" name="allowed_authors" size="60" value="${esc(authors.instanceList().join(", "))}">` +
          `<div class="actions"><button type="submit">Enregistrer</button></div></form></div>`
        : "") +
      `<details class="card"><summary>Valeurs globales</summary><p class="hint">Utilisées quand un dépôt n'a pas de réglage propre : <code>.env</code>, sauf l'ordre des fournisseurs (page Fournisseurs).</p><table>` +
      `<tr><th>Branches cibles</th><td>${esc(gs.targetBranches.join(", "))}</td></tr>` +
      `<tr><th>Langue</th><td>${esc(gs.language)}</td></tr>` +
      `<tr><th>Consignes</th><td>${gs.instructions ? `<pre>${esc(gs.instructions)}</pre>` : '<span class="muted">aucune</span>'}</td></tr>` +
      `<tr><th>Publication</th><td>${esc(PUBLISH_LABELS[gs.publishMode])}</td></tr>` +
      `<tr><th>Mode de revue</th><td>${esc(STRATEGY_LABELS[gs.reviewStrategy])}</td></tr>` +
      `<tr><th>Ordre des fournisseurs</th><td>${esc(gs.providerOrder.map((id) => providerName(ctx, me.id, id)).join(" → ")) || '<span class="muted">aucun</span>'}</td></tr></table></details>`;
    return render(reply, "Dépôts", body, req, { status });
  }

  const repoOf = (req: FastifyRequest) => {
    const { owner, name } = req.params as { owner: string; name: string };
    return OWNER.test(owner) && NAME.test(name) ? `${owner}/${name}` : undefined;
  };

  /** Nom affiché d'un élément d'ordre de dépôt : `*` est la suite de l'ordre du compte. */
  const orderItemName = (owner: number | null, id: string) => (id === REST_OF_DEFAULT ? "Suite de l'ordre du compte" : providerName(ctx, owner, id));

  /**
   * PRV-10 : fournisseur du dépôt. Liste des fournisseurs configurés du compte propriétaire ; le choix d'un fournisseur
   * s'enregistre `[id, "*"]` (repli sur l'ordre du compte) ou `[id]`. WEB-13 : un autre ordre se compose dans « Ordre
   * personnalisé » avec le même éditeur que l'ordre de repli du compte (puces à ajouter, monter, descendre, retirer) ;
   * ses boutons envoient le formulaire du dépôt (`order_op`), dont le champ « Saisie manuelle » porte l'ordre courant.
   */
  const providerFields = (repo: string, o: RepoOverrides | undefined, form?: Record<string, unknown>) => {
    const owner = ownerOf(repo);
    const known = knownProviderIds(ctx, owner);
    // Identifiants du compte (ses fournisseurs, et les types servis par un partage reçu) qui donnent un fournisseur utilisable.
    const configured = new Set(known.filter((id) => ctx.credentials.providers(owner, [id]).length > 0));
    const accountOrder = ctx.orders.defaultFor(owner).filter((id) => configured.has(id));
    const saved = o?.providerOrder ?? null;
    const simple = saved && (saved.length === 1 || (saved.length === 2 && saved[1] === REST_OF_DEFAULT)) && saved[0] !== REST_OF_DEFAULT;
    const str = (k: string) => (form && typeof form[k] === "string" ? (form[k] as string) : undefined);
    const custom = form ? (str("provider_order") ?? "") : saved && !simple ? saved.join(" ") : "";
    // Liste de l'éditeur sans doublon et bornée : un formulaire refusé peut renvoyer une liste arbitrairement longue.
    const customList = [...new Set(list(custom.toLowerCase()))].slice(0, MAX_ORDER);
    const main = form ? (str("provider_main") ?? "") : simple ? saved[0]! : "";
    const fallback = form ? form.provider_fallback === "on" : simple ? saved.length === 2 : true;
    const named = new Map<string, string>();
    const name = (id: string) => named.get(id) ?? named.set(id, orderItemName(owner, id)).get(id)!;
    // Choix enregistré devenu indisponible (clé retirée, limite atteinte) : gardé dans la liste pour ne pas être perdu à l'enregistrement.
    const choices = main && !configured.has(main) ? [main, ...configured] : [...configured];
    const options = choices
      .map((id) => `<option value="${esc(id)}"${id === main ? " selected" : ""}>${esc(name(id))}${configured.has(id) ? "" : " (indisponible)"}</option>`)
      .join("");
    const outside = [...configured, REST_OF_DEFAULT].filter((id) => !customList.includes(id));
    const button = (id: string, op: OrderOp, label: string, disabled: boolean, cls: string) =>
      `<button type="submit" name="order_op" value="${op}:${esc(id)}" class="${cls}"${disabled ? " disabled" : ""} title="${esc(label)}" aria-label="${esc(label)}">${opText(op, label)}</button>`;
    const active = customList.length > 0;
    return (
      `<label for="provider_main">Fournisseur d'IA</label><select id="provider_main" name="provider_main"${active ? " disabled" : ""}>` +
      `<option value="">Par défaut du compte${accountOrder[0] ? ` : ${esc(name(accountOrder[0]))}` : " (aucun configuré)"}</option>${options}</select>` +
      `<label class="check"><input type="checkbox" name="provider_fallback"${fallback ? " checked" : ""}${active ? " disabled" : ""}> En cas d'échec, essayer ensuite les autres fournisseurs du compte (ordre de repli)</label>` +
      (active ? `<p class="hint">L'ordre personnalisé ci-dessous s'applique ; retirez-en tous les fournisseurs pour revenir à ce choix.</p>` : "") +
      `<details${active || form?.order_op !== undefined ? " open" : ""}><summary>Ordre personnalisé</summary>` +
      `<p class="hint">Fournisseurs essayés dans cet ordre pour ce dépôt. « Suite de l'ordre du compte » ajoute, à sa place, les autres fournisseurs de l'ordre de repli. ` +
      `Un fournisseur non configuré est sauté. Chaque changement est enregistré avec le reste du formulaire.</p>` +
      orderEditor({
        inOrder: customList,
        outside,
        name,
        unusable: (id) => id !== REST_OF_DEFAULT && !configured.has(id),
        button,
        empty: "Aucun ordre personnalisé : le choix ci-dessus s'applique.",
        outsideHint: "Disponibles : cliquez pour ajouter en fin d'ordre.",
      }) +
      `<details><summary>Saisie manuelle</summary>` +
      `<label for="provider_order">Identifiants séparés par des espaces ou des virgules ; <code>*</code> = la suite de l'ordre du compte. Prime sur la liste ci-dessus.</label>` +
      `<input id="provider_order" name="provider_order" size="60" value="${esc(custom)}" placeholder="${esc(accountOrder.join(" "))}">` +
      `<p class="hint">${known.map((id) => `${esc(name(id))} : <code>${esc(id)}</code>${configured.has(id) ? "" : " (non configuré)"}`).join(", ")}.</p></details></details>`
    );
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
    const gs = defaultsFor(ownerOf(repo));
    const raw = (k: string) => (form && typeof form[k] === "string" ? (form[k] as string) : undefined);
    const v = (x: string | null | undefined, k?: string) => esc((k && form ? raw(k) : x) ?? "");
    const opt = (val: string, label: string, cur: string) => `<option value="${val}"${val === cur ? " selected" : ""}>${esc(label)}</option>`;
    const body =
      notice +
      `<p><a href="/app/repos">← Dépôts</a> · <a href="https://github.com/${esc(repo)}">Voir sur GitHub</a></p>` +
      `<p class="lead">Champ vide = valeur globale (indiquée en gris).</p>` +
      `<form method="post" action="/app/repos/${esc(repo)}" class="card">${csrfField(csrf)}` +
      // Bouton par défaut (touche Entrée) : « Enregistrer », pas un bouton de l'ordre personnalisé placé avant lui.
      `<button type="submit" class="sr" tabindex="-1" aria-hidden="true">Enregistrer</button>` +
      `<label class="check"><input type="checkbox" name="enabled"${(form ? form.enabled === "on" : o ? o.enabled : allFor(repo)) ? " checked" : ""}> Relire les PR de ce dépôt</label>` +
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
      providerFields(repo, o, form) +
      `<div class="actions"><button type="submit">Enregistrer</button></div></form>` +
      (o
        ? `<form method="post" action="/app/repos/${esc(repo)}/reset" class="actions">${csrfField(csrf)}<button type="submit" class="secondary">Revenir aux valeurs globales</button>` +
          (allFor(repo) ? "" : `<span class="hint">« Tous les dépôts » est désactivé : ce dépôt sera aussi retiré de la liste.</span>`) +
          `</form>`
        : "");
    return render(reply, repo, body, req, { status });
  };

  app.get("/app/repos/:owner/:name", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const repo = repoOf(req);
    if (!repo || !ctx.canSeeRepo(req, repo)) return reply.code(404).send();
    return editPage(req, reply, repo, store.get(repo));
  });

  app.post("/app/repos/:owner/:name", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const repo = repoOf(req);
    if (!repo || !ctx.canSeeRepo(req, repo)) return reply.code(404).send();
    const body = { ...(req.body as Record<string, unknown>) };
    // WEB-13 : bouton de l'ordre personnalisé (`<op>:<id>`), appliqué à l'ordre saisi avant validation et enregistrement.
    const opRaw = typeof body.order_op === "string" ? body.order_op : undefined;
    if (opRaw !== undefined) {
      const sep = opRaw.indexOf(":");
      const op = opRaw.slice(0, sep);
      const id = opRaw.slice(sep + 1).toLowerCase();
      // Ordre courant : celui saisi, sinon le choix simple affiché (fournisseur, puis la suite de l'ordre du compte si le repli
      // est coché), pour qu'une première puce s'ajoute à ce choix au lieu de le remplacer.
      const typed = list(String(body.provider_order ?? "").toLowerCase());
      const main = typeof body.provider_main === "string" ? body.provider_main.trim().toLowerCase() : "";
      const current = typed.length ? typed : main ? (body.provider_fallback === "on" ? [main, REST_OF_DEFAULT] : [main]) : [];
      const owner = ownerOf(repo);
      const outside = [...knownProviderIds(ctx, owner), REST_OF_DEFAULT].filter((x) => !current.includes(x));
      const next = sep > 0 && isOrderOp(op) ? applyOrderOp(current, outside, id, op) : { error: "Opération inconnue." };
      if (!Array.isArray(next)) return editPage(req, reply, repo, store.get(repo), `<p class="error">${esc(next.error)}</p>`, 400, body);
      body.provider_order = next.join(" ");
    }
    const { overrides, errors } = parseRepoForm(body, knownProviderIds(ctx, ownerOf(repo)));
    if (!overrides) return editPage(req, reply, repo, store.get(repo), `<p class="error">${errors.map(esc).join("<br>")}</p>`, 400, body);
    store.save(repo, overrides);
    req.log.info({ repo, login: (req as AuthedRequest).session.login }, "réglages du dépôt enregistrés");
    const usable = ctx.credentials.providers(ownerOf(repo), store.effective(repo, defaultsFor(ownerOf(repo))).providerOrder);
    const warn = usable.length
      ? ""
      : `<p class="error">Aucun fournisseur de cet ordre n'est configuré : les revues de ce dépôt échoueront.</p>`;
    // Après un bouton de l'ordre, réaffichage du formulaire soumis : l'ordre reste dans l'éditeur, même réduit à un fournisseur.
    // Ordre vidé : réaffichage des réglages enregistrés (le choix simple, désactivé jusque-là, n'a pas été soumis).
    const keep = opRaw !== undefined && overrides.providerOrder !== null && list(String(body.provider_order ?? "")).length > 0;
    return editPage(req, reply, repo, store.get(repo), `<p class="ok">Réglages enregistrés.</p>${warn}`, 200, keep ? body : undefined);
  });

  app.post("/app/repos/:owner/:name/toggle", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const repo = repoOf(req);
    if (!repo || !ctx.canSeeRepo(req, repo)) return reply.code(404).send();
    const on = (req.body as { enabled?: unknown }).enabled === "on";
    store.save(repo, { ...(store.get(repo) ?? BLANK), enabled: on });
    req.log.info({ repo, login: (req as AuthedRequest).session.login, enabled: on }, "dépôt activé ou désactivé");
    return reply.redirect("/app/repos");
  });

  app.post("/app/repos/:owner/:name/reset", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const repo = repoOf(req);
    if (!repo || !ctx.canSeeRepo(req, repo)) return reply.code(404).send();
    store.reset(repo);
    // Mode manuel : sans réglage, le dépôt n'est plus dans la liste ; retour à la liste.
    return reply.redirect(allFor(repo) ? `/app/repos/${repo}` : "/app/repos");
  });

  return store;
}
