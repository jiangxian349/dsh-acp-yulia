# dsh-acp-yulia (Antigravity ACP)

> **Rust 6.2.0**. The GitHub Release ZIP and TGZ include the Windows x64 kernel. A Git checkout uses the JavaScript fallback until you build the native library. Enable one copy, then hot reload in DSH. See [installation and rollback](RUST.md).

[中文](README.md)

> **Updated 2026-12-29 (v6.2.0):** The detailed current documentation is maintained in Chinese at [docs/project-guide.md](docs/project-guide.md); see also [CHANGELOG.md](CHANGELOG.md).
>
> **Upstream Attribution:** `dsh-acp-yulia` is a Windows-first fork of [`angusggsimid/dsh-antigravity-acp`](https://github.com/angusggsimid/dsh-antigravity-acp) (MIT License, branched from commit `7ea843d`). Original MIT copyright and commit history are preserved. Major additions include zero-config native Windows `agy` launch, standalone isolated Mihomo/custom proxy with zero-restart hot switching, first-response stall watchdog & L1–L4 auto-repair, dynamic model/effort discovery, per-step usage diffing, in-band ACP `/usage` quota, Chinese UI/errors, and cross-machine Windows portability hardening.

A DeepSeek Harness plugin that runs Gemini through the official Antigravity CLI (`agy acp`). Google only sees that official process. File and command tools still run on the machine where DeepSeek Harness is running.

Models and per-model thinking levels are discovered from the upstream `agy` at runtime by default (no hard-coded catalog). Configure `models` / `modelId` with `staticModels: true` only when you explicitly want a pinned static list. Changing the model does not change the tool path.

While this model is selected, Settings and the composer show the 5-hour and weekly windows of the Antigravity subscription quota.

![This machine, a tunnel, the official client](docs/images/hero.png)

![One plugin, three routes](docs/images/routes.png)

![How a request moves](docs/images/flow.svg)

![One plugin, several routes](docs/images/routes.svg)

The code lives in [`antigravity-acp/`](antigravity-acp/). The repository root `package.json` points at that directory, so the repository URL is enough to install. Local development can still `link:` that directory.

In **Settings → Antigravity subscription → Diagnostics**, select **导出详细日志** to download a local JSON report before reloading the plugin. It includes bridge and tool timings, error codes and up to 256 recent events per bridge. If the backend does not respond, the file contains only panel request metadata. Messages, tool payloads, credentials, account names and proxy addresses are excluded.

## What it touches

After installation this plugin will:

- Start `agy acp` over SSH on a remote machine you provide.
- Open a local MCP server and a reverse tunnel, so tool calls from that remote process come back to this machine.
- Prepare an isolated `agy` home on the remote host, with an agent that has no built-in file or terminal tools.

It does not sign you in to Google, and it does not ship a host, a key, or a port. Those live in a file on your machine.

## What it does

- Registers a Gemini route. The default model is Gemini 4 Hydrogen. One plugin can register several routes. Each route is one `modelId`, one remote machine, and one sign-in.
- Lets more than one DeepSeek Harness session use the model at once. Each ACP session has its own worker.
- Resumes the previous ACP session after idle time or a dropped connection, instead of replaying the whole transcript.
- Rebuilds that session on the next turn when a tool call comes back `unknown tool`: the tunnel is verified first, then the current conversation is replayed into a new session. At most two rebuilds per conversation, so a genuinely broken route still fails loudly instead of reconnecting forever.
- Moves to another remote port when a forward left behind by an earlier DSH process is still holding the configured one, and rebuilds the affected sessions. Pin one with `remotePort` on the route when it must not move.
- Adds an Antigravity subscription section in Settings, and a quota badge beside the composer while Gemini is selected.

## Extensibility

Routes live in the local config file, not in the repository. Chat, tool transport, and quota display share one code path, so adding a route does not fork the plugin. Settings shows one quota row per route. The composer badge shows only the route that is selected. A route without a quota bridge can still chat.

## What it does not do

- It does not impersonate another client, and it does not reimplement the Gemini HTTP API.
- It does not read the 5-hour or weekly quota from the ACP session. ACP reports tokens for the current turn only. Those windows come from a separate local HTTP bridge. Chat still works without that bridge.
- It does not manage the cloud account. Sign-in stays inside `agy` on the remote host.
- The package name is `dsh-acp-yulia` (forked from `dsh-antigravity-acp`) and `private` is not set. Installing from the GitHub URL does not need npm.

## Requirements

- DeepSeek Harness.
- A machine that can run official `agy`, and SSH from this computer to it.
- `agy` on that machine already signed in to Google AI Pro / Antigravity.
- The local HTTP bridge, and a credential in the DeepSeek Harness store, only if you want the quota badge.

## Install

To install the release TGZ with npm, run the following command in a persistent folder.

```sh
npm install --ignore-scripts --no-audit --no-fund --prefix ./dsh-plugins --save-exact https://github.com/jiangxian349/dsh-acp-yulia/releases/download/v6.2.0/dsh-acp-yulia-6.2.0.tgz
```

Add the absolute path of `dsh-plugins/node_modules/dsh-acp-yulia` in DSH Settings → Plugins, enable the plugin and hot reload it. Keep only one installation of this plugin enabled.

For a GitHub installation, add this dependency and include `dsh-acp-yulia` in `dsh.profile.bundles`.

```json
"dsh-acp-yulia": "github:jiangxian349/dsh-acp-yulia"
```

The same spec is `dsh plugin --profile <profile> add github:jiangxian349/dsh-acp-yulia`. The desktop profile is named `desktop`, not `web`. Alternatively, [download the 6.2.0 ZIP](https://github.com/jiangxian349/dsh-acp-yulia/releases/download/v6.2.0/dsh-acp-yulia-6.2.0.zip), extract it and add the directory containing `package.json` and `antigravity-acp/`. Hot reload the plugin in DSH after installation.

While changing the code locally, point the dependency at the cloned `antigravity-acp/` directory:

```json
{
  "dsh": {
    "profile": {
      "bundles": ["dsh-acp-yulia"]
    }
  },
  "dependencies": {
    "dsh-acp-yulia": "link:/absolute/path/to/dsh-acp-yulia/antigravity-acp"
  }
}
```

Install dependencies in the profile, then reload DeepSeek Harness. A page refresh is not enough for host-side changes.

In **Settings → Antigravity subscription → 模型列表**, check the models you want to see in DSH. Changes are saved locally. Hiding the active model keeps the current chat and pending tool calls intact. Each provider has its own selection. By default all models appear. After filtering a provider, select newly discovered models here to show them. **清空** hides every model from this plugin. **全选** restores automatic discovery.

## Configure

Copy [`antigravity-acp.local.example.json`](antigravity-acp.local.example.json) to `~/.dsh/antigravity-acp.local.json` and fill in your SSH host, private-key path, and the optional quota bridge. Environment variables with the same meaning override that file.

The repository has no default host and no default port. See [docs/configuration.md](docs/configuration.md).

## Develop

```bash
cd antigravity-acp
npm test
```

`npm test` uses a local mock. It does not contact a remote host and does not spend quota. `npm run test:real` talks to the real `agy acp` from your local configuration.

## Docs

| Doc | Contents |
| --- | --- |
| [docs/setup.en.md](docs/setup.en.md) | How to reproduce the routes, with no machine-specific secrets |
| [docs/architecture.md](docs/architecture.md) | How it is put together |
| [docs/configuration.md](docs/configuration.md) | Local config and environment variables |

## License

[MIT](LICENSE)
