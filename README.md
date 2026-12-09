# Codex Without Waiting for Compaction — Context Curator

**不再等待压缩。** T（Context Curator）在 Codex 长会话中提前审查旧上下文，合适时把完整的历史交互从后续模型请求中移出。

T is a local gateway for Codex on Windows. It reviews eligible older exchanges in the background as context grows. When Codex sends a subsequent request, the gateway checks that the review still applies to the current task and removes the selected exchanges from the outgoing model input. The original chat remains available in Codex, and the panel provides search over archived evidence.

- Trigger reviews at context-occupancy watermarks or after enough cumulative context exposure.
- Inspect per-chat context occupancy and review activity over the same trailing 20, 50, or 100 requests.
- Use Codex's native compaction path when needed. Under context pressure the gateway can briefly wait for an applicable review before forwarding the request.

## Run on Windows

1. Install Node.js 22.13 or newer and sign in to the Codex desktop app with ChatGPT. Download and extract the Windows ZIP from [Releases](https://github.com/strongterman-hub/codex-without-waiting-for-compaction/releases/latest).
2. Double-click `Context Curator.exe` to start the gateway and open the panel. From a source checkout you can instead run `node gateway.mjs 16839` and open the [local panel](http://127.0.0.1:16839/curator).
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

## Terminal-Bench 2.1

In this historical experiment, each arm of DeepSeek Harness (DSH `0.2.2-rc.5`) kept one continuous session across the same ordered sequence of 89 [Terminal-Bench 2.1](https://www.tbench.ai/news/terminal-bench-2-1) tasks. Both arms used **DeepSeek-V4.1-Flash-1017** at max reasoning through the official `deepseek-flash` API. The treatment enabled the earlier T implementation with an exposure threshold of 7.2. [DeepSeek model documentation](https://api-docs.deepseek.com/quick_start/pricing/)

| Metric | DSH | DSH + T |
| --- | ---: | ---: |
| Tasks passed | 74/89 (83.1%) | 77/89 (86.5%) |
| Native DSH compaction events | 8 | 0 |
| Median peak foreground input per task | 509,540 tokens | 194,456 tokens |
| Total foreground input, including cached input | 1,005,784,670 tokens | 431,205,545 tokens |
| Foreground model requests, including native compaction calls | 2,361 | 3,093 |
| **Final settled model cost for the full run** | **¥82.83** | **¥71.64** |

The final totals use settled usage at the run's recorded rates and cover all logged attempts, including background T review. Other metrics cover the 89 matched tasks.

Six tasks passed only with T and three passed only without it. These figures describe the historical DSH run. An audit found that T read already-finalized verifier outcomes at two positions, so later tasks may have been affected and the pass-rate difference does not establish a causal effect. This Codex release has been checked for request-level context removal and has yet to be evaluated on the full benchmark.

## Verify

Run `node --test runtime.test.mjs` for the offline tests. Once the provider is registered and the gateway is running, `node .\verify-desktop.mjs $codex --full --native` runs a synthetic Codex verification with live model requests.

The shared review module is vendored from `dsh-context-curator` with its [MIT notice](vendor/dsh-context-curator/LICENSE).
