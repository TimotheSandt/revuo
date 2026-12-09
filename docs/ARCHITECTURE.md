# Architecture

## Décisions
- TypeScript, Node 24, Fastify, Octokit, SQLite, rendu serveur + htmx, un seul conteneur applicatif.
- Docker Compose : `app` + `caddy` (HTTPS automatique). Sauvegarde par copie du fichier SQLite.
- Auth du site : OAuth GitHub + liste de comptes autorisés, TOTP et passkeys, sessions cookie, CSRF, rate-limit.
- Mail : SMTP par défaut, API Resend en option.
- Revue par dépôt : mode « diff + fichiers liés » (défaut) ou « agent » (Claude Agent SDK, lecture seule du dépôt par l'API GitHub, sans clone).
- Publication par dépôt : « commentaires seulement » (défaut) ou « peut demander des changements ».

## Modules
```
src/server.ts   Fastify, routes, hooks de sécurité
src/config/     env validée (zod), chiffrement des secrets
src/db/         schéma et migrations
src/github/     JWT app, jetons d'installation, webhooks, manifeste, polling
src/review/     pipeline : file, filtres, contexte, prompt, parsing, publication, incrémental
src/providers/  interface Provider, implémentations, chaîne de repli
src/notify/     SMTP, Resend
src/accounts/   comptes (USR-01), propriétaires des installations (USR-02), identifiants par compte (USR-03),
                partages et limites (USR-04), auteurs autorisés par compte (USR-05)
src/web/        auth, 2FA, pages
deploy/         compose, Caddyfile, .env.example
tests/          unitaires et intégration
```
Couches : `web` et `github` appellent `review` ; `review` appelle `providers` et `notify` ; `providers` n'importe rien d'autre. Contrôle automatique prévu par règle ESLint (import restrictions).

## Réglages par dépôt
`src/review/settings.ts` : valeurs globales tirées de `.env` (branches, langue, consignes, publication, mode), valeurs du compte propriétaire (auteurs `AuthorStore`, ordre des fournisseurs `ProviderOrderStore`), surcharges par dépôt en base (table `repo_settings`, champ `NULL` = valeur héritée). Le pipeline lit les réglages effectifs à chaque événement. Réglages de l'instance (auteurs des dépôts sans propriétaire, ordre des administrateurs) : table `instance_settings`. Les identifiants des fournisseurs ne viennent que du site, chiffrés (secrets `provider_key:<id>`, `provider_model:<id>`, `provider_url:<id>`, `provider_headers:<id>`, préfixés `user:<id>:` pour un compte) ; `src/config/legacy.ts` copie une fois en base les anciennes variables de `.env`.

## Comptes
`src/accounts/` (jalon 4). Un compte (`users`) naît à la connexion GitHub selon `SIGNUP_MODE` ; les comptes de `.env` sont toujours actifs. Une installation de l'app (`installations`) appartient à un compte, sinon à l'instance ; le propriétaire d'un dépôt `owner/nom` est celui de l'installation du compte `owner`. Pour chaque revue, `Credentials.setsFor(propriétaire)` donne les jeux d'identifiants essayés dans l'ordre : ceux du compte (ceux de l'instance pour un administrateur) dans sa limite du mois, puis les partages reçus dans leur limite. Chaque fournisseur porte `billing` (compte payeur, partage) enregistré sur l'appel (`reviews.key_owner_id`, `share_id`) : c'est ce qui sert au calcul des limites. Les auteurs autorisés par défaut viennent du compte propriétaire (`AuthorStore`), une surcharge de dépôt les remplace.

## Mode de revue agent
`src/review/agent.ts` : Claude Agent SDK sans aucun outil intégré (pas de shell, pas de lecture du disque, pas de réseau). Le modèle explore le dépôt par trois outils d'un serveur MCP en mémoire (`list_files`, `read_file`, `search`) qui lisent l'arbre du commit relu via l'API GitHub (`src/review/repo-reader.ts`). Aucun clone, donc rien à isoler sur le disque du serveur ; les secrets du processus ne sont pas transmis. La recherche applique le motif du modèle dans un `worker_threads` arrêté au bout de 2 s ; le volume lu par revue est borné. En cas d'échec, de réponse non conforme ou sans identifiant Claude, la revue repasse en mode simple.

## Interface Provider
`complete({ system, user, maxTokens, signal }) -> { text, model, usage }`. Le fournisseur ne connaît pas le format de revue : `src/review/` construit les prompts, valide la sortie JSON (zod) et place les commentaires sur des lignes réelles du diff. Le repli (`completeWithFallback`) enchaîne les fournisseurs dans l'ordre du dépôt (`repo_settings.provider_order`, PRV-08), à défaut l'ordre par défaut du compte propriétaire (page Fournisseurs), à défaut tous les fournisseurs. Fournisseurs (`src/providers/`) : Claude par clé API et par abonnement, Gemini (API native), et un client « chat completions » commun à Mistral, OpenAI, OpenRouter, Ollama et toute API compatible (vLLM). Modèles : choisis sur le site par compte, `.env` donnant la valeur par défaut. URL d'Ollama ou d'une API compatible : celle de `.env` (fixée par l'administrateur, adresse interne permise, réservée à l'instance) ou celle saisie sur le site par un compte, jointe par `publicFetch` (`src/providers/public-fetch.ts`) : HTTPS, adresse publique vérifiée dans la fonction `lookup` de la socket (donc au moment de la connexion, contre le DNS rebinding), aucune redirection suivie, réponse bornée.

## GitHub App
Permissions minimales : pull_requests write, contents read, metadata read, issues write (mentions). Événements : pull_request, issue_comment, pull_request_review_comment. Secrets uniquement côté serveur.

## Sécurité
Signature HMAC vérifiée avant traitement, secrets chiffrés (AES-256-GCM, clé maître dans l'environnement), aucun secret dans les logs ni l'UI.
