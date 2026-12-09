import type { FastifyInstance } from "fastify";
import { instanceSecretName, PROVIDER_ITEMS, type ProviderItem, userSecretName } from "../accounts/credentials.js";
import { providerType, PROVIDER_TYPES } from "../providers/catalog.js";
import { isProviderId, KNOWN_PROVIDERS, PROVIDER_IDS } from "../providers/index.js";
import { publicUrlProblem } from "../providers/public-fetch.js";
import { badge, csrfField, esc } from "./html.js";
import type { AuthedRequest, WebContext } from "./index.js";
import { fetchModels } from "./models.js";

/**
 * Nom du secret d'un réglage pour le compte connecté : réglages de l'instance pour un administrateur,
 * du compte pour un membre (USR-03).
 */
const secretFor = (req: AuthedRequest, providerId: string, item: ProviderItem = "key") =>
  req.user.role === "admin" ? instanceSecretName(providerId, item) : userSecretName(req.user.id, providerId, item);

/** Nom du secret d'un réglage pour le compte propriétaire d'un dépôt (null = instance). */
export const ownerSecretName = (ctx: WebContext, ownerId: number | null, providerId: string, item: ProviderItem) =>
  ctx.credentials.usesInstance(ownerId) ? instanceSecretName(providerId, item) : userSecretName(ownerId!, providerId, item);

/** Nom affiché d'un fournisseur : le nom libre donné à l'ajout, sinon le nom de son type. */
export function providerName(ctx: WebContext, ownerId: number | null, providerId: string): string {
  return ctx.deps.secrets.get(ownerSecretName(ctx, ownerId, providerId, "name")) ?? providerType(providerId)?.title ?? providerId;
}

/** Nom libre : 1 à 60 caractères imprimables. */
const NAME = /^[^\p{Cc}]{1,60}$/u;

/** Nom de modèle : lettres, chiffres et `._:/@+-` (ex. `mistralai/mistral-large`, `qwen2.5-coder:32b`). */
const MODEL = /^[\w.:/@+-]{1,200}$/;
const FORBIDDEN_HEADERS = new Set(["host", "content-length", "content-type", "transfer-encoding", "connection", "authorization"]);

/** En-têtes saisis en JSON sur une ligne ; retourne l'objet ou un message d'erreur (jamais la valeur, qui peut être un secret). */
export function parseHeaders(raw: string): { headers?: Record<string, string>; error?: string } {
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: 'En-têtes : JSON attendu, ex. {"CF-Access-Client-Id":"…"}.' };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { error: "En-têtes : objet JSON attendu." };
  const entries = Object.entries(parsed);
  if (entries.length > 10) return { error: "En-têtes : 10 au plus." };
  for (const [k, v] of entries) {
    if (!/^[A-Za-z0-9-]{1,100}$/.test(k) || typeof v !== "string" || /[\r\n]/.test(v) || v.length > 2000) {
      return { error: "En-têtes : noms en lettres, chiffres et tirets, valeurs en chaînes d'une ligne." };
    }
    if (FORBIDDEN_HEADERS.has(k.toLowerCase())) return { error: `En-têtes : « ${k} » n'est pas permis (le jeton va dans le champ Clé).` };
  }
  try {
    new Headers(parsed as Record<string, string>);
  } catch {
    return { error: "En-têtes : valeur refusée (caractère de contrôle ou hors Latin-1)." };
  }
  return { headers: parsed as Record<string, string> };
}

/** Ordre saisi : identifiants séparés par des espaces ou des virgules ; vide = ordre implicite. */
export function parseOrder(raw: string): { order?: string[] | null; error?: string } {
  const ids = raw.toLowerCase().split(/[\s,]+/).filter(Boolean);
  if (ids.some((id) => !isProviderId(id))) return { error: `Ordre : identifiants possibles ${PROVIDER_IDS.join(", ")}.` };
  if (new Set(ids).size !== ids.length) return { error: "Ordre : chaque identifiant une seule fois." };
  return { order: ids.length ? ids : null };
}

/** URL affichée sans chemin ni paramètres (ils peuvent porter un jeton). */
const hostOf = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return "?";
  }
};

