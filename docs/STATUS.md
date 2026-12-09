# État prouvé

Dernière mise à jour : 2026-12-09.

## Réalisé
- Méthode de travail (PR #1 fusionnée) : CLAUDE.md, docs/, CI, `.coderabbit.yaml`.
- M1, lot « scaffold serveur » (branche `feat/scaffold-serveur`) :

| ID | Preuve |
|---|---|
| SRV-01 | `src/server.ts` `buildServer`, `src/config/env.ts` `loadEnv` ; `tests/webhook.test.ts` (healthz), `tests/env.test.ts` |
| SRV-03 | `src/db/index.ts` `openDb` (migrations transactionnelles, WAL) ; testé via `tests/webhook.test.ts` |
| SEC-01 | `src/config/crypto.ts` `encrypt`/`decrypt`, `src/db/index.ts` `SecretStore` ; `tests/crypto.test.ts`, `SecretStore` dans `tests/webhook.test.ts` (base ne contient pas le clair) |
| GH-02 | `src/github/signature.ts` `verifySignature`, route `POST /webhooks/github` ; 5 cas testés (valide, mauvaise signature, absente, 503 non configuré) |

### Lot « app GitHub » (branche `feat/app-github`)
| ID | Preuve |
|---|---|
| GH-01 | `src/github/manifest.ts` `buildManifest`, `registerSetupRoutes` (`/setup`, `/setup/callback`, jeton `SETUP_TOKEN`, état à usage unique) ; `tests/setup.test.ts` (permissions minimales, refus sans jeton, enregistrement chiffré des secrets, rejeu refusé) |
| GH-03 | `src/github/app.ts` `createAppJwt` (RS256 vérifié par test), `GitHubClient` (cache du jeton d'installation, renouvellement), `InstallationApi` ; `tests/github-app.test.ts` |
| LICENSE | MIT, choisie par l'utilisateur |

### Lot « fournisseurs » (branche `feat/providers`)
| ID | Preuve |
|---|---|
| PRV-01 | `src/providers/types.ts` `Provider`, `src/providers/fallback.ts` `completeWithFallback`, `src/providers/index.ts` `buildProviders` (ordre `PROVIDER_ORDER`) ; `tests/providers.test.ts` (repli, tous en échec, liste vide, ordre) |
| PRV-02 | `src/providers/anthropic-api.ts` ; test : en-têtes, corps, coût calculé, coût null sans tarifs, erreur HTTP typée |
| PRV-03 | `src/providers/claude-subscription.ts` (Agent SDK, `tools: []`, `maxTurns: 1`, env minimal) ; test avec faux `query` : jeton transmis, aucun secret du serveur dans l'env, échecs gérés. Modèle et jetons (2026-12-09) : `src/providers/sdk-usage.ts` `sdkModelAndUsage` retient le modèle demandé parmi `modelUsage` (Claude Code y ajoute ses appels annexes à Haiku, qui s'affichaient à la place de Sonnet) et compte les jetons lus et écrits en cache (sans eux, « 2 jetons en entrée ») ; même calcul en mode agent (`src/review/agent.ts`). Le coût de l'abonnement est l'équivalent API du SDK, affiché « ≈ … (équiv. API) » dans l'historique (`src/web/history.ts`). Tests `tests/providers.test.ts` « retient le modèle demandé… », `tests/review-units.test.ts` `sdkModelAndUsage` |

### Lot « pipeline de revue » (branche `feat/pipeline-revue`)
Preuves avec faux GitHub et faux fournisseur (aucun appel réel).
| ID | Preuve |
|---|---|
| REV-01 | `src/review/service.ts` `onPullRequest` (auteur autorisé, brouillon, bot, branche cible) ; `tests/review-service.test.ts` cas paramétrés |
| REV-02 | `src/review/context.ts` `gatherContext` (diff, fichiers complets bornés, CLAUDE.md/AGENTS.md/CONTRIBUTING.md/README.md lus sur la branche de base, arborescence) ; test « relit une PR… » vérifie la présence des consignes et du diff numéroté |
| REV-03 | `src/review/schema.ts` `parseReviewOutput` (JSON brut, bloc de code, texte autour, défauts, rejets). Tolérance (2026-12-09) : `suggestion` `null` ou vide = absente, gravité et verdict sans casse avec synonymes (défaut `minor`/`comment`), `findings: null` = vide, titre ou corps manquant complété par l'autre, remarque inexploitable (sans chemin ni ligne) écartée seule et journalisée (`dropped`) au lieu de faire échouer la revue ; le prompt demande d'omettre `suggestion` plutôt que `null`. `tests/review-units.test.ts` « tolère null… » |
| REV-04 | `src/review/publish.ts` `planPublication` (lignes validées contre le diff, suggestions sur lignes ajoutées, plafond 30, doublons) et `service.ts` `publish` (repli 422 en commentaire unique) ; tests correspondants |
| REV-05 | `service.ts` `reviewPull` + `store.lastReviewedSha`/`previousFindings` ; test : `compareDiff(sha-1, sha-2)` appelé et constats précédents rappelés dans le prompt ; même commit jamais relu deux fois, livraisons rejouées ignorées |
| REV-06 | `service.ts` `onComment` : `@slug` seul ou suivi de `review`, `full review`, `relis`, `revue`, `relance`… (`REVIEW_WORDS`) = revue forcée, autre texte = réponse ; ignore non-autorisés, bots, e-mails, issues sans PR ; échec signalé dans la PR ; réaction 👀 |
| (support) | `src/review/queue.ts` (une PR à la fois, 2 revues en parallèle max), `src/review/store.ts` + migration 2 (reviews, findings, deliveries : base de WEB-07/08) |

### Lot « déploiement et docs » (branche `feat/deploiement-docs`)
| ID | Preuve |
|---|---|
| SRV-02 | `deploy/Dockerfile`, `deploy/docker-compose.yml`, `deploy/Caddyfile`. Image construite (`docker build`, exit 0). Conteneur lancé : `/healthz` 200, webhook sans secret 503, mauvaise signature 401, webhook signé 202 puis erreur loguée « App GitHub non configurée » (câblage `index.ts` → `ReviewService` prouvé), `/setup` 401 sans bon jeton et 200 avec, processus non-root (uid 1000). `docker compose config -q` valide, `caddy validate` : « Valid configuration ». |
| DOC-01 | `docs/INSTALLATION.md` (VPS, DNS, durcissement, Docker, config, démarrage, création de l'app, vérification, exploitation, dépannage), `README.md`, `deploy/backup.sh`. **Partiel** : jamais suivie sur un vrai VPS vierge. |

## M2 : site de configuration

### Lot « authentification » (branche `feat/web-auth`)
| ID | Preuve |
|---|---|
| WEB-01 | `src/web/index.ts` `registerWeb` : `/auth/github` (état aléatoire lié au navigateur par cookie), `/auth/github/callback` (échange du code, `GET /user`, contrôle `WEB_ALLOWED_LOGINS`, jeton utilisateur jamais conservé) ; `buildManifest` déclare `callback_urls`. `tests/web-auth.test.ts` « connexion GitHub » : 7 cas (redirection, état forgé ou venant d'un autre navigateur, compte non autorisé, code refusé, cookie `HttpOnly; Secure; SameSite=Lax`, empreinte seule en base). |
| WEB-02 | `src/web/sessions.ts` `SessionStore` (migration 3, SHA-256 de l'identifiant, expiration), `checkCsrf` (jeton de session + contrôle `Origin`), `src/web/ratelimit.ts` `RateLimiter`, en-têtes CSP/`X-Frame-Options`/`nosniff` (hook `onSend`) ; tests : CSRF absent, faux ou autre origine → 403, déconnexion, expiration, 21ᵉ tentative → 429, en-têtes, aucune balise `<script>` ni `style=` en ligne. |
| WEB-03 | `src/web/totp.ts` (RFC 6238, vecteurs RFC 4226 et 6238 vérifiés, tolérance ±1 pas, anti-rejeu), `src/web/mfa-store.ts` `MfaStore` (secret chiffré AES-GCM, 10 codes de secours stockés en SHA-256, usage unique, téléchargeables en `revuo-codes-secours.txt` au moment de leur affichage : `POST /app/security/backup-codes/download` n'accepte que des codes inutilisés du compte), `src/web/mfa.ts` (inscription obligatoire à la première connexion, renouvellement de l'identifiant de session après le second facteur, 10 essais par compte), `src/cli/reset-mfa.ts` ; `tests/totp.test.ts`, `tests/web-auth.test.ts` « second facteur TOTP » : 6 cas, « télécharge les codes de secours en fichier ». |
| WEB-04 | `src/web/mfa.ts` routes `/app/security/passkeys/*` et `/login/2fa/passkey/*` (`@simplewebauthn/server`, défi à usage unique de 5 min, compteur mis à jour), script navigateur `/static/passkey.js` ; tests avec un authentificateur logiciel P-256 (`tests/web-helpers.ts` `SoftAuthenticator`) : ajout puis connexion, autre origine refusée, défi rejoué refusé, CSRF exigé, dernier facteur non retirable. **Navigateur réel** : Chromium (Playwright) avec authentificateur virtuel WebAuthn, serveur `node dist/index.js` : ajout de la passkey puis connexion par passkey jusqu'à `/app` (« Tableau de bord »), le 2026-12-02. |

### Lot « dépôts et fournisseurs » (branche `feat/web-depots`)
| ID | Preuve |
|---|---|
| WEB-05 | `src/review/settings.ts` `RepoSettingsStore` (migration 4, surcharge par dépôt, champ vide = valeur de `.env`), `src/web/repos.ts` `registerRepoPages` (liste des dépôts installés via `GitHubClient.listInstallationRepos`, formulaire validé `parseRepoForm`), `ReviewService` lit `settings(repo)` (dépôt activé, auteurs, branches, langue, consignes). `tests/web-settings.test.ts` : formulaire, réglages effectifs, pipeline (auteur et branche propres au dépôt, langue et consignes dans le prompt, dépôt désactivé ignoré y compris les mentions), pages (liste, enregistrement, réinitialisation, contenu échappé, nom invalide → 404) ; `tests/github-app.test.ts` (pagination des installations). |
| WEB-06 | Mode de publication par dépôt prouvé par le test « auteurs, branches… » (`REQUEST_CHANGES`). Mode de revue : voir le lot « mode agent » ci-dessous. |
| WEB-09 | `src/web/providers.ts` `registerProviderPages`, `providerKeysFrom` ; `buildProviders(env, keys)` donne la priorité aux clés du site. Tests : clé enregistrée chiffrée (absente en clair de la table), jamais réaffichée, retrait, priorité sur l'environnement, clé invalide → 400, CSRF exigé. |

Suites de la revue CodeRabbit de la PR #11 (11 remarques, toutes corrigées) : changement de facteur et fermeture des autres sessions dans une même transaction ; validation TOTP ou code de secours puis promotion de session dans la transaction qui vérifie que la session existe encore (course avec `reset-mfa`) ; codes de secours de 80 bits ; `reset-mfa` distingue facteurs et sessions ; `TRUST_PROXY` (adresses des proxys de confiance) au lieu de `trustProxy: true`, test « X-Forwarded-For forgé » ; `RateLimiter` à purge périodique et nombre de clés borné (nouvelles clés refusées au plafond, aucune clé suivie oubliée) ; pagination complète des installations et des dépôts (test 101 installations × 1 001 dépôts) ; une revue en file n'est ni lancée ni publiée si le dépôt a été désactivé ; « , » dans les auteurs = valeur globale ; codes TOTP refusés de façon déterministe dans les tests.

### Lot « historique et coûts » (branche `feat/web-historique`)
| ID | Preuve |
|---|---|
| WEB-07 | `src/review/store.ts` `ReviewStore.list`/`get`/`repos`, `src/web/history.ts` `registerHistoryPages` (`/app` tableau de bord, `/app/reviews` filtré par dépôt et statut, paginé par 50, `/app/reviews/:id` avec remarques triées par gravité). `tests/web-history.test.ts` : liste, filtres, pagination, détail, contenu échappé, 404. Relance (2026-12-09) : bouton « Relancer la revue » sur `/app/reviews/:id` (mis en avant si la revue a échoué, avec rappel de la commande `@slug review`), route `POST /app/reviews/:id/rerun` (CSRF, revue visible par le compte), `ReviewService.rerun` (installation trouvée par `OwnershipStore.byAccount`, même file que les webhooks, revue forcée, déclencheur `site`). Tests `tests/web-history.test.ts` « relance une revue… », `tests/review-service.test.ts` « relance depuis le site ». |
| WEB-08 | `ReviewStore.usage` (par fournisseur, dépôt, mois ; coût connu et appels sans coût), page `/app/usage` (7, 30, 90 jours, tout). Les réponses aux mentions sont désormais tracées (migration 5, colonne `kind`) sans compter comme revue pour l'incrémental. Tests : agrégats, période, mention tracée et `lastReviewedSha` inchangé. |

Suites de la revue CodeRabbit de la PR #12 (11 remarques, toutes corrigées) : jetons et coût enregistrés dès la réponse du modèle (`ReviewStore.recordUsage`), même si la publication GitHub échoue ; journaux sans chaîne de requête (`logRequest`, code et état OAuth exclus) ; budget distinct pour les retours OAuth ; GitHub injoignable → page 502 avec « Recommencer » ; `sessionTtlSeconds` (Max-Age entier) ; régénération des codes de secours et remplacement TOTP vérifient la session dans la transaction d'écriture ; `period` limité aux clés propres ; contraste des boutons en thème sombre ; branches séparées par des espaces (virgule permise dans un nom) ; saisie conservée après une erreur de validation ; test de rotation de session à la première inscription.

### Lot « mode agent » (branche `feat/revue-agent`)
| ID | Preuve |
|---|---|
| WEB-06 | `src/review/agent.ts` `AgentReviewer` (Claude Agent SDK, `tools: []`, serveur MCP en mémoire « repo » à trois outils, `allowedTools` limité à ces outils, `canUseTool` refuse tout le reste, environnement réduit à `PATH`, `HOME` et l'identifiant Claude), `src/review/repo-reader.ts` `RepoReader` (lecture de l'arbre du commit par l'API GitHub, chemins `..` refusés, budget de lecture), réglage `review_strategy` par dépôt (migration 6) et `REVIEW_STRATEGY` global, repli sur le mode simple si l'agent est indisponible ou échoue. `tests/review-agent.test.ts` : confinement (`../`, `/proc/self/environ`), plages et binaire, recherche, budget, options du SDK et refus de `Bash`/`Read`/`Write`/`WebFetch`, clé API à défaut de jeton, défaut simple, agent tracé à son nom, replis. **Partiel côté réel** : jamais lancé avec un vrai identifiant Claude (voir GAPS.md). |

Suites de la revue CodeRabbit de la PR #13 (4 remarques, toutes corrigées) : recherche par expression régulière exécutée dans un worker arrêté après 2 s (`SEARCH_WORKER`, motif à retours arrière exponentiels sans blocage du serveur, test `(a+)+$`) ; contenu refusé s'il dépasse le budget de lecture restant, sans entrer dans le cache ; ligne seule plus longue que la limite tronquée, la reprise avance à la ligne suivante ; réponse de l'agent validée par `parseReviewOutput` avant de quitter le repli (texte non conforme → mode simple).

Suites de la revue CodeRabbit de la PR #15 (jalon → dev, 14 remarques ; 13 corrigées, 1 reportée dans GAPS) : installation GitHub suspendue ou supprimée ignorée dans la liste des dépôts (test 403/502) ; identifiant du mode agent choisi selon `PROVIDER_ORDER` (`agentCredentials`, test) ; temps de téléchargement exclu du budget de recherche (test) ; l'agent n'a que 60 % du délai de revue (`AGENT_TIME_SHARE`), le mode simple garde le reste (test) ; tableau de bord et page Coûts parlent de « tentatives » et décrivent le coût estimé de l'abonnement ; cookie d'état OAuth conservé si le retour vient d'un autre onglet (test) ; cookie de session posé seulement après la transaction de promotion ; champ TOTP sans `pattern` (le serveur ignore les espaces) ; secret TOTP de première inscription propre à la session, compte sans facteur revérifié dans la transaction (test) ; script passkey : redirection vers la connexion si la session a expiré ; test du seuil MFA vérifiant chaque statut ; navigateur de test conforme à la RFC 6265 pour l'expiration des cookies.

Suites de la revue CodeRabbit de la PR #18 (dev → main, première revue de tout le code, 21 remarques : 19 corrigées, 2 maintenues sur le coût estimé de l’abonnement) : JSON du modèle lu en entier avant de chercher un bloc de code, un bloc dans une chaîne n'est plus pris pour l'enveloppe (`parseReviewOutput`, test) ; revues restées « running » marquées en échec au démarrage (`ReviewStore.failInterrupted`, test) ; livraison en échec oubliée pour pouvoir être redistribuée (`releaseDelivery`, test) ; mention `@app[bot]` retirée en entier et `@app-dev` ignoré (test) ; commentaire d'échec sans le message d'erreur brut (test) ; délai de 30 s sur chaque appel GitHub (`GITHUB_TIMEOUT_MS`, test) ; secrets de l'app GitHub écrits en une transaction (`SecretStore.setMany`, test) ; attente de 5 s sur un verrou SQLite (`openDb`) ; `PROVIDER_ORDER` ignore les propriétés héritées (test) ; chemins Git entre guillemets décodés (`unquoteGitPath`, test) ; diff incrémental omis signalé comme tel (test) ; clôture de suggestion adaptée aux backticks (test) ; recherche de l'agent qui saute un fichier hors budget (test) ; doc : directives SSH dans `sshd_config.d` vérifiées par `sshd -T`, restauration sans journal WAL obsolète, outils du mode agent ; verrou dans `backup.sh`.

## M3 : autres fournisseurs

### Lot « fournisseurs Mistral, Gemini, OpenAI et compatibles » (branche `feat/fournisseurs-openai`)
Preuves avec un faux `fetch` uniquement : aucun appel réel (pas de clé ici). D'où « Partiel » dans FEATURES.md.
| ID | Preuve |
|---|---|
| PRV-04 | `src/providers/openai-compatible.ts` `OpenAiCompatibleProvider` ; `buildProviders` id `mistral` (`https://api.mistral.ai/v1`, `MISTRAL_MODEL`). `tests/providers.test.ts` « OpenAiCompatibleProvider » : URL, `Authorization: Bearer`, messages système et utilisateur, coût calculé, erreurs typées (HTTP, vide, non JSON, injoignable), annulation conservée. |
| PRV-05 | `src/providers/gemini.ts` `GeminiProvider` (`generateContent`, clé en en-tête `x-goog-api-key` jamais dans l'URL, parties de raisonnement exclues du texte mais comptées en sortie, blocage et réponse vide signalés). `tests/providers.test.ts` « GeminiProvider ». |
| PRV-06 | ids `openai` (`max_completion_tokens`, `OPENAI_MODEL` obligatoire), `openrouter` (coût repris de `usage.cost` sans tarif fixé, en-tête `X-Title`), `openai-compatible` (URL libre). Tests : coût OpenRouter, activation seulement avec clé + modèle + URL. |
| PRV-07 | ids `ollama` (`OLLAMA_BASE_URL`, clé facultative, coût 0) et `openai-compatible` pour vLLM. Test : sans clé, aucun en-tête `Authorization`. |
| (config) | `src/providers/ids.ts` `PROVIDER_IDS` ; `PROVIDER_ORDER` refuse un identifiant inconnu au démarrage (`tests/env.test.ts`). `buildProviders(env, keys, order)` accepte un ordre explicite (base de PRV-08). Page Fournisseurs : 8 fournisseurs, modèle affiché, modèle ou URL manquants signalés, URL jamais réaffichée (`tests/web-settings.test.ts`). Doc : `docs/INSTALLATION.md` « Autres fournisseurs d'IA », `deploy/.env.example`. |

Suites de la revue CodeRabbit de la PR #19 (4 remarques, toutes corrigées) : réponse tronquée (`finish_reason: length`, `finishReason: MAX_TOKENS`) traitée comme un échec pour passer au fournisseur suivant ; erreur réseau réduite au code système (`ECONNREFUSED`…), jamais le message natif qui peut contenir l'URL ; URL de fournisseur avec identifiants ou hors http(s) refusée au démarrage ; en-tête `X-Title` d'OpenRouter omis si `APP_NAME` n'est pas en ASCII. Tests correspondants dans `tests/providers.test.ts` et `tests/env.test.ts`.

Changement de comportement : un identifiant inconnu dans `PROVIDER_ORDER` était ignoré, il bloque désormais le démarrage avec la liste des valeurs possibles.

### Lot « ordre de repli par dépôt » (branche `feat/repli-par-depot`)
| ID | Preuve |
|---|---|
| PRV-08 | Suites CodeRabbit de la PR #26 : `INSTALLATION.md` précise que l'ordre du dépôt remplace `PROVIDER_ORDER` pour l'activation et que l'agent prend le premier Claude disposant d'un identifiant. Migration 8 (`repo_settings.provider_order`, après la migration 7 `deliveries.done` venue de dev), `RepoSettings.providerOrder` (`src/review/settings.ts`), `ReviewService` passe l'ordre effectif à `providers(order)` et `agent(order)` pour la revue et les mentions, `agentCredentials(env, keys, order)`, formulaire `parseRepoForm` (identifiants validés, doublons refusés, vide = global) et page Dépôts (identifiants listés, non configurés signalés, alerte si aucun fournisseur de l'ordre n'est utilisable). `tests/web-settings.test.ts` : formulaire, pipeline (ordre global puis propre au dépôt, mode agent, mention), page ; `tests/providers.test.ts` « agentCredentials suit l'ordre du dépôt ». |

### Lot « tunnels » (branche `docs/tunnels`)
| ID | Preuve |
|---|---|
| DOC-02 | Suites CodeRabbit de la PR #27 (8 remarques, toutes corrigées) : ordre `openai-compatible` pour vLLM ; UFW vérifié (état, ordre des règles, test d'accès refusé) ; règle Tailscale par défaut remplacée, étiquettes attribuées ; filtrage avec état de Tailscale en dépannage ; politique Access créée avant de publier le tunnel ; Client ID complet sans suffixe ajouté ; en-têtes refusés par `fetch` rejetés au démarrage sans afficher la valeur ; noms d'en-tête normalisés en minuscules avant fusion (test « noms normalisés »). `docs/TUNNELS.md` (préparation d'Ollama et vLLM, Tailscale avec pare-feu et règle d'accès, Cloudflare Tunnel protégé par jeton de service Access, repli, dépannage), liens depuis `INSTALLATION.md`. Support : `OLLAMA_EXTRA_HEADERS` et `OPENAI_COMPAT_EXTRA_HEADERS` (`src/config/env.ts` `headersJson`, JSON validé, retours à la ligne et noms d'en-tête invalides refusés) transmis par `buildProviders` ; `tests/env.test.ts`, `tests/providers.test.ts` « en-têtes supplémentaires ». **Partiel** : procédures jamais suivies sur un vrai tunnel. |

Suites de la revue CodeRabbit de la PR #29 (intégration de dev, 4 remarques : 3 corrigées, 1 reportée dans GAPS) : migrations `deliveries.done` et `provider_order` rejouables et colonnes vérifiées à chaque démarrage, pour une base créée avec l'ancienne numérotation du jalon 3 (`addColumnIfMissing`, test « migrations : base d'une branche du jalon 3 ») ; `deploy/backup.sh` copie sous un nom temporaire puis renomme, une copie interrompue n'entre jamais dans la rétention ; une mention en échec libère sa livraison pour qu'une redistribution la relance (test « signale l'échec dans la PR »).

Suites de la revue CodeRabbit de la PR #30 (jalon 3 → dev, 5 remarques, toutes corrigées) : `TUNNELS.md` sans secret dans les lignes de commande (`read -rs`, `VLLM_API_KEY`, en-têtes `curl -H @-`), port 8000 de vLLM pour le pare-feu, la règle Tailscale et le tunnel, conteneur recréé après la configuration Cloudflare ; `OpenAiCompatibleProvider` ajoute `/chat/completions` au chemin de l'URL et garde ses paramètres (test « URL de base avec paramètres »).

## M4 : comptes par utilisateur

Intégration de `dev` (jalon 3, PR #30) : les migrations du jalon 4 passent aux numéros 9 à 12 (identifiants 8 à 11), à la suite de `deliveries.done` (7) et `repo_settings.provider_order` (8). Aucune base n'a été créée avec l'ancienne numérotation du jalon 4 hors des tests. `npm run typecheck`, `npm run lint`, `npm test` (205 tests verts) et `npm run build` passent après l'intégration (2026-12-08).

### Lot « comptes et inscription » (branche `feat/comptes`)
| ID | Preuve |
|---|---|
| USR-01 | Migration 9 (`users`), `src/accounts/users.ts` `UserStore` (`onLogin` selon `SIGNUP_MODE`, identifiant GitHub numérique prioritaire sur le login, `effective` : rôle et accès de `.env` prioritaires, compte retiré de `.env` inactif jusqu'à réactivation, `decide`), `src/config/env.ts` `ADMIN_LOGINS` et `SIGNUP_MODE`, `src/web/index.ts` (callback : refus, page « Compte en attente » sans session, session ; `sessionOf` ferme les sessions d'un compte suspendu ; `requireAdmin`), `src/web/admin.ts` `registerAdminPages` (page Comptes : valider, refuser, suspendre, réactiver, rôle ; aucune action sur soi-même ni sur un compte de `.env`). `tests/accounts.test.ts` : 8 cas `UserStore` (trois modes, suspension, rôles de `.env`, changement de login, login repris, retrait de `.env`) et 4 cas sur le site (attente puis validation et connexion, membre refusé sur Comptes, suspension qui ferme la session et CSRF, texte de la page de connexion). |

### Lot « propriété des dépôts » (branche `feat/proprietaire-depots`)
| ID | Preuve |
|---|---|
| USR-02 | Migration 10 (`installations`, `reviews.owner_id`), `src/accounts/ownership.ts` `OwnershipStore` (propriétaire = personne qui installe l'app si elle a un compte actif, sinon compte du même nom que le compte GitHub d'installation, rattachement tardif à l'inscription, choix d'un administrateur jamais remplacé), `ReviewService` (événement `installation` créé ou supprimé, `owner_id` enregistré sur chaque revue et réponse), `ReviewStore` `list`/`get`/`repos`/`usage` avec `scope`, `src/web/index.ts` `scopeOf`/`canSeeRepo`, pages Dépôts, Historique, Coûts et tableau de bord restreintes, page Comptes « Installations de l'app » (changement de propriétaire). `tests/ownership.test.ts` : 3 cas `OwnershipStore`, 2 cas pipeline (événements d'installation, installation inconnue rattachée à l'instance), 2 cas site (membre limité à ses dépôts, revues et coûts, 404 sur ceux des autres ; administrateur qui voit tout et change un propriétaire, membre refusé). |

### Lot « identifiants d'IA par compte » (branche `feat/cles-par-compte`)
| ID | Preuve |
|---|---|
| USR-03 | `src/accounts/credentials.ts` `Credentials` (`ownSet` : identifiants de l'instance pour un administrateur ou un dépôt sans propriétaire, sinon ceux du compte ; `memberEnv` retire à un membre les clés de `.env` et les serveurs locaux de l'instance ; `providers` et `agent` étiquettent chaque fournisseur avec le jeu d'identifiants qui le paie), `ServiceDeps.providers(order, ownerId)` et `agent(order, ownerId)`, erreur explicite sans identifiant (`ReviewService.usable`), page Fournisseurs par compte (`src/web/providers.ts` `secretFor` : secret `user:<id>:provider_key:<fournisseur>` pour un membre, Ollama et API compatible réservés aux administrateurs), page Dépôts qui indique les fournisseurs du propriétaire. `tests/credentials.test.ts` : 3 cas `Credentials`, revue sans identifiant (échec tracé, rien publié), 2 cas sur la page Fournisseurs (membre : clé du compte jamais réaffichée, rien dans l'instance, Ollama refusé ; administrateur : clés de l'instance). |

### Lot « partage d'identifiants et limites » (branche `feat/partage-cles`)
| ID | Preuve |
|---|---|
| USR-04 | Migration 11 (`key_shares`, `users.max_calls`/`max_cost_usd`, `reviews.key_owner_id`/`share_id`), `src/accounts/shares.ts` `ShareStore` (partage vers un compte actif choisi, mise à jour des limites, retrait par celui qui partage ou celui qui reçoit, consommation du mois civil UTC pour soi et par partage) et `withinLimits`, `Credentials.setsFor` (ses identifiants tant que sa limite n'est pas atteinte, puis les partages reçus du plus ancien au plus récent dans leur limite, partage d'un compte suspendu ignoré ; un administrateur partage les identifiants de l'instance), `Provider.billing` et `FallbackResult.billing` enregistrés par `ReviewStore.recordUsage`, page `src/web/sharing.ts` `registerSharingPages` (limites personnelles, partages consentis et reçus, renoncer). `tests/sharing.test.ts` : 6 cas (mois et seuils, règles de partage, ordre et limites avec appels du mois précédent et sans coût, partage de l'instance et auteur suspendu, attribution de l'appel dans le pipeline, formulaire de limites) et 1 parcours sur le site (CSRF, login inconnu, limites invalides, partage, vue du compte qui reçoit, renonciation, limites personnelles). |

### Lot « auteurs autorisés sur le site » (branche `feat/auteurs-app`)
| ID | Preuve |
|---|---|
| USR-05 | Migration 12 (`users.allowed_authors`), `src/accounts/authors.ts` `AuthorStore` (`defaultFor` : liste du compte, sinon son login ; instance et administrateurs : `ALLOWED_AUTHORS` s'il est renseigné), `RepoSettingsStore.effective(repo, defaults)`, `src/index.ts` (réglages lus avec les auteurs du propriétaire), `ReviewService` enregistre une installation inconnue avant de lire les réglages, page Dépôts (formulaire « Auteurs autorisés de vos dépôts », `POST /app/repos/authors`, indication reprise sur chaque dépôt). `tests/authors.test.ts` : valeurs par défaut, pipeline (auteurs du propriétaire, `ALLOWED_AUTHORS` sans effet sur les dépôts d'un membre, surcharge du dépôt), page (CSRF, logins invalides, doublons, retour à la valeur par défaut). |

Suites de la revue CodeRabbit de la PR #33 (jalon 4 → dev, 13 remarques, toutes corrigées) : changement de login GitHub dans une transaction qui renomme aussi les facteurs (`mfa_totp`, `mfa_backup_codes`, `mfa_passkeys`) et ferme les sessions ; login repris par un autre compte GitHub : l'ancien compte est mis de côté sous `~<identifiant>` avec ses facteurs, le nouveau titulaire n'hérite de rien (`UserStore.renameLogin`, tests) ; compte en attente ajouté à `.env` enregistré actif (test) ; session d'un autre identifiant GitHub refusée (`sessionOf`, test) ; bouton de connexion toujours affiché, avertissement si `.env` ne liste personne (test) ; compte GitHub d'installation renommé suivi, propriétaire conservé (`OwnershipStore.ownerOf`, page Dépôts, test) ; propriétaire inactif conservé et sélectionné dans le choix d'installation, valeur explicite `instance` (test) ; limites réservées avant l'appel, appels en cours compris, agent compris (`Credentials.reserve`/`guarded`, test) ; identifiants de l'instance partagés à un membre sans les serveurs locaux (`withoutLocalServers`, test) ; réponse d'agent rejetée tracée avec son coût (test) ; auteurs revérifiés quand la revue ou la mention sort de la file (test) ; doc : app à rendre publique pour d'autres comptes, coût estimé de l'abonnement compté dans les limites.

Doc du jalon : `docs/INSTALLATION.md` « Plusieurs comptes » (inscription, installation de l'app, identifiants, auteurs, partages, mise à jour d'une installation antérieure), dépannage et sécurité ; `docs/ARCHITECTURE.md` « Comptes ».

### Lot « réglages d'IA sur le site » (branche `claude/project-thread-hu0c3r`)
| ID | Preuve |
|---|---|
| USR-06 | `src/config/env.ts` : `ALLOWED_AUTHORS`, `PROVIDER_ORDER`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` et les autres `*_API_KEY` retirés du schéma (`tests/env.test.ts`). Migration 13 (`instance_settings`, `users.provider_order`). `src/config/legacy.ts` `importLegacyEnv` : copie unique en base (clés chiffrées, ordre et auteurs de l'instance), jamais d'écrasement ni de recopie, identifiant inconnu refusé (`tests/instance-settings.test.ts` « migration »). `src/accounts/orders.ts` `ProviderOrderStore` (instance pour les administrateurs, le sien pour un membre, sinon tous) et `src/accounts/authors.ts` (liste de l'instance en base) ; `src/index.ts` les passe au pipeline. `src/providers/index.ts` `buildProviders` : clés du site seulement, modèle du site prioritaire, URL du site jointe par `publicFetch`. `src/providers/public-fetch.ts` : HTTPS, adresses privées, locales, CGNAT, lien local, NAT64 et réservées refusées dans le `lookup` de la socket, sans redirection, réponse bornée (`tests/instance-settings.test.ts` « SSRF » ; essai réel : `https://api.github.com` joint, `localtest.me` → 127.0.0.1 refusé `EADDRNOTPUBLIC`). Page Fournisseurs (`src/web/providers.ts`) : modèle, URL et en-têtes chiffrés, ordre par défaut ; page Dépôts : auteurs de l'instance (administrateurs). Tests `tests/web-settings.test.ts`, `tests/credentials.test.ts`, `tests/authors.test.ts`. **Partiel** : jamais essayé contre un vrai Ollama exposé publiquement. |

Changements de comportement : ces variables de `.env` ne sont plus lues (copiées une fois en base puis ignorées) ; sans ordre enregistré, tous les fournisseurs qui ont une clé sont essayés (avant : `claude-subscription,claude-api`) ; un membre peut brancher son propre serveur de modèles par une URL publique.

## Refonte du site, fournisseurs et dépôts (WEB-10, PRV-09, REP-01)
| ID | Preuve |
|---|---|
| WEB-10 | `src/web/html.ts` `layout` (barre du haut, menu latéral, `aria-current` sur la page active, gabarit centré hors connexion), `badge`, `toggleForm` (interrupteur sans script, `aria-pressed`), `CSS` (thème clair et sombre, mobile sous 760 px). Rendu vérifié par captures Chrome headless des pages Fournisseurs, Ajouter un fournisseur, Dépôts (bureau et 390 px de large). Test `aria-current` dans `tests/web-providers-repos.test.ts`. |
| PRV-09 | `src/providers/catalog.ts` `PROVIDER_TYPES` (description, page de la clé, modèles suggérés) ; `src/web/providers.ts` : `GET /app/providers/new` (choix du type, types déjà ajoutés grisés), `POST /app/providers/add` (nom libre chiffré comme réglage `name`, clé, URL publique et en-têtes, modèle choisi dans une liste déroulante, avec un champ « Autre modèle » qui prime), page de modification `GET /app/providers/<type>`, `POST …/remove` (tous les réglages et l'entrée de l'ordre), `POST /app/providers/order/move` (monter, descendre, retirer, remettre ; ordre vidé enregistré vide, `ProviderOrderStore.saveEmpty`), `POST …/models` → `src/web/models.ts` `fetchModels` (Anthropic, Mistral, OpenAI, OpenRouter, Gemini, Ollama et compatible ; URL du site jointe par `publicFetch` ; erreurs sans détail). Tests `tests/web-providers-repos.test.ts` (ajout, doublon et nom refusés, renommage, suppression, ordre, liste des modèles sur faux `fetch`), `tests/web-settings.test.ts`, `tests/credentials.test.ts` adaptés. |
| PRV-10 | `src/accounts/provider-instances.ts` (`storedInstanceIds` lit les seuls noms des secrets, `newInstanceId`, `implicitOrder`, type enregistré `provider_type:<id>`) ; `src/accounts/credentials.ts` `Credentials.instances`, `instanceKeysFrom`, `resolve` (par identifiant dans ses propres identifiants, par type dans un partage reçu), `build` (un fournisseur supplémentaire n'utilise jamais l'URL interne de `.env`), mode agent par fournisseur ; `ProviderOrderStore.defaultFor` = types puis fournisseurs supplémentaires ; `src/review/settings.ts` `REST_OF_DEFAULT` (`*`) et `expandOrder` ; `src/web/providers.ts` routes `/app/providers/:id…`, opération `top` (« Définir par défaut ») ; `src/web/repos.ts` liste « Fournisseur d'IA », case de repli, « Ordre personnalisé ». Tests `tests/web-providers-repos.test.ts` « plusieurs fournisseurs du même type » (deux Ollama, défaut, choix par dépôt avec et sans repli, suppression, partage résolu par type). |
| REP-01 | Migration 14 (`users.all_repos`, défaut 1) ; `src/accounts/repo-mode.ts` `RepoModeStore` (instance pour les administrateurs, `instance_settings.all_repos`) ; `src/index.ts` passe `enabled: repoModes.allRepos(owner)` à `RepoSettingsStore.effective`, donc un dépôt sans réglage propre suit le mode de son compte. `src/web/repos.ts` : `POST /app/repos/mode`, `POST /app/repos/add`, `POST /app/repos/:owner/:name/toggle` ; en mode manuel la liste ne montre que les dépôts ajoutés et « Retirer » efface leur ligne. Tests `tests/web-providers-repos.test.ts` « Tous les dépôts ». |

Changements de comportement : les fournisseurs existants gardent leur identifiant (celui du type) ; dans un partage reçu, l'ordre du compte choisit les fournisseurs par type ; un fournisseur n'apparaît sur la page qu'une fois ajouté (nom, clé, modèle ou URL enregistrés ; ceux déjà configurés apparaissent d'office, sous le nom de leur type) ; ajouter un fournisseur alors qu'un ordre est enregistré le met en fin d'ordre ; un interrupteur de dépôt crée une ligne de réglages sans autre surcharge (« Valeurs globales » reste affiché).

## Style « Éditorial doux » (WEB-11)
| ID | Preuve |
|---|---|
| WEB-11 | Direction choisie par l'utilisateur le 2026-12-09 parmi des maquettes (mélange des directions « Éditorial » et « Atelier doux », menu latéral). `src/web/html.ts` : `CSS` réécrite (fond gris-vert, cartes blanches arrondies, vert sarcelle, titres Newsreader, texte Plus Jakarta Sans, thème sombre, mobile sous 760 px), `layout` (menu latéral en carte avec le nom du site, compte et déconnexion en bas, plus de barre du haut), `badge` accepte `accent`. Polices servies par `src/web/index.ts` `GET /static/fonts/:name` depuis les paquets `@fontsource-variable/newsreader` et `@fontsource-variable/plus-jakarta-sans` (licence OFL, aucun appel à un service tiers, repli sur les polices système). Tableau de bord (`src/web/history.ts`) : phrase de résumé, liste des dernières revues, carte « Par fournisseur, 7 jours ». Fournisseurs : pastille du type, « Par défaut » plein, détails en tuiles, ordre de repli numéroté. Dépôts : « Tous les dépôts » en bandeau quand il est actif. Feuille de style liée par `/static/app.css?v=<empreinte>` (`CSS_VERSION`) : mise en cache longue sous ce nom seulement, `no-cache` sinon, pour qu'un navigateur ou Cloudflare ne serve pas l'ancien style après une mise à jour. Tests `tests/web-style.test.ts` (polices servies, 404 sinon, CSS sans adresse externe, adresse versionnée), `tests/web-history.test.ts` inchangé et vert. Rendu vérifié dans un navigateur (bureau clair et sombre, 375 px) sur des données d'exemple. |

## Essai réel
Plan pas à pas pour essayer `dev` sur un VPS contre un vrai GitHub et de vrais modèles, avec journal à remplir : [ESSAI-VPS.md](ESSAI-VPS.md). **Absent** : essai pas encore fait (2026-12-08).

## Commandes vérifiées (Node 24.20, npm 11.19)
`npm run typecheck`, `npm run lint`, `npm test` (21 fichiers, 248 tests verts), `npm run build` : tous sans erreur le 2026-12-09 (style « Éditorial doux », WEB-11, après intégration de `dev` avec la relance WEB-07 et les suites REV-03).
Fin du jalon 3 : depuis un clone propre de `milestone/m3-fournisseurs` (167071d, après #27), `npm ci`, `npm run typecheck`, `npm run lint`, `npm test` (13 fichiers, 158 tests verts) et `npm run build` passent sans erreur (Node 24.20, 2026-12-02).
Fin du jalon 2 : même vérification sur 1ef6bf8 (Node 22.23, 137 tests).

Démarrage réel du serveur compilé (`node dist/index.js`) vérifié lors du parcours Chromium des passkeys (M2). `npm run dev` : non vérifié (voir GAPS.md).

## Notes de version du jalon 3
- Nouveaux fournisseurs d'IA : Mistral, Google Gemini (offre gratuite), OpenAI, OpenRouter, Ollama et toute API compatible OpenAI (vLLM, LM Studio). Clés saisissables sur la page Fournisseurs ; modèles et URL dans `.env`.
- Ordre de repli des fournisseurs par dépôt (page Dépôts) ; le mode agent prend le premier Claude disponible de cet ordre.
- Guide `docs/TUNNELS.md` : joindre un modèle local par Tailscale ou Cloudflare Tunnel (jeton Access par `OLLAMA_EXTRA_HEADERS`).
- Changements de comportement : un identifiant inconnu dans `PROVIDER_ORDER`, une URL de fournisseur avec identifiants ou des en-têtes invalides bloquent le démarrage avec un message clair ; une réponse tronquée par la limite de jetons passe au fournisseur suivant.
- Migration 8 (`repo_settings.provider_order`, après la migration 7 `deliveries.done` venue de dev), appliquée automatiquement au démarrage.
- Non vérifié : aucun appel réel aux nouveaux fournisseurs ni aux tunnels (voir GAPS.md).

## Fonctionnalités
Voir [FEATURES.md](FEATURES.md).
