import { createHash } from "node:crypto";

/** Échappement HTML : toute donnée insérée dans une page passe par ici. */
export const esc = (s: string | number | null | undefined): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export interface LayoutUser {
  login: string;
  csrf: string;
  admin?: boolean;
  /** Chemin de la page affichée, pour marquer l'entrée du menu. */
  path?: string;
}

/** Champ caché portant le jeton CSRF de la session. */
export const csrfField = (csrf: string) => `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;

/** Pastille d'état : `ok` (vert), `off` (gris), `warn` (orange), `bad` (rouge), `accent` (pleine, ex. « Par défaut »). */
export const badge = (text: string, kind: "ok" | "off" | "warn" | "bad" | "accent" = "off") => `<span class="badge ${kind}">${esc(text)}</span>`;

/**
 * Interrupteur sans script : un bouton de formulaire qui envoie l'état inverse (`name=on|off`).
 * `aria-pressed` porte l'état pour les lecteurs d'écran.
 */
export function toggleForm(action: string, csrf: string, on: boolean, label: string, name = "enabled"): string {
  return (
    `<form method="post" action="${esc(action)}" class="inline">${csrfField(csrf)}` +
    `<input type="hidden" name="${esc(name)}" value="${on ? "off" : "on"}">` +
    `<button type="submit" class="toggle" aria-pressed="${on}" title="${esc(label)}"><span class="track"><span class="thumb"></span></span>` +
    `<span class="sr">${esc(label)}</span></button></form>`
  );
}

const NAV: [string, string][] = [
  ["/app", "Tableau de bord"],
  ["/app/repos", "Dépôts"],
  ["/app/providers", "Fournisseurs"],
  ["/app/reviews", "Historique"],
  ["/app/usage", "Coûts"],
  ["/app/sharing", "Partages"],
  ["/app/security", "Sécurité"],
];

const ADMIN_NAV: [string, string][] = [["/app/admin/users", "Comptes"]];

/** Entrée active : la page elle-même, ou une sous-page (sauf le tableau de bord, préfixe de tout). */
const isCurrent = (href: string, path: string | undefined) =>
  path !== undefined && (path === href || (href !== "/app" && path.startsWith(`${href}/`)));

/** Gabarit commun des pages du site. Aucun script ni style en ligne (CSP stricte). */
export function layout(title: string, body: string, user?: LayoutUser, opts: { scripts?: string[] } = {}): string {
  const scripts = (opts.scripts ?? []).map((s) => `<script src="${esc(s)}" defer></script>`).join("");
  const head =
    `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>${esc(title)} · Revuo</title>` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/static/app.css?v=${CSS_VERSION}">${scripts}</head>`;
  const brand = `<a class="brand" href="/app">Revuo</a>`;
  if (!user) {
    return `${head}<body class="guest"><main class="guest-card">${brand}<h1>${esc(title)}</h1>${body}</main></body></html>`;
  }
  const links = [...NAV, ...(user.admin ? ADMIN_NAV : [])]
    .map(([href, label]) => `<a href="${href}"${isCurrent(href, user.path) ? ' aria-current="page"' : ""}>${label}</a>`)
    .join("");
  return (
    `${head}<body><div class="shell"><aside class="side">${brand}<nav aria-label="Menu">${links}</nav>` +
    `<div class="who"><strong>${esc(user.login)}</strong>` +
    `<form method="post" action="/logout" class="inline">${csrfField(user.csrf)}<button type="submit" class="link">Déconnexion</button></form></div></aside>` +
    `<main><h1>${esc(title)}</h1>${body}</main></div></body></html>`
  );
}

