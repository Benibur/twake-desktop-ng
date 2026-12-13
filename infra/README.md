# Infrastructure de test (Twake Desktop NG)

## Stack Twake de test (`infra/stack/`)
cozy-stack + CouchDB + serveur OnlyOffice + Mailpit, en Docker rootless, publiés par
[dev-hub](https://dev.sonadresse.com) :

| Adresse | Rôle | Accès |
|---|---|---|
| `https://alice.cozy.tdesk.dev.sonadresse.com` (et `bob`, `claire`) | instances de test, applications en sous-domaines plats (`alice-drive…`) | hors SSO, mots de passe forts |
| `https://onlyoffice.cozy.tdesk.dev.sonadresse.com` | serveur OnlyOffice | hors SSO, protégé par JWT |
| `https://mail.tdesk.dev.sonadresse.com` | Mailpit (e-mails de la plateforme) | derrière Authelia |

```
bin/stack init              # une fois : secrets dans ~/.config/tdesk/stack.env (hors dépôt)
bin/stack up | down | ps | logs [service]
bin/stack reset [small]     # recrée alice, bob, claire et charge le jeu de données
bin/stack passwords         # adresses et mots de passe des instances
bin/stack token alice       # client OAuth + jeton pour les tests automatiques (JSON)
bin/stack cli <args…>       # cozy-stack <args…> dans le conteneur (le port admin 6060 n'est jamais publié)
node tests/stack/smoke.mjs <file-id> <dossier>   # connexion, Drive, ouverture d'un docx dans OnlyOffice
```

## Jeux de données (`infra/datasets/`)
- `small` : l'arborescence de la maquette (Projets/Lancement 2027 avec docx, xlsx, pptx, pdf, images)
  et des cas limites (accents, nom interdit sous Windows, fichier vide, chemin de plus de 260
  caractères). Généré par `generate-small.py` (voir l'en-tête du script), chargé par `small/load.sh`.
- À venir : `sharing` (dossier partagé et drive partagé entre alice, bob et claire), `large` (100 000 éléments).
