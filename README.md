# VeriPatch

A local code review workbench for **Future AGI Hacks, Track 02, Engineering at enterprise scale**.

- **Live Demo Video (2m 40s, 1080p)**: [Watch VeriPatch_Demo_1080p.mp4](https://drive.google.com/file/d/18ZXO63GNk--Zj5TY8JCRDn1WI14U3tXc/view?usp=sharing)
- **Architecture Pitch Deck (10-slide PDF)**: [View VeriPatch_Pitch_Deck.pdf](https://drive.google.com/file/d/1xfFHC0aNg9tadD72CrD1zzlZPa10osvQ/view?usp=sharing)

We deliberately changed a citation in a billing review from line 7 to line 10,007. The patch passed its selected tests, and our first verifier accepted the false citation.

VeriPatch lets an engineer reproduce this failure, inspect the corrected diff, and decide whether to write one file. It runs with no model key. The included commerce project exercises order submission, tenant permissions, payment replay, rounding, and schema versioning. It uses local HTTP services with in-memory state and no payment provider.

![A protected billing diff, a rejected line and its verified correction](evidence/screenshots/review.png)

## First minute

Start in a Git clone with Node.js 22.18 or later, npm, and Git. Use the repository root. Dependencies require an initial download. The commerce review needs no Python or network connection once installed.

```sh
npm ci --ignore-scripts
npm run build
npm start
```

Open [the local workbench](http://127.0.0.1:4173/). Each page load makes a separate Git working copy in `.veripatch/meridian-*`. In keyless mode it starts a real review of the first finding. To force local execution even with provider credentials in your environment, set `VP_OFFLINE=1` before starting the server.

1. Leave **Stale line** selected. Check the red first citation and the verified line below it. Switch to **Trace** and select the failed verification span.
2. Return to **Review**. Open **Review decision** to inspect the exact destination, before and after tests, and trace ID. Enter a reason to reject, or approve the edit in this disposable working copy.
3. After approval, choose **Reindex files**. The changed path appears in the source index and the repaired finding disappears. The workbench never commits an approved edit or pushes a branch.
4. In **Evaluations**, run the benchmark. It uses the original sample, independent of the review copy. Expand rows to see the individual test outcomes and trace IDs.

The [approval sheet](evidence/screenshots/approval.png), [phone layout](evidence/screenshots/mobile-review.png), and [light theme](evidence/screenshots/eval-1280.png) are captures from the running application.

## Run the official local evaluator

Use Python 3.12 and [uv](https://docs.astral.sh/uv/) or install the pinned requirements into a project `.venv` with pip. Restart the server after creating the environment.

```sh
uv venv --python 3.12
uv pip install -r requirements.txt
npm test
npm run compare
npm run benchmark
```

The Python checkout test requires pytest. Without the virtual environment the benchmark uses a named native equality scorer. The submitted runs used Future AGI's **ai-evaluation** local `equals` metric for all four comparisons. The Python package runs once per benchmark and receives structured observations over standard input. No hosted judge is involved. The benchmark command exits unsuccessfully if any final score fails.

## How our agent avoids hallucinating

VeriPatch limits proposals to one indexed expression and one policy-approved edit. The verifier checks the path, 1-based line, exact quote, enclosing declaration, and call list against the original and reparsed candidate. It requires the canonical diff and reapplies it to the original bytes. A mismatched claim emits `HALLUCINATION_DETECTED`. The agent sends the verified span and signature into one fresh planning attempt. A second failure stops the run before tests. Even a correct proposal must reproduce a failing test, pass the rerun, and wait for a person to approve it against the unchanged snapshot. These checks constrain the evidence. They cannot prove that every business rule is correct.

## Agent design

```mermaid
flowchart LR
  G[Git HEAD and working tree] --> I[TS compiler and Python AST]
  I --> P[Policy matching and ticket deduplication]
  P --> D[Single expression diff]
  D --> V{Verify evidence}
  V -->|One retry with source| D
  V -->|Second failure| B[Block]
  V -->|Verified| R{Team rules}
  R -->|Denied| B
  R -->|Allowed| T[Baseline and patched copies]
  T -->|Red to green| H{Human review}
  T -->|Regression or missing tests| B
  H -->|Reject| B
  H -->|Approve| A[Recheck snapshot and replace one file]
  I -.-> O[traceAI and OTLP]
  V -.-> O
  T -.-> O
  H -.-> O
```

Node runs the agent and local HTTP server. React and Vite serve a bundled UI with local fonts. The [index](engine/index.mjs) uses TypeScript syntax trees and [Python ast](engine/python_ast.py). Call edges record caller, callee text, and source line. They describe syntax, without runtime dispatch or whole-program type resolution. The planner prioritizes files changed against HEAD. Its working memory includes the selected rule, related tickets, prior proposal, and rejection reason. A rejected review closes its write permission. Decision receipts retain the reason digest, not its text.

### Team rules and external repositories

Use the repository selector to enter the absolute path of a trusted Git root with a commit. The source index lists imports, exports, declarations, calls and tracked changes. It counts excluded files and analysis failures separately and gives a reason for each. The snapshot includes non-ignored untracked files. The built-in rules suggest strict JavaScript equality and Python identity checks against None. Rules in [the sample policy](sample-enterprise-repo/.veripatch.policy.yaml) match named AST expressions. The team supplies the replacements. This rule targets the sample pricing function.

```yaml
protected: [billing]
maxChangedLines: 6
rules:
  - id: MER-210
    symbol: rebate
    title: Round discounts to the nearest cent
    before: Math.floor(raw / 10000)
    after: Math.round(raw / 10000)
```

Use an optional `file` field to restrict a rule to one relative path. Link reports in `issues` by symbol and expression. A conflict blocks the repair. Rules cannot opt out of approval. The guard always classifies auth, billing and migrations directories as protected. Unrecognized new calls and deprecated calls on the changed line block approval. The sample includes 12 rules plus three duplicate support reports.

### Execution boundary

Run this on a trusted single-user machine. The loopback server checks Host and Origin, requires a custom request header, and serves only the built app and its API. Set `PORT` or `VP_PREFIX` to change the port or mount path. The service has no multi-user identity system.

- Test copies protect the selected working tree from ordinary test writes. **Tests execute with your OS permissions.** A copy does not isolate the network, other files, or processes. Never run untrusted checkouts. Use an external VM for those. The runner omits common credential files and provider variables. Its offline npm flag does not block network calls made by a test.
- The runner uses `npm test` for a root package or `python -m pytest -q` otherwise. It reads Node TAP, Node summary, Vitest test counts and pytest counts. A Vitest file total alone cannot qualify a patch. A timeout or a rerun with no recognized passing tests blocks approval. The runner does not measure coverage or verify test identities. It does not copy node_modules or install dependencies. Use self-contained tests or supply dependencies in the runner environment.
- The snapshot covers up to 5,000 files and 64 MiB. Symlinks and submodules are unsupported. Among snapshot files, the index excludes TypeScript declarations and extensions outside JavaScript, TypeScript and Python. Analysis failures include invalid syntax, invalid UTF-8 and source files over 1 MB. A clean queue means only that no supported rule matched.
- Review one file at a time. Reindex after other writers change the working tree. Snapshot and immediate file checks limit stale writes. They do not lock out a concurrent editor. Keep the repository under version control.

## What the evaluation caught

In our [first controlled evaluation](evidence/v1.json), we deliberately injected nine incorrect citations into twelve reviews. We changed three line numbers, three API names and three symbols. The other three reviews served as clean controls. All twelve patches passed the shared tests and their selected contract. The quote-only verifier accepted every injected error because the quoted text still appeared in the file.

We added line, symbol and call checks. In the [updated run](evidence/v2.json), nine proposals needed a second attempt and three clean controls passed directly. Each final comparison scored 12 of 12. Each case ran 13 shared tests, including the new HTTP integration test, plus one selected contract. In an interactive commerce copy, reviews also rerun contracts for earlier repairs.

To isolate the verifier change, `npm run compare` replays the same 36 mutations and 12 clean controls through both verifier functions. The [recorded comparison](evidence/comparison.json) shows 36 unsupported acceptances in v1 and zero in v2. The old verifier is retained for measurement only as a standalone decision. The live gate always applies v2.

![TraceAI waterfall for an incorrect citation and its retry](evidence/screenshots/trace.png)

The [raw OTLP trace](evidence/review.otlp.jsonl) includes the later approval. The UI reports the span duration including copy and cleanup. The test panel reports the child process time. Three-pixel minimum marks keep short operations selectable in the waterfall.

![Future AGI local evaluations with a verifier comparison](evidence/screenshots/eval.png)

| Metric | Unit scored on each final proposal |
| --- | --- |
| Faithfulness | Exact file, line and quote against the source anchor |
| Groundedness | Enclosing symbol and ordered call list against the candidate AST |
| Policy compliance | Team checks passed and write held for human review |
| Patch test pass rate | Patched suite exited with zero and recorded passing tests |

The benchmark covers the supplied rules and injected mistakes. It does not estimate prevalence in other codebases or error rates of a language model. See [evidence notes](evidence/CHECKS.md) and [the decision log](decisions.tsv).

## Optional providers and telemetry

- By default, the planner and proposer use deterministic AST edits. Set `VP_MODEL` to choose a model when using a provider. Consent covers one review in the selected workspace, at the indexed HEAD and file fingerprint, for one finding and provider. Changing any of these requires fresh consent. Each review can make up to two billable requests. The provider receives the diff, quoted source line, file and line number, declaration signature, rule title and call list. A retry also sends the failed check's reason and verified evidence, including the symbol. The model can reconstruct the proposal or abstain. It cannot choose a different edit.
- `VP_LOCAL_URL` takes a loopback OpenAI-compatible base ending in `/v1`, such as `http://127.0.0.1:11434/v1`. Otherwise the adapter checks `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, then `GEMINI_API_KEY`. The benchmark always uses the deterministic proposer.
- [traceAI](https://github.com/future-agi/traceAI) registers the provider. Its synchronous exporter appends one OTLP JSON envelope per span to `.veripatch/traces.jsonl`. With both `FI_API_KEY` and `FI_SECRET_KEY`, the official exporter also batches spans for Future AGI. Use environment variables only. Exported fields contain operation metadata, counts, verdicts and digests. This release was exercised locally without hosted calls.
- [ai-evaluation](https://github.com/future-agi/ai-evaluation) results are stored at `.veripatch/benchmark.json`. Runtime state and generated working copies are ignored by Git. Keep approved work before cleaning up a copy.

For the optional browser pass, start the offline server at its default URL, run the benchmark, and load [tests/browser.mjs](tests/browser.mjs) through ego-browser nodejs. It checks four views at three viewport sizes and rejects a review in a fresh commerce copy. It then starts a separate workbench with a loopback responder to count requests before and after consent on a second finding. Finish its task space after inspecting the output.
