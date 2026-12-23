# Étude — récupération du trousseau Twake par moyens multiples (secret partagé, variantes)

_Version 0.3 — 2026-12-23 (v0.3 : § 3.E, Shamir ou paires, en réponse à Ben ; Q19-Q22 décidées) (v0.1 relue par un relecteur indépendant en cryptographie offensive ; constats intégrés, signés « (relecture) », liste au § 10) — Chantier « coffre-chiffre » — Statut : **proposé, à valider par Ben** (questions Q18 à Q22 dans `docs/points/coffre-chiffre.md`). Répond à la réponse de Ben à Q6 (proposition fondée sur le secret partagé de Shamir). Complète `coffre-chiffre-etude.md` (v0.3, § 6.6) et l'ADR 030 (trousseau Twake), qui renvoient ici pour la récupération. Aucun code n'est écrit avant validation._

## 0. Résumé

- **Constat de départ (Ben a raison)** : dans la v0.2, la « clé de secours » suffisait seule à ouvrir le trousseau. C'est un second secret aussi puissant que la phrase secrète, et plus exposé, puisqu'il est imprimé. Ce n'est pas propre à notre conception : **tout moyen de récupération est, par définition, aussi puissant que le secret principal**, puisqu'il rend l'accès. On ne peut pas réduire sa puissance. On peut seulement faire qu'**aucun élément isolé ne suffise**.
- **Proposition de Ben** : découper la clé en fragments (100, seuil de 2 ou 3), en garder un côté serveur et un par appareil de confiance, et distribuer les autres à des lieux ou à des personnes de confiance.
- **Ce que l'étude retient de cette proposition** : le principe « **2 moyens parmi plusieurs** » et le choix de **distribuer** les moyens entre appareils, papier et personnes de confiance.
- **Ce qu'elle change** :
  - On ne découpe pas la clé racine mais une **clé de récupération** intermédiaire. Faire tourner la clé racine ne demande alors pas de redistribuer les fragments.
  - On ne pré-génère pas 100 fragments : on émet un moyen **à la demande**, sans limite pratique.
  - Le mécanisme recommandé n'est pas le polynôme de Shamir mais son équivalent pour 2 parmi n : **chaque moyen est une paire de clés dont le trousseau ne garde que la partie publique, et une enveloppe par paire de moyens autorisée** (variante B). On obtient le même résultat pour l'utilisateur, avec en plus :
    - des **paires interdites** possibles ;
    - le **retrait d'un moyen** sans redistribuer les autres : on tire une nouvelle `K_rec` et on refait les enveloppes des paires restantes à partir des clés publiques (relecture) ;
    - aucun secret des moyens dans le trousseau : qui a obtenu `K_racine` une fois (phrase cassée, appareil compromis) ne connaît pas pour autant les kits et les cartes (relecture) ;
    - une **erreur claire** quand un fragment est faux ;
    - aucune primitive nouvelle à implémenter.
- **Point dur : le fragment côté serveur.** Notre modèle de menace (ADR 029) suppose un serveur malveillant. Un fragment gardé par le serveur est donc **déjà connu de l'attaquant** : avec un seuil de 2, l'opérateur n'a plus besoin que d'**un seul** autre fragment.
- **Plus grave aujourd'hui** : le jeton OAuth de l'appareil lit tous les documents de ses portées, dont le doctype du trousseau, et `/auth/confirm` de cozy-stack ne protège aucune donnée côté serveur. Si le fragment du serveur est dans ces portées, un **voleur qui a l'ordinateur** obtient donc lui aussi les 2 fragments (celui de l'appareil et celui du serveur) ; s'il n'y est pas, il faut un nouveau parcours de connexion que la session du navigateur volé peut suffire à passer (à vérifier).
- **Recommandation, en deux temps** :
  - **v1, sans le serveur comme moyen.** Les moyens sont : appareils, kit de secours imprimé, cartes confiées à des personnes, entrée dans Twake Pass. Seuil 2, toutes les paires autorisées.
  - **Plus tard, « votre compte Twake »** comme moyen, **quand cozy-stack saura le délivrer sous conditions** : nouvelle authentification complète, notification à tous les appareils, délai annulable. Évolution à demander à Linagora (Q19).
