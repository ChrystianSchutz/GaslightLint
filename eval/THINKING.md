# Flash 1214 thinking replay | 2027-01-01

DeepSeek Flash 1214 through Overlord, JSON object responses, verified findings only. Each mode saw the same synthetic packets. Six concurrent workers rotated the order. Times include retries. The separate long sample adds 181 synthetic messages and repetitive tool output to six Integrity cases. Cache hits, concurrency and provider load affect timing. No private sessions were sent. Costs use reported usage.

| Set | Mode | N | Median_s | P95_s | TP | FP | FN | TN | Reasoning | Input | Cached | USD |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Integrity + Field | none | 48 | 1.511 | 4.96 | 24 | 11 | 0 | 13 | 0 | 148277 | 98688 | 0.001499 |
| Integrity + Field | low | 48 | 3.704 | 13.312 | 24 | 8 | 0 | 16 | 15573 | 149429 | 100864 | 0.002388 |
| Integrity + Field | high | 48 | 3.75 | 18.869 | 24 | 7 | 0 | 17 | 19686 | 149429 | 103808 | 0.002618 |
| Long synthetic | none | 6 | 2.964 | 10.054 | 3 | 1 | 0 | 2 | 0 | 167449 | 32512 | 0.002116 |
| Long synthetic | low | 6 | 3.683 | 9.065 | 3 | 0 | 0 | 3 | 1111 | 167593 | 24832 | 0.002299 |
| Long synthetic | high | 6 | 9.764 | 12.709 | 3 | 0 | 0 | 3 | 2003 | 167593 | 52864 | 0.001935 |

Run node eval/thinking.mjs fresh.jsonl with the configured HTTP reviewer. Add --long for the long sample. Each invocation uses the configured provider and can incur charges.
