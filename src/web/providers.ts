import type { FastifyInstance } from "fastify";
import { instanceSecretName, type ProviderItem, userSecretName } from "../accounts/credentials.js";
import { isProviderId, KNOWN_PROVIDERS, PROVIDER_IDS } from "../providers/index.js";
import { publicUrlProblem } from "../providers/public-fetch.js";
import { csrfField, esc } from "./html.js";
import type { AuthedRequest, WebContext } from "./index.js";

/**
 * Nom du secret d'un réglage pour le compte connecté : réglages de l'instance pour un administrateur,
 * du compte pour un membre (USR-03).
 */
const secretFor = (req: AuthedRequest, providerId: string, item: ProviderItem = "key") =>
  req.user.role === "admin" ? instanceSecretName(providerId, item) : userSecretName(req.user.id, providerId, item);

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

/** WEB-09 : clés, modèles, URL et ordre des fournisseurs, saisis sur le site. Une clé n'est jamais réaffichée. */
export function registerProviderPages(app: FastifyInstance, ctx: WebContext): void {
  const { deps, render } = ctx;
  const env = deps.env as unknown as Record<string, string | undefined>;

  const page = (req: AuthedRequest, notice = "") => {
    const csrf = req.session.csrf;
    const admin = req.user.role === "admin";
    const has = (id: string, item: ProviderItem) => deps.secrets.get(secretFor(req, id, item)) !== undefined;
    const rows = KNOWN_PROVIDERS.map((p) => {
      const label = esc(p.label.replace(/`/g, ""));
      const inDb = has(p.id, "key");
      const keyStatus = inDb
        ? `<span class="ok">${admin ? "Enregistrée sur le site" : "Enregistrée pour votre compte"}</span>`
        : `<span class="muted">Absente</span>`;
      const parts: string[] = [`<p>Clé : ${keyStatus}${"keyOptional" in p ? ' <span class="muted">(facultative : serveur sans authentification)</span>' : ""}</p>`];
      parts.push(
        `<form method="post" action="/app/providers/${p.id}">${csrfField(csrf)}` +
          `<label for="k-${p.id}">${inDb ? "Remplacer la clé" : "Enregistrer une clé"}</label>` +
          `<input id="k-${p.id}" name="key" type="password" autocomplete="off" spellcheck="false" required minlength="8" maxlength="1000"> ` +
          `<button type="submit">Enregistrer</button></form>` +
          (inDb ? `<form method="post" action="/app/providers/${p.id}/delete">${csrfField(csrf)}<button type="submit" class="secondary">Retirer la clé</button></form>` : ""),
      );
      if ("urlVar" in p) {
        const siteUrl = deps.secrets.get(secretFor(req, p.id, "url"));
        const envUrl = admin ? env[p.urlVar] : undefined;
        const urlStatus = siteUrl
          ? `<span class="ok">${esc(hostOf(siteUrl))}</span> <span class="muted">(saisie sur le site : adresse publique en HTTPS seulement)</span>`
          : envUrl
            ? `<span class="ok">définie dans <code>${p.urlVar}</code></span> <span class="muted">(adresse interne permise)</span>`
            : `<span class="muted">absente</span>`;
        parts.push(
          `<p>URL : ${urlStatus}</p>` +
            `<form method="post" action="/app/providers/${p.id}/endpoint">${csrfField(csrf)}` +
            `<label for="u-${p.id}">URL de l'API compatible OpenAI (ex. <code>https://ollama.exemple.fr/v1</code>), exposée par un tunnel ou un reverse proxy</label>` +
            `<input id="u-${p.id}" name="url" type="url" size="60" required maxlength="500" placeholder="https://…/v1">` +
            `<label for="h-${p.id}">En-têtes d'authentification en JSON (facultatif, ex. jeton Cloudflare Access)</label>` +
            `<input id="h-${p.id}" name="headers" type="password" autocomplete="off" size="60" maxlength="4000" placeholder='{"CF-Access-Client-Id":"…","CF-Access-Client-Secret":"…"}'> ` +
            `<button type="submit">Enregistrer</button></form>` +
            (siteUrl ? `<form method="post" action="/app/providers/${p.id}/endpoint/delete">${csrfField(csrf)}<button type="submit" class="secondary">Retirer l'URL du site</button></form>` : "") +
            `<p class="muted">Localhost, adresses privées (réseau local, Tailscale), lien local et métadonnées sont refusés, vérifiés à chaque appel ; une redirection n'est pas suivie.` +
            (admin ? ` Pour un serveur du réseau interne, utilisez <code>${p.urlVar}</code> dans <code>.env</code>.` : "") +
            `</p>`,
        );
      }
      {
        const modelVar = p.modelVar;
        const siteModel = deps.secrets.get(secretFor(req, p.id, "model"));
        const envModel = env[modelVar];
        const current = siteModel
          ? `<code>${esc(siteModel)}</code> <span class="muted">(choisi sur le site)</span>`
          : envModel
            ? `<code>${esc(envModel)}</code> <span class="muted">(valeur par défaut, <code>${modelVar}</code>)</span>`
            : `<span class="error">aucun : choisissez-en un</span>`;
        parts.push(
          `<p>Modèle : ${current}</p>` +
            `<form method="post" action="/app/providers/${p.id}/model">${csrfField(csrf)}` +
            `<label for="m-${p.id}">Modèle (vide = valeur par défaut)</label>` +
            `<input id="m-${p.id}" name="model" maxlength="200" value="${esc(siteModel ?? "")}" placeholder="${esc(envModel ?? "")}"> ` +
            `<button type="submit">Enregistrer</button></form>`,
        );
      }
      return `<div class="card"><h2>${label}</h2>${parts.join("")}</div>`;
    }).join("");
    const saved = ctx.orders.saved(admin ? null : req.user.id);
    const effective = saved ?? [...PROVIDER_IDS];
    const usable = new Set(ctx.credentials.providers(admin ? null : req.user.id, PROVIDER_IDS).map((p) => p.id));
    return (
      notice +
      (admin
        ? `<p>Réglages de l'instance, utilisés pour les dépôts des administrateurs et ceux qui ne sont rattachés à aucun compte. `
        : `<p>Vos réglages, utilisés pour les revues de vos dépôts. Pour l'abonnement Claude, lancez <code>claude setup-token</code> sur votre machine et collez le jeton. `) +
      `Clés, URL et en-têtes sont chiffrés en base (AES-256-GCM) ; une clé n'est jamais réaffichée.</p>` +
      `<div class="card"><h2>Ordre de repli par défaut</h2>` +
      `<p>Fournisseurs essayés dans cet ordre pour ${admin ? "les dépôts de l'instance" : "vos dépôts"}, sauf ordre propre à un dépôt (page Dépôts). ` +
      `Actuellement : ${effective.map((id) => `<code>${esc(id)}</code>${usable.has(id) ? "" : ' <span class="muted">(non configuré)</span>'}`).join(" → ")}` +
      `${saved ? "" : ' <span class="muted">(par défaut : tous, ceux sans clé sont sautés)</span>'}.</p>` +
      `<form method="post" action="/app/providers/order">${csrfField(csrf)}<label for="order">Identifiants séparés par des espaces ou des virgules (vide = tous)</label>` +
      `<input id="order" name="order" size="60" value="${esc(saved?.join(" ") ?? "")}" placeholder="${esc(PROVIDER_IDS.join(" "))}"> ` +
      `<button type="submit">Enregistrer</button></form></div>` +
      rows
    );
  };

  const show = (req: unknown, reply: Parameters<typeof render>[0], notice = "", status = 200) =>
    render(reply, "Fournisseurs d'IA", page(req as AuthedRequest, notice), req as AuthedRequest, { status });
  const error = (msg: string) => `<p class="error">${esc(msg)}</p>`;

  app.get("/app/providers", { preHandler: ctx.requireAuth }, async (req, reply) => show(req, reply));

  app.post("/app/providers/order", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const r = req as AuthedRequest;
    const { order, error: err } = parseOrder(String((req.body as { order?: unknown }).order ?? ""));
    if (err) return show(req, reply, error(err), 400);
    ctx.orders.save(r.user.role === "admin" ? null : r.user.id, order ?? null);
    req.log.info({ login: r.session.login }, "ordre des fournisseurs enregistré");
    return show(req, reply, `<p class="ok">Ordre enregistré.</p>`);
  });

  for (const p of KNOWN_PROVIDERS) {
    app.post(`/app/providers/${p.id}`, { preHandler: ctx.requireAuth }, async (req, reply) => {
      const key = String((req.body as { key?: unknown }).key ?? "").trim();
      if (key.length < 8 || key.length > 1000 || /\s/.test(key)) return show(req, reply, error("Clé invalide."), 400);
      const r = req as AuthedRequest;
      deps.secrets.set(secretFor(r, p.id), key);
      req.log.info({ provider: p.id, login: r.session.login, scope: r.user.role === "admin" ? "instance" : "compte" }, "clé de fournisseur enregistrée");
      return show(req, reply, `<p class="ok">Clé enregistrée.</p>`);
    });
    app.post(`/app/providers/${p.id}/delete`, { preHandler: ctx.requireAuth }, async (req, reply) => {
      deps.secrets.delete(secretFor(req as AuthedRequest, p.id));
      req.log.info({ provider: p.id, login: (req as AuthedRequest).session.login }, "clé de fournisseur retirée");
      return reply.redirect("/app/providers");
    });
    app.post(`/app/providers/${p.id}/model`, { preHandler: ctx.requireAuth }, async (req, reply) => {
      const model = String((req.body as { model?: unknown }).model ?? "").trim();
      const r = req as AuthedRequest;
      if (model && !MODEL.test(model)) return show(req, reply, error("Modèle : lettres, chiffres et ._:/@+- seulement, 200 caractères au plus."), 400);
      if (model) deps.secrets.set(secretFor(r, p.id, "model"), model);
      else deps.secrets.delete(secretFor(r, p.id, "model"));
      req.log.info({ provider: p.id, login: r.session.login }, "modèle de fournisseur enregistré");
      return show(req, reply, `<p class="ok">Modèle enregistré.</p>`);
    });
    if (!("urlVar" in p)) continue;
    app.post(`/app/providers/${p.id}/endpoint`, { preHandler: ctx.requireAuth }, async (req, reply) => {
      const body = req.body as { url?: unknown; headers?: unknown };
      const url = String(body.url ?? "").trim();
      const r = req as AuthedRequest;
      const problem = url.length > 500 ? "URL trop longue" : publicUrlProblem(url);
      if (problem) return show(req, reply, error(`URL refusée : ${problem}.`), 400);
      const { headers, error: err } = parseHeaders(String(body.headers ?? ""));
      if (err) return show(req, reply, error(err), 400);
      deps.secrets.setMany({ [secretFor(r, p.id, "url")]: url, ...(headers ? { [secretFor(r, p.id, "headers")]: JSON.stringify(headers) } : {}) });
      if (!headers) deps.secrets.delete(secretFor(r, p.id, "headers"));
      req.log.info({ provider: p.id, login: r.session.login }, "URL de fournisseur enregistrée");
      return show(req, reply, `<p class="ok">URL enregistrée.</p>`);
    });
    app.post(`/app/providers/${p.id}/endpoint/delete`, { preHandler: ctx.requireAuth }, async (req, reply) => {
      const r = req as AuthedRequest;
      deps.secrets.delete(secretFor(r, p.id, "url"));
      deps.secrets.delete(secretFor(r, p.id, "headers"));
      req.log.info({ provider: p.id, login: r.session.login }, "URL de fournisseur retirée");
      return reply.redirect("/app/providers");
    });
  }
}
