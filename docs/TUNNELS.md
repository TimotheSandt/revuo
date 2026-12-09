# Joindre un modèle local (Ollama, vLLM) depuis le VPS

Revuo tourne sur un VPS ; votre carte graphique est chez vous, derrière une box qui n'accepte aucune connexion entrante. Deux façons de relier les deux sans ouvrir de port sur la box :

| | Tailscale (recommandé) | Cloudflare Tunnel |
|---|---|---|
| Principe | Réseau privé chiffré (WireGuard) entre le VPS et votre machine | Votre machine ouvre une connexion sortante vers Cloudflare, qui publie un nom de domaine |
| Exposition | Rien sur Internet | Une URL publique, à protéger par Cloudflare Access |
| Prérequis | Compte Tailscale gratuit | Domaine géré par Cloudflare, compte gratuit |
| Qui peut l'utiliser | L'administrateur du serveur seulement (adresse privée : `OLLAMA_BASE_URL` dans `.env`) | Tout compte (URL publique saisie sur le site, page **Fournisseurs**) ou l'administrateur dans `.env` |
| Réglage Revuo | `OLLAMA_BASE_URL=http://100.x.y.z:11434/v1` dans `.env` | Page **Fournisseurs** : URL `https://ollama.example.com/v1` et en-têtes Access ; ou `OLLAMA_BASE_URL` + `OLLAMA_EXTRA_HEADERS` dans `.env` |

Un membre qui veut brancher sa propre machine passe par l'option B (ou toute autre exposition publique en HTTPS protégée par un jeton : Tailscale Funnel, ngrok, reverse proxy sur son serveur) : une URL saisie sur le site doit être publique, les adresses Tailscale (100.64.0.0/10) et privées y sont refusées.

Tout ce qui suit vaut aussi pour vLLM (port 8000 par défaut) avec `OPENAI_COMPAT_BASE_URL`, `OPENAI_COMPAT_MODEL` et `OPENAI_COMPAT_EXTRA_HEADERS` (ou les champs du fournisseur « Autre API compatible OpenAI » sur le site) ; dans ce cas, l'identifiant à mettre dans l'ordre est `openai-compatible`, pas `ollama`.

Les revues passent par Internet en clair seulement si vous le voulez : les deux options chiffrent le trajet. Elles transportent le code de vos PR : la machine qui fait tourner le modèle le voit.

## Préparer le modèle (machine locale)
1. Installez Ollama (ollama.com) et téléchargez un modèle adapté au code, par exemple `ollama pull qwen2.5-coder:14b` (choisissez une taille qui tient dans la mémoire de votre carte).
2. Allongez le contexte : une revue envoie le diff et les fichiers liés, souvent plus de 20 000 jetons. Sans réglage, Ollama tronque le prompt sans erreur.
   ```bash
   # Linux (service systemd)
   sudo systemctl edit ollama
   # ajouter :
   # [Service]
   # Environment="OLLAMA_CONTEXT_LENGTH=32768"
   # Environment="OLLAMA_HOST=0.0.0.0:11434"     # seulement pour Tailscale, voir plus bas
   sudo systemctl restart ollama
   ```
   Windows ou macOS : variables d'environnement utilisateur `OLLAMA_CONTEXT_LENGTH` et `OLLAMA_HOST`, puis redémarrer Ollama.
3. Vérifiez en local : `curl http://localhost:11434/v1/models` liste le modèle.

vLLM : lancez-le avec une clé lue dans l'environnement, pour qu'elle n'apparaisse ni dans la liste des processus ni dans l'historique du shell, et enregistrez la même clé sur le site (page **Fournisseurs**, « Autre API compatible OpenAI ») :
```bash
read -rs VLLM_API_KEY && export VLLM_API_KEY   # saisie masquée ; vLLM lit cette variable
vllm serve <modèle> --max-model-len 32768 --host 127.0.0.1 --port 8000
```
Pour l'option A (Tailscale), remplacez `--host 127.0.0.1` par l'adresse Tailscale de la machine (`--host 100.x.y.z`) ; pour l'option B, gardez `127.0.0.1`.

**Ports** : les exemples ci-dessous utilisent le port d'Ollama, 11434. Pour vLLM, remplacez-le partout par 8000 (règles du pare-feu, règle d'accès Tailscale, service du tunnel Cloudflare, URL).

## Option A : Tailscale
1. **Sur la machine locale** : installez Tailscale (tailscale.com/download) et connectez-vous. Notez son adresse : `tailscale ip -4` (forme `100.x.y.z`).
2. **Sur le VPS** :
   ```bash
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up            # ouvrez le lien affiché pour rattacher le VPS à votre compte
   tailscale ping 100.x.y.z     # doit répondre
   ```
