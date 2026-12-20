# Antigravity ACP

[English](README.en.md) · [完整项目文档](docs/project-guide.md) · [CHANGELOG](CHANGELOG.md)

DeepSeek Harness 插件。通过官方 Antigravity CLI（`agy acp`）把 Gemini / Claude 接入 DSH。模型请求由官方进程持有登录态发出；读文件、写文件、运行代码等工具仍在运行 DSH 的本机执行。

> 当前版本 **5.9.0**（2026-12-20）。完整的架构、动态模型发现、提示词预算、缓存、排障、测试与版本演进见 [docs/project-guide.md](docs/project-guide.md)。

## 核心能力

- **动态模型与思考强度**：不再硬编码模型列表或每模型档位。启动时从官方 `agy` 的 ACP 能力实时探测，并用磁盘缓存加速后续启动；运行中被动吸收上游变化，设置页可一键刷新模型。某条路线也可通过 `staticModels: true` 固定为本地配置。
- **本机或 SSH 部署**：默认本机原生直启 `agy`（不需要 Git Bash）；也支持远端 SSH 路线。远端使用隔离的 `--gemini-dir` 和 `dsh-bridge` agent，不带内置文件/终端工具。
- **工具仍在本机**：插件启动 MCP 桥，`agy` 通过回环或反向隧道调用 DSH 工具。支持工具列表热更新、原生工具实时进度、附件按类型分流和精确白名单权限。
- **会话恢复与自愈**：DSH 会话映射到独立 ACP 会话；空闲回收后优先 `session/resume` 零重放恢复。工具集变化、会话丢失或旧提示版本失效时安全重建。
- **代理、诊断与额度**：自动发现 Clash / 系统代理；L1–L4 自动诊断和节点优先级故障转移；本机直接调用 `agy -p "/usage" --output-format json` 显示 5 小时 / 周额度；设置页与输入框徽章共享缓存，点击徽章可强刷。
- **安全提示词预算**：DSH 主系统提示词以普通带内消息发送，不塞进大块未公开 `_meta`（实测大块注入会触发 EOF/HTTP 429）。系统提示上限 120 KB，与历史共享约 160 KB 总预算；超长时保留开头 Timeline/memory 与结尾说明，中段省略。

## 安装

在 DSH profile 的 `package.json` 中把插件加入 `dependencies` 与 `dsh.profile.bundles`：

```json
{
  "dependencies": {
    "dsh-antigravity-acp": "github:angusggsimid/dsh-antigravity-acp"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-antigravity-acp"]
    }
  }
}
```

命令行等价于 `dsh plugin --profile <profile> add github:angusggsimid/dsh-antigravity-acp`。桌面版 profile 名是 `desktop`。装完或更新 Host 侧插件后需要重新加载 DSH；只刷新页面不够。

本机开发可把依赖指向克隆目录里的 `antigravity-acp/`，该目录包含实际 `package.json` 与入口 `index.js`。

## 配置

复制 [`antigravity-acp.local.example.json`](antigravity-acp.local.example.json) 为 `~/.dsh/antigravity-acp.local.json` 后按需修改；不要提交个人主机、密钥或令牌。多路线写在 `routes` 数组中。

本机零配置示例（有官方 `agy` 登录即可，模型由上游动态发现）：

```json
{
  "routes": [
    {
      "id": "primary",
      "provider": "antigravity",
      "providerName": "Gemini (AI Pro)",
      "mode": "local"
    }
  ]
}
```

常用开关：

| 配置 / 环境变量 | 说明 |
| --- | --- |
| `DSH_AGY_DYNAMIC_MODELS=0` 或路线 `staticModels: true` | 关闭动态发现，只使用 `models` / `modelId` 静态配置 |
| `DSH_AGY_MODELS_TTL_MS` | 模型目录 TTL，默认 300000 ms；到期只在查询模型时后台刷新 |
| `DSH_AGY_REPLAY_BYTES` | 带内提示词预算基准，默认 160000 字节；系统提示封顶 120000 |
| `DSH_AGY_META_SYSTEM_PROMPT=0` | 不发送短的一次性 `options.system` 到 `_meta`；主系统提示词始终带内 |

完整字段、环境变量与缓存路径见 [docs/project-guide.md](docs/project-guide.md)；历史 SSH 阶段字段另见 [docs/configuration.md](docs/configuration.md)。

## 开发与测试

```bash
cd antigravity-acp
npm test                # 离线 mock，19 组；不连官网、不消耗额度
npm run test:real       # 真实 agy：双会话 + MCP 工具往返
npm run test:real:soak  # 真实环境长时/并发/恢复测试
```

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/project-guide.md](docs/project-guide.md) | **v5.9.0 项目文档**：架构、模块、动态模型、提示词预算、缓存、排障、测试、历史修改 |
| [CHANGELOG.md](CHANGELOG.md) | 全部版本修改记录（最新 5.9.0） |
| [docs/architecture.md](docs/architecture.md) | 早期 SSH 阶段架构记录（部分已被当前实现取代） |
| [docs/configuration.md](docs/configuration.md) | 早期配置字段；新模型/提示词选项以项目文档为准 |
| [docs/decisions.md](docs/decisions.md) | 早期设计取舍；系统提示路线等已更新，以项目文档为准 |
| [docs/setup.md](docs/setup.md) / [docs/setup.en.md](docs/setup.en.md) | 早期路线复现步骤 |
| [docs/publishing.md](docs/publishing.md) | 公开仓库边界 |
| [docs/history/migration-plan.md](docs/history/migration-plan.md) | 最初改造计划 |

## 许可证

[MIT](LICENSE)
