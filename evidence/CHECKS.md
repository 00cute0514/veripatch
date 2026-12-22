# Evidence map

The workbench uses a trusted local Git checkout. Each review has a trace ID. The 1440 px review, trace and decision captures follow the same proposal. The decision took place after capture. The raw [OTLP records](review.otlp.jsonl) contain the review root, eleven observed operations, and the later human decision linked to that root.

The first [evaluation](v1.json) records a failed build of the verifier. It ran twelve invariant tests plus the selected regression. The [later evaluation](v2.json) also runs the HTTP integration test. Compare verifier behavior on identical inputs with [the cross-check](comparison.json), which runs both algorithms against the current sample. Do not compare elapsed times across those two snapshots.

The first verifier accepted every modified citation in that cross-check. The replacement accepted none and retained all twelve unmodified proposals. Those are finite mutation tests. Each evaluation row compares the last proposal to a reference, so a corrected proposal can earn full marks. Use the retry count and trace to audit what happened first.

Desktop captures use 1440 by 900 and 1280 by 720. The phone view uses 390 by 844. The browser inspection measured document overflow and also checked child elements with a visible layout box. Scrollable queues, long reviews and expanded rows scroll vertically inside the workspace. Captures use Chromium paint snapshots at scale 1. The approval sheet and backdrop use their original layer order. The screen captures show the local traceAI export and local ai-evaluation results. No hosted dashboard receipt is implied.

## Local verification on 2026-12-22

We measured wall time from command launch through exit on Windows with Node.js 26.13.0, npm 11.20.0 and Python 3.12.15. These are individual runs. The fresh copy used the installed dependencies and had no runtime state before or after the build.

| Command | Result |
| --- | --- |
| `npm run build` | 2.984 s in the project and 3.815 s in the fresh copy. Both exited 0 with two ignored lucide-react directives. |
| `npm run compare` | 1.104 s in the fresh copy, exit 0. The saved 48 rows matched the recorded comparison. |
| `npm test` | 15.014 s on the final test run, exit 0. All 19 tests passed with none skipped. |
| `npm run benchmark` | 26.200 s, exit 0. All four local metrics scored 12/12. Nine cases took two attempts and three took one. |

The loopback responder received two requests for line 7, zero for line 13 before renewed consent and two for line 13 after consent. The responder returned empty proposals to exercise the retry. No paid provider was used. The Vitest parser check used sample summary text.

On the phone layout, changing the policy before approval closed the review. Reindexing restored the review flow. The reviewer then rejected the new proposal. In a separate copy, approval changed one line of the billing file. An external file without a trailing newline showed line 1 on both sides of the edit and blank numbers on the two metadata rows.

The first loads at `/` and `/audit/` fetched the bundled icon with HTTP 200 and recorded no resource errors. The four views at each of the three sizes had zero document overflow. The browser capture command timed out, so we replayed painted layers at their original positions and checked all 20 screenshot tiles at native resolution. The 13 spans in the published trace and the 138 spans in the benchmark run used the service name `veripatch-agent`.
