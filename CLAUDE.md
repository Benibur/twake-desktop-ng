# Twake Desktop NG (repo: twake-desktop)

Electron desktop app (Linux, macOS, Windows) for the **Twake** platform: the whole Twake Drive in the OS file explorer
(virtual file system, on-demand download, offline cache, sync with conflict handling),
embedded OnlyOffice editing (local offline / collaborative online), Twake apps in PWA-like windows.

**Name:** the product is **Twake Desktop NG** (new app, not cozy-desktop which ships as "Twake Desktop",
appId io.cozy.desktop). UI in React with cozy-ui + @linagora/twake-css (ADR 005). Supported OS: Windows 11,
macOS 13+, Ubuntu 22.04/24.04/26.04, Debian 12/13, Fedora; FUSE required on Linux (ADR 006).

**Branding:** everything user-facing says Twake (Twake Desktop NG, Twake Drive, Twake apps, "votre compte /
espace Twake", instances like `ben.twake.app`). "Cozy" is only the name of the underlying technology
(cozy-stack, cozy-drive, Cozy stack) and may appear in technical docs/notes only.

## Status (2026-12-23)
Specification phase over: lots 1-9 implemented on Linux and Windows (sync engine `core/`, Electron app `app/`, Office
editor, Twake apps/PWA, packages and updates), macOS postponed (ADR 011). 27 ADRs in `docs/decisions/`; tests
catalogue `docs/tests/catalogue.md`; `bin/test fast|core|e2e|all`; CI on GitHub (7 jobs). Several Twake accounts per
computer (ADR 034, `docs/specs/multi-compte.md`): Linux and app done 2026-12-24 (one `twake-sync@<id>.service` per
account; the "historical slot" keeps pre-ADR paths), Windows part (ADR 034 § Windows) still to do in its own stream; Windows service at parity with Linux otherwise (shared drives, cache eviction, conflicts, edge cases: PR #20, 2026-12-24). Local full-text index done
2026-12-26 (`docs/specs/index-plein-texte.md`, follow-ups in `docs/todo.md`); next: personal E2E vault (`docs/specs/chiffrement-e2e-perso.md`). Each Twake app window shows its app's icon (Office documents: their type's), Windows and Linux (X11 class + hidden desktop entry per app), 2027-01-01.
Docs published at https://docs.tdesk.dev.sonadresse.com (viewer `docs/index.html`; add new docs to its DOCS list).
See `docs/journal.md` (history) and `README.md` / `CONTRIBUTING.md`.

## How we work (MUST read `docs/organisation.md` before starting)
- **One stream = one session = one branch `stream/<name>` = one worktree, created and removed by Paseo** (workspace
  isolation "worktree", ADR 038): work only in the folder Paseo gave you, run `bin/stream adopt` at the start (decision
  file from the branch name), never create a second worktree for yourself (no `bin/stream new` in a Paseo session;
  it is for work without Paseo). Never work in the main checkout `~/dev/twake-desktop`: it stays clean on `main`
  (the docs site and mockup are served from it); only `git pull --ff-only` there.
- **`main` is protected**: pull request + green CI, squash merge. Decision A (Ben, 2026-12-23): the stream session
  merges its own PR when CI is green and its domain tests pass on the server (`bin/stream merge <name>`), then tells
  Ben; **security / encryption / tokens / keys PRs wait for Ben's review**. Then `bin/stream done <name>`, and the
  Paseo workspace is archived (removes the folder; `bin/stream prune` deletes merged local branches).
- **Ben's decisions**: each stream has `docs/points/<name>.md` (from `docs/points/_modele.md`), indexed in
  `docs/point-d-etape.md`. The file is organised by theme and kept up to date (reorganising is fine, ids are never
  renumbered). Format, statuses and Paseo session header: Ben's skill `points` (`~/.claude/skills/points`);
  check with `node ~/dev/agent-workflow/carnet/bin/points-check.mjs <file>` before committing.
- **Shared resources**: heavy tests under `flock /tmp/tdesk-e2e.lock` (bin/test does it); VMs reserved with
  `bin/stream vm reserve|release <vm> <name>` (one stream at a time; never `bin/vm start`, use `resume`). The VM
  scripts refuse (exit 3) a VM held by another stream; caller = `TDESK_STREAM` or the worktree's `stream/<name>`;
  the holder's commands renew it, 2 h without renewal = stale (takeable). Ben reserves as `ben`, from the dashboard
  https://vms.tdesk.dev.sonadresse.com (`infra/vm-dashboard/`, `bin/vm-dashboard`). Each stream uses its own test
  instances, no `bin/stack reset` of others' datasets.
- Commit explicit paths only (no `git add -A`); commit messages in English with the Co-Authored-By trailer.

The "Twake Drive NG" UX exploration (new Drive web interface) moved to its own repo `~/dev/twake-drive-ng`; its
history here is kept in branch `archive/drive-web-maquette` (not on `main`).

## Repository
- GitHub: https://github.com/Benibur/twake-desktop-ng (public, AGPLv3). Remote `origin`, protected branch `main`.
- Work branches `stream/<name>` pushed freely; merge into `main` only through a PR (see "How we work").

## Reference code (cloned next to this repo, read-only references)
- `~/dev/cozy-stack` (linagora/cozy-stack): server API + docs (`docs/files.md`, `docs/realtime.md`,
  `docs/shared-drives.md`, `docs/decisions.md` — Desktop-client rules, `web/data/replication.go`).
- `~/dev/cozy-desktop` (cozy-labs/cozy-desktop): existing JS sync client (PouchDB, path-keyed;
  `core/sync`, `core/merge.js`, `core/remote/watcher`) — source of edge cases and scenarios.
- Online docs: https://docs.cozy.io/en/cozy-stack/ and https://docs.cozy.io/en/
- `~/dev/ref-onlyoffice/{sdkjs,server,web-apps}`: OnlyOffice sources (read-only, for the offline editor study).
- `git pull` them before relying on details: cozy-stack changes often.

## Layout
- `maquette/`: static HTML mockup (no build). `assets/common.{css,js}` hold nav, OS switcher
  (`?os=win|mac|linux`, persisted in localStorage), icon sprite, desktop chrome (taskbar / menu bar /
  GNOME bar), window title bars. Page states use `.sim[data-sim=X]` buttons + `[data-X="v1 v2"]`.
- `docs/`: French documentation, `docs/journal.md`, ADRs in `docs/decisions/`.
- `app/`: Electron UI (lot 6, see `app/README.md`): pnpm workspace member (root `pnpm-workspace.yaml`:
  `app`, `tests/e2e`; prototypes install with `--ignore-workspace`). Service contract in
  `app/src/service/contract.ts` (mirrors twake-sync's JSON-RPC API), mock service for dev/tests.
  Tests: `pnpm --filter twake-desktop-ng-app test`, `bin/e2e app`, `bin/e2e app-real`. Test instance `ui`.

## Ports (ben range 8200-8299, loopback only)
8201 shared Chrome noVNC, 8202 shared Chrome CDP (Docs4Twake infra, used by Ben: don't hijack),
8240 androidbf, 8270 Paseo, 8280 Docs4Twake proxy — all taken.
8292 = VM dashboard unit tests (`bin/test tools`, transient; the dashboard itself publishes no port).
8210 = mockup static server (`python3 -m http.server 8210 --bind 127.0.0.1` in `maquette/`).
Public (behind Authelia, see `~/dev/dev-hub`): `https://maquette.tdesk.dev.sonadresse.com` (served
by dev-hub's Caddy from `maquette/` directly). Cozy test stack under `*.cozy.tdesk.dev.sonadresse.com` (`bin/stack`, see `docs/acces-et-outils.md`).

## Screenshots
Headless Chromium via playwright-core in `~/.local/share/mk-shot` (`shot.mjs`, outside the repo):
`node shot.mjs http://127.0.0.1:8210/ /tmp/mk-shots '[["page.html","win","simName","value","tag"]]'`.