3. **Ollama n'écoute que sur 127.0.0.1 par défaut** : `OLLAMA_HOST=0.0.0.0:11434` (étape 2 ci-dessus) le rend joignable par Tailscale. Ollama n'a pas d'authentification : bloquez le port 11434 sur tout sauf Tailscale avec le pare-feu de la machine locale, par exemple sous Linux :
   ```bash
   sudo ufw status numbered     # UFW est souvent inactif après installation ; repérez toute règle qui autorise déjà 11434
   sudo ufw allow OpenSSH       # avant d'activer UFW si vous administrez cette machine par SSH
   sudo ufw allow in on tailscale0 to any port 11434 proto tcp
   sudo ufw deny 11434/tcp
   sudo ufw enable
   sudo ufw status numbered     # la règle tailscale0 doit précéder le refus, aucune autre règle ne doit autoriser 11434
   ```
   UFW applique la première règle qui correspond : supprimez (`sudo ufw delete <numéro>`) toute autorisation plus large placée avant. Vérifiez ensuite depuis un autre appareil du réseau local que `curl http://<ip-locale>:11434/v1/models` échoue, et depuis le VPS que `curl http://100.x.y.z:11434/v1/models` répond.
   Sous Windows : règle entrante du pare-feu limitée à la plage `100.64.0.0/10`, et aucune autre règle qui autorise Ollama sur les réseaux privés ou publics.
4. **Limitez ce que le VPS peut joindre** (recommandé) : un nouveau tailnet autorise toutes les connexions entre ses appareils, et ajouter une règle ne retire pas cette autorisation. Dans la console Tailscale, « Access controls » :
   - attribuez l'étiquette `tag:revuo` au VPS et `tag:gpu` à la machine locale (page « Machines », « Edit ACL tags »), après les avoir déclarées dans `tagOwners` ;
   - **remplacez** la règle par défaut (`"src": ["*"], "dst": ["*:*"]`) par des règles précises : la vôtre pour vos appareils personnels, et pour le VPS seulement :
   ```json
   {
     "tagOwners": { "tag:revuo": ["autogroup:admin"], "tag:gpu": ["autogroup:admin"] },
     "acls": [
       { "action": "accept", "src": ["autogroup:member"], "dst": ["*:*"] },
       { "action": "accept", "src": ["tag:revuo"], "dst": ["tag:gpu:11434"] }
     ]
   }
   ```
   Vérifiez ensuite depuis le VPS que `tailscale ping` vers un autre de vos appareils échoue et que le port 11434 de la machine locale répond.
5. **Dans `deploy/.env` du VPS** :
   ```env
   OLLAMA_BASE_URL=http://100.x.y.z:11434/v1
   OLLAMA_MODEL=qwen2.5-coder:14b
   ```
   Puis, sur le site, page **Fournisseurs**, mettez `ollama` dans l'ordre de repli (ex. `ollama claude-api`). Utilisez l'adresse IP, pas le nom MagicDNS : le conteneur ne passe pas forcément par le résolveur de Tailscale. Le trafic du conteneur sort par le VPS, qui le route vers Tailscale : en général aucun réglage Docker n'est nécessaire. Exception : si le filtrage avec état de Tailscale est actif sur le VPS, le VPS joint Ollama mais pas le conteneur (voir Dépannage).
6. `cd deploy && docker compose up -d`, puis vérifiez depuis le conteneur :
   ```bash
   docker compose exec app node -e "fetch(process.env.OLLAMA_BASE_URL + '/models').then(r => r.text()).then(console.log)"
   ```

## Option B : Cloudflare Tunnel
À choisir si vous ne voulez rien installer sur le VPS ou si votre domaine est déjà chez Cloudflare. Le modèle reçoit une URL publique : **protégez-la par Cloudflare Access**, sinon n'importe qui peut utiliser votre carte graphique.

Protégez l'URL **avant** de la publier : sinon Ollama est accessible à tous entre la publication et la création de la politique.