type Known = (typeof KNOWN_PROVIDERS)[number];
const known = (id: string): Known | undefined => KNOWN_PROVIDERS.find((p) => p.id === id);
/** Clé facultative (serveur sans authentification). */
const keyOptional = (p: Known) => "keyOptional" in p;
const urlVarOf = (p: Known) => ("urlVar" in p ? p.urlVar : undefined);

/**
 * WEB-09 / PRV-09 : fournisseurs du compte (de l'instance pour un administrateur). Un fournisseur est « ajouté » dès qu'il a
 * un nom, une clé, un modèle ou une URL sur le site (ou, pour un administrateur, une URL interne dans `.env`) ; la page
 * « Ajouter un fournisseur » propose les types pas encore ajoutés. Une clé n'est jamais réaffichée.
 */
export function registerProviderPages(app: FastifyInstance, ctx: WebContext): void {
  const { deps, render } = ctx;
  const env = deps.env as unknown as Record<string, string | undefined>;
  /** Modèles renvoyés par un fournisseur (bouton « Récupérer la liste »), gardés 10 minutes par compte et fournisseur. */
  const fetched = new Map<string, { at: number; models: string[] }>();
  const now = deps.now ?? Date.now;

  const scopeKey = (req: AuthedRequest, id: string) => `${req.user.role === "admin" ? "instance" : req.user.id}:${id}`;
  const get = (req: AuthedRequest, id: string, item: ProviderItem) => deps.secrets.get(secretFor(req, id, item));
  const envUrl = (req: AuthedRequest, p: Known) => {
    const v = urlVarOf(p);
    return v && req.user.role === "admin" ? env[v] : undefined;
  };
  const isAdded = (req: AuthedRequest, p: Known) =>
    (["name", "key", "model", "url"] as const).some((item) => get(req, p.id, item) !== undefined) || envUrl(req, p) !== undefined;
  const added = (req: AuthedRequest) => KNOWN_PROVIDERS.filter((p) => isAdded(req, p));
  const nameOf = (req: AuthedRequest, id: string) => get(req, id, "name") ?? providerType(id)?.title ?? id;
  const modelOf = (req: AuthedRequest, p: Known) => get(req, p.id, "model") ?? env[p.modelVar];
  const ownerOf = (req: AuthedRequest) => (req.user.role === "admin" ? null : req.user.id);

  /** Ce qui manque pour que le fournisseur serve ; vide = prêt. */
  const missing = (req: AuthedRequest, p: Known): string[] => {
    const out: string[] = [];
    if (!keyOptional(p) && !get(req, p.id, "key")) out.push("clé");
    if (urlVarOf(p) && !get(req, p.id, "url") && !envUrl(req, p)) out.push("URL");
    if (!modelOf(req, p)) out.push("modèle");
    return out;
  };

  /** Ordre affiché : ordre enregistré (ou implicite) limité aux fournisseurs ajoutés, et ceux qui en sont absents. */
  const orderView = (req: AuthedRequest) => {
    const ids = added(req).map((p) => p.id as string);
    const saved = ctx.orders.saved(ownerOf(req));
    const inOrder = (saved ?? [...PROVIDER_IDS]).filter((id) => ids.includes(id));
    return { saved, inOrder, outside: saved ? ids.filter((id) => !inOrder.includes(id)) : [] };
  };

  const modelField = (req: AuthedRequest, p: Known, value: string, suggestions: string[]) => {
    const def = env[p.modelVar];
    return (
      `<label for="m-${p.id}">Modèle</label>` +
      `<input id="m-${p.id}" name="model" list="models-${p.id}" maxlength="200" value="${esc(value)}" placeholder="${esc(def ?? "ex. " + (suggestions[0] ?? "nom-du-modele"))}" autocomplete="off">` +
      `<datalist id="models-${p.id}">${suggestions.map((m) => `<option value="${esc(m)}"></option>`).join("")}</datalist>` +
      `<p class="hint">Choisissez dans la liste ou saisissez un autre nom.${def ? ` Vide = <code>${esc(def)}</code> (valeur par défaut).` : ""}</p>`
    );
  };

  const suggestionsFor = (req: AuthedRequest, id: string) => {
    const f = fetched.get(scopeKey(req, id));
    if (f && now() - f.at < 10 * 60_000) return { models: f.models, live: true };
    return { models: providerType(id)?.models ?? [], live: false };
  };

  const listPage = (req: AuthedRequest, notice = "") => {
    const csrf = req.session.csrf;
    const admin = req.user.role === "admin";
    const mine = added(req);
    const cards = mine
      .map((p) => {
        const t = providerType(p.id)!;
        const miss = missing(req, p);
        const model = modelOf(req, p);
        const url = get(req, p.id, "url");
        const ev = envUrl(req, p);
        return (
          `<div class="card"><div class="card-head"><div><h2>${esc(nameOf(req, p.id))}</h2><span class="muted">${esc(t.title)}</span></div>` +
          (miss.length ? badge(`Incomplet : ${miss.join(", ")}`, "warn") : badge("Prêt", "ok")) +
          `</div><dl class="kv"><dt>Modèle</dt><dd>${model ? `<code>${esc(model)}</code>` : '<span class="error">aucun : choisissez-en un</span>'}</dd>` +
          `<dt>Clé</dt><dd>${get(req, p.id, "key") ? "Enregistrée" : keyOptional(p) ? '<span class="muted">aucune (facultative)</span>' : '<span class="error">Absente</span>'}</dd>` +
          (urlVarOf(p) ? `<dt>Adresse</dt><dd>${url ? esc(hostOf(url)) : ev ? `<code>${urlVarOf(p)}</code> <span class="muted">(.env)</span>` : '<span class="error">absente</span>'}</dd>` : "") +
          `</dl><div class="actions"><a class="button secondary small" href="/app/providers/${p.id}">Modifier</a>` +
          `<form method="post" action="/app/providers/${p.id}/remove" class="inline">${csrfField(csrf)}<button type="submit" class="danger small">Supprimer</button></form></div></div>`
        );
      })
      .join("");
    const { saved, inOrder, outside } = orderView(req);
    const usable = new Set(ctx.credentials.providers(ownerOf(req), PROVIDER_IDS).map((p) => p.id));
    const move = (id: string, op: string, label: string, disabled = false, cls = "secondary small") =>
      `<form method="post" action="/app/providers/order/move" class="inline">${csrfField(csrf)}<input type="hidden" name="id" value="${id}">` +
      `<input type="hidden" name="op" value="${op}"><button type="submit" class="${cls}"${disabled ? " disabled" : ""} title="${esc(label)}">${op === "up" ? "↑" : op === "down" ? "↓" : esc(label)}</button></form>`;
    const order =
      `<div class="card"><h2>Ordre de repli</h2>` +
      `<p class="hint">Pour ${admin ? "les dépôts de l'instance" : "vos dépôts"}, les fournisseurs sont essayés dans cet ordre ; en cas d'échec, le suivant prend le relais. ` +
      `Un dépôt peut avoir son propre ordre (page Dépôts).</p>` +
      (inOrder.length
        ? `<ol class="order">${inOrder
            .map(
              (id, i) =>
                `<li><span class="grow"><strong>${esc(nameOf(req, id))}</strong> <span class="muted">${esc(id)}</span>${usable.has(id) ? "" : ` ${badge("non configuré", "warn")}`}</span>` +
                move(id, "up", "Monter", i === 0) +
                move(id, "down", "Descendre", i === inOrder.length - 1) +
                move(id, "remove", "Retirer de l'ordre", false, "link") +
                `</li>`,
            )
            .join("")}</ol>`
        : `<p class="muted">Aucun fournisseur dans l'ordre.</p>`) +
      (outside.length
        ? `<p class="hint">Hors de l'ordre (jamais utilisés) : ${outside.map((id) => `${esc(nameOf(req, id))} ${move(id, "add", "Ajouter à l'ordre", false, "secondary small")}`).join(" ")}</p>`
        : "") +
      `<details><summary>Saisie manuelle</summary><form method="post" action="/app/providers/order">${csrfField(csrf)}` +
      `<label for="order">Identifiants séparés par des espaces ou des virgules (vide = tous)</label>` +
      `<input id="order" name="order" size="60" value="${esc(saved?.join(" ") ?? "")}" placeholder="${esc(PROVIDER_IDS.join(" "))}">` +
      `<div class="actions"><button type="submit">Enregistrer</button></div></form></details></div>`;
    return (
      notice +
      `<p class="lead">${admin ? "Fournisseurs de l'instance, utilisés pour les dépôts des administrateurs et ceux qui ne sont rattachés à aucun compte." : "Vos fournisseurs d'IA, utilisés pour les revues de vos dépôts."} ` +
      `Clés, adresses et en-têtes sont chiffrés en base ; une clé n'est jamais réaffichée.</p>` +
      `<div class="toolbar"><span class="muted">${mine.length} fournisseur(s)</span>` +
      (mine.length < KNOWN_PROVIDERS.length ? `<a class="button" href="/app/providers/new">+ Ajouter un fournisseur</a>` : "") +
      `</div>` +
      (mine.length ? `<div class="grid">${cards}</div>` + order : `<div class="card"><p>Aucun fournisseur : ajoutez-en un pour que vos PR soient relues.</p><a class="button" href="/app/providers/new">+ Ajouter un fournisseur</a></div>`)
    );
  };

  const show = (req: unknown, reply: Parameters<typeof render>[0], notice = "", status = 200) =>
    render(reply, "Fournisseurs d'IA", listPage(req as AuthedRequest, notice), req as AuthedRequest, { status });
  const error = (msg: string) => `<p class="error">${esc(msg)}</p>`;

  /** Page de choix du type, puis formulaire d'ajout du type choisi (`?type=`). */
  const newPage = (req: AuthedRequest, type: string | undefined, notice = "", form: Record<string, string> = {}) => {
    const csrf = req.session.csrf;
    const p = type ? known(type) : undefined;
    if (!p) {
      const taken = new Set(added(req).map((x) => x.id as string));
      return (
        notice +
        `<p><a href="/app/providers">← Fournisseurs</a></p><p class="lead">Choisissez le type de fournisseur.</p><div class="choices">` +
        PROVIDER_TYPES.map((t) =>
          taken.has(t.id)
            ? `<span class="choice disabled"><strong>${esc(t.title)}</strong><span>Déjà ajouté</span></span>`
            : `<a class="choice" href="/app/providers/new?type=${t.id}"><strong>${esc(t.title)}</strong><span>${esc(t.description.replace(/`/g, ""))}</span></a>`,
        ).join("") +
        `</div>`
      );
    }
    const t = providerType(p.id)!;
    const f = (k: string) => form[k] ?? "";
    return (
      notice +
      `<p><a href="/app/providers/new">← Autre type</a></p>` +
      `<div class="card"><h2>${esc(t.title)}</h2><p class="hint">${esc(t.description.replace(/`/g, ""))}</p>` +
      `<form method="post" action="/app/providers/add">${csrfField(csrf)}<input type="hidden" name="type" value="${p.id}">` +
      `<label for="name">Nom</label><input id="name" name="name" maxlength="60" required value="${esc(f("name") || t.title)}">` +
      `<p class="hint">Nom libre, affiché sur le site.</p>` +
      `<label for="key">${esc(t.keyLabel.replace(/`/g, ""))}</label>` +
      `<input id="key" name="key" type="password" autocomplete="off" spellcheck="false" maxlength="1000"${keyOptional(p) ? "" : " required minlength=\"8\""}>` +
      (t.keyUrl ? `<p class="hint">À créer sur <a href="${esc(t.keyUrl)}" rel="noopener noreferrer" target="_blank">${esc(hostOf(t.keyUrl))}</a>.</p>` : "") +
      (p.id === "claude-subscription" ? `<p class="hint">Lancez <code>claude setup-token</code> sur votre machine et collez le jeton.</p>` : "") +
      (urlVarOf(p)
        ? `<label for="url">URL de l'API compatible OpenAI</label><input id="url" name="url" type="url" maxlength="500" required placeholder="https://…/v1" value="${esc(f("url"))}">` +
          `<p class="hint">Adresse publique en HTTPS (tunnel ou reverse proxy). Localhost et adresses privées sont refusés.</p>` +
          `<label for="headers">En-têtes d'authentification en JSON (facultatif)</label>` +
          `<input id="headers" name="headers" type="password" autocomplete="off" maxlength="4000" placeholder='{"CF-Access-Client-Id":"…","CF-Access-Client-Secret":"…"}'>`
        : "") +
      modelField(req, p, f("model") || env[p.modelVar] || t.models[0] || "", t.models) +
      `<div class="actions"><button type="submit">Ajouter</button><a class="button secondary" href="/app/providers">Annuler</a></div></form></div>`
    );
  };

  const editPage = (req: AuthedRequest, p: Known, notice = "") => {
    const csrf = req.session.csrf;
    const admin = req.user.role === "admin";
    const t = providerType(p.id)!;
    const hasKey = get(req, p.id, "key") !== undefined;
    const sugg = suggestionsFor(req, p.id);
    const parts: string[] = [];
    parts.push(
      `<div class="card"><h2>Nom</h2><form method="post" action="/app/providers/${p.id}/name">${csrfField(csrf)}` +
        `<label for="name" class="sr">Nom</label><input id="name" name="name" maxlength="60" required value="${esc(nameOf(req, p.id))}">` +
        `<div class="actions"><button type="submit">Renommer</button></div></form></div>`,
    );
    parts.push(
      `<div class="card"><h2>Modèle</h2><form method="post" action="/app/providers/${p.id}/model">${csrfField(csrf)}` +
        modelField(req, p, get(req, p.id, "model") ?? "", sugg.models) +
        `<div class="actions"><button type="submit">Enregistrer</button></div></form>` +
        `<form method="post" action="/app/providers/${p.id}/models" class="actions">${csrfField(csrf)}` +
        `<button type="submit" class="secondary small">Récupérer la liste des modèles du fournisseur</button>` +
        `<span class="hint">${sugg.live ? `${sugg.models.length} modèle(s) renvoyé(s) par le fournisseur.` : "Liste actuelle : suggestions de Revuo."}</span></form></div>`,
    );
    parts.push(
      `<div class="card"><h2>${esc(t.keyLabel.replace(/`/g, ""))}</h2>` +
        `<p>${hasKey ? badge(admin ? "Enregistrée sur le site" : "Enregistrée pour votre compte", "ok") : badge("Absente", keyOptional(p) ? "off" : "bad")}` +
        `${keyOptional(p) ? ' <span class="muted">(facultative : serveur sans authentification)</span>' : ""}</p>` +
        `<form method="post" action="/app/providers/${p.id}">${csrfField(csrf)}` +
        `<label for="k-${p.id}">${hasKey ? "Remplacer la clé" : "Enregistrer une clé"}</label>` +
        `<input id="k-${p.id}" name="key" type="password" autocomplete="off" spellcheck="false" required minlength="8" maxlength="1000">` +
        `<div class="actions"><button type="submit">Enregistrer</button></div></form>` +
        (hasKey ? `<form method="post" action="/app/providers/${p.id}/delete">${csrfField(csrf)}<button type="submit" class="danger small">Retirer la clé</button></form>` : "") +
        `</div>`,
    );
    const v = urlVarOf(p);
    if (v) {
      const siteUrl = get(req, p.id, "url");
      const ev = envUrl(req, p);
      const urlStatus = siteUrl
        ? `<span class="ok">${esc(hostOf(siteUrl))}</span> <span class="muted">(saisie sur le site : adresse publique en HTTPS seulement)</span>`
        : ev
          ? `<span class="ok">définie dans <code>${v}</code></span> <span class="muted">(adresse interne permise)</span>`
          : `<span class="muted">absente</span>`;
      parts.push(
        `<div class="card"><h2>Adresse</h2><p>URL : ${urlStatus}</p>` +
          `<form method="post" action="/app/providers/${p.id}/endpoint">${csrfField(csrf)}` +
          `<label for="u-${p.id}">URL de l'API compatible OpenAI (ex. <code>https://ollama.exemple.fr/v1</code>)</label>` +
          `<input id="u-${p.id}" name="url" type="url" size="60" required maxlength="500" placeholder="https://…/v1">` +
          `<label for="h-${p.id}">En-têtes d'authentification en JSON (facultatif, ex. jeton Cloudflare Access)</label>` +
          `<input id="h-${p.id}" name="headers" type="password" autocomplete="off" size="60" maxlength="4000" placeholder='{"CF-Access-Client-Id":"…","CF-Access-Client-Secret":"…"}'>` +
          `<div class="actions"><button type="submit">Enregistrer</button></div></form>` +
          (siteUrl ? `<form method="post" action="/app/providers/${p.id}/endpoint/delete">${csrfField(csrf)}<button type="submit" class="danger small">Retirer l'URL du site</button></form>` : "") +
          `<p class="hint">Localhost, adresses privées (réseau local, Tailscale), lien local et métadonnées sont refusés, vérifiés à chaque appel ; une redirection n'est pas suivie.` +
          (admin ? ` Pour un serveur du réseau interne, utilisez <code>${v}</code> dans <code>.env</code>.` : "") +
          `</p></div>`,
      );
    }
    parts.push(
      `<div class="card"><h2>Supprimer</h2><p class="hint">Retire le nom, la clé, le modèle et l'adresse de ce fournisseur, et le retire de l'ordre de repli.</p>` +
        `<form method="post" action="/app/providers/${p.id}/remove">${csrfField(csrf)}<button type="submit" class="danger">Supprimer ce fournisseur</button></form></div>`,
    );
    return notice + `<p><a href="/app/providers">← Fournisseurs</a> · <span class="muted">${esc(t.title)}</span></p>` + parts.join("");
  };

  const showEdit = (req: unknown, reply: Parameters<typeof render>[0], p: Known, notice = "", status = 200) =>
    render(reply, nameOf(req as AuthedRequest, p.id), editPage(req as AuthedRequest, p, notice), req as AuthedRequest, { status });

  app.get("/app/providers", { preHandler: ctx.requireAuth }, async (req, reply) => show(req, reply));

  app.get("/app/providers/new", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const type = (req.query as { type?: unknown }).type;
    return render(reply, "Ajouter un fournisseur", newPage(req as AuthedRequest, typeof type === "string" ? type : undefined), req);
  });

  app.post("/app/providers/add", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const r = req as AuthedRequest;
    const body = req.body as Record<string, unknown>;
    const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : "");
    const p = known(str("type"));
    if (!p) return render(reply, "Ajouter un fournisseur", newPage(r, undefined, error("Type de fournisseur inconnu.")), req, { status: 400 });
    const form = { name: str("name"), url: str("url"), model: str("model") };
    const fail = (msg: string) => render(reply, "Ajouter un fournisseur", newPage(r, p.id, error(msg), form), req, { status: 400 });
    if (isAdded(r, p)) return fail("Ce type de fournisseur est déjà ajouté : modifiez-le depuis la page Fournisseurs.");
    if (!NAME.test(form.name)) return fail("Nom : 1 à 60 caractères.");
    const key = str("key");
    if (key ? key.length < 8 || key.length > 1000 || /\s/.test(key) : !keyOptional(p)) return fail("Clé invalide.");
    if (form.model && !MODEL.test(form.model)) return fail("Modèle : lettres, chiffres et ._:/@+- seulement, 200 caractères au plus.");
    const entries: Record<string, string> = { [secretFor(r, p.id, "name")]: form.name };
    if (key) entries[secretFor(r, p.id, "key")] = key;
    if (form.model) entries[secretFor(r, p.id, "model")] = form.model;
    if (urlVarOf(p)) {
      const problem = form.url.length > 500 ? "URL trop longue" : publicUrlProblem(form.url);
      if (problem) return fail(`URL refusée : ${problem}.`);
      const { headers, error: err } = parseHeaders(str("headers"));
      if (err) return fail(err);
      entries[secretFor(r, p.id, "url")] = form.url;
      if (headers) entries[secretFor(r, p.id, "headers")] = JSON.stringify(headers);
    }
    deps.secrets.setMany(entries);
    // Ordre enregistré : le nouveau fournisseur s'ajoute à la fin, sinon il ne servirait jamais.
    const saved = ctx.orders.saved(ownerOf(r));
    if (saved && !saved.includes(p.id)) ctx.orders.save(ownerOf(r), [...saved, p.id]);
    req.log.info({ provider: p.id, login: r.session.login }, "fournisseur ajouté");
    return show(req, reply, `<p class="ok">Fournisseur « ${esc(form.name)} » ajouté.</p>`);
  });

  app.post("/app/providers/order", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const r = req as AuthedRequest;
    const { order, error: err } = parseOrder(String((req.body as { order?: unknown }).order ?? ""));
    if (err) return show(req, reply, error(err), 400);
    ctx.orders.save(ownerOf(r), order ?? null);
    req.log.info({ login: r.session.login }, "ordre des fournisseurs enregistré");
    return show(req, reply, `<p class="ok">Ordre enregistré.</p>`);
  });

  app.post("/app/providers/order/move", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const r = req as AuthedRequest;
    const { id, op } = req.body as { id?: unknown; op?: unknown };
    const { inOrder, outside } = orderView(r);
    const list = [...inOrder];
    const i = typeof id === "string" ? list.indexOf(id) : -1;
    if (op === "add" && typeof id === "string" && outside.includes(id)) list.push(id);
    else if (i < 0) return show(req, reply, error("Fournisseur absent de l'ordre."), 400);
    else if (op === "up" && i > 0) [list[i - 1], list[i]] = [list[i]!, list[i - 1]!];
    else if (op === "down" && i < list.length - 1) [list[i + 1], list[i]] = [list[i]!, list[i + 1]!];
    else if (op === "remove") list.splice(i, 1);
    else if (op !== "up" && op !== "down") return show(req, reply, error("Opération inconnue."), 400);
    // Ordre vidé à la main : enregistré vide (aucun fournisseur), pas « tous » comme un champ de saisie vide.
    if (list.length) ctx.orders.save(ownerOf(r), list);
    else ctx.orders.saveEmpty(ownerOf(r));
    req.log.info({ login: r.session.login }, "ordre des fournisseurs modifié");
    return reply.redirect("/app/providers");
  });

  for (const p of KNOWN_PROVIDERS) {
    app.get(`/app/providers/${p.id}`, { preHandler: ctx.requireAuth }, async (req, reply) => showEdit(req, reply, p));
    app.post(`/app/providers/${p.id}`, { preHandler: ctx.requireAuth }, async (req, reply) => {
      const key = String((req.body as { key?: unknown }).key ?? "").trim();
      if (key.length < 8 || key.length > 1000 || /\s/.test(key)) return showEdit(req, reply, p, error("Clé invalide."), 400);
      const r = req as AuthedRequest;
      deps.secrets.set(secretFor(r, p.id), key);
      req.log.info({ provider: p.id, login: r.session.login, scope: r.user.role === "admin" ? "instance" : "compte" }, "clé de fournisseur enregistrée");
      return showEdit(req, reply, p, `<p class="ok">Clé enregistrée.</p>`);
    });
    app.post(`/app/providers/${p.id}/delete`, { preHandler: ctx.requireAuth }, async (req, reply) => {
      deps.secrets.delete(secretFor(req as AuthedRequest, p.id));
      req.log.info({ provider: p.id, login: (req as AuthedRequest).session.login }, "clé de fournisseur retirée");
      return reply.redirect(`/app/providers/${p.id}`);
    });
    app.post(`/app/providers/${p.id}/name`, { preHandler: ctx.requireAuth }, async (req, reply) => {
      const name = String((req.body as { name?: unknown }).name ?? "").trim();
      if (!NAME.test(name)) return showEdit(req, reply, p, error("Nom : 1 à 60 caractères."), 400);
      deps.secrets.set(secretFor(req as AuthedRequest, p.id, "name"), name);
      return showEdit(req, reply, p, `<p class="ok">Nom enregistré.</p>`);
    });
    app.post(`/app/providers/${p.id}/remove`, { preHandler: ctx.requireAuth }, async (req, reply) => {
      const r = req as AuthedRequest;
      const name = nameOf(r, p.id);
      for (const item of PROVIDER_ITEMS) deps.secrets.delete(secretFor(r, p.id, item));
      fetched.delete(scopeKey(r, p.id));
      const saved = ctx.orders.saved(ownerOf(r));
      if (saved?.includes(p.id)) {
        const rest = saved.filter((id) => id !== p.id);
        if (rest.length) ctx.orders.save(ownerOf(r), rest);
        else ctx.orders.saveEmpty(ownerOf(r));
      }
      req.log.info({ provider: p.id, login: r.session.login }, "fournisseur supprimé");
      const leftover = envUrl(r, p) ? ` Son adresse reste définie dans <code>${urlVarOf(p)}</code> (.env).` : "";
      return show(req, reply, `<p class="ok">Fournisseur « ${esc(name)} » supprimé.${leftover}</p>`);
    });
    app.post(`/app/providers/${p.id}/model`, { preHandler: ctx.requireAuth }, async (req, reply) => {
      const model = String((req.body as { model?: unknown }).model ?? "").trim();
      const r = req as AuthedRequest;
      if (model && !MODEL.test(model)) return showEdit(req, reply, p, error("Modèle : lettres, chiffres et ._:/@+- seulement, 200 caractères au plus."), 400);
      if (model) deps.secrets.set(secretFor(r, p.id, "model"), model);
      else deps.secrets.delete(secretFor(r, p.id, "model"));
      req.log.info({ provider: p.id, login: r.session.login }, "modèle de fournisseur enregistré");
      return showEdit(req, reply, p, `<p class="ok">Modèle enregistré.</p>`);
    });
    app.post(`/app/providers/${p.id}/models`, { preHandler: ctx.requireAuth }, async (req, reply) => {
      const r = req as AuthedRequest;
      const siteUrl = get(r, p.id, "url");
      const rawHeaders = get(r, p.id, "headers");
      const res = await fetchModels(
        {
          type: p.id,
          key: get(r, p.id, "key"),
          baseUrl: siteUrl ?? envUrl(r, p),
          publicOnly: siteUrl !== undefined,
          headers: rawHeaders ? (JSON.parse(rawHeaders) as Record<string, string>) : undefined,
        },
        deps.fetch ?? fetch,
      );
      if (!res.models) return showEdit(req, reply, p, error(`Liste des modèles indisponible : ${res.error}.`), 502);
      fetched.set(scopeKey(r, p.id), { at: now(), models: res.models });
      return showEdit(req, reply, p, `<p class="ok">${res.models.length} modèle(s) récupéré(s) : choisissez-en un dans la liste du champ Modèle.</p>`);
    });
    if (!urlVarOf(p)) continue;
    app.post(`/app/providers/${p.id}/endpoint`, { preHandler: ctx.requireAuth }, async (req, reply) => {
      const body = req.body as { url?: unknown; headers?: unknown };
      const url = String(body.url ?? "").trim();
      const r = req as AuthedRequest;
      const problem = url.length > 500 ? "URL trop longue" : publicUrlProblem(url);
      if (problem) return showEdit(req, reply, p, error(`URL refusée : ${problem}.`), 400);
      const { headers, error: err } = parseHeaders(String(body.headers ?? ""));
      if (err) return showEdit(req, reply, p, error(err), 400);
      deps.secrets.setMany({ [secretFor(r, p.id, "url")]: url, ...(headers ? { [secretFor(r, p.id, "headers")]: JSON.stringify(headers) } : {}) });
      if (!headers) deps.secrets.delete(secretFor(r, p.id, "headers"));
      req.log.info({ provider: p.id, login: r.session.login }, "URL de fournisseur enregistrée");
      return showEdit(req, reply, p, `<p class="ok">URL enregistrée.</p>`);
    });
    app.post(`/app/providers/${p.id}/endpoint/delete`, { preHandler: ctx.requireAuth }, async (req, reply) => {
      const r = req as AuthedRequest;
      deps.secrets.delete(secretFor(r, p.id, "url"));
      deps.secrets.delete(secretFor(r, p.id, "headers"));
      req.log.info({ provider: p.id, login: r.session.login }, "URL de fournisseur retirée");
      return reply.redirect(`/app/providers/${p.id}`);
    });
  }
}
