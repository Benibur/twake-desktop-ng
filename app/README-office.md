# Éditeur Office intégré de Twake Desktop NG (lot 7)

_2026-12-15, agent Claude Code, branche dédiée. Non relu par Ben. Code et commentaires en anglais, textes de
l'interface en français (maquette `maquette/onlyoffice.html`)._

Le prototype du lot 3 (`prototypes/onlyoffice-local/`) est passé dans l'application (`app/src/office/`), en
forme de produit : un docx, un xlsx ou un pptx s'ouvre dans une fenêtre de Twake Desktop NG, en **collaboratif**
(serveur OnlyOffice de la plateforme) ou en **local** (éditeur embarqué, sans réseau), avec la bascule de l'un à
l'autre sans perte. Architecture : `docs/architecture/onlyoffice.md` ; décisions : ADR 007 et **ADR 016**
(un seul envoyeur par document).

## 1. Ce qui marche (vérifié par `bin/e2e office`)

| Parcours | Vérifié |
|---|---|
| Éditeurs **téléchargés depuis le serveur OnlyOffice de la plateforme**, mis en cache par version | build `10.0.0-169-89fc3643` lu dans `api.js` ; 2 123 fichiers, 307 Mo dont 243 polices, en 3 s (réseau local) ; rien à retélécharger au 2e passage |
| Aucune police ni éditeur livré avec l'application | seul x2t-wasm (38 Mo) est une ressource de l'application |
| Ouverture depuis le **montage FUSE** (vrai `twake-sync`) : chemin → identifiant par l'attribut `user.twake.id` | oui |
| **En ligne** : `GET /office/:id/open` avec le jeton OAuth de l'application, pastille « Collaboratif », avatars | ouverture 1,8 s |
| **Coédition** : 2e fenêtre, même clé de session, texte visible dans l'autre fenêtre | 270 ms |
| Ctrl+S en ligne → version écrite par OnlyOffice → **rapatriée dans le montage par le service** ; l'éditeur n'écrit rien | oui |
| **Hors ligne** (vraie coupure réseau) : docx, xlsx, pptx ouverts depuis le montage, édités, Ctrl+S → **écrits dans le montage** (état `pending`) ; aucune requête réseau, aucun fichier d'éditeur manquant | ouverture 1,5 s |
| Retour du réseau → **le service envoie** (une seule version), **retour automatique en collaboratif** | 2 à 2,8 s |
| **Bascule** en ligne → local : détection (`onInfo`), **délai de grâce 3 s**, extraction de la mémoire de l'éditeur en ligne (cross-origin, texte non acquitté compris), réouverture locale | coupure → local en 4,5 s |
| Retour **sans divergence** : attente de la sauvegarde finale de notre session (heuristique D2 bis), écriture dans le montage, envoi par le service, nouvelle session collaborative | 8 à 15 s après le rétablissement |
| Retour **avec divergence** (un autre client a modifié pendant la coupure) : copie « Nom (conflit Claire 2026-12-15).docx » écrite dans le montage et envoyée par le service, original intact, bouton « Ouvrir la version collaborative » | oui |
| **Journal anti-plantage** : instantané après chaque rafale de modifications, plantage simulé, récupération au redémarrage, envoi au retour du réseau | oui |

Captures : `app/screenshots/08-*.png` (collaboratif, hors ligne docx/xlsx/pptx, retour, reconnexion, bascule,
retour sans divergence, divergence, récupération). Rapport : `$OUT/report-office.md`. Dernier passage complet :
**45/45** (2026-12-15) ; `bin/e2e app` toujours vert (54/54), 37 tests unitaires.

## 2. Organisation (`app/src/office/`)

