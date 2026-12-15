# cindy-qoder-plugin

A Cindy plugin that runs tasks with the locally installed [Qoder CLI](https://qoder.com) as the agent engine (ACP passthrough).

When enabled, Cindy tasks are executed by the local Qoder CLI, consuming **Qoder subscription quota instead of Cindy AI credits**, and can use the models provided by Qoder (Qwen / Kimi / GLM / DeepSeek, etc.).

- Repository: https://github.com/SilenceSu/cindy-qoder-plugin
- Releases: https://github.com/SilenceSu/cindy-qoder-plugin/releases

## Requirements

| Dependency | Notes |
|---|---|
| Cindy | ≥ 0.1.155 |
| Qoder CLI | Either `npm install -g @qoder-ai/qodercli`, or the official Qoder CLI installer (native binary in `~/.qoder/bin/qodercli/`, linked as `~/.local/bin/qodercli`). Then run `qodercli login` in a terminal |
| Node.js | ≥ 20.18.1, **npm installs only** (runs `bundle/qodercli.js`). The official native binary does not need Node |

## Install

Download `qoder-x.y.z.cindy` from [Releases](https://github.com/SilenceSu/cindy-qoder-plugin/releases) and install it in Cindy.

After installation, open the plugin settings page to confirm the engine is detected and models are listed. Account, usage and model toggles are managed under **Cindy → Settings → Model Providers → Qoder CLI**.

## License

MIT

For full details (architecture, configuration, limitations), see the Chinese [README.md](README.md).
