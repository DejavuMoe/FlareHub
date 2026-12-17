# flarehub-cli

`flarehub` is a command-line client for a running FlareHub server. It covers the everyday reads and the common
safe writes: zones, DNS records (list, add, edit, delete, BIND/JSON export and import), cache purge, the audit log,
bulk jobs, configuration snapshots and drift monitors.

It talks to the same REST API as the web UI and goes through the same routes, so every change is checked against
your role, snapshotted where the UI would snapshot it, and written to the audit log with the name of the token used.

## Install

From the repository (needs [Bun](https://bun.sh)):

```sh
pnpm install
bun apps/cli/src/index.ts --help
```

Or build a single executable that runs without Bun:

```sh
pnpm --filter flarehub-cli compile     # writes apps/cli/dist/flarehub (flarehub.exe on Windows)
```

Cross-compile with Bun's `--target`, for example
`bun build --compile --minify --target=bun-linux-x64 apps/cli/src/index.ts --outfile flarehub-linux-x64`.

## Sign in

The CLI signs in with a **personal access token**. Create one in the web UI under
**Settings → Security → Access tokens**. A token:

- acts as you, with your current roles and scopes (a role you lose, or your account being disabled, takes effect at once);
- is shown once and stored on the server only as a SHA-256 hash;
- has an optional expiry (7, 30, 90 or 365 days, or none);
- cannot change your password, 2FA or passkeys, and cannot create other tokens (FlareHub or MCP);
- can be revoked from the Security page, or by itself with `flarehub logout --revoke`.

```sh
flarehub login --url https://flarehub.example.com     # paste the token when asked (not echoed)
echo "$TOKEN" | flarehub login --url https://flarehub.example.com
flarehub whoami
```

`login` checks the token against the server, then saves the URL and token to `config.json` in your config directory
(`$XDG_CONFIG_HOME/flarehub` or `~/.config/flarehub`; `%APPDATA%\flarehub` on Windows), created with `0600`
permissions (on Windows the file is protected by your profile's ACLs instead). `FLAREHUB_CONFIG` moves the file.

For scripts and CI, skip `login` and set `FLAREHUB_URL` and `FLAREHUB_TOKEN`; they override the saved login.

## Commands

| Command | What it does |
| --- | --- |
| `login --url <server> [--token <t>]` | Sign in and save the login |
| `logout [--revoke]` | Forget the login (and revoke the token on the server) |
| `whoami` | Server, user, roles and token in use |
| `zones ls [--name <text>]` | Zones you can see |
| `zone show <zone>` | One zone, by name or id |
| `dns ls <zone> [--type T] [--search s] [--refresh]` | Records of a zone |
| `dns add <zone> <type> <name> [content] [--ttl] [--proxied] [--priority] [--comment]` | Create a record |
| `dns edit <zone> <record> [--content] [--ttl] [--proxied/--no-proxied] …` | Change only the given fields |
| `dns rm <zone> <record>` | Delete a record (asks first) |
| `dns export <zone> [--format bind\|json] [-o file]` | BIND zone file or JSON |
| `dns import <zone> <file\|-> [--remove-missing] [--dry-run]` | Shows the changes, asks, applies |
| `cache purge <zone> --everything \| --url … \| --tag … \| --host … \| --prefix …` | Purge cache |
| `audit ls [--action] [--status] [--actor] [--since] [--until] [--limit] [--page]` | FlareHub audit log |
| `jobs ls [--status active\|finished]`, `jobs show <id>` | Bulk jobs |
| `snapshots ls <zone>`, `snapshots show <id>` | Pre-write configuration snapshots |
| `drift ls`, `drift runs <monitor-id>` | Drift monitors and their history |

A zone is given by name (`example.com`) or id; `--account <id or name>` narrows the lookup when the same zone name is
synced from several accounts. A record is given by id or by name (`www`, `www.example.com`, `@`); `--record-type`
picks one when a name has several records. `flarehub <command> --help` lists every option.

Global options: `--json` (one JSON document on stdout; errors as JSON on stderr), `--account`, `--yes`/`-y` (skip
confirmations), `--no-color` (also honours `NO_COLOR`), `--help`, `--version`.

## Confirmations and exit codes

`dns rm`, `dns import` and `cache purge --everything` ask before they change anything. Without a terminal to ask on
they refuse unless `--yes` is given.

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Error (the server refused a change, Cloudflare failed, the server is unreachable) |
| 2 | Usage (unknown command or option, missing argument, invalid input caught before sending, no confirmation) |
| 3 | Not signed in, token refused (401) or not allowed (403) |
| 4 | Not found |

When the server refuses a request the CLI prints the server's message and its request id, which finds the request in
the server log (see "日志与请求 ID" in `docs/DEPLOYMENT.md`).

## Development

```sh
cd apps/cli
bun test            # unit tests, and commands run against the server test harness in-process
pnpm typecheck
```

The CLI has no runtime dependencies besides `@flarehub/shared`, whose zod schemas validate input before anything is
sent and whose types describe the server's answers. The argument parser is a small in-house one (`src/args.ts`).
