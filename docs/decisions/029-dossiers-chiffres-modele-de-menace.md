# 029 — Dossiers chiffrés : modèle de menace (serveur actif malveillant, clients installés seuls de confiance, post-quantique)

_Date : 2026-12-23 — Statut : **proposé, à valider par Ben** (relu par un relecteur indépendant en cryptographie offensive, constats intégrés). Il fige des décisions déjà prises par Ben le 2026-12-23 (réponses Q2, Q4, Q5 et Q12, `points/coffre-chiffre.md` § 3). Chantier `coffre-chiffre` ; étude `specs/coffre-chiffre-etude.md` (v0.3) § 3, § 6.7 et § 7.4 ; spécification `specs/chiffrement-e2e-perso.md`._

## Contexte

- La spécification (§ 2) supposait un serveur **curieux mais honnête** : il lit ce qu'il stocke, mais ne falsifie rien.
- Les publications 2022-2026 sur les stockages chiffrés et les gestionnaires de mots de passe montrent que presque tous ces produits tombent face à un serveur qui **modifie** ce qu'il sert :
  - MEGA (S&P 2023) ;
  - Nextcloud (EuroS&P 2024) ;
  - Sync, pCloud, Seafile, Icedrive, Tresorit (CCS 2024) ;
  - Bitwarden, LastPass, Dashlane (USENIX Security 2026).
- Les attaques en cause : substitution de clés publiques, échange ou injection de fichiers, déplacement entre dossiers, rétrogradation des paramètres.
- Ces protections ne s'ajoutent pas après coup sans changer le format.
- Le code JavaScript des applications Twake est servi par l'espace. Une page qui recevrait des clés pourrait être remplacée par le serveur par une page qui les exfiltre : vérifier l'origine n'aide pas, puisque l'attaquant **est** l'origine.
- Les fichiers d'un Drive restent stockés des années. Un attaquant qui les enregistre aujourd'hui pourrait casser plus tard les échanges de clés classiques (X25519) avec un calculateur quantique. ML-KEM et ML-DSA sont normalisés (FIPS 203 et 204), et la crate Rust `age` 0.13.0 (2026-12-01) fournit des destinataires natifs hybrides ML-KEM-768 + X25519 (`age::pq`), vérifié.

## Décision

- **Adversaire de référence : le serveur actif malveillant.** Il s'agit de l'opérateur, ou de quiconque contrôle cozy-stack, CouchDB, le stockage, ou le jeton d'un appareil.
  - Il voit tout ce qui est stocké.
  - Il peut modifier, supprimer, rejouer, échanger, injecter tout document, fichier, version, métadonnée, flux de changements, paramètre ou clé publique qu'il sert.
  - Il peut aussi changer le code web qu'il sert.
- **Propriétés exigées dès la v1** :
  - confidentialité des contenus et des noms (sauf le nom de la racine d'un dossier chiffré) ;
  - intégrité et authenticité de chaque contenu et de chaque nom, liés à **leur** fichier, à **leur** dossier et à **leur** auteur ;
  - aucun clair servi à une application avant vérification du fichier entier ;
  - aucune rétrogradation : versions, paramètres et clés publiques sont authentifiés, et le client impose des planchers ;
  - **échec fermé** : un dossier qui porte une trace de chiffrement n'est jamais traité comme en clair ;
  - une opération distante qui fait traverser la frontière d'un dossier chiffré est mise en **quarantaine**, jamais appliquée telle quelle.
- **Code de confiance : uniquement les clients installés et signés.** Twake Desktop NG d'abord, l'application mobile ensuite.
  - **Le navigateur ne déchiffre jamais** : il faut une application installée pour lire un dossier chiffré.
  - Le code servi par l'espace n'est pas de confiance, qu'il tourne dans un navigateur ou dans une fenêtre d'application de Twake Desktop NG. Aucune clé, aucun nom ni contenu en clair ne lui est donné.
  - Une API du trousseau pour ces applications ne viendra qu'avec une vérification de l'intégrité de leur code (paquets signés par Linagora, vérifiés par le poste) : étude séparée.
- **Post-quantique dès la v1** :
  - **hybride partout où intervient une clé publique** : échange de clés ML-KEM-768 + X25519, signatures composites ML-DSA-65 + Ed25519 (brouillon IETF, les deux moitiés exigées) ;
  - **symétrique en 256 bits** partout ailleurs (AES-256, HKDF-SHA-256, secrets de 256 bits), à une exception près : la clé de fichier d'age fait 128 bits (format d'age), ce qui correspond au niveau post-quantique 1 du NIST et est accepté.
- **Assumé et affiché (hors de portée)** :
  - métadonnées : arborescence, nombre d'éléments, tailles à quelques octets près, longueur des noms arrondie à 16 octets, dates, auteurs ;
  - suppression, masquage ou retour à un état ancien mais authentique, détecté seulement pour ce qu'un appareil a déjà vu ;
  - force brute hors ligne de la phrase secrète par le serveur, freinée par Argon2id et la force de la phrase ;
  - poste compromis pendant le déverrouillage ;
  - autres processus de la session de l'utilisateur ;
  - copies déjà faites (sauvegardes, caches des autres appareils, blocs non effacés).

## Conséquences

- **Le format du dossier chiffré** (ADR 031) porte, pour chaque fichier :
  - des signatures par appareil ;
  - des identifiants de dossier choisis par le client ;
  - une vérification complète du fichier avant usage.
- **Le service de synchro** a une règle unique de frontière (quarantaine). La liste « Problèmes des dossiers chiffrés » propose des actions en un clic.
- **Les fenêtres d'applications** (Drive, etc.) et Twake Drive NG dans le navigateur montrent les dossiers chiffrés verrouillés, avec un renvoi vers l'application.
- **Le partage** est réservé à des destinataires qui ont une application installée. Il n'y aura pas de lien de partage qui déchiffre dans un navigateur sans nouvelle décision.
- **Tests** : un mandataire « serveur malveillant » fait partie de la suite du domaine chiffrement (étude § 13).
- **Coûts** :
  - environ 4,6 Ko de métadonnées signées par fichier, à cause de la signature ML-DSA ;
  - des crates post-quantiques jeunes, qui seront couvertes par la revue externe ;
  - le navigateur exclu du chiffrement ;
  - une revue de sécurité externe avant toute diffusion hors test.
