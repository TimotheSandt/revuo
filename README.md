# Revuo

Service auto-hébergé de revue de code par IA pour GitHub. Une GitHub App relit vos pull requests, publie un résumé et des commentaires sur les lignes, et répond aux mentions `@revuo`. Sous licence MIT.

## Fonctionnement
1. Vous déployez le serveur sur un VPS (Docker Compose + Caddy, HTTPS automatique).
2. Vous créez l'app GitHub en un clic depuis le serveur (manifeste, permissions minimales).
3. À chaque PR ouverte ou mise à jour par un auteur autorisé, le serveur récupère le diff et le contexte, interroge l'IA et publie la revue sous le nom de l'app.
4. Les secrets (clé privée de l'app, secret des webhooks, clés d'IA) restent sur le serveur, chiffrés en base ; rien n'est ajouté aux dépôts surveillés.

## État
Jalons 1 à 3 livrés et testés hors ligne : serveur et app GitHub, site de configuration protégé (connexion GitHub, TOTP, passkeys), et fournisseurs d'IA au choix avec repli par dépôt (Claude par abonnement ou clé API, Mistral, Gemini, OpenAI, OpenRouter, Ollama, vLLM). Restent à valider en conditions réelles : l'installation sur un vrai VPS (DOC-01) et les appels réels aux fournisseurs (PRV-02 à PRV-07), d'où leur statut « Partiel ». Voir [docs/STATUS.md](docs/STATUS.md) pour l'état prouvé et [docs/JALONS.md](docs/JALONS.md) pour la suite (dépôts externes par mail).

## Installation
Guide complet, du VPS vide au service en ligne : [docs/INSTALLATION.md](docs/INSTALLATION.md).

## Développement
```bash
npm ci
npm run typecheck && npm run lint && npm test
npm run build
```
Lancer en local : copier `deploy/.env.example` en `.env` à la racine, le remplir (`PUBLIC_URL` peut pointer vers un tunnel smee.io ou Cloudflare), puis `npm run dev`.
