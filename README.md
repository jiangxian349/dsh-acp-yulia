# dsh-acp-yulia

> **Rust 6.2.0**　Windows x64 请使用本版 Release 的 ZIP 或 TGZ 安装包。直接安装 GitHub 源码会使用 JS 兼容模式，可自行编译原生库。请仅启用一个同名插件，切换后热重载。详见[安装与回退](RUST.md)。

[![Release](https://img.shields.io/github/v/release/jiangxian349/dsh-acp-yulia?label=release)](https://github.com/jiangxian349/dsh-acp-yulia/releases) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) ![Platform: Windows](https://img.shields.io/badge/platform-Windows%20%7C%20SSH-0078D6)

[快速安装](#快速安装) · [核心亮点](#核心亮点) · [可选配置](#可选配置) · [常见问题](#常见问题) · [完整技术文档](docs/project-guide.md) · [更新日志](CHANGELOG.md) · [English](README.en.md)

> **把官方 Antigravity CLI（`agy`）里的 Gemini / Claude 模型直接接入 DeepSeek Harness（DSH），Windows 零配置开箱即用。**  
> 默认在本机启动官方 `agy`。选择 SSH 模式时，插件会建立 SSH 连接，在远端启动 `agy`，通过反向隧道将 DSH 工具调用送回运行 DSH 的机器。

---

## 快速安装

### 安装前准备

1. 已安装并登录官方 Antigravity CLI（在终端运行 `agy login` 完成 Google 登录）。
2. 已安装 DeepSeek Harness（Node.js `>= 20.12.0`）。

### 使用 npm 安装 Release 附件

在准备长期存放插件的目录中运行以下命令，从 GitHub Release 安装本版 TGZ。

```sh
npm install --ignore-scripts --no-audit --no-fund --prefix ./dsh-plugins --save-exact https://github.com/jiangxian349/dsh-acp-yulia/releases/download/v6.2.0/dsh-acp-yulia-6.2.0.tgz
```

在 DSH「设置 → 插件 → 添加插件」中填入 `dsh-plugins/node_modules/dsh-acp-yulia` 的绝对路径，启用并热重载。与下方安装方式任选一种即可。

### 方式一　从 GitHub 安装源码

在终端运行以下命令即可安装到 DSH 桌面版（默认 profile 为 `desktop`）：

```bash
dsh plugin --profile desktop add github:jiangxian349/dsh-acp-yulia
```

如需安装指定 Release 版本：

```bash
dsh plugin --profile desktop add github:jiangxian349/dsh-acp-yulia#v6.2.0
```

> 如果你使用的是其他 profile，把命令里的 `desktop` 替换成你的 profile 名称即可。

### 方式二：在 DSH 桌面端安装

- 打开 DSH **设置 → 插件（Plugins）→ 添加插件（Add plugin）**，填入 `github:jiangxian349/dsh-acp-yulia`。也可以[下载 6.2.0 安装包](https://github.com/jiangxian349/dsh-acp-yulia/releases/download/v6.2.0/dsh-acp-yulia-6.2.0.zip)，解压后选择同时包含 `package.json` 和 `antigravity-acp/` 的目录。
- 也可以直接在 DSH 对话框中让 AI 助手帮你安装：`帮我安装插件 github:jiangxian349/dsh-acp-yulia`。

<details>
<summary>方式三：手动编辑 profile 的 package.json（可选）</summary>

在你的 DSH profile 目录的 `package.json` 中加入：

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

</details>

### 生效方式

安装或更新完成后，在 DSH 的插件管理中**热重载插件**。等待模型列表更新后，在下拉菜单中选择 Gemini 或 Claude。

---

## 核心亮点

| 特性 | 说明 |
| --- | --- |
| **Windows 开箱即用** | 自动识别本机 `agy.exe` / `agy.cmd`，兼容中文与空格路径，无需 Git Bash，零配置直连；同时也保留远端 SSH 路线。 |
| **独立代理，免开系统代理** | 支持独享 Mihomo 节点、借用后台 Clash、自定义代理、直连和自动检测。节点列表可搜索、测速和排序。 |
| **卡死与报错自动修复** | 发消息后默认 45 秒无输出或遇到网络/地区/节点错误时，自动触发诊断修复、切换节点并无感重试，告别干等。 |
| **订阅面板** | 连接诊断和额度常驻。按需展开排查日志、代理设置、模型列表和连接详情。长列表只渲染可见区域及附近节点。 |
| **模型与思考强度自动同步** | 启动时自动向官方 `agy` 探测最新可用模型与思考档位，无需手动维护列表，设置页可一键刷新。 |
| **实时额度显示** | 输入框旁实时显示 5 小时与每周订阅额度，点击徽章即可强制刷新，全程无弹窗打扰。 |
| **长对话更稳** | 默认锁定安全上下文窗口（Gemini 默认 512K 阈值），空闲回收后自动恢复原会话，文件与代码工具始终在本机执行。 |

---

## 选择菜单中的模型

在 **设置 → Antigravity 订阅 → 模型列表** 勾选要在 DSH 模型菜单中显示的模型。操作自动保存，刷新模型或热重载后仍然生效。取消勾选不会切换当前对话，也不会中断工具回传。

首次使用默认全部显示。各线路的同名模型可独立选择。手动筛选后，这条线路新增的模型需要在这里勾选。「清空」会隐藏本插件的全部模型，设置页仍保留完整列表。「全选」恢复自动显示现有和新增模型。

## 可选配置

**默认情况不需要任何配置文件。**

只有当你需要配置多账号/多路线、指定自定义 `agy` 路径、固定静态模型列表，或连接远端 SSH 主机时，才需要复制 [`antigravity-acp.local.example.json`](antigravity-acp.local.example.json) 为 `~/.dsh/antigravity-acp.local.json` 并按需修改（请勿提交个人主机、密钥或令牌）。

最简本机配置示例：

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

<details>
<summary>展开查看常用环境变量与进阶开关</summary>

| 配置 / 环境变量 | 说明 |
| --- | --- |
| `DSH_AGY_DYNAMIC_MODELS=0` 或路线 `staticModels: true` | 关闭动态模型发现，仅使用本地静态 `models` / `modelId` |
| `DSH_AGY_MODELS_TTL_MS` | 模型目录缓存 TTL，默认 `300000` ms |
| `DSH_AGY_STALL_TIMEOUT_MS` | 首响应卡死看门狗超时，默认 `45000` ms（也可在设置页直接调整） |
| `DSH_AGY_REPLAY_BYTES` | 带内提示词预算基准，默认 `160000` 字节（系统提示封顶 `120000`） |
| `DSH_AGY_META_SYSTEM_PROMPT=0` | 禁止向 `_meta` 发送短的 `options.system` |

完整字段、缓存路径与架构细节见 [docs/project-guide.md](docs/project-guide.md)。

</details>

---

## 常见问题

- **连接卡住或工具没有返回，怎么导出日志？**
  在「设置 → Antigravity 订阅 → 诊断与修复」点击「导出详细日志」。请在热重载前操作。桌面版将 `dsh-acp-yulia-logs-*.json` 保存到「下载」文件夹，网页版使用浏览器下载。文件包含版本、连接快照、耗时、错误码和各线路最近 256 条桥接事件。插件接口无响应时会单独保存最近的界面请求记录，并在面板中提示。日志仅保存在本机，排除聊天正文、工具参数与结果、账号、密钥和节点地址。

- **安装后模型列表里看不到 Gemini / Claude？**  
  请确认已在 DSH 中**热重载插件**（仅刷新页面不会加载 Host 侧插件），并在终端执行过 `agy login`。
- **不想开 Windows 系统代理，怎么让插件走代理？**  
  打开 DSH 设置中的插件面板，直接选择「独享 Mihomo」「借用 Clash」或填写自定义 HTTP / SOCKS5 代理地址，即时生效无需重启。
- **之前用过上游 `dsh-antigravity-acp`，切过来需要重新配置吗？**  
  不需要。本插件沿用同一份 `~/.dsh/antigravity-acp.local.json` 与 `~/.dsh/cache/antigravity-acp/`，旧用户可无缝切换。

---

## 开发与文档

本地开发可将 profile 依赖通过 `link:` 指向仓库根目录或 [`antigravity-acp/`](antigravity-acp/)。

```bash
cd antigravity-acp
npm test                # 离线 mock 单元测试（不连官网、不消耗额度）
npm run test:real       # 真实 agy 联调：双会话 + MCP 工具往返
npm run test:real:soak  # 真实环境长时/并发/恢复压测
```

| 文档 | 说明 |
| --- | --- |
| [docs/project-guide.md](docs/project-guide.md) | 完整项目技术文档（架构、代理、诊断修复、上下文与排障） |
| [CHANGELOG.md](CHANGELOG.md) | 全部版本更新记录（当前 **v6.2.0**） |
| [docs/publishing.md](docs/publishing.md) | 公开仓库边界与发布说明 |

---

## 致谢与许可证

- **上游项目**：本插件（`dsh-acp-yulia`）基于开源项目 [`angusggsimid/dsh-antigravity-acp`](https://github.com/angusggsimid/dsh-antigravity-acp)（MIT License，基线提交 `7ea843d`）衍生并面向 Windows 持续维护，完整保留上游 MIT 版权与历史提交记录。
- **架构参考**：独立代理模块为零依赖自研，实现思路参考了 [`apify/proxy-chain`](https://github.com/apify/proxy-chain)（Apache-2.0）、[`oyyd/http-proxy-to-socks`](https://github.com/oyyd/http-proxy-to-socks)（MIT）、[`yuaotian/antigravity-proxy`](https://github.com/yuaotian/antigravity-proxy)（BSD-2-Clause）与 [`Rain-kl/PoolX`](https://github.com/Rain-kl/PoolX)（MIT）。
- **开源协议**：[MIT License](LICENSE)
