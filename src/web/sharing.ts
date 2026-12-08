import type { FastifyInstance } from "fastify";
import { type Limits, type MonthUsage, ShareError } from "../accounts/shares.js";
import { csrfField, esc } from "./html.js";
import type { AuthedRequest, WebContext } from "./index.js";

const LOGIN = /^[a-z0-9](?:[a-z0-9-]{0,38})$/;

/** Limites saisies : champ vide = sans limite. */
export function parseLimits(body: Record<string, unknown>): { limits?: Limits; errors: string[] } {
  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : "").trim().replace(",", ".");
  const errors: string[] = [];
  const calls = str("max_calls");
  const cost = str("max_cost_usd");
  const maxCalls = calls === "" ? null : Number(calls);
  const maxCostUsd = cost === "" ? null : Number(cost);
  if (maxCalls !== null && (!Number.isInteger(maxCalls) || maxCalls < 0 || maxCalls > 1_000_000)) errors.push("Nombre d'appels : entier entre 0 et 1 000 000.");
  if (maxCostUsd !== null && (!Number.isFinite(maxCostUsd) || maxCostUsd < 0 || maxCostUsd > 100_000)) errors.push("Coût : nombre entre 0 et 100 000.");
  return errors.length ? { errors } : { errors, limits: { maxCalls, maxCostUsd } };
}

const fmtLimits = (l: Limits) =>
  [l.maxCalls === null ? "appels illimités" : `${l.maxCalls} appel(s)`, l.maxCostUsd === null ? "coût illimité" : `${l.maxCostUsd.toFixed(2)} $`].join(", ");
const fmtUsage = (u: MonthUsage) => `${u.calls} appel(s), ${u.costUsd.toFixed(2)} $`;
const limitInputs = (l?: Limits) =>
  `<label>Appels par mois <input name="max_calls" inputmode="numeric" size="8" value="${l?.maxCalls ?? ""}" placeholder="illimité"></label>` +
  `<label>Coût estimé par mois, en dollars <input name="max_cost_usd" inputmode="decimal" size="8" value="${l?.maxCostUsd ?? ""}" placeholder="illimité"></label>`;

