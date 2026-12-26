# 001 — Service de synchronisation séparé de l'interface, cœur en Rust

_Date : 2026-12-13 — Statut : **accepté** par Ben le 2026-12-13 (dossier d'architecture, § 2 et § 3.1). L'ADR 035
(proposé le 2026-12-24) amende la partie macOS : moteur dans un service, ni UniFFI ni XPC._

## Contexte
Le VFS doit répondre au système même sans fenêtre ouverte. Sur macOS, il vit forcément dans une
extension File Provider lancée par le système, où Node.js ne peut pas tourner. Le moteur de synchro
doit donc pouvoir tourner hors d'Electron, et le même code doit servir sur les trois OS.

## Options
1. Tout en TypeScript dans le processus principal d'Electron (comme cozy-desktop).
2. Un service en Go, ou en C#.
3. Une bibliothèque Rust (`twake-core`) : service `twake-sync` sur Linux et Windows, embarquée dans
   l'extension macOS (UniFFI).

## Décision proposée
Option 3. L'interface Electron (TypeScript) ne parle qu'au service, en JSON-RPC sur socket local
(XPC sur macOS).

## Conséquences
- Un seul moteur pour les trois OS, testable sans interface (tests autonomes sur le serveur).
- Deux langages dans le projet (Rust pour le cœur, TypeScript pour l'interface).
- Il faut un module natif Node pour parler en XPC à l'extension macOS (à prototyper).
