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

/** Pastille d'état : `ok` (vert), `off` (gris), `warn` (orange), `bad` (rouge). */
export const badge = (text: string, kind: "ok" | "off" | "warn" | "bad" = "off") => `<span class="badge ${kind}">${esc(text)}</span>`;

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
    `<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/static/app.css">${scripts}</head>`;
  const brand = `<a class="brand" href="/app"><span class="logo" aria-hidden="true">R</span>Revuo</a>`;
  if (!user) {
    return `${head}<body class="guest"><main class="guest-card">${brand}<h1>${esc(title)}</h1>${body}</main></body></html>`;
  }
  const links = [...NAV, ...(user.admin ? ADMIN_NAV : [])]
    .map(([href, label]) => `<a href="${href}"${isCurrent(href, user.path) ? ' aria-current="page"' : ""}>${label}</a>`)
    .join("");
  return (
    `${head}<body><header class="topbar">${brand}<div class="who"><span class="muted">${esc(user.login)}</span>` +
    `<form method="post" action="/logout" class="inline">${csrfField(user.csrf)}<button type="submit" class="link">Déconnexion</button></form></div></header>` +
    `<div class="shell"><nav class="side" aria-label="Menu">${links}</nav>` +
    `<main><h1>${esc(title)}</h1>${body}</main></div></body></html>`
  );
}

