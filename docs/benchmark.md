# Terminal-Bench 2.1 evaluation

We completed the baseline on December 12, 2026 and the snapshot run on December 14. [The CSV](terminal-bench-2-1.csv) contains the final valid result for each task in each condition. It includes no prompts, session logs or solutions.

## What the comparison measures

We compared a continuous DSH session with a second continuous session using Context Curator. Both used the same order, task packages, instructions, task images, execution policy, dependency delivery method and per-task time budgets. DSH ran the `sdk-minimal` profile. The foreground model was `deepseek-flash` at maximum reasoning effort and the configured window held 1,048,576 tokens. Both sessions retained access to `context_history` and native compaction.

Each task ran in a separate container while the foreground conversation continued. T opened an independent review session for each snapshot. Of 48 completed reviews, 47 produced edits used by the foreground model. Of those, 26 first took effect on the triggering task and 21 on the next task. The reviewer left the context unchanged once.

Our comparison measures the DSH implementation. The two runs took place on different dates and used different scheduling arrangements. The baseline originally ran alongside another condition for 71 tasks and alone for 18. The snapshot run proceeded alone for all 89. This limits causal conclusions about runtime and success rate.

## Reading the scores

A pass requires a final reward of 1 from the official verifier. When an environment problem affected scoring, we reran the verifier on the saved submission or a reconstruction from the session log. Eleven baseline tasks and five T tasks underwent review. Both runs passed all eleven affected tasks after review. We counted the matched rerun of task 63 once. Its outcome was unchanged.

| Paired outcomes | T passed | T failed |
| --- | ---: | ---: |
| DSH passed | 72 | 2 |
| DSH failed | 7 | 8 |

The nine discordant pairs give an exact two-sided McNemar p-value of 0.1796875. Within each session the outcomes may be dependent. A direct test of fresh-window equivalence would need a matched fresh-session condition, a specified equivalence margin and repeated runs.

[DeepSeek’s official comparison](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash#performance-across-agent-scaffolds-deepswe-v11-and-terminal-bench-21-max-reasoning-effort) reports 90.6% Pass@1 for the original Flash model under DSH Minimal, using three samples per task, max reasoning, a 1M window, a 500-step limit, temperature 1.0 and top-p 0.95. The [1017 model card](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017) reports Terminal-Bench **4.0** with Claude Code. We use the original Flash score only as an external reference for **2.1**.

## Recomputing the table

Columns prefixed `DSH_` describe the baseline. Columns prefixed `T_` describe DSH with Context Curator. The `reviews` and `adoptions` counts refer to the tasks where review and adoption occurred, which can differ.

- Sum `score` and divide by 89 for the success rate. Compute the percentage-point difference before rounding.
- Take the median of `first_input` and `peak_input` separately. Both use foreground API input counts including cached tokens and native compaction requests. Divide each peak by 1,048,576 to reproduce the chart.
- Sum `compactions` for native events and `seconds` for foreground turn time.
- Sum `main_in`, `main_out`, `t_in` and `t_out` across tasks for total token use. The last two columns count background reviews.
- Sum `total_cny` for the estimated cost of final valid trials including associated background calls. Historical retries and rollbacks are excluded. We used the same off-peak CNY rates per million tokens in both runs. Cache hits cost 0.02, uncached input cost 1.00 and output cost 4.00. These are estimates from recorded usage. The figures do not represent a provider invoice.
