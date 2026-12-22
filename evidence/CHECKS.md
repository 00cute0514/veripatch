# Evidence map

The workbench uses a trusted local Git checkout. Each review has a trace ID. The 1440 px review, trace and decision captures follow the same proposal. The decision took place after capture. The raw [OTLP records](review.otlp.jsonl) contain the review root, eleven observed operations, and the later human decision linked to that root.

The first [evaluation](v1.json) records a failed build of the verifier. It ran twelve invariant tests plus the selected regression. The [later evaluation](v2.json) also runs the HTTP integration test. Compare verifier behavior on identical inputs with [the cross-check](comparison.json), which runs both algorithms against the current sample. Do not compare elapsed times across those two snapshots.

The first verifier accepted every modified citation in that cross-check. The replacement accepted none and retained all twelve unmodified proposals. Those are finite mutation tests. Each evaluation row compares the last proposal to a reference, so a corrected proposal can earn full marks. Use the retry count and trace to audit what happened first.

Desktop captures use 1440 by 900 and 1280 by 720. The phone view uses 390 by 844. The browser inspection measured document overflow and also checked child elements with a visible layout box. Scrollable queues, long reviews and expanded rows scroll vertically inside the workspace. Captures use Chromium paint snapshots at scale 1. The approval sheet and backdrop use their original layer order. The screen captures show the local traceAI export and local ai-evaluation results. No hosted dashboard receipt is implied.
