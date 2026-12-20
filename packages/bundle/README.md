# bundle/ — profile plugin bundles

English | [中文](README.zh.md)

Profile bundles: npm packages whose manifest declares `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`, making them installable patch layers for `dsh --profile` compositions ([profile contract](../boot/app-boot/README.md#profiles)). A bundle's substance is its patch list; some also ship runtime glue plugins their patch mounts.

| Package | Role | ctx key |
|---|---|---|
| [`base/`](base/README.md) | The shared dsh core every profile applies first | — (patch only) |
| [`auth-app/`](auth-app/README.md) | One-shot local device and API-client Grant management with no network service | mounts `auth-runner` |
| [`chat-app/`](chat-app/README.md) | IM chat bridge: Telegram and Feishu to a local Harniverse through one operator Grant, with `init`, `status`, `bindings`, and `rotate-key` maintenance | mounts `chat-runner`, `chat-bridge` |
| [`network-app/`](network-app/README.md) | Network maintenance: one-shot `status`, `create`, `topology`, `hand-over`, `resolve`, `follow`, and `endpoint` operations over a home's network authority, each printing one JSON document | mounts `network-authority`, `network-runner` |
| [`web-app/`](web-app/README.md) | Browser surface: web patch layer + runtime glue plugin | mounts rows |
| [`headless/`](headless/README.md) | Direct one-shot task mode over base, with no Host or Web layer | mounts `headless-runner` |

In-box bundles resolve from the dsh installation; out-of-tree bundles install into a profile through `dsh plugin --profile <name> add <package>`.
