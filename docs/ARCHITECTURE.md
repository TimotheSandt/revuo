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
src/web/        auth, 2FA, pages
deploy/         compose, Caddyfile, .env.example
tests/          unitaires et intégration
```
Couches : `web` et `github` appellent `review` ; `review` appelle `providers` et `notify` ; `providers` n'importe rien d'autre. Contrôle automatique prévu par règle ESLint (import restrictions).

## Réglages par dépôt
`src/review/settings.ts` : valeurs globales tirées de `.env`, surcharges par dépôt en base (table `repo_settings`, champ `NULL` = valeur globale). Le pipeline lit les réglages effectifs à chaque événement. Les clés des fournisseurs saisies sur le site (secrets `provider_key:<id>`) priment sur l'environnement.

## Mode de revue agent
`src/review/agent.ts` : Claude Agent SDK sans aucun outil intégré (pas de shell, pas de lecture du disque, pas de réseau). Le modèle explore le dépôt par trois outils d'un serveur MCP en mémoire (`list_files`, `read_file`, `search`) qui lisent l'arbre du commit relu via l'API GitHub (`src/review/repo-reader.ts`). Aucun clone, donc rien à isoler sur le disque du serveur ; les secrets du processus ne sont pas transmis. La recherche applique le motif du modèle dans un `worker_threads` arrêté au bout de 2 s ; le volume lu par revue est borné. En cas d'échec, de réponse non conforme ou sans identifiant Claude, la revue repasse en mode simple.

## Interface Provider
`complete({ system, user, maxTokens, signal }) -> { text, model, usage }`. Le fournisseur ne connaît pas le format de revue : `src/review/` construit les prompts, valide la sortie JSON (zod) et place les commentaires sur des lignes réelles du diff. Le repli (`completeWithFallback`) enchaîne les fournisseurs dans l'ordre du dépôt (`repo_settings.provider_order`, PRV-08), à défaut `PROVIDER_ORDER`. Fournisseurs (`src/providers/`) : Claude par clé API et par abonnement, Gemini (API native), et un client « chat completions » commun à Mistral, OpenAI, OpenRouter, Ollama et toute API compatible (vLLM). Modèles et URL ne viennent que de `.env` ; seules les clés peuvent être saisies sur le site.

## GitHub App
Permissions minimales : pull_requests write, contents read, metadata read, issues write (mentions). Événements : pull_request, issue_comment, pull_request_review_comment. Secrets uniquement côté serveur.

## Sécurité
Signature HMAC vérifiée avant traitement, secrets chiffrés (AES-256-GCM, clé maître dans l'environnement), aucun secret dans les logs ni l'UI.