/** USR-04 : limites pour soi, partages consentis et reçus. */
export function registerSharingPages(app: FastifyInstance, ctx: WebContext): void {
  const { render } = ctx;
  const shares = ctx.credentials.shares;

  const page = (req: AuthedRequest, notice = "") => {
    const csrf = req.session.csrf;
    const me = req.user;
    const admin = me.role === "admin";
    const self = shares.selfLimits(me.id);
    const given = shares
      .given(me.id)
      .map(
        (s) =>
          `<tr><td>${esc(s.granteeLogin)}</td><td>${esc(fmtLimits(s))}</td><td>${esc(fmtUsage(shares.shareUsage(s.id)))}</td><td>` +
          `<form method="post" action="/app/sharing/give" class="inline">${csrfField(csrf)}<input type="hidden" name="login" value="${esc(s.granteeLogin)}">${limitInputs(s)}` +
          ` <button type="submit" class="secondary">Modifier</button></form> ` +
          `<form method="post" action="/app/sharing/${s.id}/delete" class="inline">${csrfField(csrf)}<button type="submit" class="secondary">Arrêter le partage</button></form></td></tr>`,
      )
      .join("");
    const received = shares
      .received(me.id)
      .map(
        (s) =>
          `<tr><td>${esc(s.ownerLogin)}</td><td>${esc(fmtLimits(s))}</td><td>${esc(fmtUsage(shares.shareUsage(s.id)))}</td><td>` +
          `<form method="post" action="/app/sharing/${s.id}/delete" class="inline">${csrfField(csrf)}<button type="submit" class="secondary">Renoncer</button></form></td></tr>`,
      )
      .join("");
    const head = `<thead><tr><th>Compte</th><th>Limites du mois</th><th>Consommé ce mois</th><th></th></tr></thead>`;
    return (
      notice +
      `<p class="muted">Les limites portent sur le mois civil en cours (UTC). Un appel sans coût connu (abonnement Claude) ne compte que dans le nombre d'appels. ` +
      `Une limite est vérifiée avant chaque appel : le dernier appel du mois peut la dépasser.</p>` +
      `<div class="card"><h2>Vos limites</h2><p>Pour les revues de vos dépôts avec ${admin ? "les identifiants de l'instance" : "vos propres identifiants"}. ` +
      `Une fois atteintes, les identifiants partagés avec vous prennent le relais.</p>` +
      `<p>Consommé ce mois : ${esc(fmtUsage(shares.selfUsage(me.id)))}.</p>` +
      `<form method="post" action="/app/sharing/self">${csrfField(csrf)}${limitInputs(self)}<p><button type="submit">Enregistrer</button></p></form></div>` +
      `<div class="card"><h2>Partager ${admin ? "les identifiants de l'instance" : "vos identifiants"}</h2>` +
      `<p>Le compte choisi utilisera ${admin ? "les identifiants de l'instance" : "vos identifiants"} pour ses dépôts, après les siens, dans les limites fixées ici. ` +
      `Il ne voit jamais les clés.</p>` +
      `<form method="post" action="/app/sharing/give">${csrfField(csrf)}<label for="login">Login GitHub du compte</label>` +
      `<input id="login" name="login" required maxlength="39" autocomplete="off">${limitInputs()}<p><button type="submit">Partager</button></p></form>` +
      (given ? `<table>${head}<tbody>${given}</tbody></table>` : `<p class="muted">Aucun partage.</p>`) +
      `</div>` +
      `<div class="card"><h2>Partagés avec vous</h2>` +
      (received ? `<p>Essayés dans cet ordre, après vos propres identifiants.</p><table>${head}<tbody>${received}</tbody></table>` : `<p class="muted">Aucun.</p>`) +
      `</div>`
    );
  };

  const show = (req: AuthedRequest, reply: Parameters<typeof render>[0], notice = "", status = 200) =>
    render(reply, "Partages et limites", page(req, notice), req, { status });

  app.get("/app/sharing", { preHandler: ctx.requireAuth }, async (req, reply) => show(req as AuthedRequest, reply));

  app.post("/app/sharing/self", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const r = req as AuthedRequest;
    const { limits, errors } = parseLimits(req.body as Record<string, unknown>);
    if (!limits) return show(r, reply, `<p class="error">${errors.map(esc).join("<br>")}</p>`, 400);
    shares.setSelfLimits(r.user.id, limits);
    req.log.info({ login: r.user.login }, "limites personnelles enregistrées");
    return show(r, reply, `<p class="ok">Limites enregistrées.</p>`);
  });

  app.post("/app/sharing/give", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const r = req as AuthedRequest;
    const body = req.body as Record<string, unknown>;
    const login = String(body.login ?? "").trim().toLowerCase();
    const { limits, errors } = parseLimits(body);
    if (!LOGIN.test(login)) errors.push("Login GitHub invalide.");
    if (!limits || errors.length) return show(r, reply, `<p class="error">${errors.map(esc).join("<br>")}</p>`, 400);
    try {
      const s = shares.upsert(r.user.id, login, limits);
      req.log.info({ login: r.user.login, grantee: s.granteeLogin }, "partage d'identifiants enregistré");
      return show(r, reply, `<p class="ok">Partage avec ${esc(s.granteeLogin)} enregistré.</p>`);
    } catch (e) {
      if (e instanceof ShareError) return show(r, reply, `<p class="error">${esc(e.message)}</p>`, 400);
      throw e;
    }
  });

  app.post("/app/sharing/:id/delete", { preHandler: ctx.requireAuth }, async (req, reply) => {
    const r = req as AuthedRequest;
    const id = Number((req.params as { id: string }).id);
    if (!Number.isSafeInteger(id) || !shares.remove(id, r.user.id)) return show(r, reply, `<p class="error">Partage introuvable.</p>`, 404);
    req.log.info({ login: r.user.login, share: id }, "partage retiré");
    return show(r, reply, `<p class="ok">Partage retiré.</p>`);
  });
}
