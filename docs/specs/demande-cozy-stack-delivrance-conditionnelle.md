# Demande à l'équipe cozy-stack — délivrance conditionnelle d'un secret de récupération

_Version 0.1 — 2026-12-23 — Chantier « coffre-chiffre » (Twake Desktop NG) — Statut : **brouillon validé dans son principe par Ben (Q19)**, à relire avant envoi. Contexte : `coffre-chiffre-recuperation.md` § 3.D. Rédigée pour être transmise telle quelle (traduction anglaise à faire à l'envoi)._

## Besoin

- Twake Desktop NG chiffre de bout en bout des dossiers choisis par l'utilisateur. Leur clé est récupérable avec **2 moyens de récupération** parmi plusieurs (appareils, kit imprimé, proches…).
- Nous voudrions que **« votre compte Twake »** soit l'un de ces moyens : un petit secret (32 octets) gardé par la stack. La stack ne le délivre qu'à quelqu'un qui **prouve à nouveau** qu'il est le titulaire du compte, **de façon visible** pour l'utilisateur.
- Aujourd'hui, ce n'est pas possible :
  - tout document d'un doctype est lisible par un jeton qui a ce doctype dans ses portées ;
  - `/auth/confirm` signale une confirmation à l'application, mais ne conditionne l'accès à aucune donnée.
- Un voleur qui a l'ordinateur (et son jeton OAuth) obtiendrait donc le secret sans connaître le mot de passe.

## Ce que nous demandons

- **Stockage** : un emplacement pour ce secret, **non lisible** par les jetons ordinaires (ni `/data`, ni réplication, ni export de l'espace vers un tiers). Par exemple un doctype réservé, ou un champ des réglages de l'espace.
- **Dépôt** : une route qui dépose ou remplace le secret avec un jeton de l'application cliente (par exemple `PUT /settings/recovery-secret`). Le dépôt notifie l'utilisateur.
- **Délivrance** : une route qui ne délivre le secret qu'après **toutes** les conditions suivantes :
  - **Nouvelle authentification complète, faite pour cette demande** :
    - sur un espace à mot de passe : le mot de passe, plus le second facteur s'il est activé ;
    - sur un espace OIDC : une reconnexion forcée auprès du fournisseur d'identité (`prompt=login`, `max_age=0`).
    - Une session existante dans le navigateur ne suffit pas.
  - **Notification immédiate** à tous les appareils de l'utilisateur (temps réel et notifications push) et par e-mail : « Une récupération de vos dossiers chiffrés a été demandée depuis <appareil>, <lieu approximatif>. Ce n'est pas vous ? Annulez. »
  - **Délai d'attente**, réglable par l'utilisateur (24 h par défaut, de 0 à 72 h). La demande est **annulable** depuis n'importe quel appareil ou depuis l'e-mail pendant ce délai.
  - **Limitation** : quelques demandes par jour, avec un journal des demandes visible dans les paramètres de l'espace.
- **Contexte (organisations)** : un réglage pour désactiver ce moyen, et un pour imposer un délai minimal.

## Ce que cela protège, et ce que cela ne protège pas

- **Protège** :
  - contre un voleur d'appareil, qui n'a pas le mot de passe ni le second facteur ;
  - contre une prise de contrôle discrète du compte (notification et délai) ;
  - en partie, contre un administrateur du fournisseur d'identité, qui est vu grâce au délai et à la notification.
- **Ne protège pas** contre l'opérateur de la stack lui-même, qui peut lire le secret dans sa base. C'est assumé : côté client, ce moyen est présenté comme « votre hébergeur plus un de vos moyens suffisent » et reste facultatif.

## Questions pour l'équipe cozy-stack

- Existe-t-il déjà un mécanisme proche (secrets de l'application Pass, données réservées, notifications de sécurité) sur lequel s'appuyer ?
- Les notifications push vers les applications mobiles Twake sont-elles disponibles pour ce cas ?
- La reconnexion OIDC forcée est-elle possible avec les fournisseurs d'identité de Twake Workplace ?
