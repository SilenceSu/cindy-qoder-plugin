# cindy-qoder-plugin

把本机安装的 [Qoder CLI](https://qoder.com) 作为 [Cindy](https://github.com/makecindy/cindy) 任务执行引擎的插件（ACP 转发）。

启用后，Cindy 任务由本机的 Qoder CLI 执行，**消耗 Qoder 订阅额度而非 Cindy AI 额度**，并可直接使用 Qoder 提供的模型（Qwen / Kimi / GLM / DeepSeek 等）。

## 工作原理

插件不实现任何模型逻辑，只做两件事：

1. **引擎发现与状态发布**（`main.js`）：启动及收到刷新事件时检测本机 Qoder CLI、探测可用模型，通过 `PUT /harnesses` 把引擎状态发布给 Cindy；
2. **ACP 字节流转发**（`qoder-acp.cjs`）：每个任务启动时定位 `qodercli`，用独立的 Node 进程运行 `qodercli --acp`，在 stdin/stdout 之间**原样转发 ACP JSON-RPC 字节流**（不做任何解析或改写），退出时确保管道排空、不丢最后一条消息。

```
Cindy ──stdin/stdout──> qoder-acp.cjs ──spawn──> node qodercli.js --acp ──> Qoder 云端
```

## 前置要求

| 依赖 | 说明 |
|---|---|
| Cindy | ≥ 0.1.155 |
| Qoder CLI | `npm install -g @qoder-ai/qodercli`，并在终端运行 `qodercli login` 完成登录 |
| Node.js | ≥ 20.18.1（运行 Qoder CLI 用；Cindy 打包版自带 Node 已禁用外部 JS，会自动寻找系统 Node） |

## 安装

从 [Releases](https://github.com/SilenceSu/cindy-qoder-plugin/releases) 下载 `qoder-x.y.z.cindy`，在 Cindy 中安装；或从源码打包：

```bash
# 打包（.cindy 即 zip 包），产物输出到 release/ 目录
python -c "import zipfile; zipfile.ZipFile('release/qoder-1.0.0.cindy','w',zipfile.ZIP_DEFLATED).write(
  ['ghost.json','main.js','qoder-acp.cjs','settings.html','settings.js','node/worker.cjs','README.md','LICENSE'])"
```

## 发布约定

- 打包成品 `.cindy` **不提交到 git 仓库**：统一放在 `release/` 目录（`.gitignore` 已排除 `release/` 与 `*.cindy`）；
- 发布新版本：更新 `ghost.json` 的 `version` → 打包到 `release/qoder-<version>.cindy` → 提交推送代码 → 打 `v<version>` tag 并推送 → 在 GitHub Releases 上传 `release/` 下的 `.cindy` 安装包作为附件。

安装后打开插件设置页，确认引擎检测为「已安装」并显示模型列表；账号、用量与模型开关在 **Cindy → 设置 → 模型供应商 → Qoder CLI** 中管理。

## 配置

支持以下环境变量（可选）：

| 变量 | 说明 |
|---|---|
| `QODER_CLI_PATH` | 显式指定 `qodercli.js` 文件或 `@qoder-ai/qodercli` 包目录 |
| `QODER_NODE_PATH` | 显式指定用于运行 Qoder CLI 的 node.exe |

CLI 定位顺序：`QODER_CLI_PATH` → `%APPDATA%\npm\node_modules\@qoder-ai\qodercli` → `npm root -g`。

## 已知限制

- 不支持远程 / 客户机工作区（`--cindy-remote-workspace` / `--cindy-guest-workspace`），计划 M4 支持；
- 转发为纯字节流，插件不解析、不改写 ACP 消息，因此 Qoder CLI 本身不支持的特性这里同样不支持。

## 目录结构

```
ghost.json        插件清单（harness 声明、node 工作进程配置）
main.js           电子脑：CLI 检测、模型探测、状态发布（浏览器沙箱）
qoder-acp.cjs     ACP 引擎入口：定位 CLI、启动子进程、字节流转发
node/worker.cjs   Node 工作进程（detect / probeModels / accountStatus 等 RPC）
settings.html/js  设置页：状态展示与手动刷新
```

## License

MIT