1. **Jeton de service** : dans le tableau de bord Cloudflare Zero Trust, « Access » → « Service auth » → « Service Tokens » → créez un jeton `revuo`. Copiez le « Client ID » complet (il se termine par `.access`) et le « Client Secret » (montré une seule fois).
2. **Application Access** : « Access » → « Applications » → « Add an application » (Self-hosted) sur `ollama.example.com`, avec une politique d'action **Service Auth** qui inclut ce jeton.
3. **Tunnel, sur la machine locale** : installez `cloudflared` (developers.cloudflare.com, « Downloads »). « Networks » → « Tunnels » → « Create a tunnel » (type Cloudflared), nommez-le `revuo-ollama`, copiez la commande d'installation proposée et lancez-la (elle installe le service avec son jeton).
4. Dans le tunnel, « Public hostname » : sous-domaine `ollama`, domaine `example.com`, service `HTTP` → `localhost:11434`. Ici Ollama reste sur `127.0.0.1`, n'ajoutez pas `OLLAMA_HOST`.
   - Ollama refuse les requêtes dont l'en-tête `Host` n'est pas local : dans « Additional application settings » → « HTTP Settings », mettez « HTTP Host Header » à `localhost:11434`.
5. Vérifiez qu'une requête sans jeton est refusée et qu'avec il passe. Le secret est saisi sans écho et passé à `curl` par un fichier d'en-têtes lu sur l'entrée standard, jamais dans la ligne de commande :
   ```bash
   curl -i https://ollama.example.com/v1/models                       # 403 ou page de connexion
   read -rs CF_SECRET
   printf 'CF-Access-Client-Id: <id>\nCF-Access-Client-Secret: %s\n' "$CF_SECRET" | curl -H @- https://ollama.example.com/v1/models
   unset CF_SECRET
   ```
6. **Sur le site**, page **Fournisseurs**, carte Ollama (même `<id>`, complet, que dans le `curl` ci-dessus) :
   - URL : `https://ollama.example.com/v1` ;
   - en-têtes : `{"CF-Access-Client-Id":"<id>","CF-Access-Client-Secret":"<secret>"}` (objet JSON sur une ligne, chiffré en base, jamais réaffiché) ;
   - modèle : `qwen2.5-coder:14b` ;
   - ordre de repli : `ollama claude-api` par exemple.

   L'administrateur peut aussi le régler dans `deploy/.env` (`OLLAMA_BASE_URL`, `OLLAMA_MODEL`, `OLLAMA_EXTRA_HEADERS`, fichier en `chmod 600`), puis `cd deploy && docker compose up -d` : le conteneur ne relit `.env` qu'à sa création.

## Repli quand la machine locale est éteinte
Une revue appelée pendant que votre machine dort échoue sur `ollama` (« injoignable », ou HTTP 502/530 avec Cloudflare) et passe au fournisseur suivant de l'ordre. Mettez donc toujours un fournisseur distant derrière (ordre `ollama claude-api` sur la page **Fournisseurs**, ou par dépôt sur la page **Dépôts**). Le délai de revue `REVIEW_TIMEOUT_MS` (5 min par défaut) couvre aussi un modèle local lent : s'il est dépassé, la revue échoue sans repli.

## Dépannage
| Symptôme | Cause probable |
|---|---|
| `[ollama] injoignable (ECONNREFUSED, ETIMEDOUT…)` | Machine éteinte, Tailscale déconnecté (`tailscale status`), Ollama encore sur 127.0.0.1 (option A), ou pare-feu local |
| Le VPS joint Ollama (`curl http://100.x.y.z:11434/v1/models`) mais pas le conteneur | Filtrage avec état de Tailscale sur le VPS : `sudo iptables -L -v` (chaîne `ts-forward`, paquets rejetés depuis le réseau Docker), `tailscale netcheck` pour le routage. Désactivez-le avec `sudo tailscale set --stateful-filtering=false`, en gardant les règles d'accès restrictives de l'étape 4 |
| `HTTP 403` avec Cloudflare | Jeton de service absent, faux, ou non inclus dans la politique de l'application Access |
| `HTTP 530` ou `502` avec Cloudflare | Tunnel arrêté (`cloudflared` ne tourne plus) ou Ollama arrêté |
| `HTTP 404 … model … not found` | Le modèle (page **Fournisseurs** ou `OLLAMA_MODEL`) ne correspond à aucun modèle de `ollama list` |
| `[ollama] injoignable (EADDRNOTPUBLIC)` | URL saisie sur le site qui pointe vers une adresse privée, locale ou Tailscale : refusée par sécurité. Exposez le serveur publiquement en HTTPS (option B) ou demandez à l'administrateur de le mettre dans `.env` |
| `HTTP 301/302/307` avec une URL du site | Les redirections ne sont pas suivies : saisissez l'URL finale (souvent `https://` au lieu de `http://`, ou `/v1` manquant) |
| Revue publiée mais hors sujet ou JSON refusé | Contexte trop court (prompt tronqué) ou modèle trop petit : augmentez `OLLAMA_CONTEXT_LENGTH`, essayez un modèle plus grand |
