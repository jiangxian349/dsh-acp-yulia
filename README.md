# dsh-acp-yulia（Antigravity ACP）

[English](README.en.md) · [完整项目文档](docs/project-guide.md) · [CHANGELOG](CHANGELOG.md)

面向 Windows 开箱即用的 DeepSeek Harness（DSH）插件，通过官方 Antigravity CLI（`agy acp`）将 Gemini / Claude 模型接入 DSH。模型请求由官方进程持有登录态发出；读文件、写文件、运行代码等工具仍在运行 DSH 的本机执行。

> 当前版本 **5.10.2**（2026-12-21）。完整的架构、动态模型发现、独立代理、自动诊断修复、提示词预算、缓存、排障与版本演进见 [docs/project-guide.md](docs/project-guide.md)。

## 上游声明与致谢

- **上游项目**：本插件（`dsh-acp-yulia`）基于开源项目 [`angusggsimid/dsh-antigravity-acp`](https://github.com/angusggsimid/dsh-antigravity-acp)（MIT License，基线提交 `7ea843d` / v5.5.x）衍生并持续维护，完整保留上游 MIT 版权与历史提交记录。
- **本衍生版主要增强（Windows 优先）**：零配置 Windows 本机原生直启 `agy`（含 `.cmd` / 中文空格路径 / 自定义安装目录兼容）、免开系统代理的插件独立代理（独享隔离 Mihomo 内核 / 借用 Clash / 自定义 HTTP & SOCKS5 / 直连热切换）、消息无响应看门狗与 L1–L4 自动诊断修复、动态模型与思考强度发现、逐 step 用量差分与上下文窗口锁定、ACP 原生 `/usage` 零弹窗额度读取、中文化设置页与报错指引，以及全链路换机可移植性加固。
- **协议与架构参考**：独立代理模块为零依赖自研，实现思路参考了 [`apify/proxy-chain`](https://github.com/apify/proxy-chain)（Apache-2.0）、[`oyyd/http-proxy-to-socks`](https://github.com/oyyd/http-proxy-to-socks)（MIT）、[`yuaotian/antigravity-proxy`](https://github.com/yuaotian/antigravity-proxy)（BSD-2-Clause）与 [`Rain-kl/PoolX`](https://github.com/Rain-kl/PoolX)（MIT），对应出处已在源码文件头注明。

## 核心能力

- **动态模型与思考强度**：不再硬编码模型列表或每模型档位。启动时从官方 `agy` 的 ACP 能力实时探测，并用磁盘缓存加速后续启动；运行中被动吸收上游变化，设置页可一键刷新模型。某条路线也可通过 `staticModels: true` 固定为本地配置。
- **Windows 零配置本机直启（兼容 SSH）**：默认零配置本机原生直启 `agy.exe` / `agy.cmd`（无需 Git Bash、兼容中文与空格路径、支持自定义 `agyBinary`）；也保留远端 SSH 路线支持。隔离 `--gemini-dir` 与 `dsh-bridge` agent，不干扰系统原有 CLI 配置。
- **工具仍在本机**：插件启动 MCP 桥，`agy` 通过回环或反向隧道调用 DSH 工具。支持工具列表热更新、原生工具实时进度、附件按类型分流和精确白名单权限。
- **独立代理、自动诊断与额度**：内置本地中转网关支持 4 档独立代理模式（独享 Mihomo 节点 / 借用后台 Clash / 自定义 HTTP & SOCKS5 / 直连）零重启热切换，免开 Windows 系统代理；默认 45 秒首响应无输出看门狗 + 报错触发 L1–L4 自动诊断修复与单次无感重试；优先通过常驻 ACP `/usage`（零弹窗）显示五小时/周额度，点击输入框徽章可强刷。
- **会话恢复与上下文保护**：DSH 会话映射到独立 ACP 会话，空闲回收后优先 `session/resume` 零重放恢复；逐 step 差分上报 token 用量并锁定上下文窗口上限，拦截 429/5xx 软错误避免破坏摘要压缩。
- **安全提示词预算**：DSH 主系统提示词以普通带内消息发送，不塞进大块未公开 `_meta`（实测大块注入会触发 EOF/HTTP 429）。系统提示上限 120 KB，与历史共享约 160 KB 总预算；超长时保留开头 Timeline/memory 与结尾说明，中段省略。

## 安装

在 DSH profile 的 `package.json` 中把插件加入 `dependencies` 与 `dsh.profile.bundles`：

```json
{
  "dependencies": {
    "dsh-acp-yulia": "github:jiangxian349/dsh-acp-yulia"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-acp-yulia"]
    }
  }
}
```

命令行等价于 `dsh plugin --profile <profile> add github:jiangxian349/dsh-acp-yulia`。桌面版 profile 名是 `desktop`。装完或更新 Host 侧插件后需要重新加载 DSH；只刷新页面不够。

本机开发可把依赖 `link:` 指向仓库根目录或 `antigravity-acp/`。插件与上游沿用同一份本机私有配置文件 `~/.dsh/antigravity-acp.local.json` 与缓存目录 `~/.dsh/cache/antigravity-acp/`，旧用户切换过来无需重新配置。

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
npm test                # 离线 mock，27 组；不连官网、不消耗额度
npm run test:real       # 真实 agy：双会话 + MCP 工具往返
npm run test:real:soak  # 真实环境长时/并发/恢复测试
```

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/project-guide.md](docs/project-guide.md) | **v5.10.0 项目文档**：架构、模块、动态模型、独立代理、自愈诊断、提示词预算、缓存、排障与测试 |
| [CHANGELOG.md](CHANGELOG.md) | 全部版本修改记录（最新 5.10.2） |
| [docs/architecture.md](docs/architecture.md) | 早期 SSH 阶段架构记录（部分已被当前实现取代） |
| [docs/configuration.md](docs/configuration.md) | 早期配置字段；新模型/提示词选项以项目文档为准 |
| [docs/decisions.md](docs/decisions.md) | 早期设计取舍；系统提示路线等已更新，以项目文档为准 |
| [docs/setup.md](docs/setup.md) / [docs/setup.en.md](docs/setup.en.md) | 早期路线复现步骤 |
| [docs/publishing.md](docs/publishing.md) | 公开仓库边界 |
| [docs/history/migration-plan.md](docs/history/migration-plan.md) | 最初改造计划 |

## 许可证

[MIT](LICENSE)
