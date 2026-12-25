# dsh-acp-yulia

DeepSeek Harness 插件包（v6.0.0-rc.1，基于 [`angusggsimid/dsh-antigravity-acp`](https://github.com/angusggsimid/dsh-antigravity-acp) MIT 上游衍生维护，面向 Windows 开箱即用）。通过官方 `agy acp` 在本机原生或 SSH 上运行 Gemini / Claude；模型和思考档位默认从上游动态发现，内置独立代理与 L1–L4 自动诊断修复，主系统提示词采用带内安全预算，工具在运行 DSH 的机器上执行。项目说明、上游声明、安装方式和许可证在仓库根目录：

- [../README.md](../README.md)
- [../README.en.md](../README.en.md)
- [../docs/project-guide.md](../docs/project-guide.md)（当前完整项目文档）
- [../CHANGELOG.md](../CHANGELOG.md)
- [../docs/architecture.md](../docs/architecture.md)
- [../docs/configuration.md](../docs/configuration.md)
- [../LICENSE](../LICENSE)

按仓库地址安装时用根目录的 `package.json`。本目录仍是 profile 里 `link:` 的目标。不要单独搬走，也不要发布到 npm。

```bash
npm test                 # offline: mock ACP, no host, no quota
npm run test:real        # real host: two sessions, one tool round-trip (~90s)
npm run test:real:soak   # real host: long turns, concurrency, guard ticks, worker kill (~9min)
```

`test:real:soak` is the one that reproduces the field failures. In one run it:

1. drives a multi-minute, tool-heavy turn across host-guard ticks, with a second
   session alive alongside (this is the 2026-11-16 shape: one front, several workers),
2. kills the ACP worker serving a conversation and asserts DSH's retry rebuilds the
   session and finishes the request,
3. waits out the 120s idle TTL, asserts the session was reclaimed and then **resumed
   without replay** (the model must still recall a value from before the reclaim),
4. kills the whole ACP front and asserts a new one is spawned and the conversation
   still answers,
5. runs a research-shaped request (web fetch, file write, read-back, long prose).

## Attachments

ACP prompt blocks carry text and images only, so an uploaded file cannot travel as
bytes. Images are read from the attachment store and sent as base64. Any other file
is forwarded as its **stored absolute path**:

```
[file deck.pptx -> /Users/…/.dsh/attachments/v1/files/ab/abc/deck.pptx] The user attached this file; it exists at that absolute path. Inspect it with a harness tool (e.g. bash) instead of guessing.
```

The model then opens it with the normal tools (unzip, python-docx, python-pptx, …).
Before 5.5.15 the file block degraded to a bare `[file name]`, and the replay path
dropped it entirely — the model could not reach the content and answered that it
could not read files. `test/file-attachment.test.mjs` locks both paths down.

## Model and context (agy 1.5.21)

The current agent build reports one model, `gemini-4-hydrogen` ("Gemini 4 Hydrogen"),
plus `thought_level` values `low|medium|high|xhigh`, and streams
`usage_update {used, size}` for live context occupancy (`size` is 1,048,576). The
adapter adopts the reported size as the route's context window instead of the old
256k default, and forwards the per-turn token usage the prompt result now carries.
`test/context-window.test.mjs` covers both.

Two opt-in scenarios cover the deliverable itself:

- `SOAK_DOC=1` — research via curl, then a 175s gap (the session is reclaimed and
  resumed mid-workflow), then a Python/docx/matplotlib build, verified structurally
  by reopening the file (paragraphs, tables, embedded image).
- `SOAK_ARTIFACT=1` — hands the model a ~2KB build script in one tool call and checks
  the resulting `.docx`; this is also the large-tool-argument path.
- `SOAK_REPEAT_LOSS=1` — kills the session, lets it rebuild, then kills the rebuilt
  session again; a conversation must survive repeated losses, not just one.
- `SOAK_ABORT=1` — cancels a turn mid-flight (the Stop button), then asserts the next
  turns answer normally with no stale tool call leaking in.

Restarting DSH does not throw the chat away: `agy` persists its sessions on the host,
so a new plugin process resumes the same ACP session (no replay) when the history still
matches, and rebuilds with a replay when it does not. Both paths were checked against a
real host by starting a second plugin process on the same session store.

The guard-regression drill used the same harness against a host running the older
guard: run with `SOAK_ROUTE=1 SOAK_EXPECT_GUARD_KILLS=1` (and `SOAK_CHAOS=0`).
The point is that the host is *supposed* to kill workers here; the request must still
complete because the plugin rebuilds. Restore the current guard afterwards.

It refuses to start when another client already owns the route. Trim with
`SOAK_ROUNDS`, `SOAK_SLEEP_S`, `SOAK_SKIP_ROUNDS`, `SOAK_SKIP_RESEARCH`,
`SOAK_LIFECYCLE=0`, `SOAK_DOC=0`, `SOAK_ARTIFACT=0`.
