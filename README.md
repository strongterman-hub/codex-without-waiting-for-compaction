# Codex Without Waiting for Compaction — Context Curator

**不再等待压缩。** 上下文管家（T）在本机网关后台审查会话，保留当前任务所需的指令与证据，把不再需要的步骤或旧对话移出后续请求。原始聊天保留在 Codex 中。

**一个会话连续做完 89 道题，通过率接近每题新开窗口的公开成绩。** 在 Terminal-Bench 2.1 上，DSH + T 通过了 **79/89（88.76%）**，连续运行的原生 DSH 通过了 74/89（83.15%）。[DeepSeek 官方公布的 DSH Minimal 成绩](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash#performance-across-agent-scaffolds-deepswe-v11-and-terminal-bench-21-max-reasoning-effort)为 **90.6%**，相差约 **1.84 个百分点**。两次评测的模型版本和采样方式不同，分数接近还不能证明两种做法等效。

**评测范围**　上述结果来自 [DSH 插件](https://github.com/strongterman-hub/dsh-without-waiting-for-compaction)。Codex 网关共用审查规则和校验代码，尚未单独跑这组评测。

## How the gateway works

The Windows gateway reviews snapshots in the background. It checks source identities again before filtering a full Codex request. New messages stay in the request even when a review spans two user turns. Offloading adds no summaries, reminders or retrieval references.

- A review can select an old exchange or a complete step with all its tool results. The current instruction, cited goal evidence, newest complete step and final group stay visible.
- The gateway keeps host instructions and skips unsupported or incomplete tool groups. It forwards requests that rely on a server-side conversation or a previous response ID without editing them.
- The panel shows per-chat occupancy, review events and estimated usage. Review triggers default to 30% occupancy or 7.2 windows of cumulative exposure. At the pressure threshold the gateway can wait for a review. Codex retains its native compaction path.

## Run on Windows

1. Install Node.js 22.13 or newer and sign in to the Codex desktop app with ChatGPT. Download and extract the Windows ZIP from [Releases](https://github.com/strongterman-hub/codex-without-waiting-for-compaction/releases/latest).
2. Double-click `Context Curator.exe` to restart the existing T gateway or start a fresh one, then open the panel. From a source checkout you can instead run `node gateway.mjs 16839` and open the [local panel](http://127.0.0.1:16839/curator).
3. In PowerShell, from the extracted folder, register the provider and history MCP server. The bundled Codex runtime is used as a fallback when `codex.exe` is absent from `PATH`.

   ```powershell
   $codex = (Get-Command codex.exe -ErrorAction SilentlyContinue).Source
   if (-not $codex) {
     $app = Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1
     if (-not $app) { throw 'Install Codex or set $codex to the path of codex.exe.' }
     $codex = Join-Path $app.InstallLocation 'app\resources\codex.exe'
   }
   node .\verify-desktop.mjs $codex --full --register
   ```

4. To use T for new chats by default, set the top-level `model_provider = "t_context_curator"` in `%USERPROFILE%\.codex\config.toml`, before the first TOML table. Replace an existing top-level `model_provider` entry if present. Restart Codex and start a new chat. To restore the standard provider for new chats, set `model_provider = "openai"`. [Codex configuration](https://developers.openai.com/codex/config-reference)

The gateway listens on `127.0.0.1` and sends authenticated Codex requests to OpenAI. Eligible exchange text and per-chat settings are stored locally in `%LOCALAPPDATA%\CodexContextCurator\curator.sqlite`. Keep the gateway running while using the T provider. The included launcher is unsigned and can be built from source with `powershell -File .\build-launcher.ps1`.

### Upgrading from 0.1

Extract the new ZIP into the existing installation folder and run `Context Curator.exe` to restart the gateway. Keeping the same folder preserves the registered MCP path. Restart Codex to load the updated MCP server.

**独立快照（按步骤）** is the default under **高级设置 → 审查模式**. Saved per-chat or global mode choices still apply. The earlier two-stage and unified modes remain available. Snapshot reviews can use only `context_history`. The optional project directory applies to the two older modes. Review requests use the configured Codex model and count toward usage.

## Terminal-Bench 2.1 · DSH implementation

These measurements come from the [DSH plugin](https://github.com/strongterman-hub/dsh-without-waiting-for-compaction). We have not benchmarked the Codex gateway on this suite.

**One continuous DSH session came within 1.84 percentage points of DeepSeek’s published per-task result.** The [official model card](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash#performance-across-agent-scaffolds-deepswe-v11-and-terminal-bench-21-max-reasoning-effort) reports **90.6% Pass@1** for the original DeepSeek-V4.1-Flash with DSH Minimal, max reasoning and three samples per task. Our runs used [DeepSeek-V4.1-Flash-1017 via `deepseek-flash`](https://api-docs.deepseek.com/quick_start/pricing/) at `max`. We did not run a matched fresh session for each task, so the similar scores do not establish equivalence.

We ran all 89 [Terminal-Bench 2.1](https://www.tbench.ai/news/terminal-bench-2-1) tasks in the same order twice, once per condition. Each task had its own container. The foreground agent kept the conversation across tasks. Both runs used DSH `0.2.2-rc.5` with the `sdk-minimal` profile and native compaction enabled. The T run used `snapshot-v1` with a 30% initial watermark and 7.2 cumulative exposure.

| Metric | DSH | DSH + T |
| --- | ---: | ---: |
| Tasks passed | 74/89 (83.15%) | **79/89 (88.76%)** |
| Native compactions | 6 | **0** |
| Median first input per task | 437,043 tokens | 116,704 tokens |
| Median peak input per task | 479,129 tokens | **181,294 tokens** |
| Total foreground time | 9 h 41 min 20 s | 10 h 09 min 13 s |
| Total input and output tokens | 837.77 million | 379.65 million |
| Estimated API cost | CNY 31.91 | CNY 35.15 |

T lowered peak input on **86 of 89 tasks**. The median fell by **62.16%**. Background reviews cost CNY 8.06, more than the CNY 4.81 saved on foreground requests. Total tokens fell by 54.68% while estimated cost rose by 10.16%.

![Peak foreground input as a share of the 1,048,576-token window. Triangles mark DSH compactions at tasks 17, 32, 45, 56, 72 and 78.](docs/terminal-bench-2-1-context-occupancy.png)

Seven tasks passed only with T and two only with DSH, a net gain of five (+5.62 percentage points). With one continuous run per condition, earlier tasks can influence later ones. The paired difference was not statistically significant in an exploratory two-sided exact McNemar test (p = 0.180).

[Per-task results (CSV)](docs/terminal-bench-2-1.csv) · [Protocol, scoring and cost calculation](docs/benchmark.md)

## Verify

Run `node --test` for offline checks. With a registered provider and running gateway, `node .\verify-desktop.mjs $codex --full --native` runs a separate synthetic verification using live model requests.

The shared review rules, schedule and validators come from [DSH Context Curator](https://github.com/strongterman-hub/dsh-without-waiting-for-compaction/tree/v0.2.0) under its [MIT license](vendor/dsh-context-curator/LICENSE).
