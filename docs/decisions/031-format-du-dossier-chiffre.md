# 031 — Format d'un dossier chiffré (v1) : age post-quantique, noms AES-SIV, métadonnées signées, prêt pour le partage

_Date : 2026-12-23 — Statut : **proposé, à valider par Ben** (relu par un relecteur indépendant en cryptographie offensive, constats intégrés). Il fige des décisions de Ben du 2026-12-23 (Q7, Q9, Q12, Q16 ; partage requis, réponse à Q7 ; `points/coffre-chiffre.md` § 3) et la spec (§ 11 : dossiers choisis, noms chiffrés, format age). Chantier `coffre-chiffre` ; étude `specs/coffre-chiffre-etude.md` (v0.3) § 5.2, § 7 et § 9. Modèle de menace : ADR 029 ; clés : ADR 030._

## Contexte

- L'utilisateur choisit les dossiers qu'il chiffre : plusieurs dossiers sont possibles, chacun avec tout son contenu.
- Le serveur est supposé actif et malveillant (ADR 029).
- **cozy-stack** impose ses propres règles :
  - noms limités à environ 255 octets, avec caractères interdits ;
  - le type, les vignettes et l'indexation sont déduits de l'extension ;
  - des métadonnées libres par fichier, remplacées à chaque écriture ;
  - les dossiers ne reçoivent leurs métadonnées qu'après leur création ;
  - la corbeille et la restauration recréent les dossiers parents avec de nouveaux identifiants ;
  - un retour à une version restaure ses métadonnées.
- **age** authentifie un contenu pour une clé. Il ne le lie ni à un nom, ni à une place, ni à un auteur.
- Le partage doit venir juste après le prototype personnel (réponse de Ben à Q7). Le format v1 doit donc le porter **sans migration**.

## Décision

- **Racine d'un dossier chiffré** :
  - nom **en clair**, avec le conseil « choisissez un nom neutre » (Q9) ;
  - `metadata.twake_encrypted` = identifiant du dossier chiffré. C'est un indice à sens unique : il ne peut que faire traiter un dossier comme chiffré, jamais l'inverse.
