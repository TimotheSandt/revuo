# Questions ouvertes

Tranchées par l'utilisateur : nom Revuo (app, dépôt et sous-domaine `revuo.<domaine>`), licence MIT, fusions autorisées à l'agent jusqu'à `dev` (jamais `main`).

Tranché le 2026-12-02 (comptes, jalon 4) : chaque compte colle son propre jeton ou sa clé (pas de connexion OAuth Anthropic pour un site tiers) ; tout compte peut partager ses identifiants avec des comptes qu'il choisit, avec des limites pour lui-même et pour chaque partage ; une variable décide si la création de compte doit être validée (`SIGNUP_MODE`).

Interprétations retenues pour le jalon 4, à confirmer :
- Limites : mensuelles (mois civil UTC), en nombre d'appels et en coût estimé en dollars ; un appel sans coût renvoyé ne compte que dans le nombre (l'abonnement Claude renvoie un coût estimé par le SDK, compté comme tel).
- Un partage porte sur tous les identifiants du compte qui partage ; le compte qui reçoit les essaie après les siens.
- Sans `ADMIN_LOGINS`, les comptes de `WEB_ALLOWED_LOGINS` restent administrateurs, pour ne rien changer aux installations existantes.

1. Nom exact du domaine et du sous-domaine de production (à fournir au déploiement).
