# @plumbox/dev — `plum-dev`

The developer CLI for Plum Box apps: the equivalent of `adb install` or Xcode
Run. You sign builds with **your own key**, pair that key with **your own
box**, and install straight from your laptop. The store is not involved and
nothing unsigned ever runs on a real box.

```
npm i -g @plumbox/dev
plum-dev keygen                      # once: your upload key + recovery key
plum-dev pair https://pb-1234.plumbox.me   # the owner presses "Accept pairing" and reads the code off the box
plum-dev init hello --template server-go
cd hello && plum-dev build           # cross-compile the service for the box (arm64)
plum-dev push --logs                 # sign → install → follow the service log
```

## Commands

| Command | What it does |
|---|---|
| `keygen [--force]` | Creates `~/.config/plum-dev/publisher.key` and `publisher.key.recovery` (Ed25519, mode 0600) plus `recovery.pub`. Move the recovery key offline. |
| `pair <box-url> [--name] [--namespace dev.me.]` | Asks the box to trust your key for apps under your namespace (default: your Plum Store namespace). The owner first presses "Accept pairing" in Settings › Developer (the box takes requests for 10 minutes), then reads you the 8-character code shown next to your request (`--code`, or the prompt; spaces, dashes and case do not matter — an older box shows 6 digits). Saves a developer token (`apps:install` + `apps:dev`) to `credentials.json`, keeping the publisher token and emulator session already there. The token expires after 90 days on a current box: on a 401, pair again. |
| `login --box <url> --token <plum_pat_…>` | Use a token you created yourself instead of pairing. `login --publisher-token <plum_pub_…>` saves a store publishing token and reads your store namespaces, which `init` and `pair` then use. |
| `init <name> [--template panel\|server-go] [--namespace] [--id]` | Scaffolds an app under your namespace, with a placeholder `icon.png` to replace before publishing. The `server-go` template's service also runs on a laptop (`go run -tags dev .` in `server/`, on 127.0.0.1:8787). |
| `validate [dir\|.plu] [--allow-host-arch]` | The box's rules, locally: manifest fields, permissions, limits, entry/icon presence, arm64 ELF check for `server.bin`, size caps — and a warning when the store would refuse the icon. |
| `package [dir] [-o out.plu] [--rotation r.json] [--no-recovery]` | Deterministic zip (sorted entries, fixed timestamps) with `META/MANIFEST.sha256`, `META/publisher.pub`, `META/publisher.sig`, optional `META/recovery.pub` and `META/rotation.json`. Prints the sha256. |
| `sign <in.plu> [-o out.plu]` | Re-signs an existing bundle; the previous `META/` is replaced. |
| `inspect <.plu> [--json]` | Publisher, recovery key, covered files, whether the signature verifies. |
| `build [dir] [--template go\|rust\|zig\|dockerfile]` | Cross-builds the service to the path `manifest.server.bin` names, for linux/arm64. Go needs no Docker (`CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags='-s -w'`); other toolchains go through `docker buildx build --platform linux/arm64` with a generated Dockerfile (or your own `Dockerfile.plum`, final stage holding the binary at `/svc`). The result must be a static arm64 ELF or it is refused, naming what it found. |
| `push [dir\|.plu] [--logs] [--watch] [--build\|--no-build]` | `validate` + `package` in memory, then `POST /api/apps/install` on the paired box. Builds the service first when `server.bin` is not there yet (`--build` forces, `--no-build` skips). `--watch` re-pushes on change, `--logs` follows the service log afterwards. |
| `logs <app-id> [-f]` | Retained service stdout/stderr; `-f` streams (SSE). |
| `status`, `restart`, `uninstall <app-id>` | What they say. |
| `serve [dir] [--port 4040] [--service URL]` | Runs a panel on your laptop: static files under `/apps/<id>/`, the mock SDK at `/apps/runtime/plum-sdk.js`, and `/apps/<id>/svc/*` proxied to `--service` with the same `X-Plum-*` identity headers the box injects. |
| `rotate --app-id <id> (--old <key> \| --recovery <key> --old-pub <pub>)` | Writes a signed rotation record so boxes accept a new key for an app you already shipped. Include it with `package --rotation`. |
| `publish [dir\|.plu] [--store URL] [--token plum_pub_…] [--channel beta] [--icon png]` | Signs (like `package`) and uploads to Plum Store with a publisher token from developer.plum.im › CLI tokens (`login --publisher-token …` saves it; `PLUM_PUBLISHER_TOKEN` works too). It checks first that the app id is under a namespace you own. The icon a new app needs comes from `manifest.icon` in the bundle or `--icon`. The store verifies the signature against your registered key and queues the version for review; `--channel beta` skips review and goes straight to your beta boxes. A refusal prints the store's code and reason and the next step. |
| `sign\|package\|publish … --kms-key <arn\|alias>` | Signs with a key that stays in AWS KMS (an `ECC_NIST_EDWARDS25519` key) through the `aws` CLI and your AWS credentials, instead of the key file. The bundle carries the digest form of the signature. Plum's own apps are signed this way in CI; you may keep your upload key in KMS too. |
| `handover <app-id> [--recovery <key>] [--key <file>]` | Once per app you published before Plum signed apps: Plum makes the app's key in KMS, and your current key (or its recovery key) signs the move. From the next version boxes trust Plum's app key; you keep uploading with your own key. |

