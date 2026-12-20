# `@deepseek-ai/dsh`

English | [中文](README.zh.md)

The `dsh` command is the product launcher for profiles: ordered stacks of plugin-bundle patch layers under the user's own overrides. [`src/args.ts`](src/args.ts) owns the command grammar, and [`src/bin.ts`](src/bin.ts) loads only the selected runner. Invalid commands, options from another mode, configuration errors, and boot failures exit nonzero.

## Entry modes

| Command | Purpose |
|---|---|
| `dsh --profile <name>` | Boot the named profile under `$DSH_HOME/profiles/<name>`. |
| `dsh --profile headless "job"` | Run one fresh persisted session, print the final answer, and exit. |
| `dsh web` | Alias of `--profile web`. |
| `dsh plugin --profile <name> <pnpm args>` | Manage a profile's plugins by forwarding to pnpm in the profile directory. |
| `dsh host-slot <operation>` | Perform one host account admission call for the account the command runs under; the request is one JSON document on stdin. |

The invoking directory is the default workspace root. The `web`, `headless`, `auth`, `chat`, `peer`, and `network` profiles auto-initialize on first use from shipped templates; any other profile must be created through `dsh plugin`.

## App arguments

The launcher parses only its own flags and hands everything after them to the booted profile, where any injected app plugin may parse the shared immutable snapshot ([`dsh-cmdline`](../../packages/boot/cmdline/README.md)). Launcher flags therefore come first, and the first token the launcher does not recognize starts the app's arguments:

```sh
dsh --profile web --port 8080       # --port belongs to the web app
dsh --profile tui --resume <id>     # example, assuming the tui profile is installed; --resume belongs to the terminal app
dsh --profile headless "run the tests"
dsh --profile web --help            # the web app's flags, not the launcher's
dsh --help                          # the launcher's own help
```

## Profiles

A profile directory holds a `package.json` (out-of-tree plugin dependencies plus the profile manifest `dsh.profile` with its ordered `bundles` list) and a `cordis.patch.yml` (the user's own patch layer).

The tree composes over an empty root:
- each bundle's patch in `dsh.profile.bundles` order
- then the profile's `cordis.patch.yml`, then the home-level `$DSH_HOME/cordis.patch.yml`
- then `--patch` overlays
- for a start the host admission service admits as `managed`, the governance rows `network-authority` and `network-host-admission`, and the storage rows where the profile composes none

Bundles named in `dsh.profile.bundles` resolve from the dsh installation first (`@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`, `@deepseek-ai/dsh-headless`), then from the profile's own `node_modules`, where pnpm installs out-of-tree plugins.

A `managed` start is the governed instance of its OS account, and the launcher composes what it must mount above every other layer: `network-authority` (`@deepseek-ai/dsh-network-authority`, with `dshHome` set to the resolved home), `network-host-admission` (`@deepseek-ai/dsh-network-host-admission`, with `registration` set to the registration file the boot read), and, where the profile composes none, the storage rows the authority injects — `storage`, `storage-json` with its root under the home's `storages`, and `storage-domain` over the `json` backend, named and configured as the web-app bundle composes them. A governance row the profile already composes is configured in place, a storage row it already composes stays as it is, and an absent one is inserted. A `free`, `exception`, or unmanaged start composes none of them. The authority row injects `storageDomain`: the `web`, `chat`, and `peer` bundles compose it, while `headless`, `auth`, and a base-only profile compose none, so a managed start of one of those profiles mounts the storage rows itself and boots governed too. The config dumps consult no host and show none of these rows.

Use `--dump-default-config`, `--dump-config`, and `--dump-config-schema` (the composition as one JSON Schema document of its entries and plugin configs) to inspect the composed tree without booting it.

The [CLI behavior reference](reference/README.md) owns exact layer precedence, flags, shutdown behavior, deployment defaults, and source execution.

## Host account admission

The host admission service holds each OS account's governed slot, and its socket directory is owner-only: only the account itself can reach its socket. A parent that births or joins an instance under another account therefore runs `dsh host-slot <operation>` under that account through a carrier such as SSH instead of calling the service itself. The command reads exactly one JSON request document from stdin, finds the registration the way every boot does (`$DSH_HOST_ADMISSION`, else `/etc/dsh/host-admission.json`), binds the host client of the kernel account it runs under to that account's socket, makes exactly one call, and prints the host's answer as one JSON document on stdout. The service runs under `dsh host-admission`, and [network-host-admission](../../packages/network/network-host-admission/README.md) owns the registry contract behind every operation.

| Operation | Host method | Request on stdin |
|---|---|---|
| `reserve` | `host.reserve` | `{ "account": "uid:<n>", "request": <birth reservation> }` |
| `abort` | `host.abortReservation` | the reservation ticket, exactly as `reserve` printed it |
| `activate` | `host.activate` | `{ "ticket": <reservation ticket>, "decision": <signed decision> }` |
| `prepare-join` | `host.prepareJoin` | `{ "placeholder": <slot>, "expectedLaunches": [...], "freeExceptions": [...], "opId": <operation id> }` |
| `confirm-join` | `host.confirmJoin` | `{ "decision": <signed decision> }` |
| `release` | `host.release` | `{ "account": "uid:<n>", "decision": <signed decision> }`; `account` defaults to the account the command runs under |
| `rebind` | `host.rebind` | `{ "decision": <the old domain's record that moved the members>, "successor": { "networkId", "rootId", "rootKey", "parentId", "parentKey" }, "proof": <the new root's signed record> }` |
| `custody` | `host.custody` | `{ "rootKey": <the root's pinned public key>, "decision": <the root's own signed destruction record> }` |

The command sends each host method exactly the fields the table names and nothing else from the document.

It exits `0` with the answer on stdout; `2` when the host refused, printing the refusal as one JSON document `{ "reason", "detail", "retry" }` on stderr; and `1` for a usage or transport failure, printing one `dsh host-slot: …` diagnostic line on stderr. Usage failures are a stdin that is not exactly one JSON object, a missing or misshapen request field, a terminal on stdin, a platform without a numeric account identity, and a registration that is absent, unreadable, or does not list this account; an unreachable socket is a transport failure. Nothing but the answer is ever written to stdout.

```sh
dsh host-slot reserve < reserve.json
dsh host-slot confirm-join < confirm.json
```

## Development

Production runs require built package and frontend artifacts. From the repository root, run `pnpm run build` separately, then use `pnpm dsh <args...>` to run the TypeScript entry and forward every argument; the [source-execution reference](reference/README.md#source-execution) owns the module-resolution contract.