export const CSS = `
@font-face{font-family:"Newsreader";src:url(/static/fonts/newsreader.woff2) format("woff2");font-weight:200 800;font-style:normal;font-display:swap}
@font-face{font-family:"Plus Jakarta Sans";src:url(/static/fonts/jakarta.woff2) format("woff2");font-weight:200 800;font-style:normal;font-display:swap}
:root{color-scheme:light dark;--fg:#1d2625;--bg:#f2f4f3;--panel:#fff;--muted:#56625f;--line:#e3e9e7;--soft:#f6f8f7;
--accent:#0b6b58;--accent-hover:#095a4a;--accent-soft:#ddf1eb;--accent-fg:#0b5a4a;--on-accent:#fff;--banner-fg:#d6f0e8;
--bad:#9a3b12;--bad-soft:#fce3da;--ok:#0b5a4a;--ok-soft:#ddf1eb;--warn:#7a5200;--warn-soft:#fff0c7;--info:#33408a;--info-soft:#e6e9f7;
--radius:18px;--shadow:0 1px 2px rgba(20,40,35,.05),0 10px 28px -16px rgba(20,40,35,.16);
--serif:"Newsreader",Iowan Old Style,Georgia,serif;--sans:"Plus Jakarta Sans",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--monof:ui-monospace,SFMono-Regular,Menlo,monospace}
@media (prefers-color-scheme:dark){:root{--fg:#e7eeec;--bg:#111614;--panel:#1a201e;--muted:#a3b0ac;--line:#2a3330;--soft:#212826;
--accent:#5fc7a8;--accent-hover:#7fd6bc;--accent-soft:#173a31;--accent-fg:#8fe0c8;--on-accent:#0b1a16;--banner-fg:#0b2a22;
--bad:#f4a58a;--bad-soft:#3a1f16;--ok:#8fe0c8;--ok-soft:#173a31;--warn:#f2c86b;--warn-soft:#3a2e10;--info:#aab6f2;--info-soft:#22284a;--shadow:none}}
*{box-sizing:border-box}
body{margin:0;font-family:var(--sans);color:var(--fg);background:var(--bg);line-height:1.55;font-size:15px}
a{color:var(--accent)}a:hover{color:var(--accent-hover)}
h1,h2,.serif{font-family:var(--serif);font-weight:500;letter-spacing:-.015em}
h1{font-size:2.6rem;line-height:1.08;margin:.2rem 0 1rem}h2{font-size:1.4rem;line-height:1.25;margin:0 0 .5rem}h3{font-size:1rem;margin:0 0 .4rem}
h2.cap,.cap{font-family:var(--sans);font-size:.72rem;letter-spacing:.12em;text-transform:uppercase;font-weight:700;color:var(--accent-fg)}
.shell{display:flex;flex-wrap:wrap;gap:1.5rem;padding:1.25rem 1.5rem 3rem;min-height:100vh;align-items:flex-start}
.side{flex:1 1 13rem;max-width:15rem;position:sticky;top:1.25rem;display:flex;flex-direction:column;gap:.15rem;padding:1.3rem .75rem;background:var(--panel);border-radius:var(--radius);box-shadow:var(--shadow)}
.brand{display:block;font-family:var(--serif);font-size:1.75rem;font-weight:600;letter-spacing:-.01em;color:var(--fg);text-decoration:none;padding:0 .85rem 1rem}
.brand:hover{color:var(--fg)}
.side nav{display:flex;flex-direction:column;gap:.15rem}
.side nav a{display:block;color:var(--fg);text-decoration:none;font-size:.93rem;font-weight:500;padding:.6rem .85rem;border-radius:12px}
.side nav a:hover{background:var(--soft)}.side nav a[aria-current=page]{background:var(--accent-soft);color:var(--accent-fg);font-weight:700}
.who{margin-top:1.4rem;padding:.75rem .85rem;border-radius:14px;background:var(--soft);font-size:.85rem;display:flex;flex-direction:column;gap:.1rem}
.who strong{overflow:hidden;text-overflow:ellipsis}
main{flex:999 1 35rem;min-width:0;max-width:64rem;padding-top:1rem}
@media (max-width:760px){.shell{padding:.75rem;gap:.75rem}.side{position:static;max-width:none;flex-basis:100%;padding:.75rem}.side nav{flex-direction:row;overflow-x:auto;scrollbar-width:none}.side nav a{white-space:nowrap}.brand{padding:.2rem .6rem .6rem}.who{margin-top:.5rem;flex-direction:row;justify-content:space-between;align-items:center}h1{font-size:2rem}}
body.guest{display:grid;place-items:center;min-height:100vh;padding:1rem}
.guest-card{background:var(--panel);border-radius:22px;box-shadow:var(--shadow);padding:2.2rem;max-width:28rem;width:100%}
.guest-card .brand{padding:0}.guest-card h1{font-size:2rem;margin-top:1rem}
.card{background:var(--panel);border-radius:var(--radius);box-shadow:var(--shadow);padding:1.4rem 1.6rem;margin:0 0 1.5rem}
.card>:last-child{margin-bottom:0}
.card-head{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:1rem;margin-bottom:.6rem}
.card-head h2{margin:0}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(22rem,100%),1fr));gap:1.25rem;margin-bottom:1.5rem}.grid .card{margin:0}
.cols{display:flex;flex-wrap:wrap;gap:1.5rem;align-items:flex-start;margin-bottom:1.5rem}.cols>.wide{flex:999 1 30rem;min-width:0}.cols>.narrow{flex:1 1 16rem;min-width:0}.cols .card{margin:0}
.cols>.narrow{display:flex;flex-direction:column;gap:1.5rem}
.toolbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.75rem;margin:0 0 1.25rem}
.actions{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem;margin-top:1rem}
.lead{color:var(--muted);margin:-.4rem 0 1.6rem;max-width:42rem;font-size:1rem}
.summary{font-family:var(--serif);font-size:1.75rem;line-height:1.5;margin:0;max-width:52rem}
.hl{border-radius:10px;padding:0 .45rem;font-weight:600;background:var(--accent-soft);color:var(--accent-fg);white-space:nowrap}
.hl.bad{background:var(--bad-soft);color:var(--bad)}.hl.info{background:var(--info-soft);color:var(--info)}
table{border-collapse:collapse;width:100%;margin:0 0 1rem}
th,td{border-bottom:1px solid var(--line);padding:.7rem .8rem;text-align:left;vertical-align:middle}
thead th{font-size:.72rem;text-transform:uppercase;letter-spacing:.1em;color:var(--accent-fg);font-weight:700;border-bottom-width:1px}
tbody tr:last-child td{border-bottom:0}
.table-card{padding:.4rem .6rem;overflow-x:auto}.table-card table{margin:0}.table-card>h2{padding:.8rem .8rem .2rem;margin:0}
input,select,textarea{font:inherit;padding:.55rem .8rem;border:1px solid var(--line);border-radius:12px;background:var(--panel);color:inherit;max-width:100%}
input:focus,select:focus,textarea:focus,button:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
input[size],input[type=url],input[type=password],input:not([type]){width:100%}
textarea{width:100%;min-height:7rem}
label{display:block;margin:.9rem 0 .3rem;font-weight:600;font-size:.9rem}
label.check{display:flex;align-items:center;gap:.5rem;font-weight:500}
.hint{color:var(--muted);font-size:.88rem;margin:.3rem 0 0}
button,.button{display:inline-flex;align-items:center;justify-content:center;gap:.4rem;font:inherit;font-weight:700;font-size:.9rem;min-height:2.6rem;padding:.5rem 1.25rem;border-radius:999px;border:0;background:var(--accent);color:var(--on-accent);cursor:pointer;text-decoration:none;line-height:1.3}
button:hover,.button:hover{background:var(--accent-hover);color:var(--on-accent)}
button.secondary,.button.secondary{background:var(--soft);color:var(--fg);box-shadow:inset 0 0 0 1px var(--line)}
button.secondary:hover,.button.secondary:hover{background:var(--line);color:var(--fg)}
button.danger,.button.danger{background:transparent;color:var(--bad);box-shadow:inset 0 0 0 1px var(--line)}
button.danger:hover{background:var(--bad-soft)}
button.small,.button.small{min-height:2.1rem;padding:.3rem .9rem;font-size:.83rem}
button.link{background:none;color:var(--muted);padding:0;min-height:0;font-weight:600;box-shadow:none}button.link:hover{color:var(--fg);background:none}
button:disabled{opacity:.4;cursor:default}
form.inline{display:inline}.muted{color:var(--muted)}span.error,.error{color:var(--bad)}span.ok,.ok{color:var(--ok)}
p.ok,p.error,p.warn{padding:.8rem 1rem;border-radius:14px}
p.ok{background:var(--ok-soft)}p.error{background:var(--bad-soft)}p.warn{background:var(--warn-soft);color:var(--warn)}
pre.error{background:var(--bad-soft);padding:.8rem;border-radius:12px}
.badge{display:inline-flex;align-items:center;font-size:.75rem;font-weight:700;padding:.12rem .65rem;border-radius:999px;background:var(--soft);color:var(--muted);white-space:nowrap;box-shadow:inset 0 0 0 1px var(--line)}
.badge.ok{background:var(--ok-soft);color:var(--ok);box-shadow:none}.badge.warn{background:var(--warn-soft);color:var(--warn);box-shadow:none}.badge.bad{background:var(--bad-soft);color:var(--bad);box-shadow:none}
.badge.accent{background:var(--accent);color:var(--on-accent);box-shadow:none}
code{font-family:var(--monof);font-size:.86em;background:var(--soft);padding:.08rem .35rem;border-radius:6px}
pre{white-space:pre-wrap;word-break:break-word;background:var(--soft);padding:.8rem;border-radius:12px}.num{text-align:right;font-variant-numeric:tabular-nums}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.toggle{background:none;border:0;padding:.2rem;min-height:0;display:inline-flex;vertical-align:middle;box-shadow:none}.toggle:hover{background:none}
.track{position:relative;display:inline-block;width:2.75rem;height:1.6rem;border-radius:999px;background:#ccd5d2;transition:background .15s}
.thumb{position:absolute;top:.2rem;left:.2rem;width:1.2rem;height:1.2rem;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.25);transition:left .15s}
.toggle[aria-pressed=true] .track{background:var(--accent)}.toggle[aria-pressed=true] .thumb{left:1.35rem}
.switch-row{display:flex;align-items:center;justify-content:space-between;gap:1rem}.switch-row>div{min-width:0}
.banner{background:var(--accent);color:var(--on-accent);box-shadow:none}.banner h2{color:var(--on-accent)}.banner .hint{color:var(--banner-fg)}
.banner .toggle[aria-pressed=true] .track{background:#7fd1b9}
.choices{display:grid;grid-template-columns:repeat(auto-fill,minmax(15rem,1fr));gap:1rem;margin:.5rem 0 1.5rem}
.choice{display:block;background:var(--panel);border-radius:var(--radius);padding:1.1rem 1.2rem;color:var(--fg);text-decoration:none;box-shadow:var(--shadow);border:1.5px solid transparent}
.choice:hover{border-color:var(--accent);color:var(--fg)}.choice strong{display:block;font-family:var(--serif);font-size:1.2rem;font-weight:500;margin-bottom:.2rem}.choice span{color:var(--muted);font-size:.88rem}
.choice.disabled{opacity:.55;pointer-events:none}
.mono{display:inline-grid;place-items:center;width:2.6rem;height:2.6rem;border-radius:12px;font:600 1.25rem var(--serif);flex:none;background:var(--soft);color:var(--fg)}
.mono.claude-subscription,.mono.claude-api{background:#fbe3d6;color:#9a3b12}.mono.ollama{background:#e4e7eb;color:#2a3138}.mono.mistral{background:#fff0c7;color:#7a5200}.mono.gemini{background:#e6e9f7;color:#33408a}.mono.openai,.mono.openrouter,.mono.openai-compatible{background:#ddf1eb;color:#0b5a4a}
.prov-title{display:flex;align-items:center;gap:.85rem;min-width:0}.prov-title h2{margin:0}
dl.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(8rem,1fr));gap:.5rem;margin:.9rem 0 0}
dl.tiles div{background:var(--soft);border-radius:12px;padding:.55rem .75rem;min-width:0}dl.tiles dt{font-size:.75rem;color:var(--muted)}dl.tiles dd{margin:0;font-weight:700;overflow-wrap:anywhere}dl.tiles code{background:none;padding:0;font-size:.85em}
ol.order{list-style:none;padding:0;margin:.75rem 0;counter-reset:o;display:flex;flex-direction:column;gap:.5rem}
ol.order li{counter-increment:o;display:flex;align-items:center;gap:.75rem;padding:.6rem .8rem;border-radius:14px;background:var(--soft)}
ol.order li::before{content:counter(o);font:500 1.6rem/1 var(--serif);color:var(--accent);min-width:1.4rem;text-align:center}
ol.order .grow{flex:1;min-width:0}
.chips{display:flex;flex-wrap:wrap;gap:.5rem;margin:.5rem 0 1rem}
button.chip{min-height:2.1rem;padding:.3rem .95rem;font-size:.85rem;font-weight:600;background:var(--panel);color:var(--fg);box-shadow:inset 0 0 0 1.5px var(--line)}button.chip:hover{box-shadow:inset 0 0 0 1.5px var(--accent);color:var(--accent-fg);background:var(--accent-soft)}
ul.reviews{list-style:none;margin:.4rem 0 0;padding:0}
ul.reviews li{display:flex;flex-wrap:wrap;align-items:center;gap:.4rem 1rem;padding:.85rem 0;border-top:1px solid var(--line)}
ul.reviews li:first-child{border-top:0}
ul.reviews .what{flex:1 1 16rem;min-width:0}ul.reviews .what a{font-family:var(--serif);font-size:1.15rem;color:var(--fg);text-decoration:none}ul.reviews .what a:hover{color:var(--accent)}
ul.reviews .meta{font-size:.83rem;color:var(--muted)}
dl.kv{display:grid;grid-template-columns:max-content 1fr;gap:.4rem 1rem;margin:.5rem 0}dl.kv dt{color:var(--muted)}dl.kv dd{margin:0}
details>summary{cursor:pointer;font-weight:700;margin:.2rem 0}details[open]>summary{margin-bottom:.8rem}
.sev{display:flex;flex-wrap:wrap;gap:.3rem;margin-top:.3rem}td .sev{margin:0}
ul.findings{list-style:none;padding:0;margin:0}ul.findings li.card{padding:1rem 1.3rem;margin-bottom:.8rem}
.finding-head{display:flex;align-items:center;flex-wrap:wrap;gap:.6rem}ul.findings .meta{font-size:.83rem;color:var(--muted);margin:.3rem 0 .5rem}
ul.findings details>summary{display:inline-flex;font-size:.85rem;padding:.25rem .9rem;border-radius:999px;background:var(--soft);box-shadow:inset 0 0 0 1px var(--line)}
ul.findings details>summary:hover{background:var(--line)}ul.findings pre code{background:none;padding:0}
.repo-name{font-family:var(--serif);font-size:1.12rem;color:var(--fg);text-decoration:none}.repo-name:hover{color:var(--accent)}
`;

/**
 * Empreinte de la feuille de style, ajoutée à son URL : un changement de style change l'adresse,
 * donc ni le navigateur ni un proxy (Cloudflare met les .css en cache) ne servent l'ancienne version.
 */
export const CSS_VERSION = createHash("sha256").update(CSS).digest("hex").slice(0, 12);