| Fichier | Rôle |
|---|---|
| `engine.ts` | **interface « moteur Office »** (`OfficeEngine`, `Converter`, `EditorBuild`) : rien d'OnlyOffice en dehors de l'adaptateur |
| `onlyoffice/engine.ts` | adaptateur OnlyOffice : schéma privilégié `oo://`, documents locaux, configuration en ligne, expression d'extraction (`asc_nativeGetFile`), injection du faux serveur |
| `onlyoffice/assets.ts`, `manifest.json` | éditeurs pris chez la plateforme (§ 9 ter) : détection du build, préchargement, cache par version, « fetch-through » |
| `web/` | page hôte (`editor.html/js/css` : barre de titre de la maquette, bandeaux) et faux socket.io (`fake-io.js`) |
| `x2t.ts`, `x2t-worker.ts` | x2t-wasm dans un **`utilityProcess`** (redémarré s'il plante) ; règle d'assortiment des versions |
| `session.ts` | une fenêtre = un document : automate en ligne / reconnexion / bascule / local / envoi / divergence |
| `stores.ts` | d'où vient le document et où il repart : `MountStore` (service de synchro) ou `ApiStore` (API directe) |
| `heuristic.ts` | **l'heuristique D2 bis, isolée dans une seule fonction**, en attendant l'API des sessions |
| `journal.ts` | journal anti-plantage (`<userData>/office/journal/<id>/`, mode 700) |
| `mount.ts` | attributs étendus du montage (`getfattr`, repli python3), écriture dans le montage |
| `platform.ts` | API de la plateforme (`/files`, `/office/:id/open`, `PUT If-Match`, copies de conflit) |
| `index.ts` | `OfficeManager` : protocole, IPC, sonde réseau, ouverture, récupération, envois en attente, crochets de test |

Modifications des fichiers partagés, volontairement minimes : `src/main/main.ts` (création du gestionnaire,
`--open-file=` / fichiers en argument / seconde instance, `open-path` d'un fichier Office, crochets de test),
`scripts/build-main.mjs` (deux bundles et copie de `web/`), `package.json` (scripts `fetch-x2t`,
`office-manifest`), `bin/e2e` (sous-commande `office`). Rien dans `core/`.

## 3. Éditeurs venus de la plateforme (§ 9 ter)

- **Build** = version de `api.js` (`?_dc=10.0.0-169`) + empreinte de ses adresses (`/10.0.0-89fc…/`). Cache :
  `<userData>/office/editors/onlyoffice/<build>/` ; les deux builds les plus récents sont gardés.
- **Quand** : dès qu'une ouverture en ligne révèle le serveur OnlyOffice (adresse retenue dans `office.json`), et
  au démarrage si l'adresse est connue et le réseau présent. En tâche de fond, 8 téléchargements en parallèle,
  écritures atomiques ; un build n'est utilisable hors ligne qu'une fois **complet**.
- **Jeu élagué** (`manifest.json`, généré par `pnpm office-manifest` depuis le conteneur du Document Server) :
  éditeurs de bureau word/cell/slide, sans aide, mobile, embed, pdf/visio, monaco, replis IE, sources des thèmes,
  traductions autres que fr/en : 1 893 fichiers, 135 Mo. Plus les **polices** listées par `AllFonts.js` du serveur
  (243, 165 Mo) : les polices de l'utilisateur, aucune livrée par nous (le problème des polices Microsoft non
  redistribuables disparaît). 13 fichiers du jeu sont refusés (403) ou absents sur le serveur : ignorés.
- **Fetch-through** : un fichier demandé par l'éditeur local et absent du cache est pris sur le serveur si l'on est
  en ligne, et gardé. La liste n'a donc pas besoin d'être exacte pour chaque version : elle décide seulement de ce
  qui est disponible à la **première** utilisation hors ligne.
- **Autres moteurs** (Euro-Office, ElixirOffice) : même organisation `web-apps`/`sdkjs` annoncée, non vérifié ;
  un autre adaptateur d'`OfficeEngine` si besoin.

## 4. x2t : ressource versionnée de l'application

- **x2t-wasm 9.3.2+4** (compilation CryptPad, AGPL), épinglé par sha512 dans `src/office/x2t.ts`, téléchargé par
  `pnpm --filter twake-desktop-ng-app fetch-x2t` dans `app/vendor/x2t/<version>/` (ignoré par git ; à mettre dans
  les ressources du paquet au lot 9 : `process.resourcesPath/x2t`).
- **Règle d'assortiment des versions** : les éditeurs n'échangent avec x2t que leur **format interne**
  (`DOCY`, `XLSY`, `PPTY`, chacun avec sa version). Un x2t convient à un build d'éditeurs **si et seulement s'il
  lit et écrit les versions de format que ces éditeurs produisent** ; c'est vérifié à **chaque extraction**
  (`x2tCompat`, formats connus : `DOCY;v5`, `XLSY;v2`, `PPTY;v1`). Préféré : x2t compilé depuis ONLYOFFICE/core à la
  **même version majeure.mineure** que les éditeurs de la plateforme (« exact ») ; accepté : une autre version aux
  formats identiques (« format », c'est le cas aujourd'hui : x2t 9.3.2 avec les éditeurs 10.0.0, vérifié sur les
  trois types). Sinon l'éditeur local est refusé pour ce build et la bascule se replie sur la dernière version
  enregistrée. À chaque montée de version du serveur de production : `bin/e2e office`.
- Pour la production : compiler notre propre x2t-wasm depuis ONLYOFFICE/core (le build CryptPad ≥ 9 dérive
  d'Euro-Office, voir les notes du prototype § 5).

## 5. Les modes et la bascule

```
ouverture ─┬─> Collaboratif ──(onInfo « disconnected » ou sonde KO)──> Reconnexion… ──(3 s, toujours coupé)──> bascule ──> Local · hors ligne
           │        ^                                                     └──(reconnecté)──> Collaboratif
           │        └────────────(envoyé : retour automatique)──── Envoi… <──(réseau revenu : 2 sondes OK)── Local
           └─> Local · hors ligne (ouvert sans réseau)                                └──(modifié par d'autres)──> Local · version divergente
```

- Sonde : `GET /version` de l'instance toutes les secondes (chute au premier échec, retour après deux succès).
- Extraction : `asc_nativeGetFile()` dans le cadre de l'éditeur, depuis le processus principal
  (`webFrameMain.executeJavaScript`, marche quelle que soit l'origine), conversion par x2t, réouverture locale
  dans la **même fenêtre**. Repli si elle échoue : dernière version enregistrée (téléchargée à l'ouverture en
  ligne), avec un bandeau qui le dit.
- En local, la fenêtre bloque et journalise toute requête qui n'est pas `oo:`, `blob:` ou `data:`.
- « On peut continuer à écrire » pendant l'envoi : le compteur de modifications du faux serveur dit si
  l'utilisateur a tapé pendant l'envoi ; si oui, un nouvel envoi part, fondé sur la révision qu'on vient d'écrire.

## 6. Éditeur et service de synchronisation : un seul envoyeur (ADR 016)

Un document n'est jamais envoyé deux fois ni écrasé, parce qu'**il n'a qu'un envoyeur** :

| Situation | Qui écrit sur la plateforme | Ce que fait l'éditeur |
|---|---|---|
| Fichier du montage, **en ligne** | le Document Server (rappel `/office/callback`) | n'écrit **rien** dans le montage ; le service rapatrie les versions (md5 : rien ne repart) |
| Fichier du montage, **ouvert hors ligne** | le **service** (`If-Match` sur la révision de départ ; copie de conflit à lui si le serveur a changé) | chaque Ctrl+S écrit le fichier dans le montage ; avant d'écrire, vérifie que le montage a toujours la révision ouverte (ou celle de son propre envoi) : sinon écrit une **copie de conflit** au lieu d'écraser la version rapatriée |
| Fichier du montage, **après une bascule** | le **service**, au retour seulement | Ctrl+S → journal privé, **pas** le montage (écrire tôt ferait la course avec la sauvegarde finale de notre session OnlyOffice → fausse divergence, D2 bis). Au retour : heuristique ; pas de divergence → attend que le montage ait la révision courante (rapatriée), puis écrit le fichier ; divergence → crée la copie de conflit comme **nouveau fichier** du montage, l'original n'est pas touché |
| Sans montage (arbre du Drive sans service, autres OS avant leur VFS) | l'**éditeur** (`PUT If-Match`, `POST` de la copie) | comme le prototype (`ApiStore`) |

Avant d'ouvrir en ligne un fichier du montage qui a des modifications locales pas encore envoyées (`pending`),
l'éditeur attend 15 s leur envoi ; sinon il l'ouvre en local (sinon l'édition en ligne partirait d'une version
que le service va remplacer).

## 7. Journal anti-plantage

`<userData>/office/journal/<id>/` (700) : `entry.json` (fichier, magasin, origine, révision de départ, coupure),
`snapshot.bin` (document lu dans la mémoire de l'éditeur, écrit de façon atomique 1,5 s après chaque rafale de
modifications, à chaque Ctrl+S, à la bascule et à la fermeture), `media/`. État `editing` trouvé au démarrage =
plantage → « Récupérer » (rouvre en local, puis envoi au retour du réseau) ; état `pending` (fermé avant d'avoir pu
envoyer) → envoyé en tâche de fond dès que la plateforme répond. Effacé une fois le document sur la plateforme
(ou confié au service dans le montage).

## 8. Ouvrir un document

- Ligne de commande : `twake-desktop-ng --open-file=<chemin>` ou le chemin seul (et par la seconde instance) ;
  association de fichiers du paquet au lot 9 (`.desktop` avec `%f`, `MimeType=` docx/xlsx/pptx).
- Depuis l'interface : l'action `open-path` (chemin du Drive, ex. activité récente) ouvre l'éditeur pour un fichier
  Office.
- Chemin → identifiant : `user.twake.id` / `user.twake.rev` / `user.twake.state` par `getfattr` (paquet `attr`,
  repli `python3`). **Windows** (pas d'attributs étendus) : le service répond à `item.info {local_path}` →
  `{id, rev, state}` sur son tube nommé (`setItemResolver` dans `mount.ts`, branché par `main.ts` sous Windows ;
  `TDESK_ITEM_INFO_RPC=1` le force ailleurs). Encore **proposé à `twake-sync`** : `item.info` (plus de dépendance externe) et
  `edit.begin/edit.end {id}` (verrou d'édition : ne pas rapatrier de version distante sur un fichier en cours
  d'édition locale, `onlyoffice.md` § 6).
- Préférence « Édition collaborative » (`officeCollaborative`) à faux : toujours en local.

## 9. Tests

- Unitaires (`pnpm test`, 12 nouveaux, 37 au total) : build d'`api.js`, polices, adresses, préchargement et cache
  hors ligne, heuristique D2 bis (avec horloge simulée), journal (700, atomique), noms de copie de conflit, règle x2t,
  attributs étendus, format interne.
- Bout en bout : `bin/e2e office` (≈ 12 min), conteneur `tdesk-e2e` avec `/dev/fuse` et `NET_ADMIN`, vrai
  `twake-sync` compilé depuis `core/` qui monte le Drive de **claire** (dossier `/OTL-app-<horodatage>`, rien d'autre
  n'est touché), OnlyOffice 10.0.0 de la stack, coupure réelle (`ip link set eth0 down`). Côté hôte, `helper.mjs`
  garde le réseau (copies de test, vérifications, « autre client »). Jeton de claire dans
  `~/.config/tdesk/office-e2e/` (700), monté en lecture seule. `ONLY=assets,online,offline,switch,div,crash`.

## 10. Limites, pas fait

- **Heuristique D2 bis** toujours là (isolée dans `heuristic.ts`) : retour 8 à 55 s après une coupure brève, et
  une édition faite par quelqu'un d'autre dans OnlyOffice pendant notre absence serait remplacée (gardée dans
  l'historique). À remplacer par l'API `docs/specs/api-sessions-onlyoffice.md`.
- **Curseur et historique d'annulation** perdus à chaque bascule. Commentaires, suivi des modifications, impression
  et export PDF en local : non testés (x2t n'a pas encore les polices). Images insérées en ligne pendant la session :
  pas dans le cache local (perdues à la bascule, à prévoir : récupérer les `media/*` du DS).
- Fichier du montage dont la dernière version n'est **pas en cache** (ex. sauvegarde finale du DS arrivée après la
  fermeture) : pas d'ouverture hors ligne (message clair). À voir avec le service : garder en cache les fichiers
  ouverts récemment (préférence `keepOpenedFiles` existante).
- « Comparer » (maquette, divergence) : pas fait. « Forcer le mode local pour ce document » : pas fait (seulement la
  préférence globale).
- Windows : ouverture d'un docx du Twake Drive vérifiée dans la VM (`bin/deploy-windows`, identifiant par
  `item.info`) ; mode local hors ligne non essayé sous Windows (x2t n'est pas livré dans l'installateur). macOS : rien.
- Jetons : l'éditeur lit le jeton d'accès de l'application (`SecretStore`) ; pas de rafraîchissement sur 401 (lot
  « jetons » en cours sur une autre branche).

## 11. Commandes

```
pnpm install && pnpm --filter twake-desktop-ng-app setup      # Electron + x2t-wasm (vendor/x2t, sha512 vérifié)
cd app && pnpm typecheck && pnpm test && pnpm build
bin/e2e office                                                # tout ; rapport /tmp/tdesk-e2e-office/report-office.md
ONLY=assets,switch bin/e2e office                             # un sous-ensemble (assets d'abord : cache des éditeurs)
pnpm --filter twake-desktop-ng-app office-manifest            # régénérer le jeu élagué depuis le conteneur du DS
pnpm start -- --open-file="$HOME/Twake Drive/Projets/Plan.docx"   # sur un poste avec écran et le service lancé
```