- **Descripteur** : fichier caché `.twake-dossier-chiffre` à la racine. Il porte :
  - version du format, identifiant du dossier ;
  - **membres** (v1 : le propriétaire) avec leurs identités et leurs **rôles** (lecture, modification, administration) ;
  - **époques** ;
  - **enveloppes** age (`age::pq`) des clés des noms (par génération) et des clés d'époque, pour chaque membre ;
  - **manifestes** des époques closes (racine de Merkle des fichiers de l'époque) ;
  - numéro de version croissant, bail de conversion.

  Il est signé par le propriétaire, et un client n'accepte jamais une version inférieure à celle de son registre, ni un descripteur dont le propriétaire n'est pas épinglé chez lui.
- **Identifiant et clés du dossier** :
  - un **identifiant de dossier** aléatoire, indépendant de toute clé, qui ne change jamais ;
  - une **clé des noms** AES-256-SIV par **génération**, numérotée dans les métadonnées ;
  - une clé de contenu par **époque**, sous forme d'identité `age::pq` ;
  - ajouter un membre ne demande qu'une enveloppe ;
  - retirer un membre (ou un appareil) crée une nouvelle époque et une nouvelle génération des noms, et scelle l'époque close par un **manifeste** signé : un fichier d'une époque close n'est accepté que s'il y figure (étude § 9.6).
- **Identifiants choisis par le client** pour la racine, chaque sous-dossier et chaque fichier, portés par les métadonnées signées. Ce sont eux, et pas les identifiants du serveur, qui servent de données associées. Ils survivent ainsi à la corbeille, à la restauration et aux déplacements.
- **Contenus** :
  - age v1 avec **exactement un** destinataire, celui de l'époque attendue ;
  - destinataire **hybride ML-KEM-768 + X25519** obligatoire : un destinataire classique seul est refusé ;
  - envoyés en `application/octet-stream`, `Encrypted=true`.
  - Pour chiffrer un fichier existant, on crée un nouveau fichier et on détruit l'ancien avec ses versions, pour ne pas laisser de vignettes ni de versions en clair.
- **Noms** :
  - AES-256-SIV (déterministe) ;
  - données associées = identifiant du dossier chiffré + identifiant client du parent ;
  - bourrage par tranches de 16 octets, puis base64url sans point (aucune extension visible) ;
  - au-delà d'environ 175 octets de clair, le nom côté serveur devient une empreinte d'au moins 128 bits du nom chiffré, avec un préfixe distinctif.
  - Le **nom de référence** est celui des métadonnées signées ; le nom du serveur n'est qu'un indice.
- **Métadonnées signées** (`metadata.twake_e2e`), encodage canonique strict, en **deux signatures** :
  - **contenu** (`twake-e2e/v1/content`), par l'appareil auteur : identifiant stable, identifiant du dossier chiffré, époque, SHA-256 du contenu chiffré, taille du clair, champ de bourrage (inactif en v1, Q16), compteur, attribut exécutable, date de modification, identifiant de l'appareil, empreinte du descripteur vu par l'auteur ;
  - **place** (`twake-e2e/v1/place`), par l'appareil qui a nommé ou déplacé : identifiant stable, identifiant client du parent, génération et nom chiffré, empreinte de la signature du contenu. Re-chiffrer les noms ou déplacer en masse ne refait que celle-ci : l'auteur du contenu reste.
  - **Signature composite ML-DSA-65 + Ed25519** (brouillon IETF des signatures composites, contexte ML-DSA, Ed25519 strict), par la clé d'un appareil certifié par l'identité d'un membre qui a le droit d'écrire dans le **descripteur courant**.
  - Elles sont renvoyées à chaque écriture. Les valeurs non signées du serveur sont ignorées.
  - Le client rejette deux éléments d'un même dossier qui ont le même identifiant stable ou le même nom chiffré.
- **Vérification avant usage** : le fichier entier (empreinte, signature, auteur autorisé, époque) est vérifié **avant d'entrer dans le cache** et avant le premier octet servi à une application. Le déchiffrement par blocs d'age ne sert qu'ensuite, pour l'accès aléatoire.
- **Dossiers chiffrables** (Q7) : un dossier du Drive personnel créé par l'utilisateur. Sont refusés :
  - la racine ;
  - un dossier déjà partagé en clair, un drive partagé en clair ;
  - l'imbrication ;
  - les dossiers alimentés par le serveur ou d'autres applications.

  Un dossier chiffré se partage ensuite en devenant un **drive partagé chiffré** (étude § 9).
- **Réversibilité** : format et vecteurs de test publiés. Un dossier s'exporte avec ses clés (identités age lisibles par `rage`) et un outil libre qui déchiffre aussi les noms.

## Conséquences

- **Sur le poste** :
  - schéma de la base : `vault_id`, nom chiffré, identifiant client, empreinte et taille du clair, compteur ;
  - toutes les comparaisons md5 passent sur l'empreinte du clair ;
  - « Récupérés » dans chaque dossier chiffré.
- **Le partage** n'ajoute que du code et des parcours : membres, rôles, époques et signatures par appareil existent dès la v1.
- **Coûts** :
  - environ 4,6 Ko de métadonnées par fichier (signature ML-DSA) ;
  - deux appels pour créer un dossier (création puis PATCH signé), avec un journal d'intentions local pour reprendre après un plantage ;
  - un manifeste à signer à chaque révocation, et un rechiffrement des noms en tâche de fond ;
  - historique de versions perdu lors de la conversion d'un dossier existant, ce qui est dit à l'utilisateur (étude § 5.3 P2).
- **Avant de figer les octets**, le modèle formel de Backendal et al. (CRYPTO 2024) est relu. La spécification octet par octet et les vecteurs de test sont écrits à l'étape 2 (crate `twake-e2e`).
