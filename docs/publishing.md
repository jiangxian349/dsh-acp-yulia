# 公开时守住的边界

项目衍生自 MIT 上游 [`angusggsimid/dsh-antigravity-acp`](https://github.com/angusggsimid/dsh-antigravity-acp)，在 GitHub 和 [npm](https://www.npmjs.com/package/dsh-acp-yulia) 公开发布。两种安装方式均使用仓库根目录的 `package.json`，入口指向 `antigravity-acp/`。本机开发可用 `link:` 指到仓库根目录或 `antigravity-acp/`。

许可证是 [MIT](../LICENSE)。

## 不要进仓库的东西

SSH 主机、私钥路径、回环端口、额度桥地址和凭据名只放在 `~/.dsh/antigravity-acp.local.json`。源码没有这些默认值。

不要把私钥、凭据文件、OAuth token 或 `sessions.json` 放进仓库。提交前用 `git grep` 再确认没有主机名、用户目录和具体端口。

## 说明里必须写明的行为

README 要保留这三件事，不要只写成「一个 Gemini 模型」：

- 插件会在远端启动官方 `agy`。
- 它会建立 SSH。
- 它会把工具调用经反向隧道送回运行 DSH 的机器。

## 安装路径

按仓库地址安装时，依赖是 `github:jiangxian349/dsh-acp-yulia`，不要再写成子目录。本机 `link:` 可指向仓库根目录或 `antigravity-acp/`：

```text
github:jiangxian349/dsh-acp-yulia → 仓库根目录
dsh-acp-yulia → <clone> 或 <clone>/antigravity-acp
```

不要把 `antigravity-acp/` 改名或搬走，除非同时改掉 profile 里的 `link:` 和根目录 `package.json` 的入口。只改 profile 的 `package.json` 文本、却不重新安装，插件管理器不会跟着走。

## 发布校验

自 6.0.0 起，Windows x64 发布包用 npm run pack:rust 生成，校验后将同一份 TGZ 分发至 GitHub Release 与 npm。仓库中的源码不带二进制。打包流程见 [RUST.md](../RUST.md)。

- 首次公开发布的 npm 版本为 [5.11.0](https://www.npmjs.com/package/dsh-acp-yulia/v/5.11.0)。发布使用 [GitHub Release](https://github.com/jiangxian349/dsh-acp-yulia/releases/tag/v5.11.0) 中相同的 TGZ。可将从 npm 下载的 TGZ 与该版本的 `SHA256SUMS.txt` 核对。
- `peerDependencies` 先不写。本插件没有直接 `import` `@deepseek-ai/*`，这些依赖由 DSH 在运行时注入。上架插件列表时再按那个列表的要求补。