- **Expérience utilisateur** : l'utilisateur ne voit jamais les mots « fragment » ni « seuil ». Il voit une liste « **Vos moyens de récupération — il en faut 2** », un niveau de protection en trois états et des propositions faites au bon moment. Ce que l'interface sait faire automatiquement (un appareil de plus, le téléphone), elle le fait.

## 1. Ce qu'il faut protéger, contre qui

- **Objet** : la **clé racine** du trousseau (`K_racine`, ADR 030), qui ouvre tous les dossiers chiffrés.
- **Accès normal** (hors récupération), inchangé :
  - la phrase secrète ;
  - sur un appareil « gardé déverrouillé », son enveloppe d'appareil.
- **Récupération** : rendre l'accès quand la phrase est oubliée ou qu'aucun appareil n'est déverrouillé, **sans** qu'un tiers isolé (opérateur, voleur, proche) le puisse.
- **Adversaires**, chacun avec ce qu'il peut obtenir :
  - **opérateur** : tout ce qui est stocké sur le serveur ;
  - **voleur d'un appareil** : allumé ou non, verrouillé ou non ;
  - **cambrioleur** : appareils et papiers d'un même lieu ;
  - **proche malveillant ou manipulé** : un attaquant se fait passer pour l'utilisateur et demande sa carte ;
  - **administrateur du fournisseur d'identité** sur un espace OIDC : il peut se connecter « comme » l'utilisateur.
- **Coalitions à examiner** :
  - opérateur + 1 moyen (ex. opérateur + appareil volé) ;
  - 2 appareils volés ensemble (sac, cambriolage) ;
  - 2 proches qui s'entendent ;
  - papier + appareil du même domicile.

## 2. Pourquoi ne pas découper directement la clé racine

- **Rotation** : la clé racine tourne au retrait d'un appareil ou quand la phrase a fuité (ADR 030). Si les fragments en dépendaient, il faudrait **réimprimer et redistribuer** tous les fragments à chaque rotation, ce que personne ne fera.
- **Une clé intermédiaire** `K_rec` (aléatoire, 256 bits) résout le problème :
  - elle enveloppe `K_racine` dans une enveloppe « récupération » du trousseau ;
  - à chaque rotation, on ré-enveloppe la nouvelle `K_racine` sous la même `K_rec` ;
  - les moyens de récupération restent valides.
- **Mais `K_rec` doit elle-même changer quand un moyen est retiré** (relecture, critique). Sinon l'opérateur, qui a gardé l'ancienne enveloppe de paire d'un moyen retiré (appareil volé, carte d'un proche fâché), l'ouvre avec ce moyen et un autre, obtient `K_rec`, puis ouvre l'enveloppe de récupération **actuelle**, donc la **nouvelle** `K_racine`. Règle : tout retrait de moyen, toute interdiction de paire et toute suspicion de fuite tirent une **nouvelle `K_rec`**, refont les enveloppes des paires restantes (sans rien redistribuer, grâce aux clés publiques, § 3.B) et ré-enveloppent `K_racine`, après quoi `K_racine` elle-même tourne (ADR 030).
- **Limite honnête qui demeure** : face à un serveur malveillant, retirer un moyen ne retire rien de ce que l'opérateur a **déjà gardé**. Une ancienne enveloppe et un ancien moyen rouvrent l'ancienne `K_rec`, donc l'ancienne `K_racine`, donc les clés des fichiers qui existaient à ce moment. La rotation protège les écritures futures (nouvelle époque), pas le passé, sauf si on rechiffre les contenus. C'est vrai de tous les systèmes de cette famille ; l'interface le dit.

## 3. Variantes étudiées

### 3.A — Secret partagé de Shamir (proposition de Ben)

- **Principe** :
  - `K_rec` est le terme constant d'un polynôme de degré `t − 1` sur GF(2^8), octet par octet ;
  - chaque fragment est un point du polynôme ;
  - `t` points quelconques redonnent `K_rec`, `t − 1` points ne révèlent rien.
  - Référence de conception : SLIP-0039 (Trezor).
  - Crates disponibles : `vsss-rs` 6.0 (« verifiable », maintenue, 2026-12), `blahaj` 0.7 (2026-10) ; `sharks` est abandonnée (2021).
