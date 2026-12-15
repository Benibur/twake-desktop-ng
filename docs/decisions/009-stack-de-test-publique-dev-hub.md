# 009 — Stack Twake de test en conteneurs, publiée par dev-hub sous *.cozy.tdesk

_Date : 2026-12-13 — Statut : **accepté** par Ben le 2026-12-15 ; initialement proposé (environnement de test, § 4)_

## Contexte
Les tests (serveur, conteneurs, VM) et le PC de Ben doivent joindre la même stack de test, avec
OnlyOffice, plusieurs comptes et des partages, sans tunnel ni autorité de certification locale.
dev-hub publie déjà `*.cozy.tdesk.dev.sonadresse.com` avec un vrai certificat ; son ADR 001 prévoit
que la stack Cozy de test soit hors SSO, protégée par des mots de passe forts.

## Décision proposée
- cozy-stack, CouchDB, OnlyOffice Document Server (JWT), Mailpit et Toxiproxy en Compose rootless
  (`infra/stack/`), sur le réseau `dev-hub_default` ; sous-domaines plats.
- Instances `alice`, `bob`, `claire` (et des instances jetables par test) créées par
  `bin/stack reset <jeu>` avec des mots de passe aléatoires stockés dans `~/.config/tdesk/`.
- Jeux de données versionnés `small`, `sharing` (avec un drive partagé) et `large` (100 000 éléments).
- Réinitialisation par recréation (moins d'une minute visée) ou par instantané btrfs (`cp --reflink`).
- Port d'administration 6060 jamais publié.

## Conséquences
- Une seule adresse partout ; aucune configuration réseau dans les VM ni sur le PC de Ben.
- La stack est joignable sur Internet : uniquement des données fictives, des mots de passe forts,
  et pas d'inscription ouverte.
