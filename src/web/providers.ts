import type { FastifyInstance } from "fastify";
import { instanceSecretName, PROVIDER_ITEMS, type ProviderItem, userSecretName } from "../accounts/credentials.js";
import { implicitOrder, INSTANCE_ID as INSTANCE_ID_RE, instanceType, newInstanceId, storedInstanceIds } from "../accounts/provider-instances.js";
import { providerType, PROVIDER_TYPES } from "../providers/catalog.js";
import { isProviderId, KNOWN_PROVIDERS, PROVIDER_IDS, type ProviderId } from "../providers/index.js";
import { publicUrlProblem } from "../providers/public-fetch.js";
import { badge, csrfField, esc } from "./html.js";
import type { AuthedRequest, WebContext } from "./index.js";
import { fetchModels } from "./models.js";
import { applyOrderOp, isOrderOp, opText, orderEditor, type OrderOp } from "./order-editor.js";

/**
 * Nom du secret d'un réglage pour le compte connecté : réglages de l'instance pour un administrateur,
 * du compte pour un membre (USR-03).
 */
const secretFor = (req: AuthedRequest, providerId: string, item: ProviderItem = "key") =>
  req.user.role === "admin" ? instanceSecretName(providerId, item) : userSecretName(req.user.id, providerId, item);

/** Nom du secret d'un réglage pour le compte propriétaire d'un dépôt (null = instance). */
export const ownerSecretName = (ctx: WebContext, ownerId: number | null, providerId: string, item: ProviderItem) =>
  ctx.credentials.usesInstance(ownerId) ? instanceSecretName(providerId, item) : userSecretName(ownerId!, providerId, item);

/**
 * Nom d'un fournisseur sans nom libre ni type enregistré (fournisseur supprimé depuis, revue ancienne) : le nom du type
 * déduit de l'identifiant (`ollama-2` → « Ollama 2 »), sinon l'identifiant.
 */
export function fallbackProviderName(providerId: string): string {
  const direct = providerType(providerId)?.title;
  if (direct) return direct;
  const m = /^(.+)-(\d+)$/.exec(providerId);
  const title = m ? providerType(m[1]!)?.title : undefined;
  return title ? `${title} ${m![2]}` : providerId;
}

/** Nom affiché d'un fournisseur (WEB-13) : le nom libre donné à l'ajout, sinon le nom de son type. */
export function providerName(ctx: WebContext, ownerId: number | null, providerId: string): string {
  const type = instanceType(ctx.deps.secrets, (id) => ownerSecretName(ctx, ownerId, id, "type"), providerId);
  return ctx.deps.secrets.get(ownerSecretName(ctx, ownerId, providerId, "name")) ?? (type && providerType(type)?.title) ?? fallbackProviderName(providerId);
}

/** Noms affichés d'une page, lus une seule fois par compte et identifiant. */
export function providerNamer(ctx: WebContext): (ownerId: number | null, providerId: string) => string {
  const cache = new Map<string, string>();
  return (ownerId, providerId) => {
    const k = `${ownerId ?? "instance"}:${providerId}`;
    let v = cache.get(k);
    if (v === undefined) cache.set(k, (v = providerName(ctx, ownerId, providerId)));
    return v;
  };
}