export const CSS = `
:root{color-scheme:light dark;--fg:#18181b;--bg:#f6f7f9;--panel:#fff;--muted:#6b7280;--line:#e4e6eb;--soft:#f1f3f6;
--accent:#4f46e5;--accent-soft:#eef0ff;--on-accent:#fff;--bad:#c62828;--bad-soft:#fdecec;--ok:#15803d;--ok-soft:#e8f6ec;--warn:#b45309;--warn-soft:#fdf3e2;
--radius:10px;--shadow:0 1px 2px rgba(16,24,40,.05),0 1px 3px rgba(16,24,40,.06)}
@media (prefers-color-scheme:dark){:root{--fg:#ececf1;--bg:#0f1115;--panel:#171a21;--muted:#9aa1ad;--line:#272b34;--soft:#1d2129;
--accent:#8b8cf8;--accent-soft:#23254a;--on-accent:#0b0c1a;--bad:#f87171;--bad-soft:#3a1717;--ok:#4ade80;--ok-soft:#14301e;--warn:#fbbf24;--warn-soft:#3a2c0f;--shadow:none}}
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--fg);background:var(--bg);line-height:1.55;font-size:15px}
a{color:var(--accent)}a:hover{text-decoration:none}
h1{font-size:1.6rem;margin:.2rem 0 1.2rem;letter-spacing:-.01em}h2{font-size:1.1rem;margin:0 0 .6rem}h3{font-size:1rem;margin:0 0 .4rem}
.topbar{position:sticky;top:0;z-index:2;display:flex;align-items:center;justify-content:space-between;gap:1rem;padding:.6rem 1.25rem;background:var(--panel);border-bottom:1px solid var(--line)}
.brand{display:inline-flex;align-items:center;gap:.5rem;font-weight:700;font-size:1.05rem;color:var(--fg);text-decoration:none}
.logo{display:inline-grid;place-items:center;width:1.8rem;height:1.8rem;border-radius:8px;background:var(--accent);color:var(--on-accent);font-weight:800}
.who{display:flex;align-items:center;gap:.9rem}
.shell{display:grid;grid-template-columns:13rem minmax(0,1fr);min-height:calc(100vh - 3.2rem)}
.side{display:flex;flex-direction:column;gap:.15rem;padding:1rem .75rem;border-right:1px solid var(--line);background:var(--panel)}
.side a{color:var(--fg);text-decoration:none;padding:.45rem .7rem;border-radius:8px}
.side a:hover{background:var(--soft)}.side a[aria-current=page]{background:var(--accent-soft);color:var(--accent);font-weight:600}
main{padding:1.5rem 2rem 3rem;max-width:68rem;width:100%}
@media (max-width:760px){.shell{grid-template-columns:minmax(0,1fr)}.side{flex-direction:row;overflow-x:auto;scrollbar-width:none;border-right:0;border-bottom:1px solid var(--line);padding:.5rem}.side a{white-space:nowrap}main{padding:1rem}}
body.guest{display:grid;place-items:center;min-height:100vh;padding:1rem}
.guest-card{background:var(--panel);border:1px solid var(--line);border-radius:14px;box-shadow:var(--shadow);padding:2rem;max-width:28rem;width:100%}
.guest-card h1{margin-top:1.2rem}
.card{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow);padding:1.1rem 1.25rem;margin:0 0 1rem}
.card>:last-child{margin-bottom:0}
.card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:1rem;margin-bottom:.4rem}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(19rem,1fr));gap:1rem;margin-bottom:1rem}.grid .card{margin:0}
.toolbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.75rem;margin:0 0 1rem}
.actions{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem;margin-top:.75rem}
.lead{color:var(--muted);margin:-.6rem 0 1.2rem;max-width:48rem}
table{border-collapse:collapse;width:100%;margin:0 0 1rem;background:var(--panel)}
th,td{border-bottom:1px solid var(--line);padding:.55rem .7rem;text-align:left;vertical-align:middle}
thead th{font-size:.8rem;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);font-weight:600;background:var(--soft)}
.card table{background:transparent}.table-card{padding:0;overflow-x:auto}.table-card table{margin:0}.table-card tr:last-child td{border-bottom:0}
input,select,textarea{font:inherit;padding:.5rem .65rem;border:1px solid var(--line);border-radius:8px;background:var(--panel);color:inherit;max-width:100%}
input:focus,select:focus,textarea:focus,button:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
input[size],input[type=url],input[type=password],input:not([type]){width:100%}
textarea{width:100%;min-height:7rem}
label{display:block;margin:.85rem 0 .3rem;font-weight:600;font-size:.92rem}
label.check{display:flex;align-items:center;gap:.5rem;font-weight:500}
.hint{color:var(--muted);font-size:.88rem;margin:.3rem 0 0}
button,.button{display:inline-flex;align-items:center;gap:.4rem;font:inherit;font-weight:600;font-size:.92rem;padding:.5rem 1rem;border-radius:8px;border:1px solid var(--accent);background:var(--accent);color:var(--on-accent);cursor:pointer;text-decoration:none;line-height:1.3}
button:hover,.button:hover{filter:brightness(1.07)}
button.secondary,.button.secondary{background:var(--panel);color:var(--fg);border-color:var(--line)}
button.secondary:hover,.button.secondary:hover{background:var(--soft);filter:none}
button.danger,.button.danger{background:var(--panel);color:var(--bad);border-color:var(--line)}
button.danger:hover{background:var(--bad-soft);filter:none}
button.small,.button.small{padding:.3rem .65rem;font-size:.85rem}
button.link{background:none;border:none;color:var(--muted);padding:0;font-weight:500}button.link:hover{color:var(--fg)}
button:disabled{opacity:.45;cursor:default}
form.inline{display:inline}.muted{color:var(--muted)}span.error,.error{color:var(--bad)}span.ok,.ok{color:var(--ok)}
p.ok,p.error,p.warn{padding:.65rem .9rem;border-radius:8px;border:1px solid transparent}
p.ok{background:var(--ok-soft);border-color:color-mix(in srgb,var(--ok) 25%,transparent)}
p.error{background:var(--bad-soft);border-color:color-mix(in srgb,var(--bad) 25%,transparent)}
p.warn{background:var(--warn-soft);color:var(--warn)}
pre.error{background:var(--bad-soft);padding:.75rem;border-radius:8px}
.badge{display:inline-block;font-size:.78rem;font-weight:600;padding:.1rem .55rem;border-radius:999px;background:var(--soft);color:var(--muted);white-space:nowrap}
.badge.ok{background:var(--ok-soft);color:var(--ok)}.badge.warn{background:var(--warn-soft);color:var(--warn)}.badge.bad{background:var(--bad-soft);color:var(--bad)}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.88em;background:var(--soft);padding:.05rem .3rem;border-radius:4px}
pre{white-space:pre-wrap;word-break:break-word;background:var(--soft);padding:.75rem;border-radius:8px}.num{text-align:right;font-variant-numeric:tabular-nums}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.toggle{background:none;border:0;padding:.2rem;display:inline-flex;vertical-align:middle}.toggle:hover{filter:none}
.track{position:relative;display:inline-block;width:2.5rem;height:1.4rem;border-radius:999px;background:var(--line);transition:background .15s}
.thumb{position:absolute;top:.2rem;left:.2rem;width:1rem;height:1rem;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.3);transition:left .15s}
.toggle[aria-pressed=true] .track{background:var(--ok)}.toggle[aria-pressed=true] .thumb{left:1.3rem}
.switch-row{display:flex;align-items:center;justify-content:space-between;gap:1rem}.switch-row>div{min-width:0}
.choices{display:grid;grid-template-columns:repeat(auto-fill,minmax(15rem,1fr));gap:.75rem;margin:.5rem 0 1rem}
.choice{display:block;background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);padding:.9rem 1rem;color:var(--fg);text-decoration:none;box-shadow:var(--shadow)}
.choice:hover{border-color:var(--accent)}.choice strong{display:block;margin-bottom:.2rem}.choice span{color:var(--muted);font-size:.88rem}
.choice.disabled{opacity:.55;pointer-events:none}
ol.order{list-style:none;padding:0;margin:.5rem 0;counter-reset:o}
ol.order li{counter-increment:o;display:flex;align-items:center;gap:.6rem;padding:.45rem .2rem;border-bottom:1px solid var(--line)}
ol.order li:last-child{border-bottom:0}ol.order li::before{content:counter(o);display:inline-grid;place-items:center;width:1.5rem;height:1.5rem;border-radius:50%;background:var(--soft);font-size:.8rem;font-weight:700;color:var(--muted)}
ol.order .grow{flex:1}
dl.kv{display:grid;grid-template-columns:max-content 1fr;gap:.35rem 1rem;margin:.5rem 0}dl.kv dt{color:var(--muted)}dl.kv dd{margin:0}
details>summary{cursor:pointer;font-weight:600;margin:.5rem 0}
.repo-name{font-weight:600}
`;
