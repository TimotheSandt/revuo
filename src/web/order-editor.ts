import { badge, esc } from "./html.js";

/** Opérations sur un ordre de fournisseurs : monter, descendre, retirer, ajouter en fin, placer en tête. */
export type OrderOp = "up" | "down" | "remove" | "add" | "top";
const OPS: readonly string[] = ["up", "down", "remove", "add", "top"];
export const isOrderOp = (op: unknown): op is OrderOp => typeof op === "string" && OPS.includes(op);

/**
 * Applique une opération à un ordre (sans le modifier) ; `outside` : identifiants qu'on peut y ajouter.
 * Retourne le nouvel ordre, ou un message d'erreur.
 */
export function applyOrderOp(order: readonly string[], outside: readonly string[], id: string, op: OrderOp): string[] | { error: string } {
  const list = [...order];
  const n = list.indexOf(id);
  if (op === "add") {
    if (!outside.includes(id) || n >= 0) return { error: "Fournisseur inconnu ou déjà dans l'ordre." };
    list.push(id);
  } else if (op === "top") {
    if (n < 0 && !outside.includes(id)) return { error: "Fournisseur inconnu." };
    if (n >= 0) list.splice(n, 1);
    list.unshift(id);
  } else if (n < 0) return { error: "Fournisseur absent de l'ordre." };
  else if (op === "up" && n > 0) [list[n - 1], list[n]] = [list[n]!, list[n - 1]!];
  else if (op === "down" && n < list.length - 1) [list[n + 1], list[n]] = [list[n]!, list[n + 1]!];
  else if (op === "remove") list.splice(n, 1);
  return list;
}

/** Bouton d'une opération : formulaire à part (ordre du compte) ou bouton du formulaire englobant (dépôt). */
export type OrderButton = (id: string, op: OrderOp, label: string, disabled: boolean, cls: string) => string;

/**
 * WEB-13 : éditeur d'un ordre de fournisseurs, partagé par l'ordre de repli du compte et l'ordre personnalisé d'un dépôt.
 * Liste numérotée (nom lisible, monter, descendre, retirer), puis les fournisseurs disponibles en puces à ajouter.
 */
export function orderEditor(o: {
  inOrder: readonly string[];
  outside: readonly string[];
  /** Nom affiché d'un identifiant. */
  name: (id: string) => string;
  /** Identifiants sans fournisseur utilisable : signalés « non configuré ». */
  unusable?: (id: string) => boolean;
  button: OrderButton;
  empty: string;
  outsideHint: string;
}): string {
  const list = o.inOrder.length
    ? `<ol class="order">${o.inOrder
        .map(
          (id, n) =>
            `<li><span class="grow"><strong>${esc(o.name(id))}</strong>${o.unusable?.(id) ? ` ${badge("non configuré", "warn")}` : ""}</span>` +
            o.button(id, "up", `Monter ${o.name(id)}`, n === 0, "secondary small") +
            o.button(id, "down", `Descendre ${o.name(id)}`, n === o.inOrder.length - 1, "secondary small") +
            o.button(id, "remove", "Retirer de l'ordre", false, "link") +
            `</li>`,
        )
        .join("")}</ol>`
    : `<p class="muted">${esc(o.empty)}</p>`;
  const chips = o.outside.length
    ? `<p class="hint">${esc(o.outsideHint)}</p><div class="chips">${o.outside.map((id) => o.button(id, "add", `+ ${o.name(id)}`, false, "chip")).join("")}</div>`
    : "";
  return list + chips;
}

/** Texte d'un bouton : flèche pour monter et descendre (libellé complet en titre), libellé sinon. */
export const opText = (op: OrderOp, label: string) => (op === "up" ? "↑" : op === "down" ? "↓" : esc(label));
