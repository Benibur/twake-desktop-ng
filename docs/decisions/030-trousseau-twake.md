# 030 — Trousseau Twake : une clé racine par utilisateur, déverrouillée par une phrase secrète propre

_Date : 2026-12-23 — Statut : **proposé, à valider par Ben** (relu par un relecteur indépendant en cryptographie offensive, constats intégrés). Il fige des décisions de Ben du 2026-12-23 (Q1, Q3, Q4, Q11, Q14 ; `points/coffre-chiffre.md` § 3). La partie **récupération** : Q19 à Q22 décidées, mécanisme en attente de Q28 (étude `specs/coffre-chiffre-recuperation.md`) et sera complétée par un ADR suivant. Chantier `coffre-chiffre` ; étude `specs/coffre-chiffre-etude.md` (v0.3) § 6. Modèle de menace : ADR 029._

## Contexte

- Ben veut qu'**un seul secret de l'utilisateur** déverrouille, sur le poste, les clés de tous les usages chiffrés de bout en bout de Twake : le Drive d'abord, d'autres applications ensuite.
- Trois racines étaient possibles :
  - **S1, le mot de passe maître de Twake Pass.** Il hérite de PBKDF2, de clés parfois générées par le serveur, et du lien avec le mot de passe de connexion.
  - **S2, une phrase secrète propre.**
  - **S3, S2 plus un secret d'appareil.**
- Ben a retenu S2, avec S3 préparé dans le format.
- Vocabulaire décidé (Q1) :
  - « trousseau Twake » dans la documentation technique seulement ;
  - dans l'interface : « Phrase secrète Twake », « Déverrouiller les dossiers chiffrés », « Dossier chiffré de bout en bout ».
  - « Coffre » désigne déjà le coffre du système (ADR 015).

## Décision

- **Composant de plateforme** :
  - format documenté et versionné, avec vecteurs de test publiés ;
  - Twake Desktop NG en est la première implémentation, dans la crate Rust `twake-e2e` ;
  - l'application mobile suivra sur le même format, de préférence avec la même crate ;
  - le navigateur n'est pas un client du trousseau (ADR 029).
- **Clé racine** `K_racine` : 256 bits aléatoires, tirés par le client. Tout le reste en dérive par HKDF-SHA-256, avec une chaîne d'information par usage, ou est chiffré sous elle :
  - `K_registre` : le registre (dossiers chiffrés, identités épinglées, réglages et politique de récupération) ;
  - `K_app(<usage>)` : `drive`, plus tard `notes`, `pass`… ;
  - la clé locale qui chiffre les noms dans la base SQLite (Q11 a) : les journaux ne contiennent que des identifiants.
- **Identités** (gardées dans le trousseau, privées sous `K_racine`) :
  - une identité d'utilisateur : réception hybride ML-KEM-768 + X25519 (`age::pq`) et signature hybride ML-DSA-65 + Ed25519 ;
  - publiques auto-signées et épinglées dans le registre ;
  - **une clé de signature par appareil**, certifiée par l'identité, dès la v1.
- **Enveloppes de `K_racine`**, une par moyen d'accès. Toutes en AES-256-GCM avec :
  - un engagement de clé ;
  - comme données associées : version, type, identifiant du trousseau, identifiant de l'enveloppe et de l'appareil, paramètres ;
  - un sel aléatoire par enveloppe, jamais choisi par le serveur.

  Les moyens d'accès :
  - **phrase secrète** (Argon2id : paramètres du client, calibrés à environ 1 s ; plancher 64 Mio / 3 passes imposé à la lecture) ;
  - **appareil « gardé déverrouillé »** : clé dans le coffre du système, option désactivée par défaut ;
  - **clé de récupération** `K_rec` : ouverte par des moyens de récupération, mécanisme fixé par l'ADR qui suivra Q18. Deux règles valent quel que soit ce mécanisme : le trousseau ne garde **jamais les secrets des moyens** (au plus leurs clés publiques), et `K_rec` **change** à chaque retrait de moyen ;
  - **types réservés** dans le format, sans interface en v1 : secret d'appareil (S3), clé d'accès (passkey PRF), clé matérielle, organisation.
- **Phrase secrète** : la phrase proposée par défaut est faite de mots tirés au hasard, avec une force minimale exigée et un bouton « enregistrer dans Twake Pass ». **Changer de phrase ne rechiffre rien** : une nouvelle enveloppe remplace l'ancienne.
- **Stockage sur l'espace** : doctype privé `io.twake.keyring`, lu et écrit avec le jeton de l'appareil.
  - Le document principal a un **identifiant fixe** : une création concurrente donne un 409 au second appareil, qui reprend le premier trousseau.
  - Un document par enveloppe d'appareil.
  - **Registre** en ajout seul, avec marques de suppression, compteur croissant, fusion en cas de conflit de révision. Il garde pour chaque dossier la version minimale de descripteur acceptée.
  - Un appareil neuf qui voit des traces de chiffrement refuse de créer un nouveau trousseau quand le serveur dit qu'il n'y en a pas.
- **Sur le poste** :
  - les clés ne vivent qu'en mémoire du service (`zeroize`, `mlock` si possible), effacées au verrouillage ;
  - la phrase est saisie dans une fenêtre native et transmise par une méthode réservée au processus principal ;
  - aucune clé brute ni `K_racine` sur le socket du service.
- **Verrouillage** (Q14) :
  - au verrouillage de la session ou à la mise en veille, et après 4 h d'inactivité ;
  - jamais pendant qu'un fichier chiffré est ouvert ;
  - déverrouillage rapide par Windows Hello pendant 24 h après une saisie complète ;
  - un seul verrou pour tous les dossiers.
- **Rotation de `K_racine`** au retrait d'un appareil, au retrait d'un moyen de récupération et à « ma phrase secrète a fuité » :
  - nouvelle racine, tout ré-enveloppé, nouvelle époque des dossiers pour les écritures futures, époques closes scellées par un manifeste (ADR 031) ;
  - aucun fichier rechiffré ;
  - nouvelle `K_rec` quand un moyen de récupération est retiré ou que la phrase a fuité, enveloppes des moyens restants refaites, sans rien redistribuer ;
  - **une récupération impose toujours une rotation complète** : le serveur peut avoir resservi un état ancien mais authentique.

  En v1 (Ben, Q21).
- **Pas de séquestre** : ni récupération par le support, ni enveloppe détenue par Linagora. L'enveloppe d'organisation reste réservée et ne sera jamais cachée à l'utilisateur (Q25).

## Conséquences

- **Une crate `twake-e2e` sans réseau**, avec des tests d'attaques du serveur : enveloppe resservie après rotation, paramètres Argon2id affaiblis, trousseau vide servi à un appareil neuf, création concurrente.
- **Méthodes RPC `keyring.*`** réservées au processus principal.
- **Généralisation du trait `SecretStore`** (`secrets.rs`) au-delà du compte OAuth.
- **Twake Pass** pourra devenir client du trousseau (sa clé gardée dans l'espace `pass`), pour qu'il n'y ait plus qu'un secret pour tout Twake. Ce sera à proposer à l'équipe Pass après leur refonte (Q17, noté dans `docs/todo.md`).
- **Récupération** : ADR suivant, après les réponses à Q18-Q22.