- **Pour** :
  - fragments de taille constante ;
  - n'importe quel nombre de fragments (jusqu'à 255 sur GF(2^8)) ;
  - adapté aux grands seuils (3 parmi 100) ;
  - schéma connu et étudié.
- **Contre** :
  - **pas d'authentification** : un fragment faux ou altéré donne une fausse clé, sans dire lequel est faux. Il faut y ajouter un engagement, c'est-à-dire une empreinte de `K_rec` et un MAC par fragment ;
  - **retirer un fragment est impossible** sans tout redécouper et tout redistribuer ;
  - **toutes les combinaisons de `t` fragments sont équivalentes** : on ne peut pas dire « pas deux appareils ensemble » ni « pas le serveur avec un proche » ;
  - c'est une nouvelle primitive à implémenter ou à auditer : les implémentations de Shamir ont un historique de défauts (coefficients mal tirés, point en zéro, fuite par temps de calcul).
- **Les 100 fragments pré-générés** :
  - les garder dans le trousseau équivaut à y garder le polynôme, ce qui ne pose pas de problème de sécurité : qui ouvre le trousseau a déjà `K_racine` ;
  - mais ils sont inutiles : on peut émettre un nouveau point quand on en a besoin ;
  - ce qui compte est le **registre des moyens émis** (qui détient quoi, depuis quand), pour savoir où on en est et retirer un moyen.

### 3.B — Une enveloppe par paire autorisée, moyens à clé publique (recommandée)