**How signing works (Plum app signing, like Google Play).** The key you make with `keygen` is your *upload key*: it proves an upload came from you. Plum Store checks it, then signs the bundle boxes download with the app's own key, which Plum keeps in AWS KMS (`inspect` on a downloaded bundle says "signed by Plum with the app key"). Lose your key and you add a new one at developer.plum.im › Keys — a second key starts 48 hours after you add it, and nothing changes on any box. Apps you published before keep your key until you run `handover`.

**From GitHub Actions without a token.** Connect the workflow to the app at developer.plum.im › your app › GitHub (owner, repository, workflow file name, optionally an environment). In that workflow, give the job `permissions: id-token: write` and run `plum-dev publish` with your upload key (write the secret to a file and point `PLUM_DEV_KEY` at it — the workflow at developer.plum.im/docs/github-actions does this) and no `PLUM_PUBLISHER_TOKEN`: the CLI trades the run's GitHub OIDC token for a 15-minute token that can publish only the connected apps.
| `testers <app-id> [list \| add <serial> \| rm <serial>]` | Which boxes receive the app's beta channel. |
| `escrow seal [--recovery-key] [-o blob.txt]` / `escrow open <blob.txt>` | Encrypts the key file with a passphrase (scrypt + AES-256-GCM) for the console's escrow, and restores it. The store never sees the passphrase. |
| `whoami` | Config dir, key, paired box. |

`.plumignore` in the app directory lists paths to leave out of the bundle (one
per line). `node_modules`, `.git`, dotfiles and `META/` are always skipped.

## How the box decides

1. The zip must carry a publisher signature over every file (`META/`). Unsigned
   bundles are refused at every trust level.
2. The bundle must come from where the owner allows: the store (the default,
   like a phone), a paired developer key (yours, for your namespace — what
   `push` uses), or, if the owner opted into it, any signed publisher.
3. Updates must come from the same key as the installed version, or carry a
   rotation record signed by the old key or the recovery key.
4. `server.bin` must be an arm64 ELF.

Errors come back as `signature_invalid`, `publisher_untrusted`,
`publisher_changed`, `countersign_required`, `app_id_mismatch`, `server_bin_arch`.

## Environment

- `PLUM_DEV_HOME` — config directory (default `~/.config/plum-dev`).
- `PLUM_DEV_KEY` — publisher key path.
- `PLUM_DEV_TARGET` — `box` (default) or `emulator`.
- `PLUM_DEV_ENV` (or `--env`) — `production` (default) or `staging`: Plum's own staging boxes (`*.staging.plumbox.me`). `pair`, `login` and the box commands refuse a box of the other environment; LAN addresses and the emulator belong to neither.
- `PLUM_DEV_EMULATOR_MODE` — `native` (default) or `docker`.
- `PLUM_DEV_CACHE` — downloaded emulator cores (default `~/.cache/plum-dev/emulator`, `$XDG_CACHE_HOME` respected).
- `PLUM_DEV_DATA` — emulator data, log and pidfile (default `~/.local/share/plum-dev/emulator`, `$XDG_DATA_HOME` respected).
- Node ≥ 18. No runtime dependencies.

The signing format is shared with the box's Go implementation (`cmd/plu` in
plum-box-core); the test suite cross-checks against it when that tool is on
the machine.

## Emulator (no box, no Docker needed)

`plum-box-dev` is the Plum Box on your machine — the closed core binary, like an Android system
image. It runs in either of two modes and the same commands drive both:

```
plum-dev emulator up            # native: no Docker
plum-dev emulator login         # reads the seeded developer token
plum-dev push --target emulator # or: PLUM_DEV_TARGET=emulator
```

- **native** (no Docker): downloads the prebuilt core for your platform from the public
  `plum-networks/plum-sdk` releases (tag `emulator-<core version>`, asset
  `plum-server-<goos>-<goarch>`), **verifies its SHA-256 against the release's `SHA256SUMS`
  before the first run**, caches it under `~/.cache/plum-dev/emulator/<version>/`, and runs it as
  a child process with `PLUMBOX_EMULATOR=1`, listening on 127.0.0.1 only
  (`PLUMBOX_LISTEN_HOST`). Data, logfile and pidfile live under
  `~/.local/share/plum-dev/emulator/`. Published platforms: linux-amd64, linux-arm64,
  darwin-amd64, darwin-arm64 — macOS included, so an Apple-silicon laptop needs no Docker Desktop.
  Anything else is told so by name (on Windows: use WSL 2).
- **docker** (`--docker`): `docker compose` with the shipped `emulator/docker-compose.yml`
  (`ghcr.io/plum-networks/plum-box-dev`, published on 127.0.0.1). The image is not on a public
  registry yet.

`up` is native unless `--docker` (or `PLUM_DEV_EMULATOR_MODE=docker`) asks otherwise, and
`--core-version <x.y.z>` pins a core. Every other subcommand (`down`, `logs -f`, `token`, `login`,
`status`) follows the mode `up` recorded, so nothing waits on a daemon that has gone away.
`down` is SIGTERM then SIGKILL after 5s; `down --volumes` resets the box.

Web UI at http://127.0.0.1:8080 (`dev` / `plumbox-dev`). Unsigned bundles and host-architecture
binaries are accepted there and only there; `plum-dev validate` still warns about anything the
store would refuse. Details: the emulator page in the developer docs.
