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

## TrajectDB integration verification on 2026-12-23

We embedded Future AGI's official `trajectdb.wasm` (`1.12.0-edge`, Apache-2.0) alongside the TrajectDB v1.12 built-in SQL schema (`spans`, `traces`, `scores`, `branches`, `checkpoints`, `memories`, `memory_edges`, `query_log`) in `node:sqlite`, wired step-level CoW branching, read-only SQL/ATQL querying, and the Failure-to-Memory Guardrail loop across backend, CLI (`cli/traject.mjs`), and React UI (`web/traject.jsx`).

| Command | Result |
| --- | --- |
| `npm run build` | `1.86 s` Vite build (`tsc -p sample-enterprise-repo && vite build web`), exit 0. |
| `npm run compare` | `1.013 s`, exit 0 (`total=36`, `v1=36`, `v2=0`, `controls=12`). |
| `npm test` | `41.046 s`, exit 0. All `24/24` tests passed (`19` existing + `5` TrajectDB persistence, SQL/ATQL, CoW branching, memory guardrail, CLI/API tests). |
| `npm run benchmark` | `27.285 s`, exit 0. Future AGI `ai-evaluation` scored `12/12` across all four metrics and persisted `12` traces, `138` spans, `84` scores, and `9` learned memories into `.veripatch/trajectdb.sqlite` and `.veripatch/trajectdb.tdb`. |
| Headless Playwright 3-viewport & route audit | `/` and `/audit/` both recorded `0` console errors, `0` page errors, and `0` failed requests. All `21/21` view/viewport combinations (`Review`, `Trace`, `TrajectDB-Explorer-Diff`, `TrajectDB-SQL`, `TrajectDB-Memory`, `Review-Guardrail`, `Evaluations` at `1440x900`, `1280x720`, `390x844`) measured `x=0`, `y=0`, `overflow=[]`. |

Captured TrajectDB query, ATQL, CoW branch diff (`0 B copied`, `4 shared prefix steps`, `1 -> 0` hallucinations, `0% -> 100%` first-pass citation), and memory guardrail interception outputs are stored in [evidence/trajectdb.json](trajectdb.json). All updated desktop captures were inspected as native `1:1` tiles via `slice_1to1.py`.