/** Identifiants de fournisseurs valides pour un compte (null = instance) : les types, et ses fournisseurs supplémentaires (PRV-10). */
export function knownProviderIds(ctx: WebContext, ownerId: number | null): string[] {
  return implicitOrder(ctx.deps.db, ctx.credentials.usesInstance(ownerId) ? null : ownerId);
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
export function parseOrder(raw: string, known: readonly string[] = PROVIDER_IDS): { order?: string[] | null; error?: string } {
  const ids = raw.toLowerCase().split(/[\s,]+/).filter(Boolean);
  if (ids.some((id) => !known.includes(id))) return { error: `Ordre : identifiants possibles ${known.join(", ")}.` };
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
const known = (type: string): Known | undefined => KNOWN_PROVIDERS.find((p) => p.id === type);
/** Clé facultative (serveur sans authentification). */
const keyOptional = (p: Known) => "keyOptional" in p;
const urlVarOf = (p: Known) => ("urlVar" in p ? p.urlVar : undefined);

/** Fournisseur du compte : identifiant propre (PRV-10) et description de son type. */
interface Inst {
  id: string;
  type: ProviderId;
  p: Known;
}

/**
 * WEB-09 / PRV-09 / PRV-10 : fournisseurs du compte (de l'instance pour un administrateur). Plusieurs fournisseurs d'un même
 * type peuvent être ajoutés : le premier porte l'identifiant du type, les suivants `<type>-2`… Un fournisseur est « ajouté »
 * dès qu'il a un réglage sur le site (ou, pour un administrateur, une URL interne dans `.env`). Une clé n'est jamais réaffichée.
 * Le fournisseur par défaut est le premier de l'ordre de repli.
 */
export function registerProviderPages(app: FastifyInstance, ctx: WebContext): void {
  const { deps, render } = ctx;
  const env = deps.env as unknown as Record<string, string | undefined>;
  /** Modèles renvoyés par un fournisseur (bouton « Récupérer la liste »), gardés 10 minutes par compte et fournisseur. */
  const fetched = new Map<string, { at: number; models: string[] }>();
  const now = deps.now ?? Date.now;

  const ownerOf = (req: AuthedRequest) => (req.user.role === "admin" ? null : req.user.id);
  const scopeKey = (req: AuthedRequest, id: string) => `${req.user.role === "admin" ? "instance" : req.user.id}:${id}`;
  const get = (req: AuthedRequest, id: string, item: ProviderItem) => deps.secrets.get(secretFor(req, id, item));
  /** URL interne de `.env` : administrateurs seulement, et pour le premier fournisseur du type seulement. */
  const envUrl = (req: AuthedRequest, i: Inst) => {
    const v = urlVarOf(i.p);
    return v && i.id === i.type && req.user.role === "admin" ? env[v] : undefined;
  };
  const envHeaders = (i: Inst) =>
    i.type === "ollama" ? deps.env.OLLAMA_EXTRA_HEADERS : i.type === "openai-compatible" ? deps.env.OPENAI_COMPAT_EXTRA_HEADERS : undefined;
  const inst = (req: AuthedRequest, id: string): Inst | undefined => {
    const type = instanceType(deps.secrets, (x) => secretFor(req, x, "type"), id);
    const p = type && known(type);
    return type && p ? { id, type, p } : undefined;
  };
  /** Fournisseurs ajoutés, dans l'ordre de création ; ceux définis seulement par une URL de `.env` en tête. */
  const added = (req: AuthedRequest): Inst[] => {
    const stored = storedInstanceIds(deps.db, ownerOf(req));
    const envOnly = KNOWN_PROVIDERS.filter((p) => !stored.includes(p.id) && envUrl(req, { id: p.id, type: p.id, p }) !== undefined).map((p) => p.id as string);
    return [...envOnly, ...stored].map((id) => inst(req, id)).filter((i): i is Inst => i !== undefined);
  };
  const nameOf = (req: AuthedRequest, id: string) => get(req, id, "name") ?? providerType(inst(req, id)?.type ?? id)?.title ?? fallbackProviderName(id);
  const modelOf = (req: AuthedRequest, i: Inst) => get(req, i.id, "model") ?? env[i.p.modelVar];

  /** Ce qui manque pour que le fournisseur serve ; vide = prêt. */
  const missing = (req: AuthedRequest, i: Inst): string[] => {
    const out: string[] = [];
    if (!keyOptional(i.p) && !get(req, i.id, "key")) out.push("clé");
    if (urlVarOf(i.p) && !get(req, i.id, "url") && !envUrl(req, i)) out.push("URL");
    if (!modelOf(req, i)) out.push("modèle");
    return out;
  };

  /** Ordre affiché : ordre enregistré (ou implicite) limité aux fournisseurs ajoutés, et ceux qui en sont absents. */
  const orderView = (req: AuthedRequest) => {
    const ids = added(req).map((i) => i.id);
    const saved = ctx.orders.saved(ownerOf(req));
    // Ordre enregistré : gardé entier (un type sans fournisseur propre peut servir par un partage reçu).
    // Ordre implicite : fournisseurs ajoutés, et types utilisables seulement par un partage.
    const shared = PROVIDER_IDS.filter((t) => !ids.includes(t) && ctx.credentials.providers(ownerOf(req), [t]).length > 0);
    const inOrder = saved ? saved.filter((id, n) => saved.indexOf(id) === n) : [...PROVIDER_IDS.filter((t) => ids.includes(t) || shared.includes(t)), ...ids.filter((id) => !isProviderId(id))];
    return { saved, inOrder, outside: ids.filter((id) => !inOrder.includes(id)) };
  };

  /**
   * Choix du modèle : vraie liste déroulante (modèles connus du type, ou renvoyés par le fournisseur), et champ « Autre modèle »
   * qui prime s'il est rempli. Un modèle enregistré absent de la liste y est ajouté pour rester sélectionné.
   */
  const modelField = (i: Inst, value: string, suggestions: string[]) => {
    const def = env[i.p.modelVar];
    const listed = value && !suggestions.includes(value) ? [value, ...suggestions] : suggestions;
    const option = (v: string, label: string) => `<option value="${esc(v)}"${v === value ? " selected" : ""}>${esc(label)}</option>`;
    return (
      `<label for="m-${i.id}">Modèle</label><select id="m-${i.id}" name="model">` +
      (def ? option("", `Par défaut (${def})`) : value ? "" : option("", "Choisissez un modèle")) +
      listed.map((m) => option(m, m)).join("") +
      `</select>` +
      `<label for="mc-${i.id}">Autre modèle (facultatif, prime sur la liste)</label>` +
      `<input id="mc-${i.id}" name="model_custom" maxlength="200" autocomplete="off" spellcheck="false" placeholder="nom exact du modèle chez le fournisseur">`
    );
  };

  /** Modèle soumis : « Autre modèle » s'il est rempli, sinon celui de la liste. */
  const modelOfForm = (body: unknown) => {
    const b = body as { model?: unknown; model_custom?: unknown };
    const custom = typeof b.model_custom === "string" ? b.model_custom.trim() : "";
    return custom || (typeof b.model === "string" ? b.model.trim() : "");
  };

  const suggestionsFor = (req: AuthedRequest, i: Inst) => {
    const f = fetched.get(scopeKey(req, i.id));
    if (f && now() - f.at < 10 * 60_000) return { models: f.models, live: true };
    return { models: providerType(i.type)?.models ?? [], live: false };
  };

  const move = (csrf: string, id: string, op: OrderOp, label: string, disabled = false, cls = "secondary small") =>
    `<form method="post" action="/app/providers/order/move" class="inline">${csrfField(csrf)}<input type="hidden" name="id" value="${esc(id)}">` +
    `<input type="hidden" name="op" value="${op}"><button type="submit" class="${cls}"${disabled ? " disabled" : ""} title="${esc(label)}" aria-label="${esc(label)}">${opText(op, label)}</button></form>`;

  const listPage = (req: AuthedRequest, notice = "") => {
    const csrf = req.session.csrf;
    const admin = req.user.role === "admin";
    const mine = added(req);
    const { saved, inOrder, outside } = orderView(req);
    const first = inOrder[0];
    const cards = mine
      .map((i) => {
        const t = providerType(i.type)!;
        const miss = missing(req, i);
        const model = modelOf(req, i);
        const url = get(req, i.id, "url");
        const ev = envUrl(req, i);
        return (
          `<div class="card"><div class="card-head"><div class="prov-title"><span class="mono ${esc(t.id)}" aria-hidden="true">${esc(t.title.charAt(0))}</span>` +
          `<div><h2>${esc(nameOf(req, i.id))}</h2><span class="muted">${esc(t.title)}</span></div></div>` +
          `<div>${i.id === first ? `${badge("Par défaut", "accent")} ` : ""}${miss.length ? badge(`Incomplet : ${miss.join(", ")}`, "warn") : badge("Prêt", "ok")}</div>` +
          `</div><dl class="tiles"><div><dt>Modèle</dt><dd>${model ? `<code>${esc(model)}</code>` : '<span class="error">aucun : choisissez-en un</span>'}</dd></div>` +
          `<div><dt>Clé</dt><dd>${get(req, i.id, "key") ? "Enregistrée" : keyOptional(i.p) ? '<span class="muted">aucune (facultative)</span>' : '<span class="error">Absente</span>'}</dd></div>` +
          (urlVarOf(i.p) ? `<div><dt>Adresse</dt><dd>${url ? esc(hostOf(url)) : ev ? `<code>${urlVarOf(i.p)}</code> <span class="muted">(.env)</span>` : '<span class="error">absente</span>'}</dd></div>` : "") +
          `</dl><div class="actions"><a class="button secondary small" href="/app/providers/${esc(i.id)}">Modifier</a>` +
          (i.id !== first ? move(csrf, i.id, "top", "Définir par défaut") : "") +
          `<form method="post" action="/app/providers/${esc(i.id)}/remove" class="inline">${csrfField(csrf)}<button type="submit" class="danger small">Supprimer</button></form></div></div>`
        );
      })
      .join("");
    const usable = new Set(ctx.credentials.providers(ownerOf(req), inOrder).map((p) => p.id));
    const order =
      `<div class="card"><h2 class="cap">Ordre de repli</h2>` +
      `<p class="hint">Le premier est le fournisseur par défaut de ${admin ? "l'instance" : "vos dépôts"} ; en cas d'échec, le suivant prend le relais. ` +
      `Un dépôt peut choisir un autre fournisseur (page Dépôts, réglages du dépôt).</p>` +
      orderEditor({
        inOrder,
        outside,
        name: (id) => nameOf(req, id),
        unusable: (id) => !usable.has(id),
        button: (id, op, label, disabled, cls) => move(csrf, id, op, label, disabled, cls),
        empty: "Aucun fournisseur dans l'ordre.",
        outsideHint: "Hors de l'ordre (jamais utilisés) : cliquez pour ajouter en fin d'ordre.",
      }) +
      `<details><summary>Saisie manuelle</summary><form method="post" action="/app/providers/order">${csrfField(csrf)}` +
      `<label for="order">Identifiants séparés par des espaces ou des virgules (vide = tous)</label>` +
      `<p class="hint">${[...inOrder, ...outside].map((id) => `${esc(nameOf(req, id))} : <code>${esc(id)}</code>`).join(", ")}</p>` +
      `<input id="order" name="order" size="60" value="${esc(saved?.join(" ") ?? "")}" placeholder="${esc(inOrder.join(" "))}">` +
      `<div class="actions"><button type="submit">Enregistrer</button></div></form></details></div>`;
    return (
      notice +
      `<p class="lead">${admin ? "Fournisseurs de l'instance, utilisés pour les dépôts des administrateurs et ceux qui ne sont rattachés à aucun compte." : "Vos fournisseurs d'IA, utilisés pour les revues de vos dépôts."} ` +
      `Clés, adresses et en-têtes sont chiffrés en base ; une clé n'est jamais réaffichée.</p>` +
      `<div class="toolbar"><span class="muted">${mine.length} fournisseur(s)</span><a class="button" href="/app/providers/new">+ Ajouter un fournisseur</a></div>` +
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
      const count = (t: string) => added(req).filter((i) => i.type === t).length;
      return (
        notice +
        `<p><a href="/app/providers">← Fournisseurs</a></p><p class="lead">Choisissez le type de fournisseur. Vous pouvez en ajouter plusieurs du même type (ex. deux serveurs Ollama, deux clés).</p><div class="choices">` +
        PROVIDER_TYPES.map((t) => {
          const n = count(t.id);
          return `<a class="choice" href="/app/providers/new?type=${t.id}"><strong>${esc(t.title)}</strong><span>${esc(t.description.replace(/`/g, ""))}</span>${n ? `<br>${badge(`${n} déjà ajouté${n > 1 ? "s" : ""}`)}` : ""}</a>`;
        }).join("") +
        `</div>`
      );
    }
    const t = providerType(p.id)!;
    const i: Inst = { id: "new", type: p.id, p };
    const f = (k: string) => form[k] ?? "";
    const n = added(req).filter((x) => x.type === p.id).length;
    return (
      notice +
      `<p><a href="/app/providers/new">← Autre type</a></p>` +
      `<div class="card"><h2>${esc(t.title)}</h2><p class="hint">${esc(t.description.replace(/`/g, ""))}</p>` +
      `<form method="post" action="/app/providers/add">${csrfField(csrf)}<input type="hidden" name="type" value="${p.id}">` +
      `<label for="name">Nom</label><input id="name" name="name" maxlength="60" required value="${esc(f("name") || (n ? `${t.title} ${n + 1}` : t.title))}">` +
      `<p class="hint">Nom libre, affiché sur le site.</p>` +
      `<label for="key">${esc(t.keyLabel.replace(/`/g, ""))}</label>` +
      `<input id="key" name="key" type="password" autocomplete="off" spellcheck="false" maxlength="1000"${keyOptional(p) ? "" : ' required minlength="8"'}>` +
      (t.keyUrl ? `<p class="hint">À créer sur <a href="${esc(t.keyUrl)}" rel="noopener noreferrer" target="_blank">${esc(hostOf(t.keyUrl))}</a>.</p>` : "") +
      (p.id === "claude-subscription" ? `<p class="hint">Lancez <code>claude setup-token</code> sur votre machine et collez le jeton.</p>` : "") +
      (urlVarOf(p)
        ? `<label for="url">URL de l'API compatible OpenAI</label><input id="url" name="url" type="url" maxlength="500" required placeholder="https://…/v1" value="${esc(f("url"))}">` +
          `<p class="hint">Adresse publique en HTTPS (tunnel ou reverse proxy). Localhost et adresses privées sont refusés.</p>` +
          `<label for="headers">En-têtes d'authentification en JSON (facultatif)</label>` +
          `<input id="headers" name="headers" type="password" autocomplete="off" maxlength="4000" placeholder='{"CF-Access-Client-Id":"…","CF-Access-Client-Secret":"…"}'>`
        : "") +
      modelField(i, f("model"), t.models) +
      `<div class="actions"><button type="submit">Ajouter</button><a class="button secondary" href="/app/providers">Annuler</a></div></form></div>`
    );
  };

  const editPage = (req: AuthedRequest, i: Inst, notice = "") => {
    const csrf = req.session.csrf;
    const admin = req.user.role === "admin";
    const t = providerType(i.type)!;
    const base = `/app/providers/${esc(i.id)}`;
    const hasKey = get(req, i.id, "key") !== undefined;
    const sugg = suggestionsFor(req, i);
    const parts: string[] = [];
    parts.push(
      `<div class="card"><h2>Nom</h2><form method="post" action="${base}/name">${csrfField(csrf)}` +
        `<label for="name" class="sr">Nom</label><input id="name" name="name" maxlength="60" required value="${esc(nameOf(req, i.id))}">` +
        `<div class="actions"><button type="submit">Renommer</button></div></form></div>`,
    );
    parts.push(
      `<div class="card"><h2>Modèle</h2><form method="post" action="${base}/model">${csrfField(csrf)}` +
        modelField(i, get(req, i.id, "model") ?? "", sugg.models) +
        `<div class="actions"><button type="submit">Enregistrer</button></div></form>` +
        `<form method="post" action="${base}/models" class="actions">${csrfField(csrf)}` +
        `<button type="submit" class="secondary small">Récupérer la liste des modèles du fournisseur</button>` +
        `<span class="hint">${sugg.live ? `${sugg.models.length} modèle(s) renvoyé(s) par le fournisseur.` : "Liste actuelle : suggestions de Revuo."}</span></form></div>`,
    );
    parts.push(
      `<div class="card"><h2>${esc(t.keyLabel.replace(/`/g, ""))}</h2>` +
        `<p>${hasKey ? badge(admin ? "Enregistrée sur le site" : "Enregistrée pour votre compte", "ok") : badge("Absente", keyOptional(i.p) ? "off" : "bad")}` +
        `${keyOptional(i.p) ? ' <span class="muted">(facultative : serveur sans authentification)</span>' : ""}</p>` +
        `<form method="post" action="${base}">${csrfField(csrf)}` +
        `<label for="k-${i.id}">${hasKey ? "Remplacer la clé" : "Enregistrer une clé"}</label>` +
        `<input id="k-${i.id}" name="key" type="password" autocomplete="off" spellcheck="false" required minlength="8" maxlength="1000">` +
        `<div class="actions"><button type="submit">Enregistrer</button></div></form>` +
        (hasKey ? `<form method="post" action="${base}/delete">${csrfField(csrf)}<button type="submit" class="danger small">Retirer la clé</button></form>` : "") +
        `</div>`,
    );
    const v = urlVarOf(i.p);
    if (v) {
      const siteUrl = get(req, i.id, "url");
      const ev = envUrl(req, i);
      const urlStatus = siteUrl
        ? `<span class="ok">${esc(hostOf(siteUrl))}</span> <span class="muted">(saisie sur le site : adresse publique en HTTPS seulement)</span>`
        : ev
          ? `<span class="ok">définie dans <code>${v}</code></span> <span class="muted">(adresse interne permise)</span>`
          : `<span class="muted">absente</span>`;
      parts.push(
        `<div class="card"><h2>Adresse</h2><p>URL : ${urlStatus}</p>` +
          `<form method="post" action="${base}/endpoint">${csrfField(csrf)}` +
          `<label for="u-${i.id}">URL de l'API compatible OpenAI (ex. <code>https://ollama.exemple.fr/v1</code>)</label>` +
          `<input id="u-${i.id}" name="url" type="url" size="60" required maxlength="500" placeholder="https://…/v1">` +
          `<label for="h-${i.id}">En-têtes d'authentification en JSON (facultatif, ex. jeton Cloudflare Access)</label>` +
          `<input id="h-${i.id}" name="headers" type="password" autocomplete="off" size="60" maxlength="4000" placeholder='{"CF-Access-Client-Id":"…","CF-Access-Client-Secret":"…"}'>` +
          `<div class="actions"><button type="submit">Enregistrer</button></div></form>` +
          (siteUrl ? `<form method="post" action="${base}/endpoint/delete">${csrfField(csrf)}<button type="submit" class="danger small">Retirer l'URL du site</button></form>` : "") +
          `<p class="hint">Localhost, adresses privées (réseau local, Tailscale), lien local et métadonnées sont refusés, vérifiés à chaque appel ; une redirection n'est pas suivie.` +
          (admin && i.id === i.type ? ` Pour un serveur du réseau interne, utilisez <code>${v}</code> dans <code>.env</code>.` : "") +
          `</p></div>`,
      );
    }
    parts.push(
      `<div class="card"><h2>Supprimer</h2><p class="hint">Retire le nom, la clé, le modèle et l'adresse de ce fournisseur, et le retire de l'ordre de repli.</p>` +
        `<form method="post" action="${base}/remove">${csrfField(csrf)}<button type="submit" class="danger">Supprimer ce fournisseur</button></form></div>`,
    );
    return notice + `<p><a href="/app/providers">← Fournisseurs</a> · <span class="muted">${esc(t.title)}</span></p>` + parts.join("");
  };

  const showEdit = (req: unknown, reply: Parameters<typeof render>[0], i: Inst, notice = "", status = 200) =>
    render(reply, nameOf(req as AuthedRequest, i.id), editPage(req as AuthedRequest, i, notice), req as AuthedRequest, { status });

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
    const form = { name: str("name"), url: str("url"), model: modelOfForm(body) };
    const fail = (msg: string) => render(reply, "Ajouter un fournisseur", newPage(r, p.id, error(msg), form), req, { status: 400 });
    if (!NAME.test(form.name)) return fail("Nom : 1 à 60 caractères.");
    const key = str("key");
    if (key ? key.length < 8 || key.length > 1000 || /\s/.test(key) : !keyOptional(p)) return fail("Clé invalide.");
    if (form.model && !MODEL.test(form.model)) return fail("Modèle : lettres, chiffres et ._:/@+- seulement, 200 caractères au plus.");
    const id = newInstanceId(p.id, added(r).map((i) => i.id));
    const entries: Record<string, string> = { [secretFor(r, id, "type")]: p.id, [secretFor(r, id, "name")]: form.name };
    if (key) entries[secretFor(r, id, "key")] = key;
    if (form.model) entries[secretFor(r, id, "model")] = form.model;
    if (urlVarOf(p)) {
      const problem = form.url.length > 500 ? "URL trop longue" : publicUrlProblem(form.url);
      if (problem) return fail(`URL refusée : ${problem}.`);
      const { headers, error: err } = parseHeaders(str("headers"));
      if (err) return fail(err);
      entries[secretFor(r, id, "url")] = form.url;
      if (headers) entries[secretFor(r, id, "headers")] = JSON.stringify(headers);
    }
    deps.secrets.setMany(entries);
    // Ordre enregistré : le nouveau fournisseur s'ajoute à la fin, sinon il ne servirait jamais.
    const saved = ctx.orders.saved(ownerOf(r));
    if (saved && !saved.includes(id)) ctx.orders.save(ownerOf(r), [...saved, id]);
    req.log.info({ provider: id, login: r.session.login }, "fournisseur ajouté");
    return show(req, reply, `<p class="ok">Fournisseur « ${esc(form.name)} » ajouté.</p>`);
  });

  app.post("/app/providers/order", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const r = req as AuthedRequest;
    const { order, error: err } = parseOrder(String((req.body as { order?: unknown }).order ?? ""), implicitOrder(deps.db, ownerOf(r)));
    if (err) return show(req, reply, error(err), 400);
    ctx.orders.save(ownerOf(r), order ?? null);
    req.log.info({ login: r.session.login }, "ordre des fournisseurs enregistré");
    return show(req, reply, `<p class="ok">Ordre enregistré.</p>`);
  });

  app.post("/app/providers/order/move", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const r = req as AuthedRequest;
    const { id, op } = req.body as { id?: unknown; op?: unknown };
    const { inOrder, outside } = orderView(r);
    if (!isOrderOp(op)) return show(req, reply, error("Opération inconnue."), 400);
    const list = applyOrderOp(inOrder, outside, typeof id === "string" ? id : "", op);
    if (!Array.isArray(list)) return show(req, reply, error(list.error), 400);
    // Ordre vidé à la main : enregistré vide (aucun fournisseur), pas « tous » comme un champ de saisie vide.
    if (list.length) ctx.orders.save(ownerOf(r), list);
    else ctx.orders.saveEmpty(ownerOf(r));
    req.log.info({ login: r.session.login }, "ordre des fournisseurs modifié");
    return reply.redirect("/app/providers");
  });

  /** Fournisseur de l'URL : enregistré pour ce compte, ou type connu (réglages directs, comme avant PRV-09). */
  const target = (req: unknown): Inst | undefined => {
    const id = (req as { params: { id: string } }).params.id;
    if (!INSTANCE_ID_RE.test(id)) return undefined;
    const r = req as AuthedRequest;
    if (!isProviderId(id) && !storedInstanceIds(deps.db, ownerOf(r)).includes(id)) return undefined;
    return inst(r, id);
  };
  const route = (path: string, handler: (req: AuthedRequest, reply: Parameters<typeof render>[0], i: Inst) => unknown, method: "get" | "post" = "post") =>
    app[method](`/app/providers/:id${path}`, { preHandler: ctx.requireAuth }, async (req, reply) => {
      const i = target(req);
      if (!i) return reply.code(404).type("text/plain").send("Fournisseur inconnu");
      return handler(req as AuthedRequest, reply, i);
    });

  route("", (req, reply, i) => showEdit(req, reply, i), "get");
  route("", (req, reply, i) => {
    const key = String((req.body as { key?: unknown }).key ?? "").trim();
    if (key.length < 8 || key.length > 1000 || /\s/.test(key)) return showEdit(req, reply, i, error("Clé invalide."), 400);
    deps.secrets.set(secretFor(req, i.id), key);
    req.log.info({ provider: i.id, login: req.session.login, scope: req.user.role === "admin" ? "instance" : "compte" }, "clé de fournisseur enregistrée");
    return showEdit(req, reply, i, `<p class="ok">Clé enregistrée.</p>`);
  });
  route("/delete", (req, reply, i) => {
    deps.secrets.delete(secretFor(req, i.id));
    req.log.info({ provider: i.id, login: req.session.login }, "clé de fournisseur retirée");
    return reply.redirect(`/app/providers/${i.id}`);
  });
  route("/name", (req, reply, i) => {
    const name = String((req.body as { name?: unknown }).name ?? "").trim();
    if (!NAME.test(name)) return showEdit(req, reply, i, error("Nom : 1 à 60 caractères."), 400);
    deps.secrets.set(secretFor(req, i.id, "name"), name);
    return showEdit(req, reply, i, `<p class="ok">Nom enregistré.</p>`);
  });
  route("/remove", (req, reply, i) => {
    const name = nameOf(req, i.id);
    for (const item of PROVIDER_ITEMS) deps.secrets.delete(secretFor(req, i.id, item));
    fetched.delete(scopeKey(req, i.id));
    const saved = ctx.orders.saved(ownerOf(req));
    if (saved?.includes(i.id)) {
      const rest = saved.filter((id) => id !== i.id);
      if (rest.length) ctx.orders.save(ownerOf(req), rest);
      else ctx.orders.saveEmpty(ownerOf(req));
    }
    req.log.info({ provider: i.id, login: req.session.login }, "fournisseur supprimé");
    const leftover = envUrl(req, i) ? ` Son adresse reste définie dans <code>${urlVarOf(i.p)}</code> (.env).` : "";
    return show(req, reply, `<p class="ok">Fournisseur « ${esc(name)} » supprimé.${leftover}</p>`);
  });
  route("/model", (req, reply, i) => {
    const model = modelOfForm(req.body);
    if (model && !MODEL.test(model)) return showEdit(req, reply, i, error("Modèle : lettres, chiffres et ._:/@+- seulement, 200 caractères au plus."), 400);
    if (model) deps.secrets.set(secretFor(req, i.id, "model"), model);
    else deps.secrets.delete(secretFor(req, i.id, "model"));
    req.log.info({ provider: i.id, login: req.session.login }, "modèle de fournisseur enregistré");
    return showEdit(req, reply, i, `<p class="ok">Modèle enregistré.</p>`);
  });
  route("/models", async (req, reply, i) => {
    const siteUrl = get(req, i.id, "url");
    const rawHeaders = get(req, i.id, "headers");
    const res = await fetchModels(
      {
        type: i.type,
        key: get(req, i.id, "key"),
        baseUrl: siteUrl ?? envUrl(req, i),
        publicOnly: siteUrl !== undefined,
        // URL du site : ses seuls en-têtes ; URL de .env : ceux de .env (jamais envoyés à une autre adresse).
        headers: siteUrl ? (rawHeaders ? (JSON.parse(rawHeaders) as Record<string, string>) : undefined) : envHeaders(i),
      },
      deps.fetch ?? fetch,
    );
    if (!res.models) return showEdit(req, reply, i, error(`Liste des modèles indisponible : ${res.error}.`), 502);
    fetched.set(scopeKey(req, i.id), { at: now(), models: res.models });
    return showEdit(req, reply, i, `<p class="ok">${res.models.length} modèle(s) récupéré(s) : choisissez-en un dans la liste du champ Modèle.</p>`);
  });
  route("/endpoint", (req, reply, i) => {
    if (!urlVarOf(i.p)) return reply.code(404).send();
    const body = req.body as { url?: unknown; headers?: unknown };
    const url = String(body.url ?? "").trim();
    const problem = url.length > 500 ? "URL trop longue" : publicUrlProblem(url);
    if (problem) return showEdit(req, reply, i, error(`URL refusée : ${problem}.`), 400);
    const { headers, error: err } = parseHeaders(String(body.headers ?? ""));
    if (err) return showEdit(req, reply, i, error(err), 400);
    deps.secrets.setMany({ [secretFor(req, i.id, "url")]: url, ...(headers ? { [secretFor(req, i.id, "headers")]: JSON.stringify(headers) } : {}) });
    if (!headers) deps.secrets.delete(secretFor(req, i.id, "headers"));
    req.log.info({ provider: i.id, login: req.session.login }, "URL de fournisseur enregistrée");
    return showEdit(req, reply, i, `<p class="ok">URL enregistrée.</p>`);
  });
  route("/endpoint/delete", (req, reply, i) => {
    if (!urlVarOf(i.p)) return reply.code(404).send();
    deps.secrets.delete(secretFor(req, i.id, "url"));
    deps.secrets.delete(secretFor(req, i.id, "headers"));
    req.log.info({ provider: i.id, login: req.session.login }, "URL de fournisseur retirée");
    return reply.redirect(`/app/providers/${i.id}`);
  });
}
