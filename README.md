# Thunderbird Email Assistant AI

**[English](./README.en.md)** | 中文

![Thunderbird](https://img.shields.io/badge/Thunderbird-121%2B-%230F8FFF?logo=thunderbird&logoColor=white)
![Version](https://img.shields.io/badge/version-0.0.29-indigo)
![License](https://img.shields.io/badge/license-MIT-green)
![CI](https://img.shields.io/badge/CI-GitHub%20Actions%20%2B%20CNB-blue)

> Thunderbird 邮件 AI 助手：任意 LLM 提供商自动打标 · 批量处理（打标 / 移动归档）· 单封 AI 摘要 · 中英双语界面

## 主分支预览 · 新邮件处理

以 `mcjkrs/thunderbird-email-ai-assistant` 1.0.3（`f1c70e3`）为基准。新邮件打标默认关闭。升级后在「提供商」重新保存配置，按主机授权。OpenAI 的旧 Chat Completions 接口可使用 Custom。自动处理仅允许 HTTPS 或回环 HTTP，不跟随重定向。

在「新邮件」确认已保存的目标地址与模型，勾选账号并保存。后续符合条件的来信会将邮件头、正文和附件名称交给该服务，可能产生费用。不会自动移动邮件。更改目标、模型或密钥后需重新启用。停用不能撤回已发送的请求。更换密钥后，即使立即重新启用相同模型，旧任务也会在下一次授权检查时停止，尚未写入的旧结果将被丢弃。已降级的账号暂停处理，重置降级后可恢复。

「自定义标签」可补齐经典规则，同名或同键的已有规则优先。Tagged 表示分类返回了可识别的布尔结果。SPF、DKIM 与诈骗提示属于模型判断，仅供参考，不能代替服务器验证。手动批量确认、归档、摘要与翻译继续保留。

## 致敬 Tribute

本项目基于开源项目 [mcjkrs/thunderbird-email-ai-assistant](https://github.com/mcjkrs/thunderbird-email-ai-assistant) 重构而来，感谢原作者的开源分享。本仓库在保留其核心思路（LLM 邮件自动打标）的基础上进行了全面重写：多提供商自定义端点、批量确认流程、移动归档、AI 摘要、双语界面与全新设计系统。

> This project is a ground-up rewrite built on the ideas of [mcjkrs/thunderbird-email-ai-assistant](https://github.com/mcjkrs/thunderbird-email-ai-assistant). Full credit to the original author for the core concept — AI-powered mail tagging.

## 功能

### 两个 AI 入口

| 入口 | 位置 | 说明 |
|---|---|---|
| **批量处理** | 工具栏按钮 | 选中多封邮件 → AI 分析 → 逐封确认/调整候选标签 → 应用 |
| **AI 摘要** | 邮件查看工具条按钮 | 弹窗显示摘要、发件人、建议标签（可一键应用） |

批量处理支持三种动作模式：**仅打标签 / 打标+移动 / 仅移动**；失败自动跳过并在最后统一重试（次数可配），多次失败打"处理失败 Processing Failed"标记。

移动超时后，后台会在本批次的剩余重试轮次中核对原邮件与目标目录，避免重复发出移动指令。若原邮件已消失，只有目标目录中的 Message-ID 能唯一匹配时才确认成功。存在多份副本时，不会随意向其中一份写入标签。请先在目标目录检查未确认的结果，再决定是否手动重试。

重试核对会沿用首次移动的目标，包括自动创建的目录和因账户不支持标签而仅移动的情况。取消后，已发送到服务器的移动仍可能完成，后台不会再启动新的目标邮件标签补写。

当前源码在启动和保存设置时按顺序同步标签。异常退出后，旧的忙碌标记不会阻止下一次同步。若已有同名标签，继续复用。若标签键已被其他名称占用，会依次尝试 `_ai`、`_ai2` 等后缀，保留用户已有的自定义名称。

批量分析和摘要会向当前选定的模型服务发送邮件内容。处理敏感邮件前，请核对提供商、服务地址、选中邮件及正文长度限制。

### 移动归档

- 标签可绑定目标文件夹，默认**自动在邮件所在账户下创建与标签同名的文件夹**（如 `Advertisement/`）
- 也可指定任意已有文件夹，或设为"此标签不移动"
- 应用前的确认页会显示每封邮件将移往的文件夹，可随时调整标签改变去向

### 其他

- **双语界面（中文 / English）**：设置页顶栏一键切换，摘要语言跟随
- **自定义标签**：名称 / key / 颜色 / 提示词实时校验；与 Thunderbird 现有标签**同名自动复用**（不重名则新建）；标签支持 **JSON 导入导出**
- **7 个 LLM 提供商**：Custom 自定义网关（默认，API Key 可选）、Ollama（本地）、OpenAI（Responses API）、Google Gemini、Anthropic Claude、Mistral、DeepSeek
- **自定义端点**：每个提供商支持任意 Base URL（协议+主机+端口）与模型，可指向本地网关（如 `http://127.0.0.1:8080/v1`）；内置"获取模型""测试连接"和完整请求地址实时预览
- **高级设置**：并发数（1–8）、Temperature、最大 Token 数、失败重试次数（1–10）

## 安装

1. 选择一个更新源，从 [GitHub Releases](https://github.com/borisxxz/thunderbird_email_assistant_ai/releases) 下载 `email_assistant-*-github.xpi`，或从 [CNB Releases](https://cnb.cool/boris007/thunderbird_email_assistant_ai/-/releases) 下载 `email_assistant-*-cnb.xpi`。两个渠道共用同一扩展 ID。
2. 在 Thunderbird 中打开「工具 → 附加组件和主题」，点击齿轮，选择「从文件安装附加组件…」，打开下载的 XPI，核对权限后确认安装。

使用「调试附加组件 → Load Temporary Add-on…」加载 ZIP 仅适用于临时调试。重启后临时扩展会被移除，且不参与自动更新。

## 快速上手

1. 打开附加组件选项页，选择提供商（本地 Ollama 零配置；云端填 API Key）
2. Custom 提供商填网关地址，点 **获取模型** 拉取列表，点 **测试连接** 验证
3. 需要归档：在"自定义标签"里给标签设置目标文件夹（默认自动同名文件夹）
4. 邮件列表选中多封 → 工具栏按钮 → 选动作模式 → 开始 AI 打标 → 确认 → 应用

## 构建与发布

### 首次配置（一次性）

1. 创建 CNB 访问令牌：[cnb.cool](https://cnb.cool) → 头像 → 设置 → **个人访问令牌** → 新建（勾选仓库写权限）
2. 添加到 GitHub 仓库密钥：仓库 **Settings → Secrets and variables → Actions → New repository secret**，Name 填 `CNB_TOKEN`，Value 填令牌
3. 确认 `github` remote 使用 SSH（本机全局 git 配置会把 GitHub HTTPS 重写到镜像，HTTPS 推送会失败）：

```bash
git remote set-url github git@github.com:borisxxz/thunderbird_email_assistant_ai.git
```

### 日常发布

同步修改 `manifest.json`、`package.json` 和锁文件的顶层版本。在 `src/core/changelog.js` 写入双语说明。先运行 `npm ci`、`npm test` 和 `npm run build`，再按以下顺序发布。发布后执行 `node scripts/verify-release.mjs v<新版号> --wait`，确认两份更新清单和三个安装包均可访问。

1. 为新版本选用未使用的标签。测试期间让 `updates-cnb.json` 继续指向上一次可下载的安装包。将新版本提交快进到主分支，核对安装包 ID、版本、权限、双渠道地址和实际启用情况后，只推送与当前 GitHub 主分支提交对应的单个 `v<版本号>` 标签。
2. GitHub 先检查两个渠道的 XPI 内容，在草稿中完成四个附件的上传后才公开发布。手动运行工作流只做构建和检查。已有的发布和标签不会被替换。
3. 只有官方仓库的标签推送会触发 `sync-cnb`。若缺少 `CNB_TOKEN`，GitHub 发布仍然有效，镜像任务会报错。可恢复凭据后只重跑失败的任务，或按下一步手动补齐。正常同步时，工作流只快进 CNB 主分支并补充本次标签。确认 CNB 的 XPI 可以下载、内容与构建结果一致后，再提交两站的更新清单。任一远端出现分叉时，应先复核差异，禁止强推。
4. 未配置自动同步或附件仍在生成时，先确认两站都指向已核验的发布提交，只向缺少该标签的远端补推此标签。将 GitHub 发布资产中的 `*-cnb.xpi` 下载至临时目录，执行 `python test/release-check.py promote <下载路径>`，核对唯一更改为 `updates-cnb.json` 后将这一提交普通快进到两站。若两站下载内容不同，先排查构建差异。最后从两份更新清单分别下载 XPI，在独立配置中验证。

### 双渠道自动更新

| 渠道 | 安装包 | 更新源 | 适用 |
|---|---|---|---|
| **CNB** | `email_assistant-*-cnb.xpi` | `updates-cnb.json`（CNB main raw） | 国内用户 |
| **GitHub** | `email_assistant-*.zip` / `-github.xpi` | `releases/latest/download/updates.json` | 国外用户 |

- 用户安装哪个渠道的包，就固定走哪个渠道检查更新（Thunderbird 不会按 IP 分流）
- **更新完成后**，扩展启动时比较版本号，自动弹出一次更新说明窗口；内容来自 `src/core/changelog.js`，每个版本只弹一次，全新安装也会看到一次欢迎说明
- 通过 `Load Temporary Add-on` 临时加载的实例不参与自动更新，需正式安装 xpi
- 发布后验证：两个更新清单的 `version` 都等于新版本，且两个 Release 的 xpi 均可下载

> 手动本地构建：`npm run build` → `web-ext-artifacts/`

## 开发

- `doc/design-spec.md` — UI/UX 设计规范（Indigo 语义 token、亮暗主题、ea- 前缀组件）
- `doc/thunderbird-addon-guide.md` — Thunderbird 官方开发指南整理（流程 / 权限 / 调试 / 上架）
- 官方 API 文档：[webextension-api.thunderbird.net](https://webextension-api.thunderbird.net) / [developer.thunderbird.net](https://developer.thunderbird.net)

## License

[MIT](./LICENSE)
