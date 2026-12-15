# cindy-qoder-plugin

把本机安装的 [Qoder CLI](https://qoder.com) 作为 [Cindy](https://github.com/makecindy/cindy) 任务执行引擎的插件（ACP 转发）。

**GitHub 仓库：** https://github.com/SilenceSu/cindy-qoder-plugin

启用后，Cindy 任务由本机的 Qoder CLI 执行，**消耗 Qoder 订阅额度而非 Cindy AI 额度**，并可直接使用 Qoder 提供的模型（Qwen / Kimi / GLM / DeepSeek 等）。

## 工作原理

插件不实现任何模型逻辑，只做两件事：

1. **引擎发现与状态发布**（`main.js`）：启动及收到刷新事件时检测本机 Qoder CLI、探测可用模型，通过 `PUT /harnesses` 把引擎状态发布给 Cindy；
2. **ACP 字节流转发**（`qoder-acp.cjs`）：每个任务启动时定位 `qodercli`，启动 `qodercli --acp`（npm 形态用独立 Node 进程运行 `bundle/qodercli.js`，官方安装器的原生形态直接执行），在 stdin/stdout 之间按行转发 ACP JSON-RPC 字节流：仅对命中分类的 error 响应注入 `error.data._meta.cindy` 错误分类元数据、对被 qodercli 包装成通用元工具的 MCP 工具调用做「还原」（真实工具名与顶层参数），其余消息原字节透传；退出时确保管道排空、不丢最后一条消息。远程工作区模式下（`--cindy-remote-workspace`）本次启动禁用全部内置工具，并让 agent 在空临时目录中启动。

```
Cindy ──stdin/stdout──> qoder-acp.cjs ──spawn──> qodercli --acp ──> Qoder 云端
```

## 前置要求

| 依赖 | 说明 |
|---|---|
| Cindy | ≥ 0.1.155 |
| Qoder CLI | 二选一：① `npm install -g @qoder-ai/qodercli`；② Qoder 官方 CLI 安装器（把原生可执行文件装到 `~/.qoder/bin/qodercli/` 并链接到 `~/.local/bin/qodercli`）。安装后在终端运行 `qodercli login` 完成登录 |
| Node.js | ≥ 20.18.1，**仅 npm 形态需要**（运行 `bundle/qodercli.js`；Cindy 打包版自带 Node 已禁用外部 JS，会自动寻找系统 Node）。官方安装器的原生二进制不需要 Node |

## 安装

从 [Releases](https://github.com/SilenceSu/cindy-qoder-plugin/releases) 下载 `qoder-x.y.z.cindy`，在 Cindy 中安装；或从源码打包：

```bash
# 打包（.cindy 即 zip 包，版本号自动取 ghost.json），产物输出到 release/ 目录
python3 - <<'EOF'
import json, zipfile
files = ['ghost.json','main.js','qoder-acp.cjs','settings.html','settings.js',
         'node/worker.cjs','README.md','README.en.md','LICENSE','assets/icon.png']
v = json.load(open('ghost.json'))['version']
with zipfile.ZipFile(f'release/qoder-{v}.cindy', 'w', zipfile.ZIP_DEFLATED) as z:
    for f in files:
        z.write(f, f)
EOF
```

## 发布约定

- 打包成品 `.cindy` **不提交到 git 仓库**：统一放在 `release/` 目录（`.gitignore` 已排除 `release/` 与 `*.cindy`）；
- 发布新版本：更新 `ghost.json` 的 `version` → 打包到 `release/qoder-<version>.cindy` → 提交推送代码 → 打 `v<version>` tag 并推送 → 在 GitHub Releases 上传 `release/` 下的 `.cindy` 安装包作为附件。

安装后打开插件设置页，确认引擎检测为「已安装」并显示模型列表；账号、用量与模型开关在 **Cindy → 设置 → 模型供应商 → Qoder CLI** 中管理。

## 配置

支持以下环境变量（可选）：

| 变量 | 说明 |
|---|---|
| `QODER_CLI_PATH` | 显式指定 CLI 入口：原生可执行文件、`qodercli.js`，或 `@qoder-ai/qodercli` 包目录 |
| `QODER_NODE_PATH` | 显式指定用于运行 npm 版 `qodercli.js` 的 node.exe（原生形态无需设置） |

CLI 定位顺序（两种发行形态都会识别）：

1. `QODER_CLI_PATH`
2. `PATH` 上的 `qodercli`（npm 的 shim 会解符号链接回 `qodercli.js`；`~/.qoder/entry/qoder` 这种分发脚本会被跳过）
3. 官方安装器固定位置：`~/.local/bin/qodercli`、`~/.qoder/bin/qodercli/qodercli`、`/usr/local/bin/qodercli`、`/opt/homebrew/bin/qodercli`（Windows 为 `%LOCALAPPDATA%\Qoder\bin\qodercli.exe` 等）
4. `%APPDATA%\npm\node_modules\@qoder-ai\qodercli`
5. `npm root -g` + `@qoder-ai/qodercli/bundle/qodercli.js`

判定依据是文件头魔数：`'bin'`（PE / ELF / Mach-O 原生可执行文件，直接 spawn）与 `'js'`（`qodercli.js`，用 Node 运行）。

## 已知限制

- 同账号远程工作区（`--cindy-remote-workspace`）：已支持。Cindy 同账号远程任务的项目文件在另一台电脑上，本机只贡献应用、登录与额度；引擎入口在本次启动禁用 Qoder CLI 的全部内置工具（`--tools ""`，不触碰用户全局配置），并让 agent 在空临时目录中启动、任务结束后清理；若检测到内置工具调用会立即终止任务（fail-closed）。任务改用 Cindy 在 session/new 中传入的 MCP 工具操作远程文件；
- 跨账号 guest 工作区（`--cindy-guest-workspace`）：v1 不支持，传入即以非零退出码失败；
- ACP 转发按行处理：仅对命中分类的 error 响应注入 `error.data._meta.cindy`（`usage-limit` / `auth-required` / `overloaded`）、对 qodercli 包装的 MCP 工具调用做还原，其余消息原字节透传，因此 Qoder CLI 本身不支持的特性这里同样不支持。

## 目录结构

```
ghost.json        插件清单（harness 声明、node 工作进程配置、图标）
assets/icon.png   插件图标（Qoder 官方 logo，取自 qoder.com 站点引用的官方资源）
main.js           电子脑：CLI 检测、模型探测、状态发布（浏览器沙箱）
qoder-acp.cjs     ACP 引擎入口：定位 CLI、启动子进程、字节流转发（含远程工作区模式与错误分类）
node/worker.cjs   Node 工作进程（detect / probeModels / usage / accountStatus 等 RPC）
settings.html/js  设置页：状态展示与手动刷新
```

## License

MIT
