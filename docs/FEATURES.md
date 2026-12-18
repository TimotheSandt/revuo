# Checklist des fonctionnalités

Statut : Absent / Partiel / Fait. « Fait » exige une preuve (fichier, symbole, test ou commande, résultat) dans [STATUS.md](STATUS.md).

## M1 : serveur, app GitHub, Claude
| ID | Fonctionnalité | Statut |
|---|---|---|
| SRV-01 | Serveur Fastify, config validée, `/healthz` | Fait |
| SRV-02 | Docker Compose + Caddy HTTPS automatique | Fait |
| SRV-03 | SQLite + migrations | Fait |
| SEC-01 | Chiffrement des secrets au repos (AES-256-GCM) | Fait |
| GH-01 | Manifeste de création de l'app en un clic, permissions minimales | Fait |
| GH-02 | Réception webhooks avec vérification HMAC | Fait |
| GH-03 | Jetons d'installation et client API | Fait |
| REV-01 | Filtre auteur autorisé et branche cible | Fait |
| REV-02 | Contexte : diff, fichiers liés, structure, CLAUDE.md/README | Fait |
| REV-03 | Sortie IA structurée validée par schéma | Fait |
| REV-04 | Publication résumé + commentaires de ligne | Fait |
| REV-05 | Revue incrémentale à chaque push | Fait |
| REV-06 | Réponse aux mentions `@app` | Fait |
| REV-07 | Revue des grosses PR (plus de 300 fichiers ou 20 000 lignes, que GitHub refuse de rendre en diff) | Fait |
| PRV-01 | Interface Provider commune + repli | Fait |
| PRV-02 | Claude par clé API | Partiel |
| PRV-03 | Claude par abonnement (jeton `setup-token`, Agent SDK) | Partiel |
| DOC-01 | Doc d'installation du VPS vide au service en ligne | Partiel |

## M2 : site de configuration
| ID | Fonctionnalité | Statut |
|---|---|---|
| WEB-01 | OAuth GitHub + liste de comptes autorisés | Fait |
| WEB-02 | Sessions sécurisées, CSRF, limitation de débit | Fait |
| WEB-03 | 2FA TOTP + codes de secours | Fait |
| WEB-04 | 2FA passkeys WebAuthn | Fait |
| WEB-05 | Gestion dépôts, auteurs, branches, langue, consignes | Fait |
| WEB-06 | Mode de revue par dépôt (simple/agent) et publication (commentaires/changements) | Fait |
| WEB-07 | Historique des revues | Fait |
| WEB-08 | Coûts et usage par fournisseur | Fait |
| WEB-09 | Clés fournisseurs : saisie, remplacement, jamais affichées | Fait |
| WEB-10 | Refonte de l'interface : menu latéral avec page active, cartes, pastilles d'état, interrupteurs, mise en page mobile, page de connexion centrée | Fait |
| WEB-11 | Style « Éditorial doux » choisi sur maquettes : titres à empattements, cartes arrondies, vert sarcelle, polices servies par Revuo, tableau de bord résumé en une phrase | Fait |
| WEB-12 | Détails de chaque remarque (texte complet, suggestion) repliés derrière un bouton sur la page d'une revue ; nombre de remarques par gravité (critique, majeure, mineure, détail) dans l'historique et le tableau de bord | Fait |
| WEB-13 | Nom lisible des fournisseurs partout sur le site (nom donné à l'ajout, sinon nom du type) au lieu de l'identifiant technique, réservé à la saisie manuelle ; ordre personnalisé d'un dépôt composé avec le même éditeur que l'ordre de repli du compte (fournisseurs disponibles en puces à ajouter, monter, descendre, retirer, « Suite de l'ordre du compte » comprise) | Fait |
| WEB-14 | Historique, tableau de bord et page d'une revue en cours se mettent à jour seuls quand une revue arrive, se termine ou échoue, sans recharger la page (interrogation légère toutes les 10 s, onglet visible seulement) | Fait |
| WEB-15 | Échec d'une revue expliqué sur le site : raison lisible, « Que faire », message de GitHub ou du fournisseur, raison en info-bulle dans les listes | Fait |
| WEB-16 | Impact carbone estimé (g CO₂e) à côté du coût : historique, page d'une revue (avec l'énergie en Wh), tableau de bord (30 jours), page Coûts et usage. Méthode et sources : [CARBONE.md](CARBONE.md) | Fait |
| PRV-09 | Page Fournisseurs : « Ajouter un fournisseur » (choix du type, nom libre, paramètres propres au type, modèles suggérés ou récupérés auprès du fournisseur), modification, suppression, ordre de repli réglé par boutons | Fait |
| PRV-10 | Plusieurs fournisseurs du même type par compte (identifiants `ollama`, `ollama-2`…), fournisseur par défaut du compte (premier de l'ordre, bouton « Définir par défaut »), choix du fournisseur par dépôt avec repli facultatif sur l'ordre du compte | Fait |
| REP-01 | Dépôts : interrupteur « Tous les dépôts » (activé par défaut, nouveaux dépôts relus d'office), sinon ajout manuel ; activation et désactivation par dépôt dans les deux cas | Fait |

## M3 : autres fournisseurs
| ID | Fonctionnalité | Statut |
|---|---|---|
| PRV-04 | Mistral | Partiel |
| PRV-05 | Google Gemini (offre gratuite incluse) | Partiel |
| PRV-06 | OpenRouter et API compatibles OpenAI | Partiel |
| PRV-07 | Ollama / vLLM | Partiel |
| DOC-02 | Doc tunnel Tailscale et Cloudflare Tunnel | Partiel |
| PRV-08 | Ordre de repli configurable par dépôt | Fait |

## M4 : comptes par utilisateur
| ID | Fonctionnalité | Statut |
|---|---|---|
| USR-01 | Comptes du site : inscription GitHub, `SIGNUP_MODE` (closed, approval, open), validation et suspension par un administrateur, `ADMIN_LOGINS` | Fait |
| USR-02 | Dépôts rattachés au compte qui a installé l'app ; chaque compte ne voit que ses dépôts, son historique et ses coûts | Fait |
| USR-03 | Identifiants d'IA propres à chaque compte, utilisés pour les revues de ses dépôts | Fait |
| USR-04 | Partage d'identifiants vers des comptes choisis, limites mensuelles pour soi et par partage | Fait |
| USR-05 | Auteurs autorisés gérés sur le site (par compte, surcharge par dépôt) | Fait |
| USR-06 | Réglages d'IA sur le site seulement : clés, modèle et ordre de repli par compte, auteurs de l'instance ; URL Ollama ou compatible par compte, publique et protégée (SSRF) ; anciennes variables de `.env` copiées en base | Partiel |

## M5 : dépôts externes
| ID | Fonctionnalité | Statut |
|---|---|---|
| EXT-01 | Polling des PR (ETag, limites de débit) | Absent |
| EXT-02 | État des PR vues, revue sur nouveau commit | Absent |
| MAIL-01 | Envoi SMTP | Absent |
| MAIL-02 | Envoi API Resend | Absent |
| EXT-03 | Aucune publication sur GitHub pour ces dépôts | Absent |
