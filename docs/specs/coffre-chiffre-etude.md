# Étude d'architecture et de sécurité — dossiers chiffrés, trousseau Twake, partage

_Version 0.4 — 2026-12-23 — v0.4 : réponses à Q18-Q27 et explications demandées par Ben (§ 9.0 clés du partage, § 10.3 réglage de l'organisation, § 7.3 Cloud Files contre WinFsp) —  Chantier « coffre-chiffre » — Statut : **v0.2 tranchée par Ben (Q1 à Q17), puis Q18 à Q27 (2026-12-23), réponses intégrées ; questions ouvertes Q24, Q25, Q28, Q29** dans `docs/points/coffre-chiffre.md`. Complète `chiffrement-e2e-perso.md` (v0.2) sans la remplacer : quand les deux divergent, cette étude dit pourquoi et la décision de Ben tranche. Récupération : étude dédiée `coffre-chiffre-recuperation.md`. Décisions figées (proposées) : ADR 029 (modèle de menace), 030 (trousseau Twake), 031 (format du dossier chiffré). La v0.1 a été relue par deux relecteurs indépendants (cryptographie offensive, ergonomie de la sécurité) ; leurs constats sont signalés « (relecture) ». Les nouveautés de la v0.3 (récupération, partage, ADR) ont été relues par un relecteur indépendant en cryptographie offensive ; ses constats sont signalés « (relecture v0.3) ». Aucun code n'est écrit avant validation des ADR._

## Décisions de Ben sur la v0.2 (2026-12-23)

- **Q1 vocabulaire** : oui (« Dossier chiffré de bout en bout », « Phrase secrète Twake » ; « trousseau Twake » seulement dans la documentation technique).
- **Q2 modèle de menace** : serveur actif malveillant dès la v1 (ADR 029).
- **Q3 secret unique** : S2, phrase secrète propre au trousseau ; S3 préparé dans le format ; S1 écarté comme racine.
- **Q4 trousseau de plateforme** : oui, **avec des algorithmes post-quantiques** (§ 7.4 : hybrides ML-KEM-768 + X25519 pour l'échange de clés, ML-DSA-65 + Ed25519 pour les signatures, symétrique en 256 bits).
- **Q5 applications web** : oui ; Ben va plus loin : **le navigateur est abandonné pour le déchiffrement**, seule une application cliente installée (bureau ou mobile) déchiffre (§ 3.2, § 6.7).
- **Q6 récupération** : à rediscuter ; Ben propose un secret partagé (Shamir) entre serveur, appareils et lieux ou personnes de confiance. **Étude dédiée** : `coffre-chiffre-recuperation.md` (Q18 à Q22).
- **Q7 dossiers chiffrables** : règles et dossier vide proposé, oui ; **mais le partage d'un dossier chiffré doit être étudié maintenant**, il est essentiel commercialement (§ 9 réécrit, Q23).
- **Q8 conversion** : oui aux trois ; la perte de l'historique est acceptée, à dire à l'utilisateur ; Ben demande pourquoi elle est nécessaire (§ 5.3 P2).
- **Q9 nom de la racine** : en clair, avec le conseil.
- **Q10 Windows** : Ben ne voit pas pourquoi un VFS ne déchiffrerait pas à la volée ; explication au § 7.3 et nouvelle question (Q24).
- **Q11 base locale** : (a), noms chiffrés dans la base, journaux sans noms.
- **Q12 post-quantique** : oui ; vérifié : la crate Rust `age` 0.13 (2026-12-01) le permet (§ 7.4).
- **Q13 organisations** : à approfondir ; cas d'usage et réglage détaillés au § 10 (Q25).
- **Q14 verrouillage** : oui.
- **Q15 Twake web et mobile** : nous l'implémenterons nous-mêmes dans **Twake Drive NG** ; à spécifier le moment venu (à faire noté).
- **Q16 bourrage** : non en v1 pour les contenus, format prêt ; « bourrer » expliqué au § 3.4.
- **Q17 Twake Pass** : plus tard (l'équipe Pass revoit le produit) ; à faire noté.

## 0. Résumé

- **Ce que l'étude ajoute** à la spécification : (1) les parcours utilisateurs et des règles sur les dossiers qu'on peut chiffrer ; (2) un **trousseau Twake** de plateforme : un seul secret de l'utilisateur le déverrouille sur le poste, il garde les clés de chaque usage chiffré de bout en bout (le Drive d'abord) ; (3) le **partage d'un dossier chiffré** entre utilisateurs Twake, **par fédération** (drives partagés de cozy-stack), inspiré de Bitwarden sans reprendre ses faiblesses connues (§ 9, conçu dans cette version, implémenté après le prototype personnel) ; (4) une **récupération par plusieurs moyens** (« il en faut 2 »), sans séquestre (étude dédiée).
- **Modèle de menace durci** (ADR 029) : la spec suppose un serveur curieux mais honnête. Les publications récentes (MEGA 2022, Nextcloud 2024, « Broken Ecosystem » CCS 2024, Bitwarden/LastPass/Dashlane USENIX 2026) montrent que presque tous les produits de ce type tombent face à un **serveur actif malveillant** (substitution de clés, injection ou échange de fichiers, rétrogradation). On vise ce modèle dès la v1 (signatures, liaison de chaque contenu à son contexte, paramètres authentifiés, échec fermé) : on ne peut pas l'ajouter après coup sans changer le format. **Post-quantique** dès la v1 (décision de Ben).
- **Seuls les clients installés déchiffrent** (décision de Ben, Q5) : le code JavaScript des applications Twake est **servi par le serveur** ; si une page recevait des clés, un serveur malveillant n'aurait qu'à servir une page qui les demande. Le navigateur ne déchiffre donc jamais ; Twake Desktop NG d'abord, l'application mobile ensuite. Une API du trousseau pour les applications servies dans les fenêtres de Twake Desktop NG ne viendra qu'avec la vérification de l'intégrité de leur code.
- **Constats sur notre code** : sous Windows, Cloud Files garde les fichiers téléchargés **en clair sur NTFS** (ce n'est pas un système de fichiers qui passe par nous à chaque lecture, § 7.3) ; la base SQLite et les journaux contiennent les noms en clair ; le mode collaboratif et le journal de reprise de l'éditeur Office contournent le service ; « Récupérés » est à la racine (en clair) du Drive ; la corbeille, la restauration et le retour à une version de cozy-stack modifient noms, parents et métadonnées d'une façon que le format doit supporter.
- **Ce que cozy-stack offre déjà** : champ `encrypted`, métadonnées libres par fichier (modifiables avec le nom et le parent dans le même PATCH, vérifié), suppression des anciennes versions, doctypes privés, drives partagés **fédérés** (un dossier existant peut devenir un drive partagé, vérifié). Le mot de passe Twake **est déjà** le mot de passe maître Bitwarden de Twake Pass sur les espaces à mot de passe.
- **Questions nouvelles** (Q18 à Q27) : modèle de récupération, moyen « compte Twake » et évolution de cozy-stack, Twake Pass comme moyen, rotation et rappels, niveau de protection, partage (place dans la v1, destinataires), Windows (WinFsp ou EFS), organisations, signatures post-quantiques, format des ADR.

## 1. Reformulation des demandes

- **D1 — Étude d'architecture et de sécurité avant de coder** : cohérence de la spec avec le code réel (service Rust, application Electron, Linux et Windows) et avec cozy-stack ; modèle de menace explicite ; choix cryptographiques justifiés ; risques résiduels écrits.
- **D2 — Parcours utilisateurs pour décider quels dossiers sont chiffrés** : par où l'utilisateur crée ou désigne un dossier chiffré, ce qu'il vit ensuite (déverrouillage, verrouillage, autres appareils, Twake web), et quelles règles évitent les situations dangereuses (dossier partagé, dossier alimenté par le serveur, imbrication…).
- **D3 — Partage d'un dossier chiffré** : d'abord demandé comme simple trajectoire (le format v1 doit le rendre possible sans migration), puis jugé **essentiel commercialement** par Ben (réponse à Q7) : il est conçu dans cette étude (§ 9) et implémenté juste après le prototype personnel ; s'inspirer du partage Bitwarden de Twake Pass, mais par **fédération** (le destinataire lit chez le propriétaire) plutôt que par **synchronisation** (copie chez le destinataire, ce que fait Pass aujourd'hui).
- **D4 — Gestion des clés au niveau de la plateforme** : un **unique secret détenu par l'utilisateur** déverrouille localement un trousseau où les applications Twake qui chiffrent de bout en bout récupèrent leurs clés. Concilier facilité et sécurité.
- **Méthode** : pour ce qui n'est pas spécifié, reformulation, analyse et propositions, fixées ensuite dans la documentation (ADR) avant implémentation.

## 2. Vocabulaire (Q1, décidé)

« Coffre » désigne déjà le **coffre du système** (ADR 015), et « trousseau » est le nom français du trousseau GNOME et du Trousseau d'accès de macOS (relecture). Décidé (Ben, oui) :

- **Dans la documentation technique** : « dossier chiffré », « trousseau Twake » (le coffre de clés de la plateforme), « secret du trousseau », « moyen de récupération », « kit de secours » (un moyen imprimé ; la « clé de secours » seule de la v0.2 est abandonnée, voir l'étude de récupération), « coffre du système » inchangé.
- **Dans l'interface, sans le mot trousseau** : « Dossier chiffré de bout en bout » (au moins une fois, sinon l'utilisateur croit que le reste du Drive n'est pas chiffré), « Chiffrer ce dossier… », « Déchiffrer ce dossier… », « **Phrase secrète Twake** », « Déverrouiller les dossiers chiffrés », « Verrouiller », « Moyens de récupération », « Kit de secours », « Retirer cet appareil », « Modifié hors de Twake Desktop NG » (pour un fichier dont la signature ne correspond plus).
- Le nom du chantier (`coffre-chiffre`) ne change pas.

## 3. Modèle de menace (Q2, décidé ; ADR 029)

### 3.1 Acteurs

- **Serveur actif malveillant** (opérateur, attaquant qui contrôle cozy-stack, CouchDB ou le stockage, ou qui détient le jeton de l'appareil) : il voit tout ce qui est stocké et peut **modifier, supprimer, rejouer, échanger, injecter** tout document, fichier, version, métadonnée, flux de changements, paramètre ou clé publique qu'il nous sert, **et le code des applications web** qu'il sert aux fenêtres.
- **Autres clients légitimes sans chiffrement** (Twake web, mobile, ancien Twake Desktop = cozy-desktop) : ils peuvent renommer, déplacer, écraser, restaurer des fichiers chiffrés, ou déposer du clair dans un dossier chiffré.
- **Plusieurs appareils de l'utilisateur** qui agissent en même temps (création du trousseau, conversion d'un dossier, modifications).
- **Autres processus de la session** : hors périmètre quand le trousseau est déverrouillé (spec § 2).
- **Vol d'un poste éteint ou verrouillé**, **vol d'un poste resté « déverrouillé sur cet appareil »**.

### 3.2 Frontières de confiance

- **Racine de confiance** : le secret de l'utilisateur (ou deux de ses moyens de récupération, ou la clé d'un appareil déjà enrôlé). Sur un nouvel appareil, la seule chose crue est ce qu'ouvre l'enveloppe du secret (AES-256-GCM sous Argon2id) : le registre et l'identité épinglée sont authentifiés sous la clé racine. Ce n'est pas une confiance à la première utilisation ; c'est solide tant que le secret résiste à une force brute hors ligne (relecture).
- **Code de confiance** : les **clients installés et signés** : Twake Desktop NG (service et interface) d'abord, l'application mobile ensuite. **Le code servi par l'espace n'est pas de confiance**, qu'il tourne dans un navigateur ou dans une fenêtre de Twake Desktop NG : aucune clé, aucun nom ni contenu en clair d'un dossier chiffré ne lui est donné. Décision de Ben (Q5) : **le navigateur ne déchiffrera pas** ; il faudra une application cliente locale (bureau ou mobile) pour lire un dossier chiffré, ce qui est assumé.
- **Ancre externe** : il n'y en a pas en v1 ; un appareil neuf qui reçoit un état ancien mais authentique (registre plus vieux) ne peut pas le savoir (§ 3.4).

### 3.3 Propriétés visées

- **Confidentialité** des contenus et des noms (sauf le nom de la racine du dossier, Q9) face au serveur actif.
- **Intégrité et authenticité** : un contenu ou un nom accepté a été écrit par un appareil de l'utilisateur (plus tard : par un membre), pour **ce** fichier de **ce** dossier ; ni injection, ni échange, ni déplacement entre dossiers chiffrés, ni passage d'un dossier chiffré à un dossier en clair sans que le client le voie ; **aucun clair n'est servi à une application avant vérification** du fichier entier.
- **Aucune rétrogradation** : version du format, paramètres d'Argon2id, registre et clés publiques sont authentifiés ; planchers côté client.
- **Échec fermé** : un dossier qui porte une trace quelconque de chiffrement (registre, métadonnée signée, indice, nom au format chiffré) est « chiffré ou en erreur », jamais « en clair » ; une opération distante qui fait traverser la frontière d'un dossier chiffré est **mise en quarantaine**, jamais appliquée telle quelle (relecture).

### 3.4 Hors de portée (assumé, affiché)

- **Métadonnées** : arborescence, nombre d'éléments, tailles (à quelques octets près), longueur des noms (arrondie à 16 octets près),  dates, fréquence, appareil qui écrit, retour d'un nom déjà utilisé dans un même dossier (chiffrement déterministe).
- **Suppression, masquage, retour arrière** : le serveur peut supprimer ou cacher un fichier, ou servir une ancienne version authentique ; détecté seulement pour ce que l'appareil a déjà vu (compteurs locaux), pas sur un appareil neuf.
- **Force brute hors ligne** du secret par le serveur (toute enveloppe à secret mémorisable stockée chez lui) ; seule protection : force du secret, coût d'Argon2id, ou option à deux secrets (Q3).
- **Poste compromis** pendant le déverrouillage ; ce que les indexeurs et générateurs de vignettes du système ont copié (on les exclut, § 7.3).
- **Copies déjà faites** : sauvegardes du serveur, caches des autres appareils et clients, blocs non effacés des disques SSD ou btrfs.
- **Calcul quantique futur** : traité dès la v1 par des algorithmes hybrides (§ 7.4) ; reste hors de portée ce qui serait cassé à la fois dans sa partie classique et dans sa partie post-quantique.

**Bourrage (Q16, explication demandée par Ben)** : « bourrer » (en anglais *padding*) consiste à ajouter des octets de remplissage pour arrondir une taille, afin que la taille visible ne trahisse pas la taille exacte. Exemple : un nom de 11 caractères et un de 14 deviennent tous deux 16 octets chiffrés ; un fichier de 1 003 412 octets serait stocké sur 1 048 576. Pour les noms, le coût est nul (on le fait). Pour les contenus, il coûte de la place (jusqu'à environ 12 % avec le schéma Padmé, beaucoup plus avec des puissances de 2) et ne masque que partiellement (un serveur reconnaît encore un fichier connu de taille très particulière) : décidé non en v1, mais le format prévoit un champ de bourrage pour l'activer plus tard sans migration.

## 4. Ce qu'offrent le serveur et le code actuel (constats vérifiés)

### 4.1 cozy-stack (sans modification)

- **Noms** : interdits `.`, `..`, `/`, `\0`, `\n`, `\r` ; limite pratique 255 octets ; noms indexés par la recherche du serveur.
- **Type et classe** déduits de l'extension quand le type envoyé est `application/octet-stream` ; classes `image` et `pdf` → vignettes ; extraction EXIF ; indexation plein texte. Un nom chiffré sans point et le type neutre évitent ces traitements. `*.cozy-note` est détourné vers Notes. Écraser une image par un contenu chiffré pourrait **laisser ses vignettes** (déduit du code, à tester) : pour chiffrer un fichier existant, on crée un nouveau fichier et on **détruit** l'ancien.
- **Champ `encrypted`** sur les fichiers : informatif, aucun effet côté stack ; on le pose.
- **Métadonnées libres** (`metadata`) à l'envoi d'un fichier et par PATCH (remplacement complet) ; un **PATCH peut changer nom, parent et métadonnées ensemble** (vérifié, `model/vfs/vfs.go`) ; **un dossier ne reçoit pas de métadonnées à sa création** (création puis PATCH : deux appels) ; un écrasement (`PUT`) ne garde pas les anciennes métadonnées ; chaque version garde les siennes et **un retour à une version remet ses métadonnées**.
- **Corbeille et restauration** : mise à la corbeille avec un suffixe ` (xxx)` en cas de collision ; **restauration par chemin** : les dossiers manquants sont recréés avec de **nouveaux identifiants** (vérifié, `getRestoreDir`).
- **Versions** : 20 gardées par défaut ; suppression d'une version ou de toutes les anciennes ; détruire un fichier détruit ses versions ; la corbeille se vide par `DELETE /files/trash/:id`.
- **Twake Pass (Bitwarden)** : le mot de passe Twake **est** le mot de passe maître Bitwarden (PBKDF2-SHA256, 650 000 itérations par défaut, plancher serveur 50 000, sel `me@<domaine>`) ; sur un espace OIDC (Twake Workplace), Pass fait choisir un mot de passe propre. Les clés Pass sont dans `io.cozy.settings.bitwarden`, lisible et **modifiable** par tout jeton `io.cozy.settings` ; si le client n'envoie pas ses clés, **le serveur les génère** (il les connaît). L'organisation « Cozy » de Pass est chiffrée par une clé du serveur. Le partage Pass est une **synchronisation** ; la clé publique du destinataire est **fournie par son serveur**, l'empreinte n'est pas imposée ; **la révocation ne fait tourner aucune clé** ; une réinitialisation par e-mail crée de nouvelles clés.
- **Drives partagés : fédération** confirmée : le membre passe par sa stack, mandataire vers celle du propriétaire ; rien n'est copié ; après révocation, rien ne reste côté serveur chez lui ; changements, téléchargement, envoi, PATCH, versions, corbeille, temps réel disponibles. Seulement `io.cozy.files` : les enveloppes d'un dossier partagé seront des **fichiers ou métadonnées dans le drive**.
- **Doctype privé** (ex. `io.twake.keyring`) utilisable par `/data` avec le jeton de l'appareil, synchronisé par `_changes`, identifiant de document choisi par le client (donc création unique possible : un second `PUT` du même identifiant échoue en 409).

### 4.2 Twake Desktop NG

- **Base locale** (`store.rs`, schéma v9) : le md5 du serveur sert de comparaison dans une dizaine d'endroits (planificateur, adoption distante, conflits, envois en attente, moteur Windows, Office). Avec du chiffrement, il faut une **empreinte et une taille du clair** (FUSE affiche aujourd'hui la taille du serveur).
- **Transferts** : téléchargements d'un bloc (pas de requête partielle), envois d'un bloc avec `Content-MD5`, sans reprise. Le chiffrement se place dans `prepare()` (`ops.rs`) ; le fichier entier est disponible avant usage, donc **vérifiable avant d'entrer dans le cache**.
- **Linux (FUSE)** : lecture à accès aléatoire ; un lecteur age par blocs s'y insère, le cache reste chiffré ; écriture par fichier de travail en clair pendant l'ouverture, chiffré à la fermeture.
- **Windows (Cloud Files)** : hydratation complète en clair sur NTFS ; pas de déchiffrement à la lecture.
- **Noms** : limite 255 octets (`names.rs`) ; copies de conflit ; « Récupérés » à la racine du Drive personnel (ADR 021) ; déplacements entre drives sans nom (ADR 019).
- **Secrets** (`secrets.rs`) : trait limité au compte OAuth, à généraliser. Le Secret Service de Linux est lisible par tout processus de la session une fois ouvert.
- **Socket du service** : tout processus de l'utilisateur peut appeler toute méthode ; l'interface relaie les appels du rendu sur le seul nom de méthode.
- **Office** : édition locale par le montage (bien) ; mode collaboratif téléchargé du serveur (à interdire) ; journal de reprise en clair.
- **Fenêtres d'applications** : une origine par application, interception dans une partition commune ; **les réponses JSON de Drive sont enregistrées sur disque** pour le hors-ligne ; l'en-tête `Origin` de la requête est renvoyé dans `access-control-allow-origin` avec les identifiants (relecture, `app/src/apps/windows.ts`) : à ne surtout pas reproduire pour une API de clés.
- **Journaux** : aucune expurgation ; 36 traces de noms ou chemins ; table `activity` ; historique du lanceur en clair.

## 5. Parcours utilisateurs et choix des dossiers chiffrés (D2)

### 5.1 Points d'entrée

- **Fichiers / Explorateur** : clic droit sur un dossier → « Chiffrer ce dossier… » ; « Nouveau dossier chiffré… ».
- **Préférences › Dossiers chiffrés** : liste (état, taille), moyens de récupération et niveau de protection (§ 6.6), « Nouveau dossier chiffré… », « Déchiffrer ce dossier… ».
- **Menu Twake** (barre système) : ligne « Dossiers chiffrés : verrouillés / déverrouillés », « Verrouiller maintenant ».
- **Premier usage** : l'action ouvre d'abord la création de la phrase secrète (§ 6.6) puis revient au dossier.
- **Pas de chiffrement implicite** ; à la création de la phrase secrète, on propose un dossier vide « Dossier chiffré » à la racine (Q7, décidé), refusable.
- **Fenêtre Drive** (code servi par l'espace) : elle **ne montre pas** les noms en clair ni n'ouvre les fichiers chiffrés (§ 6.7) : elle affiche le dossier comme « chiffré, à ouvrir dans les fichiers de l'ordinateur ». Dans **Twake Drive NG** (notre nouvelle interface web de Drive), nous ferons nous-mêmes l'affichage verrouillé (P8, Q15).

### 5.2 Dossiers qu'on peut chiffrer (Q7, décidé)

- **Autorisé** : un dossier du **Drive personnel** créé par l'utilisateur (liste d'autorisation plutôt que d'interdiction, relecture), vide ou non, à toute profondeur ; ses sous-dossiers en font partie.
- **Refusé, avec explication et sortie proposée** : la racine du Drive ; un dossier **partagé** ou contenant un partage, un dossier de **drive partagé**, un raccourci ; un dossier **dans** un dossier chiffré ou en **contenant** un (on propose « déplacer dans le dossier chiffré parent ») ; les dossiers **alimentés par le serveur ou d'autres applications** qui ne chiffrent pas : connecteurs (« Administratif », factures), sauvegarde des photos du mobile, dossiers d'applications (Notes, pièces jointes de Mail, assistants IA), « Récupérés », corbeille.
- **Avertissement** : un autre client ou application a écrit dans le dossier récemment ; dossier très volumineux ; documents ouverts en collaboratif.
- **Ces refus portent sur la conversion d'un dossier qui est déjà un partage en clair**, pas sur le partage : un dossier chiffré se partage ensuite par le parcours du § 9 (qui en fait un drive partagé chiffré). Les dossiers partagés en clair restent refusés à la conversion parce que leurs membres garderaient des copies en clair et que les clients des membres n'ont pas forcément la clé ; on propose « créer un dossier chiffré partagé et y déplacer les fichiers ».
- **Une fois chiffré**, le dossier ne doit pas être partagé par les mécanismes en clair (partage Cozy classique, lien public) : refusé par nos clients ; Twake Drive NG le refusera aussi (Q15).

### 5.3 Parcours

- **P1 Créer un dossier chiffré vide** : nom (en clair : conseil « choisissez un nom neutre, il reste visible par Twake », Q9) → résumé des conséquences → créé, déverrouillé.
- **P2 Chiffrer un dossier existant** (Q8, décidé) : **rapport préalable** (taille, durée, quota doublé pendant l'opération, fichiers qui perdront leur historique de versions et leurs liens — favoris, références de Notes ou Mail, partages —, fichiers ouverts, sous-dossiers refusés) ; décidé (Ben, Q8) ; **pourquoi l'historique est perdu** (question de Ben) : les anciennes versions de cozy-stack sont des copies **en clair** du fichier, gardées par le serveur ; il faut les détruire, sinon la conversion ne sert à rien. Les recréer chiffrées est possible en théorie (envoyer chaque ancienne version, chiffrée, comme écrasements successifs du nouveau fichier) mais irréaliste : cozy-stack n'a pas d'API pour déposer une version et il **fusionne deux écrasements à moins de 15 minutes d'intervalle** (`fs.versioning.min_delay_between_two_versions`, vérifié dans `model/vfs/version.go`), donc 20 versions d'un fichier demanderaient près de 5 heures, et les dates des versions seraient celles de la conversion, pas les dates d'origine. L'écran le dit : « l'historique des versions de ces fichiers ne sera pas conservé » ; **deux moyens de déverrouillage exigés** avant de commencer (au moins deux moyens de récupération en plus de la phrase, ou un deuxième appareil déverrouillable : le niveau de protection doit être au moins « Récupérable ») ; conversion comme une suite de **déplacements par lots** vers le dossier chiffré, avec pause et reprise ; chaque fichier est chiffré, **déchiffré à nouveau localement et comparé** avant envoi, vérifié (`Content-MD5`) après envoi ; les originaux en clair sont **gardés cachés pendant une période de grâce** (proposée : 14 jours ou deux déverrouillages réussis sur deux jours différents), puis détruits avec leurs versions et leur copie en corbeille (« les originaux non chiffrés seront effacés le JJ/MM ») ; écran final : ce qui peut subsister (sauvegardes du fournisseur, caches des autres appareils).
- **P3 Usage quotidien** (Q14, décidé) : verrouillage au verrouillage de la session ou à la mise en veille, et après 4 h d'inactivité ; **jamais pendant qu'un fichier chiffré est ouvert** par une application (verrouillage différé, « verrouillage en attente ») ; seuls les accès lancés par l'utilisateur comptent (pas les indexeurs ni l'antivirus, qui ne déclenchent jamais de demande de déverrouillage) ; **déverrouillage rapide** par Windows Hello pendant 24 h après une saisie complète (Windows) ; option « garder déverrouillé sur cet appareil » (Linux : liée à la session, formulation honnête).
- **P4 Dossier verrouillé** : les noms ne s'affichent pas, mais un élément « 🔒 Contenu verrouillé — double-cliquez pour déverrouiller » et un emblème rassurent (un dossier vide fait croire à une perte) ; Windows : fichiers hydratés vidés au verrouillage (Q10) ; écritures refusées avec un message clair.
- **P5 Entrer / sortir** : entrée = chiffrement (comme P2, sans période de grâce pour un fichier créé localement) ; sortie = action explicite « Déchiffrer et sortir… » avec avertissement ; un glisser-déposer vers l'extérieur est refusé par le système de fichiers.
- **P6 Deuxième appareil** : explication (« vos dossiers chiffrés sont verrouillés sur ce nouvel appareil ») ; déverrouillage par phrase secrète, plus tard par QR depuis un appareil déjà déverrouillé ; l'appareil devient automatiquement un **moyen de récupération** (étude de récupération) ; **notification aux autres appareils** qu'un nouvel appareil a été déverrouillé ; tant que l'appareil n'est pas déverrouillé, **les dossiers portant une trace de chiffrement ne sont jamais traités comme en clair** (§ 3.3) ; si le serveur dit « pas de trousseau » alors que des traces existent, la création d'un nouveau trousseau est refusée.
- **P7 Office** : toujours l'éditeur **local**, pastille « Chiffré », explication de l'absence du collaboratif, pas de raccourci « ouvrir dans Twake web » ; journal de reprise chiffré.
- **P8 Twake web et mobile** : noms illisibles ; fichier `LISEZ-MOI.txt` multilingue en clair (jamais lu ni affiché par notre client : le serveur pourrait le réécrire) ; décidé (Ben, Q15) : c'est **Twake Drive NG** que nous adapterons nous-mêmes (reconnaître `metadata.twake_encrypted`, cadenas, éléments illisibles masqués, envoi, renommage, déplacement et partage bloqués) ; spécification à écrire quand le chantier Drive NG en sera là (noté dans `docs/todo.md`). L'ancienne interface web et l'application mobile actuelle de Drive ne sont pas adaptées : les utilisateurs de dossiers chiffrés en sont prévenus.
- **P9 Phrase secrète oubliée** : appareil encore déverrouillé (on change la phrase), ou **deux moyens de récupération** (étude de récupération) ; sinon perte définitive, dite sans détour.
- **P10 Appareil perdu** : « Retirer cet appareil » retire son enveloppe **et son jeton** (déconnexion) **et fait tourner la clé racine** (§ 6.6) : sans cela l'appareil volé, qui garde une copie du trousseau et sa clé d'appareil, se déverrouillerait hors ligne (relecture).
- **P11 Déchiffrer un dossier** : action explicite, avertissement, déchiffrement et renvoi en clair.
- **P12 Partir avec ses données** : export des clés d'un dossier (identité age, lisible par `rage`) et outil libre qui déchiffre aussi les noms (format et vecteurs de test publiés).
- **P13 Conflit, corbeille, restauration, retour à une version** : corbeille et restauration supportées même si le dossier parent a été recréé (§ 7.1) ; un retour à une ancienne version fait depuis Twake web est **détecté et soumis à l'utilisateur** (« une version plus ancienne a été restaurée : l'accepter ? ») puis re-signé ; jamais accepté en silence, sinon le retour arrière deviendrait gratuit pour le serveur.
- **P14 Recherche** : seulement déverrouillé ; trousseau verrouillé : « N résultats masqués dans des dossiers chiffrés — déverrouiller ».
- **P15 Partage** d'un dossier chiffré : parcours du § 9 (drive partagé chiffré, membres Twake avec une application installée) ; partage d'un fichier isolé ou par lien public : refusé avec explication ; s'il est fait depuis l'ancienne interface web, le destinataire ne reçoit que de l'illisible ; signalé.
- **P16 Problèmes** : une liste unique « Problèmes des dossiers chiffrés » (fichiers modifiés hors de Twake Desktop NG, injectés, déplacés hors du dossier, en clair déposés par Twake web) avec des actions en un clic : accepter et re-signer, revenir à la version précédente, chiffrer, supprimer.

## 6. Trousseau Twake : gestion des clés de la plateforme (D4 ; ADR 030)

### 6.1 Principe

- Composant **de la plateforme** : format documenté, stocké chiffré sur le serveur ; Twake Desktop NG en est la première implémentation (Rust) ; l'application mobile suivra sur le même format, avec les mêmes vecteurs de test (Q4, décidé). Le navigateur n'est pas un client du trousseau (Q5) ; une implémentation JS ne servirait qu'à un client installé (ex. application mobile en JS), et la crate Rust peut aussi être compilée pour le mobile.
- Une **clé racine** aléatoire de 256 bits (`K_racine`) ; tout le reste est chiffré sous elle ou en dérive.
- Enveloppée une fois par moyen de déverrouillage : phrase secrète, chaque appareil « gardé déverrouillé », plus tard clé d'accès (passkey PRF), clé matérielle, éventuellement organisation (Q13, Q25) ; et une fois sous la **clé de récupération** `K_rec`, elle-même ouverte par deux moyens de récupération (étude de récupération). **Changer de phrase secrète ne rechiffre rien.**

### 6.2 Hiérarchie des clés

- `K_racine` → HKDF-SHA256 avec séparation des usages : `K_registre` (registre : dossiers chiffrés, identités épinglées, réglages de sécurité) et `K_app(<usage>)` (`drive`, plus tard `notes`, `pass`…).
- **Identité de l'utilisateur** (pour le partage) : une clé de réception **hybride ML-KEM-768 + X25519** (identité `age::pq`) et une clé de signature **hybride ML-DSA-65 + Ed25519**, privées sous `K_racine`, publiques auto-signées et épinglées dans le registre. **Dès la v1** (pas seulement avant le partage, puisque le partage suit de près) : une **clé de signature par appareil** (même hybride), certifiée par l'identité ; chaque écriture est signée par l'appareil (attribution, retrait d'un appareil sans changer d'identité).
- **Dossier chiffré** : un **identifiant de dossier** aléatoire, tiré une fois et indépendant de toute clé (il sert de données associées et ne change jamais) ; une **clé des noms** (AES-SIV) par **génération**, numérotée dans les métadonnées ; une **clé de contenu** par **époque** (identité age du dossier). Les noms ne dépendent pas de l'époque : sinon, après une rotation, un même nom donnerait deux chiffrés et le serveur ne verrait plus les doublons (relecture). La génération des noms ne change qu'à la révocation d'un membre (§ 9.6) ; la v0.2 faisait dériver l'identifiant du même secret que la clé des noms, ce qui l'aurait changé à la révocation (relecture v0.3). Clés d'époque et de génération remises à chaque membre (v1 : le propriétaire) par une enveloppe age à son identité (hybride post-quantique). Ajouter un membre = une enveloppe, aucun fichier rechiffré ; retirer un membre = nouvelle époque et nouvelle génération (§ 9.6).
- Toutes les dérivations précisent octets d'entrée, sel et chaîne d'information ; vecteurs de test publiés.

### 6.3 Le secret unique (Q3, décidé : S2)

Trois options étaient proposées pour l'enveloppe principale ; Ben a retenu la recommandation (S2, S3 préparé dans le format, S1 écarté).

- **S1 — Le mot de passe maître de Twake Pass** (= mot de passe Twake sur les espaces à mot de passe) : clé utilisateur Pass ouverte, `K_racine` enveloppée sous une clé qui en dérive. **Pour** : rien de nouveau à retenir. **Contre** : hérite des faiblesses de Pass (PBKDF2 ; le serveur reçoit un hachage du mot de passe et peut l'attaquer hors ligne ; document de clés modifiable par tout jeton `io.cozy.settings` ; sur certains espaces, clés Pass **générées par le serveur** sans que le client puisse le savoir) ; sur les espaces à mot de passe, **le mot de passe de connexion protège les données chiffrées** ; une réinitialisation de Pass fait perdre l'enveloppe.
- **S2 — Une phrase secrète propre (Argon2id)** : proposée par défaut sous forme de mots tirés au hasard, force exigée, bouton « enregistrer dans Twake Pass » (Pass est alors un vrai second facteur de récupération, pas un séquestre). **Pour** : indépendante de la connexion et de Pass, moderne, portable. **Contre** : un secret de plus (jusqu'à trois pour un utilisateur Workplace qui a Pass), **tant que Pass ne devient pas client du trousseau** (le trousseau garderait alors la clé de Pass dans l'espace `pass` ; cela demande une évolution de Pass, Q17).
- **S3 — S2 + secret d'appareil (modèle 1Password)** : protège même contre la force brute du serveur ; il faut apporter ce secret sur chaque nouvel appareil (QR ou kit imprimé).
- **Recommandation** : **S2**, conçu pour que Pass s'y branche ensuite (un seul secret pour tout Twake à terme) ; acceptable seulement si la phrase est rarement saisie (déverrouillage rapide, P3). S3 hors de la v1 (format prêt). S1 non recommandé comme racine.

### 6.4 Stockage sur le serveur

- Doctype privé `io.twake.keyring` ; le document principal a un **identifiant fixe** : deux appareils qui créent un trousseau en même temps → le second reçoit un 409, récupère le premier et le déverrouille (relecture). Un document par enveloppe d'appareil.
- **Registre** : ensemble en ajout seul (dossiers + marques de suppression), compteur `max + 1`, fusion en cas de conflit de révision ; il garde pour chaque dossier la **version minimale** de descripteur acceptée (pas l'empreinte exacte : deux écritures ne sont pas atomiques).
- **Enveloppes** : AES-256-GCM, données associées = version, type, identifiant du trousseau, identifiant de l'enveloppe et de l'appareil, paramètres ; **sel aléatoire par enveloppe** (jamais choisi par le serveur, contrairement à Bitwarden) ; engagement de clé (empreinte) dans l'enveloppe ; paramètres Argon2id du client lors de toute nouvelle enveloppe, jamais ceux servis ; **plancher** côté client (c'est lui, et non l'authentification seule, qui empêche la rétrogradation).
- **Autres implémentations** : le mobile reprendra de préférence la crate Rust (liaisons natives) ; ML-KEM et ML-DSA ne sont pas dans WebCrypto, ce qui conforte l'abandon du navigateur.

### 6.5 Sur le poste : déverrouillage et verrouillage

- Le **service** détient les clés en mémoire seulement (`zeroize`/`secrecy`, `mlock` quand c'est possible, effacement au verrouillage). La phrase secrète est saisie dans une **fenêtre native de Twake Desktop NG** (qu'une page ne peut pas imiter) et transmise par une méthode réservée au processus principal, jamais par le relais du rendu.
- **Aucune clé brute ni `K_racine` sur le socket.** Contrôle du processus appelant : utile contre les erreurs, pas contre un processus malveillant de l'utilisateur ; on n'y investit pas plus.
- **Garder déverrouillé sur cet appareil** : enveloppe d'appareil dont la clé est dans le coffre du système (Windows : DPAPI, puis TPM avec Windows Hello ; Linux : Secret Service, lisible par la session). Désactivé par défaut.
- **Verrouillage et déverrouillage rapide** : § 5.3 P3 (Q14). Un seul verrou pour tous les dossiers en v1.

### 6.6 Création, niveau de protection, changement de phrase, récupération (Q6 → étude dédiée)

- **Réponse de Ben à Q6** : une clé de secours qui suffit seule est un second secret aussi sensible que la phrase ; il propose un secret partagé (Shamir) entre serveur, appareils, papier et personnes de confiance. L'étude **`coffre-chiffre-recuperation.md`** examine cette approche et ses variantes ; elle recommande « **2 moyens de récupération parmi plusieurs** », réalisé par une enveloppe par paire de moyens (équivalent d'un Shamir à 2 parmi n, avec retrait d'un moyen et paires interdites possibles), sans moyen détenu par le serveur en v1. Questions Q18 à Q22.
- **Création** : phrase secrète (S2), puis **kit de secours** imprimé proposé avec insistance (refusable, décision de Ben, spec § 11) ; l'appareil devient un moyen automatiquement ; le **niveau de protection** (« Non récupérable », « Récupérable », « Bien protégé ») est visible dès le premier jour.
- **Rappels d'entraînement** de la phrase (jour 1, 3, 7, 30, puis rarement, comme Signal) : décidé (Ben, Q21).
- **Changer de phrase** : nouvelle enveloppe, ancienne supprimée.
- **Rotation de `K_racine`** (exigence v1, relecture ; décidé, Q21) : à « Retirer cet appareil », au retrait d'un moyen de récupération et à « ma phrase secrète a fuité » : nouvelle `K_racine`, registre, identités et clés de dossiers ré-enveloppés (aucun fichier rechiffré ; nouvelle époque des dossiers pour les écritures futures) ; la clé de récupération `K_rec` ré-enveloppe la nouvelle racine, les moyens distribués restent valides. Sans rotation, une ancienne enveloppe resservie par le serveur, ou restée dans ses sauvegardes, rouvrirait le trousseau.
- **Pas de récupération par le support** : ce serait un séquestre (voir § 10 pour les organisations).

### 6.7 Accès des applications Twake au trousseau (Q5, décidé)

- **Problème** (relecture, critique) : une fenêtre d'application exécute le code JavaScript **servi par l'espace**. Un serveur malveillant sert une page qui appelle l'API locale du trousseau et reçoit les clés de l'application (pour Drive : tous les dossiers chiffrés). Vérifier l'origine n'aide pas : l'attaquant **est** l'origine. Le même problème existe pour toute messagerie chiffrée servie par le web (ProtonMail web l'assume).
- **Conséquence pour la v1** : aucune clé, aucun nom ni contenu en clair d'un dossier chiffré n'est donné à une page servie par le serveur ; la fenêtre Drive ne déchiffre pas ; les copies hors ligne des réponses de Drive ne contiennent jamais de clair.
- **Trajectoire** : (1) interface propre au poste pour ce qui est chiffré (pages livrées dans l'application signée, origine locale `app://`), comme les Préférences ; (2) **intégrité du code des applications** : paquets publiés dans le registre, signés par Linagora, empreintes vérifiées par le poste avant de servir une application qui a droit au trousseau (l'interception le permet : on sert alors le paquet vérifié, pas celui du serveur) ; (3) seulement alors, une API par application : transport par IPC du préchargement (pas de `fetch`), cadre principal et origine exacte vérifiés dans le processus principal, `Cache-Control: no-store`, chemins exclus de tous les enregistrements, clés de l'espace de l'application seulement, liste locale des applications autorisées puis permission du manifeste.
- **Navigateur** (décision de Ben) : abandonné pour le déchiffrement. Une application web qui ouvrirait le trousseau ferait confiance au serveur qui la sert ; seuls les clients installés et signés (Twake Desktop NG, application mobile) déchiffrent. Twake Drive NG dans le navigateur affiche les dossiers chiffrés verrouillés et renvoie vers l'application.

## 7. Format d'un dossier chiffré (ADR 031)

### 7.1 Sur le serveur

- **Racine** : nom **en clair** (Q9, décidé, avec le conseil « choisissez un nom neutre ») ; `metadata.twake_encrypted` = identifiant du dossier (indice à sens unique : il ne peut que faire traiter un dossier comme chiffré, jamais l'inverse).
- **Descripteur** `.twake-dossier-chiffre` (fichier caché à la racine, signé par le propriétaire) : version du format, identifiant du dossier, époques et clés publiques, **membres** (v1 : le propriétaire) avec identités, **enveloppes** des clés des noms (par génération) et des clés d'époque, numéro de version croissant, **bail de conversion** (appareil, échéance) pendant P2.
- **Identifiant de dossier choisi par le client** pour chaque dossier (racine et sous-dossiers), dans ses métadonnées signées : c'est lui, et non l'identifiant du serveur, qui sert de données associées aux noms (modèle Cryptomator) ; il survit à la corbeille, à la restauration (dossiers recréés avec un nouvel identifiant serveur) et aux déplacements (relecture).
- **Contenus** : age v1, **exactement un** destinataire, la clé de l'époque attendue, de type **hybride post-quantique** (`age::pq`, vérifié à la lecture : un destinataire classique seul est refusé) ; `application/octet-stream`, `Encrypted=true` ; champ de bourrage prévu dans les métadonnées signées (taille du clair), inactif en v1 (Q16).
- **Noms** : AES-SIV (déterministe) avec données associées = identifiant du dossier chiffré + identifiant client du parent ; bourrage par tranches de 16 octets ; base64url sans point. Le **nom de référence** est celui des métadonnées signées ; le nom du serveur n'est qu'un indice (on tolère le suffixe ajouté par la corbeille). Au-delà d'environ 175 octets en clair (la formule (n + 16) × 4/3 ≤ 255), le nom serveur devient une empreinte d'au moins 128 bits **du nom chiffré**, avec un préfixe qui le distingue d'un nom normal.
- **Métadonnées signées** (`metadata.twake_e2e`), encodage canonique strict (ordre des champs, champs absents, entiers ; à spécifier octet par octet), chaîne de contexte par type, en **deux signatures séparées** (relecture v0.3 : renommer ou déplacer en masse ne doit pas effacer l'auteur du contenu) : (1) **signature du contenu** (`twake-e2e/v1/content`) par l'appareil auteur : identifiant stable du fichier, identifiant du dossier chiffré, époque, SHA-256 du contenu chiffré, taille du clair, compteur, attribut exécutable, date de modification, identifiant de l'appareil ; (2) **signature de la place** (`twake-e2e/v1/place`) par l'appareil qui a nommé ou déplacé : identifiant stable, identifiant client du parent, génération et nom chiffré, empreinte de la signature du contenu. Signature **composite ML-DSA-65 + Ed25519** (§ 7.4). Renvoyées à chaque écriture. Les valeurs du serveur non signées (date, exécutable, classe) sont ignorées. Le client **rejette les doublons** : deux éléments du même dossier avec le même identifiant stable ou le même nom chiffré (le serveur peut dupliquer un fichier signé sous deux identifiants serveur, relecture).
- **Dossiers** : création puis PATCH des métadonnées (deux appels) ; un journal local d'intentions permet de reprendre un dossier créé mais pas encore signé après un plantage.

### 7.2 Pourquoi age ne suffit pas seul

- age authentifie un contenu pour une clé mais **ne le lie à rien** et **n'authentifie pas l'auteur** (quiconque connaît la clé publique du dossier fabrique un fichier valide). La signature lie contenu, nom, place et auteur. **Le fichier entier est vérifié** (empreinte et signature) **avant d'entrer dans le cache** et avant le premier octet servi à une application : sinon le déchiffrement par blocs servirait un contenu forgé avant toute vérification (relecture).
- On garde age pour la réversibilité (`rage`) et l'accès aléatoire après vérification.

### 7.3 Sur le poste

- **Linux** : cache et fichiers en attente chiffrés ; déchiffrement à la lecture ; fichiers de travail en clair seulement pendant l'écriture.
- **Windows** (Q10 → Q24). **Réponse à la question de Ben** (« Twake Desktop NG utilise un VFS, donc on peut garder un cache chiffré et déchiffrer à la volée ? ») : c'est vrai sous Linux, pas sous Windows. Sous Linux, FUSE est un vrai système de fichiers : **chaque lecture** d'une application passe par notre service (`fs.rs`, `read`), qui peut déchiffrer à la volée depuis un cache chiffré. Sous Windows, nous utilisons **Cloud Files** (ADR 002, 014), qui n'est pas un système de fichiers mais un filtre de NTFS pour fichiers « fantômes » : à la première lecture, Windows nous demande le contenu (`fetch`, `provider.rs`), **l'écrit dans le vrai fichier NTFS**, puis toutes les lectures suivantes sont servies par NTFS **sans passer par nous**. On ne peut pas lui fournir un contenu chiffré et le déchiffrer à la lecture : le fichier hydraté est forcément le clair. C'est le fonctionnement de OneDrive, Dropbox et Google Drive sous Windows. Options :
  - **(a)** accepter le clair hydraté pendant le déverrouillage ; déshydrater (vider) les fichiers au verrouillage ; interdire « toujours conserver sur cet appareil » dans un dossier chiffré ; recommander BitLocker (détecté, signalé s'il est absent). Limite : entre l'hydratation et le verrouillage, le clair est sur le disque ; vider un fichier ne garantit pas l'effacement des blocs (SSD).
  - **(a+)** comme (a), et marquer les fichiers hydratés des dossiers chiffrés avec **EFS** (chiffrement de fichiers de NTFS, lié au compte Windows) : le clair n'est jamais écrit en clair sur le disque, Windows le déchiffre à la lecture pour l'utilisateur. Protège le poste éteint ou volé, pas contre les processus de la session. EFS n'existe que sur Windows Pro, Entreprise et Éducation (pas Famille), et sa compatibilité avec les fichiers fantômes de Cloud Files est **à vérifier**.
  - **(b)** monter les dossiers chiffrés par **WinFsp** (pilote de système de fichiers en espace utilisateur, l'équivalent de FUSE sous Windows ; c'est ce que fait Cryptomator) : déchiffrement à chaque lecture depuis un cache chiffré, comme sous Linux, **rien en clair sur le disque** (spec). Coûts : un pilote noyau tiers à installer (signé par son auteur, licence GPLv3 avec exception pour les logiciels libres, compatible AGPL ; notre installateur demande déjà les droits d'administration, ADR 024) ; les dossiers chiffrés vivent **hors** de l'arborescence Cloud Files (point de montage séparé, ex. « Twake Drive (chiffré) » dans l'Explorateur), car un montage WinFsp ne peut pas être un sous-dossier d'une racine Cloud Files ; un second moteur à maintenir pour Windows.
  - **Pourquoi Cloud Files plutôt que WinFsp pour tout le Drive** (question de Ben sur Q24 ; ADR 002, `architecture/architecture.md` § 3.2) : (1) **intégration native** de l'Explorateur : entrée dans le volet de navigation comme OneDrive, icônes d'état (en ligne, disponible, toujours conservé), menus « Toujours conserver sur cet appareil » et « Libérer de l'espace », Assistant Stockage de Windows ; WinFsp donne un lecteur séparé sans aucun de ces états ; (2) **pas de pilote tiers** : le filtre Cloud Files (`cldflt.sys`) fait partie de Windows, alors que WinFsp ajoute un pilote noyau d'un tiers, à installer et mettre à jour, que certains antivirus et politiques d'entreprise bloquent ; (3) **robustesse et performances** : un fichier hydraté est un vrai fichier NTFS, lisible même si notre service est arrêté ou planté, à la vitesse du disque ; avec WinFsp, chaque lecture et chaque liste de dossier passe par notre service en espace utilisateur, et tout s'arrête s'il s'arrête ; (4) **compatibilité des applications** : Office, l'indexation, les vignettes, les antivirus et les sauvegardes sont conçus et testés pour les fichiers Cloud Files (OneDrive, Dropbox, Google Drive, Box l'utilisent tous) ; sur un système de fichiers en espace utilisateur, on rencontre des écarts (verrous, notifications, attributs) ; (5) à l'époque, l'**installation sans droits d'administration** comptait aussi ; l'argument a faibli depuis l'ADR 024 (service Windows installé en administrateur). Cryptomator utilise WinFsp précisément **parce qu'il doit déchiffrer à chaque lecture** : c'est exactement notre cas pour les seuls dossiers chiffrés, d'où l'option (b) limitée à eux.
  - **Recommandation** : décider à l'étape Windows, après un essai court des deux (a+ et b) ; si l'exigence « rien en clair sur le disque » (spec) est maintenue, c'est (b). Le prototype Linux n'est pas concerné.
- **Indexeurs et vignettes** : dossiers chiffrés exclus de l'indexation (attribut « non indexé » de Windows, fichiers d'exclusion de Tracker) ; caches de vignettes du système non alimentés pour ces dossiers quand c'est possible.
- **Base locale et journaux** (Q11, décidé : a) : noms des dossiers chiffrés **chiffrés dans la base** sous une clé de l'espace `drive`, déchiffrés en mémoire ; journaux et activité avec des identifiants seulement. La variante « remplir au déverrouillage, effacer au verrouillage » est écartée (journal WAL, copie sur écriture, SSD : l'effacement n'est pas garanti).

### 7.4 Choix cryptographiques (post-quantiques, décision de Ben)

- **Principe** : partout où un algorithme à clé publique intervient, une construction **hybride** (classique + post-quantique, sûre tant que l'un des deux tient) ; partout ailleurs, du symétrique à 256 bits (l'algorithme de Grover ne fait que diviser la sécurité par deux en exposant : 128 bits restent hors de portée).
- **Échange de clés** (enveloppes vers une identité, contenus des fichiers) : age, destinataires natifs **hybrides ML-KEM-768 + X25519** (`age::pq`). **Vérifié** : la crate Rust `age` 0.13.0 (2026-12-01) les fournit ; les fonctions X25519 seules y sont désormais « héritées » et dépréciées. Q12 est donc tranchée sans repli.
- **Signatures** (métadonnées, descripteur, identités, certificats d'appareil) : signature **composite ML-DSA-65 + Ed25519** calée sur le brouillon IETF des signatures composites ML-DSA (LAMPS) plutôt qu'une construction maison : le message signé lie la clé publique composite et un libellé d'algorithme, le paramètre de contexte de ML-DSA porte la chaîne de contexte, Ed25519 est vérifiée en mode strict (`verify_strict`), les deux moitiés sont exigées ; sinon on pourrait séparer, réassembler ou confondre les moitiés (relecture v0.3). Crates `ml-dsa` 0.1 et `ed25519-dalek`. Coût : environ 3,4 Ko de signature et 2 Ko de clé publique ML-DSA par élément signé (la clé publique de l'appareil est référencée, pas recopiée) : environ 4,6 Ko de métadonnées par fichier en base64. Raison de les prendre dès la v1 alors que la menace « enregistrer maintenant, casser plus tard » ne concerne pas les signatures : changer d'algorithme plus tard obligerait à re-signer tous les fichiers et à faire migrer les identités de tous les membres d'un partage. Risque : `ml-dsa` est jeune (0.1, non auditée) ; la construction hybride garde la sécurité d'Ed25519 si elle était défaillante (Q26).
- **Noms** : AES-SIV avec deux clés de 256 bits (`aes-siv`, AES-256-SIV).
- **Clé de fichier d'age : 128 bits** (format d'age, non modifiable) : c'est l'exception à la règle des 256 bits. L'algorithme de Grover la ramènerait au mieux à 2^64 opérations quantiques **séquentielles**, ce que le NIST classe au niveau de sécurité post-quantique 1 (celui d'AES-128) et que les auteurs d'age ont jugé suffisant en ajoutant `age::pq` ; accepté (constat v0.4, la v0.3 disait à tort « 256 bits partout »).
- **Enveloppes symétriques** : AES-256-GCM avec engagement de clé, HKDF-SHA-256 (sorties de 256 bits) ; **Argon2id** pour la phrase (calibré ~1 s, plancher 64 Mio / 3 passes) ; secrets de 256 bits partout (moyens de récupération compris).
- Aucun mode hérité. Revue externe : notre usage, `age` (pas d'audit formel public trouvé) et `ml-dsa`.

## 8. Intégration au service de synchro

- **Une règle unique de frontière** (relecture) : toute opération distante qui fait entrer ou sortir un élément d'un dossier chiffré, ou qui ferait d'un dossier marqué un dossier ordinaire, est **mise en quarantaine** (P16) ; elle n'est jamais appliquée localement telle quelle. Elle remplace de nombreux cas particuliers.
- **Nouvel appareil** : synchro du Drive personnel suspendue pour les dossiers marqués tant que le trousseau n'est pas déverrouillé (le reste du Drive se synchronise).
- **Schéma** : `vault_id`, nom chiffré, identifiant client, empreinte et taille du clair (locales et de base), compteur ; table des dossiers chiffrés ; journal de conversion et d'intentions.
- **Comparaisons** : toutes celles du md5 entre local et serveur passent par l'empreinte du clair.
- **Envois** : chiffrement dans `prepare()` vers un fichier temporaire, vérification par déchiffrement local, md5 du chiffré dans `Content-MD5`, métadonnées signées jointes ; promotion du fichier chiffré dans le cache.
- **Téléchargements** : vérification complète avant le cache (§ 7.2).
- **Déplacements** : nom rechiffré et métadonnées re-signées dans le même PATCH ; déplacements entre drives refusés.
- **« Récupérés »** dans chaque dossier chiffré.
- **Conversion (P2)** : dossier inscrit au registre **avant** la conversion ; bail dans le descripteur ; tout appareil qui connaît le registre chiffre toute recréation ; un client sans chiffrement (cozy-desktop, mobile) qui recrée un fichier en clair est détecté (P16). Il faut le dire : ces clients ne devraient pas tourner sur le même compte ; l'ancien Twake Desktop (cozy-desktop) est détecté dans la liste des appareils et signalé.
- **Méthodes RPC** `keyring.*` et `vault.*`, réservées au processus principal.

## 9. Partage d'un dossier chiffré (D3, conçu en v0.3 ; Q23)

_Réponse de Ben à Q7 : sans partage, le chiffrement de bout en bout est peu utile commercialement. Cette section passe donc de « trajectoire » à conception. Elle reste à éprouver par une relecture de sécurité dédiée avant implémentation (spec § 11) ; le format v1 (ADR 031) en porte déjà tous les champs._

### 9.0 Comment s'organisent les clés, pas à pas (question de Ben sur Q23)

- **Une clé par fichier** : oui. Chaque fichier chiffré a **sa propre clé aléatoire** (la « clé de fichier » d'age, tirée à chaque écriture, donc aussi une nouvelle à chaque nouvelle version). Le contenu est chiffré avec elle.
- **Cette clé de fichier n'est donnée à personne directement** : elle est chiffrée, dans l'en-tête du fichier, pour **la clé d'époque du dossier** (une seule par dossier et par époque). L'en-tête fait environ 1,2 Ko (encapsulation ML-KEM + X25519).
- **La clé d'époque** (et la clé des noms de la génération en cours) est remise **une fois** à chaque membre : dans le descripteur du dossier, une enveloppe par membre, chiffrée pour l'identité de ce membre.
- **L'identité d'un membre** est dans **son** trousseau, ouvert par **sa** phrase secrète (ou ses moyens de récupération) sur **ses** appareils.
- **Lire un fichier** : le membre déverrouille son trousseau → son identité ouvre son enveloppe dans le descripteur → il obtient la clé d'époque → elle ouvre l'en-tête du fichier → il obtient la clé de fichier → elle déchiffre le contenu.
- **Pourquoi ce double niveau** (fichier → époque → membre) : ajouter un membre ne demande **qu'une** enveloppe, quel que soit le nombre de fichiers ; si chaque fichier était chiffré directement pour chaque membre, partager un dossier de 10 000 fichiers obligerait à réécrire 10 000 en-têtes.
- **Ajouter un membre** : (1) invitation cozy-stack ; (2) il dépose son identité publique ; (3) vérification mutuelle par code de sécurité ; (4) le propriétaire écrit son enveloppe (clé d'époque + clé des noms) et signe le nouveau descripteur. Aucun fichier n'est touché. Le nouveau membre lit aussi les fichiers des époques précédentes si le propriétaire lui donne les anciennes clés d'époque (choix par défaut : oui, sinon il ne verrait qu'une partie du dossier).
- **Révoquer un membre**, dans l'ordre :
  1. **couper l'accès** côté cozy-stack (retrait du drive partagé) : il ne peut plus rien télécharger par sa stack ;
  2. **nouvelle époque** : une nouvelle clé d'époque, enveloppée pour les membres restants seulement ; toutes les nouvelles écritures l'utilisent ; le membre retiré ne pourra pas lire les fichiers écrits après, même s'il obtenait leurs contenus par complicité de l'opérateur ;
  3. **sceller l'ancienne époque** par un manifeste signé (liste des fichiers qu'elle contient) : le membre retiré ne peut plus y glisser un fichier antidaté ;
  4. **nouvelle génération des noms** et re-chiffrement de tous les noms en tâche de fond (simples PATCH, rapide) ;
  5. **en option, rechiffrer les anciens fichiers** : télécharger, déchiffrer, rechiffrer avec une nouvelle clé de fichier pour la nouvelle époque, renvoyer. C'est coûteux (tout le dossier transite), mais c'est la seule façon de protéger les anciens fichiers contre un membre retiré **complice de l'opérateur**. Réécrire seulement les en-têtes ne suffit pas : il avait la clé d'époque, donc il a pu ouvrir l'en-tête de tout fichier qu'il a téléchargé, et en garder la clé de fichier ;
  6. **notifier** les membres restants.
- **Ce que garantit la révocation** : plus d'accès par le serveur (fédération) ; rien de ce qui est écrit après ne lui est lisible ; les anciens fichiers restent lisibles par lui **seulement** s'il les avait déjà téléchargés, ou si l'opérateur lui en donne copie, sauf rechiffrement (étape 5, Q29).
- **Retirer un de ses propres appareils** suit la même logique pour l'utilisateur seul : nouvelle époque de ses dossiers, manifeste, rotation de sa clé racine (ADR 030).

### 9.1 Ce qu'on garde de Bitwarden (Twake Pass), ce qu'on laisse

- **Modèle Bitwarden** : clé d'organisation remise à chaque membre chiffrée par sa clé publique ; l'administrateur « confirme » le membre après une empreinte facultative.
- **On garde** : une clé de groupe par dossier remise par enveloppe ; l'étape de **confirmation** par le propriétaire.
- **On laisse** : clé publique **fournie par le serveur** et empreinte facultative (la faille commune à Bitwarden, Nextcloud, Sync, pCloud…) ; **aucune rotation à la révocation** ; RSA-2048 et AES-CBC ; métadonnées non authentifiées ; organisation dont la clé est connue du serveur.

### 9.2 Fédération plutôt que synchronisation

- **Synchronisation** (partage Cozy classique, Pass) : données chiffrées et enveloppes copiées chez le destinataire ; après révocation, il garde copie et clé.
- **Fédération** (drives partagés) : un dossier chiffré partagé devient un **drive partagé** (`POST /sharings/drives` avec `folder_id` convertit un dossier existant, vérifié dans `docs/shared-drives.md`) ; tout reste chez le propriétaire ; le membre y accède par sa stack, qui sert de mandataire ; à la révocation, l'accès s'arrête (il garde ce que ses appareils ont déjà déchiffré). Le service sait déjà synchroniser les drives partagés (ADR 027) ; le format (identifiants client, pas d'identifiants serveur dans les données associées) s'y applique tel quel.
- **Le serveur n'apprend rien de plus** : il voit qui est membre (il le savait déjà pour le partage), pas les noms ni les contenus.

### 9.3 Qui peut être destinataire

- **Un utilisateur Twake** (un espace cozy-stack, la fédération l'exige) **qui a une application installée** (Twake Desktop NG, plus tard le mobile) : conséquence directe de l'abandon du navigateur (Q5). Le destinataire qui n'a que le navigateur voit le dossier verrouillé et une invitation à installer l'application.
- **Pas de destinataire externe** (sans compte Twake) ni de **lien de partage** en v1 : un lien qui déchiffre dans le navigateur ferait confiance au serveur qui sert la page. Option future à discuter : lien vers un fichier chiffré + application de lecture installable. C'est une limite commerciale à connaître (Proton et Tresorit l'acceptent pour les liens, au prix de la confiance dans leur code web) : Q23.
- **Membres d'une organisation** : même mécanisme ; un « groupe » n'est qu'une liste de membres (pas de clé de groupe en v1 du partage).

### 9.4 Parcours

1. **Partager** : « Partager ce dossier chiffré… » sur un dossier chiffré ; choix des contacts Twake et du rôle (lecture ou modification). Le dossier devient un drive partagé ; l'invitation part par le mécanisme existant de cozy-stack.
2. **Accepter** : le destinataire accepte dans son application ; son client dépose dans le drive son **identité publique signée** (`membres/<identifiant>.json` : clés hybrides de réception et de signature, certificats de ses appareils, signés par son identité).
3. **Vérifier les identités, dans les deux sens** (relecture v0.3) : le propriétaire doit authentifier l'identité du membre, **et le membre celle du propriétaire** ; sinon le serveur sert au membre un faux descripteur signé par une identité qu'il contrôle, avec ses propres clés d'époque : le membre lirait du contenu forgé et chiffrerait ses écritures pour le serveur. Le **code de sécurité** (60 chiffres ou QR, en personne, en visio ou par téléphone, comme Signal) couvre les **deux** identités et se compare une fois par paire de contacts ; une identité déjà épinglée (partage précédent) n'a pas à être revérifiée. Un client **refuse un descripteur** dont le propriétaire n'est pas épinglé chez lui. Sans vérification, le partage reste **bloqué par défaut** : l'option « continuer sans vérifier » existe mais demande une confirmation explicite, marque le membre « non vérifié » de façon permanente, et l'interface la déconseille d'autant plus que les deux comptes sont chez le même hébergeur (une interception au premier partage serait alors silencieuse). Un changement d'identité épinglée déclenche une **alerte bloquante**.
4. **Confirmer** : le client du propriétaire écrit pour le membre une enveloppe age (hybride post-quantique) contenant les clés des noms et d'époque, et signe le nouveau descripteur (liste des membres, rôles, époques, version croissante).
5. **Utiliser** : le membre lit et, s'il en a le rôle, écrit ; chaque écriture est signée par la clé de son appareil, certifiée par son identité ; les autres clients **refusent** une écriture signée par un appareil qui n'appartient pas à un membre ayant le rôle « modification » dans le descripteur (le contrôle de cozy-stack ne suffit pas face au serveur malveillant).
6. **Notifications** : arrivée d'un membre, changement d'identité, révocation ; affichées sur les appareils de tous les membres.

### 9.5 Rôles et autorité

- **Propriétaire seul administrateur** dans la première version du partage : lui seul signe le descripteur (ajout, retrait, rôles, époques). Plusieurs administrateurs demanderaient un descripteur multi-signé : plus tard.
- **Lecture seule** : le membre a la clé de contenu (sinon il ne lirait pas), donc il pourrait techniquement fabriquer un fichier ; il ne peut pas le **signer** comme rédacteur : les autres clients le refusent (P16).
- **Membre qui quitte de lui-même** : il retire son accès ; le propriétaire est invité à faire tourner l'époque.

### 9.6 Révocation

- **Retrait du drive partagé** (cozy-stack) **et nouvelle époque** : nouvelle clé de contenu enveloppée pour les membres restants ; les nouvelles écritures l'utilisent ; les anciens fichiers restent sous l'ancienne époque (rechiffrement en tâche de fond proposé, pas imposé, car coûteux).
- **Époque close scellée par un manifeste** (relecture v0.3) : sinon un membre retiré (ou un appareil retiré), de connivence avec le serveur, injecterait un **nouveau** fichier sous l'ancienne époque, antidaté et signé par sa clé encore certifiée dans l'ancien descripteur, indiscernable d'un fichier légitime. À la révocation, le propriétaire signe un **manifeste** (racine de Merkle des identifiants stables et empreintes) des fichiers de l'époque close ; un fichier d'une époque close n'est accepté que s'il figure au manifeste ; l'auteur d'un fichier de l'époque courante est vérifié contre le **descripteur courant**. Même règle au retrait d'un appareil de l'utilisateur, pour ses dossiers personnels.
- **Noms** : nouvelle **génération** de clé des noms, et tous les noms re-chiffrés par des PATCH en tâche de fond (seule la signature de la place est refaite, par le propriétaire ; la signature du contenu et donc l'auteur restent) ; sinon un membre retiré qui garderait une complicité chez l'opérateur lirait les noms futurs. L'identifiant du dossier ne change pas.
- **Fourches et retours arrière** (relecture v0.3) : le serveur peut montrer des versions différentes du descripteur à chaque membre (cacher une révocation à l'un) ou resservir un ancien fichier d'identité où un appareil volé est encore certifié. Parades : planchers de version par dossier et par contact chez chaque client ; chaque écriture signée porte l'**empreinte du descripteur** que l'auteur voyait (bavardage : un membre qui voit une empreinte qu'il ne connaît pas alerte) ; le journal de transparence (§ 9.7) est avancé dans la trajectoire.
- **Ce que la révocation ne fait pas** : effacer ce que le membre a déjà lu ou copié ; l'interface le dit (« X ne pourra plus accéder au dossier ; ce qu'il a déjà ouvert reste sur ses appareils »).

### 9.7 Confiance dans les identités (trajectoire)

- **Étape 1 (première version du partage)** : épinglage + code de sécurité ; alerte bloquante si une identité épinglée change.
- **Étape 2** : signature croisée des appareils d'un utilisateur (modèle Matrix), déjà préparée par les certificats d'appareil.
- **Étape 3** : annuaire des identités avec **journal de transparence** publié par la plateforme (évolution de cozy-stack) : le serveur ne peut plus servir une fausse identité sans que cela se voie.
- **Twake Pass** : ses organisations pourraient utiliser les mêmes identités et la même confirmation (à proposer à l'équipe Pass plus tard, Q17).

### 9.8 Ce que le format v1 contient déjà (ADR 031)

- Identifiant de dossier aléatoire, clés des noms par génération et clés d'époque distinctes de l'identité ; manifestes d'époque close ; deux signatures (contenu, place) ; descripteur avec membres, rôles, époques, enveloppes, version ; identifiants client ; signatures par appareil certifié ; identités publiques auto-signées ; type d'enveloppe « organisation » réservé ; versions partout. Le partage n'ajoute que du code et des parcours, pas de migration.

## 10. Organisations (Twake Workplace, B2B) (Q13 → Q25)

_Ben demande de détailler les cas d'usage et le « réglage désactivable » proposé en v0.2._

### 10.1 Deux acteurs à ne pas confondre

- **L'opérateur** : celui qui fait tourner les serveurs (Linagora pour Twake Workplace, un hébergeur, ou l'organisation elle-même si elle s'auto-héberge). Le chiffrement de bout en bout protège contre lui. C'est l'argument de vente principal (souveraineté, secret des affaires, données de santé, avocats).
- **L'organisation cliente** : l'employeur de l'utilisateur, représenté par ses administrateurs. Elle a des droits et des obligations sur les fichiers professionnels de ses salariés.

### 10.2 Cas d'usage côté organisation

- **Départ, décès, maladie d'un salarié** : l'organisation doit retrouver les dossiers professionnels qu'il a chiffrés. Sans récupération par l'organisation, ils sont perdus.
- **Oubli de la phrase** : aujourd'hui, le support réinitialise un mot de passe ; ici, impossible sans récupération par l'organisation ou deux moyens de récupération du salarié.
- **Obligations légales** : conservation (archives comptables, contrats), réquisition judiciaire, enquête interne, litige (production de documents). L'organisation doit pouvoir produire les documents.
- **Sécurité** : l'antivirus et la prévention des fuites de données côté serveur ne voient plus les contenus chiffrés.
- **Politique** : certaines organisations voudront **interdire** le chiffrement par les salariés (aucune donnée hors de contrôle) ; d'autres l'**imposer** pour certains dossiers (RH, direction, santé).
- **Confiance** : l'organisation veut que **Linagora (opérateur) ne puisse rien lire**, mais qu'**elle** puisse récupérer.

### 10.3 Le réglage de l'organisation, ses trois valeurs en détail (question de Ben sur Q25)

_Un réglage par organisation, choisi par un administrateur de l'organisation dans la configuration de son « contexte » cozy-stack (l'ensemble des réglages communs à tous les espaces de l'organisation), et lu par nos applications comme un indicateur de fonctionnalité. Il ne concerne pas les particuliers. Par défaut « désactivé » tant que Linagora n'a pas décidé._

- **Valeur 1 — « Désactivé »**
  - *Ce que voit le salarié* : rien ; les menus « Chiffrer ce dossier… », « Nouveau dossier chiffré… » et la section « Dossiers chiffrés » n'apparaissent pas.
  - *Ce que fait l'administrateur* : rien de plus.
  - *Départ d'un salarié* : comme aujourd'hui ; tout est en clair, l'organisation récupère tout.
  - *Protection contre l'opérateur* : aucune au-delà de l'existant.
  - *Pour qui* : organisations qui veulent garder le contrôle complet (antivirus, prévention des fuites, archivage), ou tant que la décision n'est pas prise.
  - *Si le salarié avait déjà des dossiers chiffrés* (réglage passé de 2 ou 3 à 1) : ils restent lisibles ; seule la création de nouveaux dossiers est bloquée.
- **Valeur 2 — « Activé, sans récupération par l'organisation »**
  - *Ce que voit le salarié* : exactement ce que voit un particulier (phrase secrète, moyens de récupération, partage) ; un message à la création : « Votre organisation ne pourra pas récupérer ces dossiers ».
  - *Ce que fait l'administrateur* : il accepte, en activant, que des fichiers puissent devenir irrécupérables pour l'organisation (texte d'avertissement dans la console).
  - *Départ ou décès d'un salarié* : si personne d'autre n'a accès (partage, moyens de récupération confiés à des collègues), les dossiers chiffrés sont **perdus** pour l'organisation.
  - *Protection contre l'opérateur et contre l'organisation* : complète ; même l'administrateur ne peut pas lire.
  - *Pour qui* : petites structures, professions réglementées où le secret vaut contre l'employeur (avocats associés, médecins), organisations qui acceptent le risque.
- **Valeur 3 — « Activé, avec récupération par l'organisation »**
  - *Préalable, côté organisation* : l'organisation crée sa **clé de récupération d'organisation** sur un poste à elle (par exemple Twake Desktop NG en mode administrateur) ; la partie privée ne quitte jamais l'organisation, idéalement partagée entre plusieurs administrateurs (ex. 2 parmi 5, par Shamir ou par paires) ou sur des cartes à puce ; la partie publique est **déployée sur les postes gérés** de l'organisation, ou son empreinte est communiquée aux salariés hors du serveur (§ 10.4). **Linagora ne la détient jamais.**
  - *Ce que voit le salarié* : avant de créer son premier dossier chiffré, un écran clair : « Votre organisation pourra récupérer ces dossiers (par exemple si vous quittez l'organisation). Votre hébergeur, lui, ne le pourra pas. » ; la mention reste visible dans les Préférences et sur chaque dossier (« récupérable par : vous, votre organisation »).
  - *Ce qui est fait techniquement* : en plus de ses enveloppes habituelles, le trousseau du salarié contient une **enveloppe d'organisation** (sa clé racine, ou seulement les clés de ses dossiers chiffrés : à décider) chiffrée pour la clé publique de l'organisation.
  - *Départ, décès, oubli de la phrase* : deux administrateurs (si 2 parmi 5) ouvrent ensemble l'enveloppe d'organisation sur un poste de l'organisation et récupèrent les dossiers (copie vers un compte de l'organisation, ou réinitialisation de la phrase du salarié s'il est toujours là).
  - *Protection* : contre l'opérateur, oui ; contre l'organisation, non, et c'est voulu et affiché.
  - *Pour qui* : la plupart des entreprises et administrations, qui veulent se protéger de l'hébergeur tout en gardant la maîtrise de leurs données (obligations légales, continuité).
- **Ce qui reste à trancher** : la portée de l'enveloppe d'organisation (tout ou seulement les dossiers « professionnels »), l'outil de l'administrateur, la place de ce réglage dans la console d'administration de Twake Workplace, le juridique (information des salariés, droit du travail) : Q25.

### 10.4 Pièges propres au serveur malveillant

- **Le réglage est servi par le serveur.** Un opérateur malveillant pourrait passer un particulier en « avec récupération » en servant **sa propre** clé d'organisation. Parades : une clé d'organisation n'est **jamais acceptée sur la seule foi du serveur** (ni du réglage du contexte, ni d'un épinglage au premier déverrouillage, que l'opérateur pourrait servir dès la création du trousseau, relecture v0.3) ; elle ne l'est que par la **configuration du poste géré** (déployée par l'administrateur de l'organisation) ou par une **empreinte saisie hors du serveur** par l'utilisateur ; tout changement est une alerte bloquante ; sans l'un de ces deux, aucune enveloppe d'organisation n'est créée.
- **Un réglage « désactivé » servi à tort** ne fait que bloquer la création de nouveaux dossiers : ce n'est pas une fuite.

### 10.5 À décider

- Si l'on veut la récupération par l'organisation, sur quoi elle porte (tout le trousseau ou seulement les dossiers marqués « professionnels »), comment l'organisation détient sa clé (Twake Desktop NG en mode administrateur, carte à puce, partage entre administrateurs), et qui en parle côté Linagora : Q25.

## 11. Risques et points durs

- **Perte de données** (phrase oubliée, moins de 2 moyens de récupération) : niveau de protection, rappels, deux moyens exigés avant P2, période de grâce.
- **Autres clients** sans chiffrement : quarantaine (P16) ; Twake Drive NG adapté par nous (Q15) ; ancienne interface web, mobile actuel et cozy-desktop signalés.
- **Complexité du moteur** et régressions sur la synchro ordinaire : `bin/test all` à chaque étape.
- **Windows** : clair sur disque pendant le déverrouillage, ou second moteur WinFsp (Q24).
- **Applications web** : pas de clé dans une page servie par le serveur ; navigateur abandonné (Q5).
- **Partage** : vérification des identités (code de sécurité) que les utilisateurs sautent ; destinataires sans application ; révocation coûteuse (rechiffrement des noms).
- **Crates post-quantiques jeunes** (`ml-dsa` 0.1) : construction hybride, revue externe.
- **Revue externe** avant toute diffusion hors test (spec § 8).

## 12. Étapes proposées (révisées en v0.3)

1. **Étude validée** + ADR 029 (modèle de menace), 030 (trousseau), 031 (format du dossier chiffré) ; étude de récupération validée.
2. **Crate `twake-e2e`** sans réseau : trousseau, enveloppes, registre, moyens de récupération, format de dossier, noms, métadonnées signées hybrides, identités et certificats d'appareil, vecteurs de test publiés ; tests unitaires, de propriétés et d'attaques du serveur.
3. **Prototype Linux** : dossier chiffré créé vide, synchro complète, cache chiffré et vérifié, verrouillage, deuxième appareil, rotation, kit de secours, sur des espaces de test dédiés (`coffre`, `coffre2`).
4. **Partage** entre deux espaces de test (`coffre`, `coffre2`) : drive partagé chiffré, identités, code de sécurité, rôles, révocation et nouvelle époque ; relecture de sécurité dédiée avant de commencer.
5. **Conversion d'un dossier existant**, entrée et sortie, quarantaine, « Récupérés » par dossier, journaux expurgés, Office local.
6. **Windows** (essai a+ / WinFsp, puis mise en œuvre), Windows Hello, appareils, niveau de protection.
7. **Revue de sécurité externe**, documentation utilisateur ; affichage verrouillé dans Twake Drive NG ; puis études dédiées : intégrité du code et API des applications, organisations.

## 13. Tests (domaine « chiffrement » du catalogue)

- Ceux de la spec § 8 et de l'étude de récupération (§ 8), plus : fichier injecté sous une époque close (refusé hors manifeste) ; fichier dupliqué par le serveur ; descripteur divergent servi à deux membres ; faux descripteur servi au membre ; mandataire de test « serveur malveillant » (échange de deux fichiers, ancienne version servie, fichier forgé pour la clé publique du dossier lu par accès aléatoire, descripteur retiré, paramètres Argon2id affaiblis, identité remplacée, enveloppe d'appareil retirée puis resservie, trousseau ancien ou vide servi à un appareil neuf, identité de membre remplacée, écriture signée par un membre en lecture seule, membre retiré qui écrit encore, réglage d'organisation forgé) ; déplacement distant d'un sous-dossier hors du dossier chiffré et vers lui ; deux appareils qui créent le trousseau en même temps ; modification pendant une conversion par un client sans chiffrement ; corbeille puis restauration après suppression du parent ; retour à une version depuis Twake web ; appareil retiré qui tente un déverrouillage hors ligne ; recherche automatique de clair (noms et contenus connus) sur le disque, dans les journaux et la base ; vecteurs de test partagés Rust / JS.

## Annexe — Sources principales

- cozy-stack : `docs/bitwarden.md`, `docs/settings.md` (Passphrase), `docs/shared-drives.md`, `docs/sharing-design.md`, `docs/files.md`, `model/bitwarden/`, `model/sharing/member.go`, `web/sharings/drives.go`, `model/vfs/` (`vfs.go`, `version.go`, `getRestoreDir`).
- Bitwarden, livre blanc de sécurité : https://bitwarden.com/help/bitwarden-security-white-paper/
- Scarlata, Torrisi, Backendal, Paterson, « Zero Knowledge (About) Encryption », USENIX Security 2026.
- Hofmann, Truong, « End-to-End Encrypted Cloud Storage in the Wild: A Broken Ecosystem », CCS 2024 : https://eprint.iacr.org/2024/1616
- Backendal et al., modèle formel du stockage chiffré : https://eprint.iacr.org/2024/989
- Albrecht et al., « Share with Care » (Nextcloud), EuroS&P 2024 : https://eprint.iacr.org/2024/546 ; Backendal, Haller, Paterson (MEGA), S&P 2023 : https://eprint.iacr.org/2022/959
- Cryptomator, format 8 : https://docs.cryptomator.org/security/vault/ ; Proton Drive : https://proton.me/blog/protondrive-security ; 1Password, livre blanc (Secret Key).
- age : https://age-encryption.org/v1 ; Matrix, signature croisée : https://spec.matrix.org/latest/client-server-api/#cross-signing ; MLS : RFC 9420.
