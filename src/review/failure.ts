/**
 * Explication lisible d'un échec de revue, déduite du message enregistré (`reviews.error`).
 * Calculée à l'affichage : elle vaut aussi pour les échecs enregistrés avant son ajout.
 */
export interface FailureExplanation {
  /** Ce qui s'est passé, en une phrase. */
  reason: string;
  /** Ce que l'utilisateur peut faire. */
  hint: string;
}

const GITHUB_CALL = /^(?:GET|POST|PUT|PATCH|DELETE) (\S+) : (\d{3})\b/;
const TOKEN_REFUSED = /^jeton d'installation refusé(?: \(| : )(\d{3})/;
const PROVIDER_HTTP = /HTTP (\d{3})/;

function githubExplanation(status: number, path: string, text: string): FailureExplanation {
  const isDiff = /\/pulls\/\d+$/.test(path); // le 406 d'un diff incrémental (compare) ne fait pas échouer la revue
  if (status === 406 && isDiff) {
    return {
      reason: "GitHub refuse de rendre le diff de cette PR : elle dépasse sa limite (300 fichiers ou 20 000 lignes).",
      hint: "Revuo reconstruit désormais ce diff fichier par fichier : relancez la revue. Les plus gros fichiers peuvent rester hors de la revue.",
    };
  }
  if (status === 401) {
    return {
      reason: "GitHub a refusé l'authentification de l'app.",
      hint: "Vérifiez l'App ID et la clé privée de l'app GitHub (une clé régénérée ou révoquée sur GitHub doit être remplacée ici).",
    };
  }
  if (status === 403 && /rate limit|quota/i.test(text)) {
    return {
      reason: "Le quota d'appels à l'API GitHub est épuisé pour l'instant.",
      hint: "Attendez la remise à zéro du quota (au plus une heure), puis relancez la revue.",
    };
  }
  if (status === 403) {
    return {
      reason: "GitHub a refusé l'accès : l'app n'a pas les permissions nécessaires sur ce dépôt.",
      hint: "Dans les réglages de l'app GitHub, vérifiez les permissions (Pull requests : lecture et écriture, Contents : lecture) et acceptez-les sur l'installation.",
    };
  }
  if (status === 404) {
    return {
      reason: "GitHub ne trouve pas ce dépôt ou cette PR pour l'app.",
      hint: "La PR a peut-être été supprimée, le dépôt renommé ou l'app désinstallée de ce dépôt : vérifiez l'installation de l'app.",
    };
  }
  if (status === 422) {
    return {
      reason: "GitHub a refusé la requête de Revuo comme invalide.",
      hint: "Souvent un nouveau commit poussé pendant la revue : relancez-la sur l'état actuel de la PR.",
    };
  }
  if (status >= 500) {
    return {
      reason: "GitHub est indisponible ou a renvoyé une erreur interne.",
      hint: "Relancez la revue dans quelques minutes (état du service : githubstatus.com).",
    };
  }
  return { reason: `GitHub a répondu par une erreur ${status}.`, hint: "Le message de GitHub ci-dessous donne le détail ; relancez la revue une fois la cause corrigée." };
}

function providerExplanation(text: string): FailureExplanation {
  const status = Number(PROVIDER_HTTP.exec(text)?.[1] ?? 0);
  if (status === 401 || status === 403) {
    return {
      reason: "Le fournisseur d'IA a refusé la clé ou le jeton utilisé.",
      hint: "Page Fournisseurs : vérifiez ou remplacez la clé (expirée, révoquée ou sans crédit).",
    };
  }
  if (status === 429) {
    return {
      reason: "Le fournisseur d'IA limite les appels (débit ou quota atteint).",
      hint: "Attendez avant de relancer, ou ajoutez un fournisseur de repli dans l'ordre du compte ou du dépôt.",
    };
  }
  if (!status && /TimeoutError|aborted|timed? ?out/i.test(text)) {
    return {
      reason: "La revue a dépassé le délai autorisé.",
      hint: "Relancez la revue ; si cela se répète, augmentez REVIEW_TIMEOUT_MS ou choisissez un modèle plus rapide.",
    };
  }
  if (status >= 500) {
    return { reason: "Le service du fournisseur d'IA est indisponible.", hint: "Relancez la revue plus tard, ou ajoutez un fournisseur de repli." };
  }
  if (/injoignable/.test(text)) {
    return {
      reason: "Le fournisseur d'IA est injoignable depuis le serveur.",
      hint: "Vérifiez son adresse et, pour un modèle local, que le tunnel est ouvert (docs/TUNNELS.md).",
    };
  }
  if (/tronquée/.test(text)) {
    return {
      reason: "La réponse du modèle a été coupée : limite de jetons atteinte.",
      hint: "Choisissez un modèle qui accepte des réponses plus longues, ou relancez sur une PR plus petite.",
    };
  }
  return { reason: "Aucun fournisseur d'IA n'a pu produire la revue.", hint: "Le détail ci-dessous donne la réponse de chaque fournisseur ; vérifiez-les page Fournisseurs." };
}

/** Explication d'un message d'échec ; undefined si le message n'est pas reconnu (il est alors affiché seul). */
export function explainFailure(error: string): FailureExplanation | undefined {
  const text = error.trim();
  const call = GITHUB_CALL.exec(text);
  if (call) return githubExplanation(Number(call[2]), call[1]!, text);
  const token = TOKEN_REFUSED.exec(text);
  if (token) return githubExplanation(Number(token[1]), "", text);
  if (/^interrompue \(redémarrage du serveur\)/.test(text)) {
    return { reason: "Le serveur a redémarré pendant la revue.", hint: "Relancez la revue." };
  }
  if (/^réponse de l'agent non conforme/.test(text)) {
    return {
      reason: "Le mode agent a rendu une réponse inexploitable.",
      hint: "Un repli en mode simple a été tenté aussitôt : son résultat est la revue suivante de la même PR.",
    };
  }
  if (/^Aucun fournisseur d'IA configuré/.test(text)) {
    return { reason: "Aucun fournisseur d'IA n'est configuré pour ce dépôt.", hint: "Ajoutez un fournisseur page Fournisseurs, puis relancez la revue." };
  }
  if (/^\[[\w-]+\] /.test(text)) return providerExplanation(text);
  if (/TimeoutError|aborted|timed? ?out|délai/i.test(text)) {
    return {
      reason: "La revue a dépassé le délai autorisé.",
      hint: "Relancez la revue ; si cela se répète, augmentez REVIEW_TIMEOUT_MS ou choisissez un modèle plus rapide.",
    };
  }
  return undefined;
}
