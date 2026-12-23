# VeriPatch verification on 2026-12-23

## One review and its branch

[Review](screenshots/review.png), [Trace](screenshots/trace.png), and the [approval sheet](screenshots/approval.png) show the same MER-210 proposal. The [OTLP export](review.otlp.jsonl) contains the root and 12 operations for `e5b9be3901f74717a651347ccf0e5021`. The last operation is the pending human gate. The original suite passed 13 tests and failed one in 487 ms. The patched suite passed all 14 in 403 ms. These are child process times. The spans also include setup and cleanup.

The [capture record](trajectdb.json) links the source, fork, guarded review, browser checks, and image digests.

| Observation | Measurement |
| --- | --- |
| [Strict branch](screenshots/trajectdb-branch-diff.png) | Branch `br_62ad9e33b7e4` resumed at step 4 and produced trace `b74c7bbaf7e5491b8b5df8e9f4765ca6`. |
| Restored work | Steps 0 through 3 retained their span IDs, inputs, and outputs. TrajectDB Edge reported 4 reused conversation turns and 1,382 bytes added by message ingestion. File copy volume was unmeasured. |
| Review outcome | The branch needed 10 steps and one proposal. The original needed 12 steps and two proposals. Incorrect citations fell from one to zero. First-pass verification rose from 0% to 100%, a gain of 100 percentage points. |
| Runtime scores | The local composite was 100% for both final proposals. Local trajectory quality rose from 80% to 100%. The evaluator was `veripatch-local-v2`. |
| [SQL console](screenshots/trajectdb-sql.png) | Before the guarded review, failed citations returned 1 row and policy pass rates returned 2 rows. |
| [Guarded repeat](screenshots/review-memory-guardrail.png) | Trace `4db538bbcfad49abb99d7ad0fdb7a5dd` used the MER-210 warning once. The first proposal passed verification. This repeat has its own suite timings. |

Project counts grew from 1 trace and 12 steps to 3 traces and 33 steps. The WASM node and byte counters cover the entire store, including a separate warm-up project. The screenshots show one browser session. The Evaluations tab reads the separate benchmark below.

## Verification commands

Use the [setup instructions](../README.md) with `VP_OFFLINE=1`. Point `VP_STATE_DIR` and `TRAJECTDB_DIR` at the same new directory for each independent run.

| Command | Result |
| --- | --- |
| `npm run build` | TypeScript and Vite exited 0. Vite ignored two `use client` directives from lucide-react. |
| `npm run compare` | The [comparison](comparison.json) supplied 36 altered citations and 12 clean controls. The first verifier accepted 36 altered claims. The current verifier accepted none and retained all 12 controls. |
| `npm test` | Two consecutive runs passed 31 of 31 tests each in 67.031 s and 76.243 s according to the Node test runner. Neither run skipped a test. |
| `npm run benchmark` | [Python ai-evaluation](v2.json) scored faithfulness, groundedness, compliance, and patch test pass rate at 12/12 each. Nine cases needed a retry. Three passed on the first attempt. |

The benchmark stored 12 traces, 138 operation spans, and 9 memories. The 132 score rows comprise 48 Python results tagged `Future AGI / ai-evaluation` and 84 runtime values tagged `veripatch-local-v2`. All 138 SQLite start and end timestamps matched OTLP by trace and span ID. No sequential trace pair overlapped. For `LLM -> GUARDRAIL(ERROR) >> LLM`, the SQLite sequence matcher found nine traces and the WASM matcher found zero.

The [historical evaluation](v1.json) predates the HTTP integration test. Use the paired mutation comparison for verifier behavior. Neither sample estimates performance on other repositories.

## Regression checks

[TrajectDB tests](../tests/trajectdb.test.mjs) exercise live CLI and loopback HTTP requests, including a model responder that repeats the wrong line. They check the request body with the guard off, project isolation, consent, blocked reviews, promotion, decisions, and status codes before streaming. No hosted model or paid judge ran. A separate read of the native span export confirmed one human decision each for approval, rejection, and a blocked write. The three final heads each reconstructed 13 turns ending in the recorded decision.

A late fork at step 11 emitted only the human gate. Another test changed a saved result and confirmed the shared prefix stopped before the change. A server and CLI writing to one directory retained all three conversation heads. Repeating the test on a benchmark copy raised the native span count from 150 to 157 after the CLI branch and to 170 after the server review. A new reader reconstructed all 14 heads after shutdown. Closing a stale reader preserved the snapshot bytes and modification time. Truncating a test snapshot by 20 bytes stopped loading and preserved both the file and a byte-identical backup.

A separate migration check converted integer timestamps in a copy of the previous schema. It preserved all original fields across 32 spans, 32 checkpoints, 21 scores, two branches, one memory, and one edge. The WASM file stayed byte-identical. A second conversion retained all 138 spans and 132 scores of the benchmark copy. The automated failure case forced a migration conflict and verified rollback. The CLI reports counts for legacy records without a project. A new review establishes ownership for replay.

## Browser checks

The ego-browser pass covered `/` and `/audit/` at 1440x900, 1280x720, and 390x844 with device scale 1. It checked Review, the approval sheet, Trace, Explorer, Diff, SQL, Memory, the guarded review, and Evaluations. All 54 states had zero document overflow on both axes and zero horizontally overflowing elements. Long content scrolls inside the panels. Switching to the guarded review cleared the old diff on both routes.

All 33 observed HTTP responses returned 200. The browser recorded no console errors, page exceptions, or failed requests. The negative API cases ran separately. We checked all 18 viewport captures as 31 native-resolution tiles from `slice_1to1.py`. The evidence test checks image dimensions and SHA-256 digests. It also checks the matching submission copies and 15 relative links when the local submission folder is present. The browser task closed in a separate round.
