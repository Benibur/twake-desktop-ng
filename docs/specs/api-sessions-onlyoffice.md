# Spécification : API des sessions OnlyOffice dans cozy-stack

_Version 0.1, 2026-12-14. Attentes de Twake Desktop NG envers la plateforme. Projet d'implémentation
indépendant, décidé par Ben le 2026-12-14 ; à discuter avec l'équipe cozy-stack._

## 1. Le problème

Twake Desktop NG bascule un document de l'éditeur OnlyOffice **en ligne** vers son éditeur **local**
quand le réseau tombe, puis renvoie la version locale au retour du réseau
(`docs/architecture/onlyoffice.md` § 5, prototype `prototypes/onlyoffice-local/`).

Au retour, le client doit savoir si la version du serveur a changé **à cause de quelqu'un d'autre**
(vraie divergence : copie de conflit) ou **seulement à cause de sa propre session** (pas de
divergence : sa version locale, qui contient déjà ces changements, devient la nouvelle version).

Aujourd'hui, il ne peut pas le savoir de façon fiable :
- le Document Server (DS) ne remarque le départ du client qu'au délai de ping de socket.io (16 à 41 s
  mesurés), puis enregistre la session 5 s plus tard (`savetimeoutdelay`) ; cette sauvegarde finale
  arrive donc 20 à 45 s **après** la coupure, souvent après le retour du réseau ;
- toutes les versions écrites par le DS ont le même auteur (`cozyMetadata.uploadedBy.slug =
  onlyoffice-server`) : on ne sait pas quels utilisateurs ont contribué à une version ;
- lire le fichier pendant la fermeture de la session renvoie « document is not live » ou une version
  intermédiaire (la lecture qui force l'enregistrement, `model/office/force_save.go`, enregistre sans
  fermer la session).

Le prototype contourne le problème par une **heuristique** (attendre jusqu'à 55 s la sauvegarde
finale, et considérer qu'une version écrite par OnlyOffice pendant qu'on était seul n'est pas une
divergence). Elle ralentit le retour en ligne et **écraserait** (sans perte, la version reste dans
l'historique) une édition faite dans OnlyOffice par quelqu'un d'autre pendant la coupure.

## 2. Ce dont le client a besoin

| Besoin | Pour quoi faire |
|---|---|
| B1. Connaître l'**état de la session** OnlyOffice d'un fichier : aucune, ouverte (avec les participants), en cours de fermeture | Savoir s'il faut attendre, et si quelqu'un d'autre édite encore |
| B2. **Clore une session** et obtenir **de façon synchrone** la révision qui en résulte | Ne plus attendre 20 à 45 s ; repartir d'une révision connue |
| B3. Savoir **qui a contribué** à chaque version écrite par le DS | Distinguer « ma session seule » de « d'autres ont modifié » |
| B4. Faire un `PUT` qui **reprend** une session close dont on est le seul contributeur | Envoyer la version locale sans fausse divergence ni copie « (2) » |

## 3. Proposition d'API

Toutes les routes exigent les mêmes droits que l'écriture du fichier (`PUT` sur `io.cozy.files`,
comme `GET /office/:id/open`). Elles s'appuient sur le service de commandes du DS (déjà utilisé
pour `forcesave` dans `model/office/force_save.go`), qui propose aussi `info` et `drop`.

### 3.1 `GET /office/:id/session` (B1)
Réponse :
```json
{
  "data": {
    "type": "io.cozy.office.sessions",
    "id": "<file-id>",
    "attributes": {
      "state": "none | open | closing",
      "key": "<clé de document OnlyOffice de la session en cours, si state != none>",
      "participants": [
        { "user": "<id utilisateur ou instance>", "oauth_client": "<client_id ou null>", "since": "<date>" }
      ],
      "base_rev": "<révision du fichier à l'ouverture de la session>",
      "pending_save": true
    }
  }
}
```
- `open` : au moins un participant connecté (commande `info` du DS) ;
- `closing` : plus de participant, sauvegarde finale attendue (callback statut 2 pas encore reçu).

### 3.2 `POST /office/:id/session/close` (B2)
- Déconnecte les participants restants d'une session **dont l'appelant est le seul participant**
  (sinon 409 avec la liste des participants), demande l'enregistrement au DS (`forcesave` + `drop`) et
  **attend le callback** (délai borné, par exemple 15 s, comme `ForceSaveTimeout`).
- Réponse 200 : `{ "rev": "<révision résultante>", "contributors": [...], "changed": true|false }`
  (`changed: false` si la session n'avait aucune modification non enregistrée).
- 202 si le délai est dépassé (le client réessaie) ; 404 si aucune session.

### 3.3 Métadonnées de provenance des versions (B3)
Sur chaque version écrite par le DS (document courant et `old_versions`), ajouter :
```json
"cozyMetadata": {
  "uploadedBy": {
    "slug": "onlyoffice-server",
    "onlyoffice": {
      "key": "<clé de session>",
      "contributors": [ { "user": "...", "oauth_client": "..." } ]
    }
  }
}
```
Source : les champs `users` et `actions` du callback OnlyOffice (`model/office/callback.go`).

### 3.4 `PUT /files/:id?OfficeSession=<key>` (B4)
- Comme un `PUT` normal avec `If-Match`, mais si la révision courante a été écrite par la session
  `<key>` **et** que ses seuls contributeurs sont l'appelant, alors l'`If-Match` est évalué par rapport
  à la révision **précédant** cette session (`base_rev`) : la version envoyée devient la nouvelle
  version, la version de la session reste dans l'historique.
- Si d'autres ont contribué : 412, comme aujourd'hui (le client crée une copie de conflit).

## 4. Déroulé attendu côté client (avec cette API)

1. Coupure : bascule vers l'éditeur local (inchangé).
2. Retour du réseau : `GET /office/:id/session`.
   - `open` avec d'autres participants → copie de conflit tout de suite (on ne touche pas à leur session).
   - `open` ou `closing` avec seulement nous → `POST …/session/close`, puis `PUT …?OfficeSession=<key>`.
   - `none` → `PUT` avec `If-Match` ; 412 → lire la provenance (§ 3.3) : seulement nous → `PUT`
     avec `OfficeSession` ; sinon copie de conflit.
3. Réouverture en collaboratif (inchangé).

Gain attendu : retour en ligne en quelques secondes au lieu de 20 à 55 s, et aucune édition d'un
tiers écrasée.

## 5. Critères d'acceptation (testables avec la stack de test et le prototype)
- Coupure de 15 s, retour du réseau : version locale envoyée en moins de 5 s, sans copie « (2) » ni
  fausse divergence.
- Un autre utilisateur ouvre et édite le document pendant la coupure : copie de conflit, version de
  l'autre intacte et toujours courante.
- Session sans modification non enregistrée : `close` renvoie `changed: false` en moins de 2 s.
- Droits : un client sans droit d'écriture sur le fichier reçoit 403 sur les trois routes.

## 6. Questions pour l'équipe cozy-stack
- Le service de commandes du DS (`info`, `drop`) est-il activé et utilisable en production ?
- Faut-il exposer l'identité des participants (vie privée) ou seulement « vous seul / d'autres » ?
- Une session partagée entre plusieurs instances (partages, drives partagés) : quelle instance répond ?