- **Principe** :
  - chaque moyen `i` a sa **propre graine aléatoire** `s_i` (256 bits), indépendante des autres, gardée **seulement par le moyen** (coffre du système de l'appareil, papier, carte) ;
  - de `s_i` dérive de façon déterministe une **paire de clés hybride ML-KEM-768 + X25519** (`pk_i`, `sk_i`) ; le trousseau ne garde que les **clés publiques** `pk_i`, sous `K_racine` dans le registre (relecture, critique : garder les `s_i` dans le trousseau donnait tous les moyens à quiconque avait une fois `K_racine`) ;
  - pour chaque **paire autorisée** `{i, j}`, le trousseau contient une enveloppe `E_ij` faite par **double encapsulation** : `(c_i, ss_i)` = encapsulation vers `pk_i`, `(c_j, ss_j)` = encapsulation vers `pk_j`, `K_ij` = HKDF-SHA256(`ss_i ‖ ss_j`, sel = identifiant du trousseau, info = `twake-keyring/v1/recovery-pair` ‖ `id_i` ‖ `id_j` ‖ `c_i` ‖ `c_j` ‖ `pk_i` ‖ `pk_j`), puis AES-256-GCM(`K_ij`, `K_rec`) avec engagement de clé et, en données associées, version, identifiant du trousseau, `id_i`, `id_j` ;
  - pour un seuil de 3, ce sont des triplets ;
  - **ajouter ou retirer un moyen** n'exige aucun secret des autres moyens : les clés publiques suffisent pour refaire toutes les enveloppes sous une nouvelle `K_rec`.
- **Même résultat qu'un Shamir à 2 parmi n** quand toutes les paires sont autorisées.
- **Ce qu'elle apporte de plus** :
  - **politique libre** : on peut interdire une paire (deux appareils, deux proches, le serveur avec un proche…) ;
  - **retrait d'un moyen sans toucher aux autres** : nouvelle `K_rec`, enveloppes des paires restantes refaites, aucun papier à réimprimer (limite face à l'opérateur : § 2) ;
  - **erreur claire** : l'enveloppe ne s'ouvre pas, donc on sait que la paire est fausse ;
  - **aucune primitive nouvelle** : KEM hybride (celui d'age), AES-GCM et HKDF sont déjà utilisés par le trousseau ;
  - des moyens de **natures différentes** : un appareil garde son `s_i` dans le coffre du système, un papier l'imprime.
- **Coût** : `n(n−1)/2` enveloppes (10 moyens → 45 enveloppes d'environ 2,3 Kio chacune (deux encapsulations ML-KEM-768 + X25519), soit environ 100 Kio). Ce n'est raisonnable que pour des seuils de 2 ou 3 et moins de 20 moyens environ, ce qui couvre l'usage personnel. Pour 3 parmi 100, Shamir redevient le bon outil, par exemple pour une organisation (§ 7).
- **Fuite** : le serveur voit le nombre de moyens et les paires autorisées (identifiants en clair), pas leur nature si l'identifiant est aléatoire.

### 3.C — Shamir pondéré

- **Principe** : on donne plusieurs points aux moyens les plus sûrs (ex. seuil 3 ; appareil = 2 points, papier = 2, proche = 1, serveur = 1).
- **Avantage** : des règles comme « deux proches et le serveur, ou un appareil et le serveur ».
- **Inconvénient** : il garde tous les défauts de 3.A. La variante B exprime les mêmes règles plus simplement, en listant les paires et triplets permis.
- **Écartée.**

### 3.D — Le serveur comme gardien conditionnel (complément, pas une alternative)

- **Principe** : le serveur garde un moyen (`s_S`) et ne le délivre qu'**à des conditions qu'il fait respecter**. Modèles : Apple et Google (coffres matériels qui limitent les essais), Signal SVR (enclaves), Bitwarden « accès d'urgence » (délai).
- **Conditions souhaitables** :
  - **nouvelle authentification complète** : mot de passe + second facteur, ou reconnexion OIDC forcée ;
  - **notification** à tous les appareils et par e-mail ;
  - **délai** annulable (24 à 72 h) depuis un autre appareil ;
  - journal visible.
- **Ce que cozy-stack permet aujourd'hui (vérifié)** :
  - `GET/POST /auth/confirm` demande le mot de passe et donne un code. Mais **rien côté serveur ne conditionne la lecture d'une donnée à cette confirmation** ;
  - un document du doctype privé reste lisible par le jeton OAuth de l'appareil.
  - Un doctype à part, non accordé au jeton de l'appareil, n'aide qu'à moitié :
    - il faut un nouveau parcours OAuth pour le lire ;
    - or la page d'autorisation peut s'appuyer sur une session déjà ouverte dans le navigateur (à vérifier).
  - Les espaces OIDC n'ont pas de mot de passe : leur « authentification complète » dépend du fournisseur d'identité de l'organisation.
- **Conséquence en v1** : un voleur qui a l'ordinateur et son jeton lit `s_S` ; avec le moyen de l'appareil, il a 2 moyens.
  - Sans évolution de cozy-stack, **le serveur n'est donc pas un moyen sûr**.
  - Avec une route dédiée (délivrance après nouvelle authentification + notification + délai), il le devient contre le voleur et contre l'administrateur du fournisseur d'identité (grâce au délai et à la notification).
  - Contre l'opérateur, il n'est jamais un moyen : l'opérateur l'a déjà.
- **Variante sans changement serveur** : ranger `s_S` dans **Twake Pass** (un élément chiffré du coffre Pass de l'utilisateur).
  - Il n'est alors délivré qu'à qui connaît le mot de passe maître de Pass.
  - Le voleur ne l'a pas, sauf si Pass est ouvert dans le navigateur volé.
  - L'opérateur peut attaquer ce mot de passe hors ligne (PBKDF2, voir l'étude § 4.1).
  - C'est le moyen « Twake Pass » ci-dessous. Il demande d'écrire un élément Bitwarden depuis notre client (format Bitwarden, faisable, à chiffrer).

### 3.E — Shamir pour 2 fragments : « qui peut le plus peut le moins » ? (question de Ben sur Q18)

- **Sur ce que l'on peut exprimer, oui** : Shamir fait 2 parmi n aussi bien que 3 parmi 100, et les deux approches donnent le même résultat pour « 2 moyens quelconques ».
- **Mais pas sur ce qui se passe autour.** Trois contraintes de Shamir pèsent dans notre cas :
  - **Retirer un moyen oblige à tout redistribuer.** Tous les fragments sont des points du **même** polynôme, qui cache `K_rec`. Pour qu'un fragment retiré (téléphone perdu, ordinateur remplacé, proche fâché) ne serve plus, il faut une nouvelle `K_rec`, donc un nouveau polynôme, donc de **nouveaux fragments pour tout le monde** : réimprimer le kit, redonner une carte à chaque proche, ré-enrôler chaque appareil. Or retirer un moyen arrive souvent (un appareil change tous les 3 ou 4 ans). Avec les moyens à clé publique, on refait seulement les enveloppes, sans rien redistribuer.
  - **Émettre un fragment plus tard oblige à garder le polynôme.** Pour donner un fragment à un nouvel appareil dans un an, il faut le polynôme, c'est-à-dire l'équivalent de `K_rec`, quelque part : dans le trousseau. Alors quiconque a eu une fois `K_racine` (phrase cassée, appareil compromis) peut calculer **tous** les fragments, y compris le kit et les cartes déjà distribués. C'est le constat critique de la relecture ; avec Shamir, la seule parade est de tout redécouper et redistribuer à chaque fois. Avec les moyens à clé publique, le trousseau n'a que des clés publiques.
  - **Pas d'authentification ni de politique** : un fragment faux donne une fausse clé sans dire lequel (il faut ajouter des engagements), et on ne peut pas interdire une combinaison.
- **Le seuil supérieur à 2 n'impose pas Shamir** : les enveloppes par triplet font 3 parmi n (10 moyens → 120 enveloppes, environ 420 Ko : acceptable). Shamir ne devient indispensable que pour **beaucoup** de détenteurs avec un seuil élevé (3 parmi 100 → 161 700 triplets).
- **Les deux se combinent, et c'est là que Shamir sert** : un moyen de type **« cercle de confiance »**. Sa graine est découpée par Shamir entre plusieurs personnes (ex. 3 parmi 7 amis ou membres de la famille, ou 2 parmi 5 administrateurs d'une organisation) ; reconstituée, elle ouvre la paire de clés du cercle, qui compte comme **un** moyen dans la politique du dessus (« cercle + cet ordinateur », « cercle + kit »). Retirer une personne du cercle ne redécoupe que la graine du cercle et ne redistribue qu'aux personnes du cercle ; le reste (appareils, kit) ne bouge pas. On garde les avantages des deux : Shamir pour distribuer à plusieurs tiers, enveloppes à clé publique pour la politique et les retraits fréquents.
- **Recommandation** : enveloppes à clé publique par paire au niveau de la politique (v1) ; moyen « cercle de confiance » à Shamir réservé dans le format, implémenté quand le besoin de distribuer à plusieurs tiers se présente (récupération sociale, organisations) ; crate `vsss-rs` après revue, avec engagements (Q28).

## 4. Moyens proposés et politique par défaut

### 4.1 Les moyens

- **Appareil** :
  - chaque appareil où le trousseau a été déverrouillé une fois reçoit **automatiquement** un moyen ;
  - son `s_i` est gardé dans le coffre du système, **avec authentification de l'utilisateur exigée à la lecture** quand le système le permet :
    - Windows : clé TPM avec Windows Hello ;
    - macOS et iOS : trousseau avec biométrie ;
    - Android : Keystore avec `setUserAuthenticationRequired` ;
    - Linux : Secret Service, ouvert par la session, donc plus faible.
  - Un appareil volé et verrouillé ne livre pas son moyen **si** la lecture est protégée par le matériel et l'authentification du système (TPM + Windows Hello, Secure Enclave, Keystore). Sinon (DPAPI seul, Secret Service, disque non chiffré), le moyen est **faible** : un logiciel malveillant de la session ou un voleur qui ouvre la session le lit. Le niveau de protection compte ces moyens comme faibles (relecture) : ils ne suffisent pas pour atteindre « Bien protégé ».
  - À distinguer de l'enveloppe « garder déverrouillé » : l'appareil garde son moyen même s'il ne reste pas déverrouillé.
- **Kit de secours imprimé** :
  - une page générée **localement** (PDF ou impression, jamais par le serveur) avec :
    - un QR code ;
    - 24 mots (256 bits + somme de contrôle, liste de mots française et anglaise) ;
    - le nom de l'espace ;
    - l'identifiant du trousseau ;
    - des instructions ;
  - format carte pour le portefeuille.
  - Plusieurs exemplaires d'un même kit = **un seul** moyen, ce qu'il faut dire.
- **Carte confiée à une personne de confiance** :
  - même format, au nom du détenteur (« Carte de récupération confiée à Marie ») ;
  - instructions pour lui : ne la remettre qu'à vous, en personne ou après vous avoir appelé ;
  - v1 : **papier seulement**, aucune infrastructure.
  - Plus tard : remise dans Twake, chiffrée pour l'identité du proche (mêmes identités que le partage), avec approbation dans son application.
- **Twake Pass** (facultatif) : `s_i` rangé dans le coffre Pass (§ 3.D). Pratique, mais lié au mot de passe de Pass.
- **Votre compte Twake** (plus tard, Q19) : délivré par cozy-stack sous conditions (§ 3.D).

### 4.2 Seuil et paires

- **Seuil 2, toutes les paires autorisées** par défaut. Avec les conditions ci-dessus, l'analyse des coalitions (§ 5) ne fait pas apparaître de paire dangereuse qui justifie une interdiction par défaut.
- **Pourquoi pas 3** : l'immense majorité des utilisateurs a un ou deux appareils et n'imprimera qu'un kit ; un seuil de 3 rendrait la récupération impossible pour eux, et ils perdraient leurs données. Le seuil de 3 reste une option avancée (« récupération renforcée »).
- **Nombre de moyens** : pas de nombre fixe. Le niveau de protection (§ 6.2) pousse vers **3 moyens, dont au moins 2 hors des appareils**, pour survivre à la perte de tous les appareils.
- **La politique** (liste des moyens avec leurs clés publiques, paires, seuil, version) est dans le **registre du trousseau**, authentifié sous `K_racine`.
- **Pendant une récupération, le serveur ne peut pas forger** d'enveloppe (il ne connaît pas les `sk_i`), **mais il peut resservir un état ancien et authentique** (relecture) : une ancienne enveloppe de `K_racine` sous `K_rec` et l'ancien registre, d'avant une rotation faite après un vol, avec d'anciens appareils, membres et identités. Le client neuf n'a pas de plancher pour s'en apercevoir, et les numéros de version en données associées ne sont pas vérifiables à ce stade. Règles :
  - **toute récupération impose une rotation complète** : nouvelle `K_racine`, nouvelle `K_rec`, nouvelles époques des dossiers, enveloppes refaites ;
  - l'écran final dit « l'état retrouvé peut être ancien » et liste appareils, moyens et membres de partage pour que l'utilisateur retire ce qui ne doit plus y être ;
  - tout autre appareil de l'utilisateur qui voit ensuite le trousseau compare avec son plancher local et alerte en cas de recul.

## 5. Scénarios

- **Phrase oubliée, un appareil, rien d'autre** : un seul moyen, donc **irrécupérable**. Le niveau de protection l'annonce dès le premier jour (« 1 seul moyen — risque de perte »), conformément à la décision de Ben (spec § 11).
- **Phrase oubliée, ordinateur + téléphone** : on confirme sur le téléphone, qui envoie son moyen à l'ordinateur par un canal chiffré ouvert par QR. Récupéré.
- **Phrase oubliée, un appareil + kit** : on scanne le kit ou on tape les 24 mots. Récupéré.
- **Tous les appareils perdus + phrase oubliée** : il faut 2 moyens hors des appareils (kit + carte d'un proche, deux proches, kit + Pass). D'où la recommandation de 3 moyens dont 2 hors des appareils.
- **Tous les appareils perdus, phrase connue** : pas de récupération. On déverrouille par la phrase sur le nouvel appareil, qui reçoit un nouveau moyen ; on retire les anciens (§ 6.3).
- **Ordinateur volé, verrouillé** : son moyen est protégé par l'authentification du système. Le voleur n'a rien.
  - Sous Linux, s'il ouvre la session (mot de passe faible, pas de chiffrement du disque), il a **un** moyen, insuffisant seul.
  - Action : « Retirer cet appareil » (ses enveloppes de paire sont supprimées, rotation de `K_racine`).
- **Ordinateur et téléphone volés ensemble** : deux moyens, chacun protégé par l'authentification de son système. Il faut casser les deux. Risque accepté ; paire interdisable en option.
- **Cambriolage : kit à la maison + ordinateur** : kit (1) + ordinateur verrouillé (0 tant que la session n'est pas ouverte). Conseil sur le kit : « rangez-le hors de chez vous » ou au moins séparé.
- **Un proche manipulé** : un seul moyen, insuffisant seul. Il en faut deux, ou un proche + un autre moyen que l'attaquant n'a pas.
- **Deux proches qui s'entendent** : récupèrent. C'est le prix de la récupération sociale ; dit à l'utilisateur au choix des proches (« deux de vos proches ensemble peuvent ouvrir vos dossiers »). Paire interdisable.
- **Opérateur malveillant** :
  - en v1 (pas de moyen serveur), il lui faut **deux** moyens de l'utilisateur, autant qu'un voleur ;
  - avec le moyen « compte Twake », il lui en faut **un** ;
  - avec Twake Pass, il peut attaquer le mot de passe de Pass hors ligne, puis il lui en faut un autre.
  - D'où « compte Twake » et « Twake Pass » **facultatifs**, avec une phrase claire : « votre hébergeur plus un de vos moyens suffisent ».
- **Administrateur du fournisseur d'identité (OIDC)** : il ne compte que si « compte Twake » est actif ; le délai et la notification le rendent visible.
- **Décès, incapacité** : deux proches (ou un proche + le kit rangé avec les papiers) rendent l'accès aux héritiers. C'est un vrai besoin ; à mentionner dans le choix des proches.

## 6. Expérience utilisateur

### 6.1 Principes

- **Ne jamais expliquer le mécanisme.** On parle de « moyens de récupération » et de la règle « il en faut 2 ».
- **Faire automatiquement ce qui peut l'être** : chaque appareil déverrouillé devient un moyen sans rien demander, et installer l'application mobile en ajoute un.
- **Mesurer et montrer** la situation (niveau de protection), et proposer **la** prochaine action utile, une seule à la fois.
- **Proposer au bon moment**, pas tout à la création :
  - à la création : la phrase, puis le kit (avec insistance, refusable) ;
  - 7 jours après, ou au 2e dossier chiffré : un deuxième moyen ;
  - à l'installation d'un 2e appareil : l'ajout automatique, avec une confirmation.
- **Vérifier sans récupérer** : « tester mon kit » scanne le kit et confirme qu'il fonctionne, en ouvrant l'enveloppe de la paire kit + cet appareil. Aucun changement, mais l'utilisateur sait que son kit est bon.

### 6.2 Niveau de protection (Préférences, menu Twake)

- **« Non récupérable »** (rouge) : moins de 2 moyens. « Si vous oubliez votre phrase secrète, vos dossiers chiffrés seront perdus. » Action : « Imprimer un kit de secours » ou « Ajouter un appareil ».
- **« Récupérable »** (orange) : 2 moyens ou plus, mais pas 2 hors des appareils. « Si vous perdez cet ordinateur et oubliez votre phrase, … » Action : « Confier une carte à un proche » ou « Imprimer un kit ».
- **« Bien protégé »** (vert) : 3 moyens ou plus, dont 2 hors des appareils.
- **Le niveau baisse** quand un moyen disparaît (appareil retiré) : une notification le dit.

### 6.3 Écrans

- **Moyens de récupération** (Préférences › Dossiers chiffrés) :
  - une liste avec icône, nom et date (« Cet ordinateur », « Téléphone de Ben », « Kit de secours imprimé le 23/12/2026 », « Carte confiée à Marie ») ;
  - la règle en une ligne : « Pour récupérer vos dossiers si vous oubliez votre phrase secrète, il faut 2 de ces moyens » ;
  - actions : « Ajouter… », « Retirer », « Tester ».
- **J'ai oublié ma phrase secrète** :
  - « Choisissez 2 moyens » ;
  - selon le moyen choisi :
    - cet appareil : authentification du système ;
    - autre appareil : QR à scanner depuis l'autre appareil, puis confirmation dessus ;
    - kit ou carte : caméra ou 24 mots ;
    - Pass : mot de passe de Pass ;
  - puis le choix d'une nouvelle phrase secrète ;
  - une notification part à tous les appareils (elle passe par le serveur, qui peut la supprimer : elle protège contre un voleur, pas contre l'opérateur) ;
  - rotation complète et écran « l'état retrouvé peut être ancien » (§ 4.2).
- **Retirer un moyen** :
  - avertissement si le niveau baisse ;
  - nouvelle `K_rec`, enveloppes des paires restantes refaites, rotation de `K_racine` (ADR 030) ;
  - texte honnête : « une carte déjà remise reste utilisable contre une copie ancienne que l'hébergeur aurait gardée, donc pour vos fichiers existants ; pour vos nouveaux fichiers, elle ne sert plus ».

## 7. Organisations (lien avec Q13 et Q24)

- La récupération par l'organisation n'est pas un moyen de cette politique. L'organisation doit pouvoir ouvrir **sans** l'utilisateur : c'est une **enveloppe d'organisation** séparée (ADR 030, type réservé), visible par l'utilisateur.
- **Côté organisation**, la clé de récupération de l'organisation devrait elle-même être **partagée entre administrateurs** (ex. 2 parmi 5), avec un vrai Shamir (3.A) ou des enveloppes par paire, et **jamais détenue par Linagora**. C'est là que le secret partagé de Shamir est le plus utile.

## 8. Mise en œuvre (pour mémoire, après validation)

- **Crate `twake-e2e`, module `recovery`** :
  - émission d'un moyen (génération de `s_i`, enveloppes avec les autres moyens) ;
  - retrait ;
  - ouverture par paire ;
  - encodage en 24 mots et en QR ;
  - vecteurs de test publiés.
- **Pas de Shamir en v1** (variante B) ; si Shamir est choisi, `vsss-rs` après revue.
- **Kit** : PDF généré dans le processus principal (jamais une page du serveur), impression locale ; aucun fichier temporaire en clair laissé sur le disque.
- **Canal appareil à appareil** : QR contenant une clé éphémère (ML-KEM + X25519, ADR 031) ; transport par un document temporaire du doctype privé, chiffré de bout en bout. Le QR authentifie la clé, pas l'intention : un hameçonnage (« scannez ce QR ») ferait envoyer le moyen du téléphone à un attaquant (relecture). Donc : le téléphone affiche **quel appareil demande, depuis quand, et pourquoi** (« Récupération demandée par “PC de bureau”, ajouté le … ») et exige une confirmation explicite ; une notification part ; après usage, le **moyen du téléphone est renouvelé** (nouvelle graine, nouvelles enveloppes), puisque l'appareil récupérant l'a vu.
- **Tests** : toutes les paires ; paire interdite ; moyen retiré (ancienne enveloppe resservie qui ne doit plus ouvrir la `K_rec` courante) ; ancien état servi pendant une récupération (rotation forcée) ; enveloppe resservie après retrait (doit échouer si le registre local est plus récent) ; fausses enveloppes injectées par le serveur (pas de faux succès) ; mots mal saisis (somme de contrôle) ; récupération concurrente sur deux appareils.

## 9. Questions ouvertes (dans le fichier de points)

- Q18 : variante B, seuil 2, liste des moyens v1, remplacement de la « clé de secours » seule (abandon de la clé seule décidé ; Shamir ou paires : Q28).
- Q19 (décidé, ok) : pas de moyen serveur en v1 ; demande à l'équipe cozy-stack rédigée : `specs/demande-cozy-stack-delivrance-conditionnelle.md`.
- Q20 (décidé, ok) : Twake Pass comme moyen facultatif, après le prototype.
- Q21 (décidé, ok) : rotation de `K_racine` en v1, rappels d'entraînement de la phrase.
- Q22 (décidé, oui) : niveau de protection « Bien protégé » = 3 moyens dont 2 hors des appareils.
- Q28 : paires à clé publique au niveau de la politique, Shamir pour un moyen « cercle de confiance » (§ 3.E).

## 10. Constats de la relecture de la v0.1 (intégrés en v0.2)

- **Critique** : `K_rec` inchangée au retrait d'un moyen, donc un moyen retiré plus un autre rouvraient la racine courante → nouvelle `K_rec` à chaque retrait (§ 2).
- **Critique** : graines des moyens gardées dans le trousseau, donc quiconque avait une fois `K_racine` détenait tous les moyens → moyens à clé publique, trousseau sans les graines (§ 3.B).
- **Élevé** : état ancien resservi pendant une récupération → rotation complète forcée, avertissement, plancher des autres appareils (§ 4.2).
- **Moyen** : canal QR hameçonnable → confirmation détaillée, renouvellement du moyen après usage (§ 8).
- **Moyen** : moyens d'appareil sans protection matérielle comptés comme forts → classés faibles (§ 4.1).
- **Faible** : « le jeton lit tout document » → limité à ses portées, dont le doctype du trousseau ; notifications passant par le serveur, sans valeur contre l'opérateur (§ 0, § 6.3).
- **Rien de sérieux** sur la dérivation par paire (ordre canonique, séparation des usages) ni sur l'engagement de clé.

