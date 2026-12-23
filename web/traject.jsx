import { count, points, branchesFor, diffFor } from "./format.mjs";
import React, { useState, useEffect, useRef } from "react";
import {
  Database,
  GitBranch,
  GitCompare,
  GitMerge,
  Terminal,
  Brain,
  Play,
  RefreshCw,
  CheckCircle2,
  XCircle,
  ShieldCheck,
  Search,
  Sparkles,
  LoaderCircle,
  ArrowRight,
  Layers,
} from "lucide-react";

const shortId = (s) => (s ? String(s).slice(0, 10) : "-");
const fmtMs = (v) =>
  v == null
    ? "-"
    : v < 1
      ? Number(v).toFixed(2) + " ms"
      : Math.round(Number(v)).toLocaleString("en-US") + " ms";
const fmtPct = (v) => Math.round(Number(v || 0) * 100) + "%";
const fmtBytes = (b) =>
  b < 1024 ? `${b} B` : `${(Number(b) / 1024).toFixed(1)} KiB`;

function verdictClass(verdict) {
  if (
    verdict === "HALLUCINATION_DETECTED" ||
    verdict === "blocked" ||
    verdict === "error" ||
    verdict === "rejected"
  )
    return "bad";
  if (verdict === "failed" || verdict === "pending") return "amber";
  if (verdict === "applied") return "blue";
  return "good";
}

const POLICY_OPTIONS = [
  {
    value: "strict-citation",
    label: "strict-citation (AST-anchored)",
  },
  {
    value: "memory-guarded",
    label: "memory-guarded (TrajectDB recall)",
  },
  {
    value: "alt-model",
    label: "alt-model",
  },
  {
    value: "baseline-v1",
    label: "baseline-v1 (quote-only control)",
  },
];

function buildPresets(traceId) {
  const sampleTrace = traceId || "TRACE_ID";
  return [
    {
      label: "Failed citations",
      sql: "SELECT trace_id, step_index, rule_id, file_path, model, prompt_version, citation_verdict, status_message, duration_ms FROM spans WHERE citation_verdict = 'HALLUCINATION_DETECTED' ORDER BY start_ns DESC LIMIT 25",
    },
    {
      label: "Policy pass rates",
      sql: "SELECT model, prompt_version, COUNT(*) AS runs, SUM(hallucination_count) AS hallucinations, ROUND(AVG(first_pass_citation) * 100, 1) AS first_pass_pct, ROUND(AVG(fi_eval_score) * 100, 1) AS local_pct, ROUND(AVG(duration_ms), 1) AS avg_ms FROM traces GROUP BY model, prompt_version ORDER BY first_pass_pct DESC, local_pct DESC",
    },
    {
      label: "Contract regressions",
      sql: "SELECT rule_id, COUNT(*) AS runs, SUM(hallucination_count) AS caught, SUM(memory_guard_hits) AS guarded, ROUND(AVG(fi_eval_score) * 100, 1) AS local_pct FROM traces WHERE rule_id != '' GROUP BY rule_id ORDER BY caught DESC, runs DESC",
    },
    {
      label: "ATQL: TRAJECTORY",
      sql: "SELECT trace_id, rule_id, prompt_version, hallucination_count, ROUND(fi_eval_score * 100, 1) AS eval_pct FROM traces WHERE TRAJECTORY 'LLM -> GUARDRAIL(ERROR) >> LLM'",
    },
    {
      label: "ATQL: SHOW TREE",
      sql: `SHOW TREE '${sampleTrace}'`,
    },
    {
      label: "ATQL: RECALL MEMORY",
      sql: "RECALL MEMORY 'MER-210' LIMIT 10",
    },
  ];
}

function StepDiffView({ diff, onMerge, busy }) {
  if (!diff) return null;
  const s = diff.summary;
  const br = diff.branch;
  const hallucImproved = s.hallucinations.delta < 0;
  const evalImproved = s.fiEvalScore.delta > 0;
  const evalRegressed = s.fiEvalScore.delta < 0;
  const firstPassImproved = s.firstPassCitation.delta > 0;

  return (
    <section className="tdb-diff">
      <div className="row tdb-diff-head">
        <div>
          <h2>
            <GitCompare />
            Branch Replay Diff
          </h2>
          <span className="tdb-sub">
            {shortId(diff.baseTraceId)} vs {shortId(diff.targetTraceId)} /{" "}
            {s.evaluator}
          </span>
        </div>
        {br && (
          <div className="tdb-diff-actions">
            {br.merged_into ? (
              <span className="tdb-pill good">
                <CheckCircle2 />
                Merged into {br.merged_into}
              </span>
            ) : (
              <button disabled={busy} onClick={() => onMerge(br.branch_id)}>
                <GitMerge />
                Merge to main
              </button>
            )}
          </div>
        )}
      </div>

      <div className="tdb-cow-strip">
        <span>
          Shared prefix <b>{count(diff.reuse.sharedPrefixSteps, "step")}</b>
        </span>
        {diff.reuse.reusedPrefixTurns != null && (
          <span>
            WASM reused <b>{count(diff.reuse.reusedPrefixTurns, "turn")}</b>
          </span>
        )}
        {diff.reuse.physicalBytesAdded != null && (
          <span>
            WASM added <b>{diff.reuse.physicalBytesAdded} B</b>
          </span>
        )}
        {diff.reuse.merkleRoot && (
          <span>
            Checkpoint <code>{shortId(diff.reuse.merkleRoot)}</code>
          </span>
        )}
      </div>

      <div className="tdb-delta-grid">
        <div className="tdb-delta-card">
          <span>Hallucinated citations</span>
          <div className="tdb-delta-val">
            <span>{s.hallucinations.base}</span>
            <ArrowRight />
            <strong className={s.hallucinations.target === 0 ? "good" : "bad"}>
              {s.hallucinations.target}
            </strong>
          </div>
          <em
            className={
              hallucImproved ? "good" : s.hallucinations.delta > 0 ? "bad" : ""
            }
          >
            {s.hallucinations.delta === 0
              ? "No change"
              : `${s.hallucinations.delta > 0 ? "+" : ""}${s.hallucinations.delta} ${Math.abs(s.hallucinations.delta) === 1 ? "citation" : "citations"}`}
          </em>
        </div>

        <div className="tdb-delta-card">
          <span>First-pass citation</span>
          <div className="tdb-delta-val">
            <span>{fmtPct(s.firstPassCitation.base)}</span>
            <ArrowRight />
            <strong
              className={s.firstPassCitation.target >= 1 ? "good" : "bad"}
            >
              {fmtPct(s.firstPassCitation.target)}
            </strong>
          </div>
          <em className={firstPassImproved ? "good" : ""}>
            {points(s.firstPassCitation.delta)}
          </em>
        </div>

        <div className="tdb-delta-card">
          <span>Local composite</span>
          <div className="tdb-delta-val">
            <span>{fmtPct(s.fiEvalScore.base)}</span>
            <ArrowRight />
            <strong className={s.fiEvalScore.target >= 1 ? "good" : "bad"}>
              {fmtPct(s.fiEvalScore.target)}
            </strong>
          </div>
          <em className={evalImproved ? "good" : evalRegressed ? "bad" : ""}>
            Quality {fmtPct(s.trajectoryQuality.base)} →{" "}
            {fmtPct(s.trajectoryQuality.target)}
          </em>
        </div>

        <div className="tdb-delta-card">
          <span>Attempts &amp; run time</span>
          <div className="tdb-delta-val">
            <span>{s.attempts.base}x</span>
            <ArrowRight />
            <strong
              className={
                s.attempts.target <= s.attempts.base ? "good" : "amber"
              }
            >
              {s.attempts.target}x
            </strong>
          </div>
          <em>
            {fmtMs(s.durationMs.base)} → {fmtMs(s.durationMs.target)}
          </em>
        </div>
      </div>

      <div className="tdb-eval-breakdown">
        {Object.entries(s.metrics).map(([metric, pair]) => (
          <div className="tdb-eval-chip" key={metric}>
            <span>{metric}</span>
            <code>
              {fmtPct(pair.base)} →{" "}
              <b className={pair.target >= 1 ? "good" : "bad"}>
                {fmtPct(pair.target)}
              </b>
            </code>
          </div>
        ))}
      </div>

      <div className="tdb-step-diff-list">
        <div className="tdb-step-diff-row head">
          <span>Step</span>
          <span>Original ({s.basePolicy})</span>
          <span>Branched ({s.targetPolicy})</span>
        </div>
        {diff.steps.map((row) => (
          <div key={row.step} className={"tdb-step-diff-row " + row.diffStatus}>
            <div className="tdb-step-tag">
              <code>#{row.step}</code>
              <span className={"tdb-badge " + row.diffStatus}>
                {row.diffStatus === "shared_prefix"
                  ? "SHARED"
                  : row.diffStatus.toUpperCase()}
              </span>
            </div>
            <div className="tdb-step-cell">
              {row.base ? (
                <>
                  <div className="row">
                    <b>{row.base.name}</b>
                    <code className={verdictClass(row.base.verdict)}>
                      {row.base.verdict}
                    </code>
                  </div>
                  <span>
                    {row.base.kind} / {fmtMs(row.base.durationMs)}
                  </span>
                </>
              ) : (
                <span className="tdb-none">Not executed</span>
              )}
            </div>
            <div className="tdb-step-cell">
              {row.target ? (
                <>
                  <div className="row">
                    <b>{row.target.name}</b>
                    <code className={verdictClass(row.target.verdict)}>
                      {row.target.verdict}
                    </code>
                  </div>
                  <span>
                    {row.target.kind} / {fmtMs(row.target.durationMs)}
                  </span>
                </>
              ) : (
                <span className="tdb-none">Eliminated on branch</span>
              )}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

export function TrajectDBView({
  api: request,
  db,
  trust,
  setTrust,
  onPromote,
  activeTraceId,
  initialForkStep,
  busy,
  setBusy,
  onError,
  onTestGuardrail,
}) {
  const [subTab, setSubTab] = useState("explorer");
  const [overview, setOverview] = useState(null);
  const [selectedTraceId, setSelectedTraceId] = useState(activeTraceId || "");
  const [traceDetail, setTraceDetail] = useState(null);
  const [forkStep, setForkStep] = useState(initialForkStep ?? 4);
  const [policy, setPolicy] = useState("strict-citation");
  const [comparison, setActiveDiff] = useState(null);
  const activeDiff = diffFor(comparison, selectedTraceId);
  const selection = useRef(0);
  const [modelName, setModelName] = useState("");
  const [consent, setConsent] = useState(false);
  const external = db?.provider !== "local-deterministic";
  const api = (input) => request({ ...input, key: db?.key });
  const related = branchesFor(traceDetail?.branches || [], selectedTraceId);
  const [branching, setBranching] = useState(false);

  const [sqlText, setSqlText] = useState(buildPresets(activeTraceId)[0].sql);
  const [sqlResult, setSqlResult] = useState(null);
  const [sqlBusy, setSqlBusy] = useState(false);

  const [memQuery, setMemQuery] = useState("");
  const [memories, setMemories] = useState([]);

  async function loadOverview(preferTraceId) {
    try {
      const res = await api({ op: "traject_overview" });
      const ov = res.overview;
      setOverview(ov);
      setMemories(ov.memories || []);
      const targetTid =
        preferTraceId ||
        selectedTraceId ||
        activeTraceId ||
        ov.traces?.[0]?.trace_id ||
        "";
      if (targetTid) {
        setSelectedTraceId(targetTid);
        await loadTrace(targetTid, preferTraceId ? initialForkStep : undefined);
      }
    } catch (e) {
      onError(e.message);
    }
  }

  async function loadTrace(tid, explicitStep) {
    if (!tid) return;
    const ticket = ++selection.current;
    setTraceDetail(null);
    setActiveDiff(null);
    setConsent(false);
    try {
      const res = await api({ op: "traject_trace", traceId: tid });
      if (ticket !== selection.current) return;
      setTraceDetail(res.detail);
      const first = branchesFor(res.detail.branches, tid)[0];
      if (first) openBranchDiff(first.branch_id);
      if (Number.isInteger(explicitStep)) {
        setForkStep(explicitStep);
      } else {
        const proposeIdx = res.detail.spans.findIndex(
          (s) => s.name === "Propose diff",
        );
        setForkStep(proposeIdx >= 0 ? proposeIdx : 0);
      }
    } catch (e) {
      onError(e.message);
    }
  }

  useEffect(() => {
    loadOverview(activeTraceId);
  }, [activeTraceId, initialForkStep]);

  async function runSql(queryOverride) {
    const q = (queryOverride ?? sqlText).trim();
    if (!q) return;
    setSqlBusy(true);
    onError("");
    try {
      const res = await api({ op: "traject_sql", sql: q });
      setSqlResult(res.query);
    } catch (e) {
      onError(e.message);
    } finally {
      setSqlBusy(false);
    }
  }

  async function runBranch() {
    if (!selectedTraceId) return;
    const ticket = ++selection.current;
    setBranching(true);
    setConsent(false);
    setBusy(true);
    onError("");
    try {
      const res = await api({
        op: "traject_branch",
        key: db?.key,
        version: db?.version,
        traceId: selectedTraceId,
        fromStep: Number(forkStep),
        promptPolicy: policy,
        trust,
        modelPolicy:
          policy === "alt-model" && external ? modelName.trim() : undefined,
        model:
          external && consent
            ? {
                provider: db.provider,
                key: db.key,
                version: db.version,
                id: traceDetail.trace.finding_id,
              }
            : null,
      });
      setOverview(res.overview);
      setMemories(res.overview?.memories || []);
      if (ticket === selection.current) {
        setTraceDetail((prev) => ({
          ...prev,
          branches: [res.branch, ...prev.branches],
        }));
        setActiveDiff(res.diff);
      }
    } catch (e) {
      onError(e.message);
    } finally {
      setBranching(false);
      setBusy(false);
    }
  }

  async function openBranchDiff(branchId) {
    const ticket = ++selection.current;
    onError("");
    try {
      const res = await api({ op: "traject_diff", branchId });
      if (ticket === selection.current) setActiveDiff(res.diff);
    } catch (e) {
      onError(e.message);
    }
  }

  async function handleMerge(branchId) {
    setBusy(true);
    onError("");
    try {
      const res = await api({ op: "traject_merge", branchId });
      setOverview(res.overview);
      onPromote(res.branch.prompt_policy);
      const diffRes = await api({ op: "traject_diff", branchId });
      setActiveDiff(diffRes.diff);
    } catch (e) {
      onError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function searchMemory(qOverride) {
    const q = qOverride ?? memQuery;
    onError("");
    try {
      const res = await api({ op: "traject_memory", query: q, topK: 20 });
      setMemories(res.memories || []);
    } catch (e) {
      onError(e.message);
    }
  }

  const presets = buildPresets(
    selectedTraceId || overview?.traces?.[0]?.trace_id,
  );
  const counts = overview?.counts || {
    traces: 0,
    spans: 0,
    hallucinations: 0,
    branches: 0,
    memories: 0,
    memory_guard_hits: 0,
  };
  const storage = overview?.storage || {
    merkleNodes: 0,
    tdbBytes: 0,
    sqliteBytes: 0,
    kvCacheReuseRatio: 0,
  };

  return (
    <div className="tdb">
      <div className="row tdb-header">
        <div>
          <h1>TrajectDB</h1>
          <p className="tdb-engine-line">
            {overview?.engine ||
              "TrajectDB 1.12.0-edge (WASM) + SQLite Schema v1.12"}
          </p>
        </div>
        <button
          disabled={busy || branching}
          onClick={() => loadOverview(selectedTraceId)}
        >
          <RefreshCw />
          Refresh
        </button>
      </div>

      <div className="tdb-stats-bar">
        <div>
          <span>Traces</span>
          <b>{counts.traces}</b>
        </div>
        <div>
          <span>Spans</span>
          <b>{counts.spans}</b>
        </div>
        <div>
          <span>Hallucinations caught</span>
          <b className={counts.hallucinations > 0 ? "amber" : "good"}>
            {counts.hallucinations}
          </b>
        </div>
        <div>
          <span>Branches</span>
          <b className="blue">{counts.branches}</b>
        </div>
        <div>
          <span>Guardrail memories</span>
          <b className="good">{counts.memories}</b>
        </div>
        <div>
          <span>Store nodes / .tdb</span>
          <b>
            {storage.merkleNodes} / {fmtBytes(storage.tdbBytes)}
          </b>
        </div>
      </div>

      <div className="tdb-subtabs" role="tablist" aria-label="TrajectDB views">
        {[
          ["explorer", "Explorer & Branch Diff", GitBranch],
          ["sql", "SQL / ATQL Console", Terminal],
          ["memory", "Memory Guardrails", Brain],
        ].map(([id, label, IconComp]) => (
          <button
            key={id}
            role="tab"
            aria-selected={subTab === id}
            className={subTab === id ? "selected" : ""}
            onClick={() => {
              setSubTab(id);
              if (id === "sql" && !sqlResult) runSql(presets[0].sql);
            }}
          >
            <IconComp />
            {label}
          </button>
        ))}
      </div>

      {subTab === "explorer" && (
        <div className="tdb-explorer">
          <section className="tdb-list-pane">
            <div className="row tdb-pane-head">
              <h2>
                <Layers />
                Recorded trajectories
              </h2>
              <small>{overview?.traces?.length || 0}</small>
            </div>
            <div className="tdb-trace-list">
              {(overview?.traces || []).map((tr) => (
                <button
                  key={tr.trace_id + tr.branch}
                  className={
                    "tdb-trace-item " +
                    (selectedTraceId === tr.trace_id ? "selected" : "")
                  }
                  onClick={() => {
                    setSelectedTraceId(tr.trace_id);
                    loadTrace(tr.trace_id);
                  }}
                >
                  <div className="row">
                    <code>{tr.rule_id || shortId(tr.trace_id)}</code>
                    <span
                      className={
                        "tdb-tag " +
                        (tr.hallucination_count > 0 ? "bad" : "good")
                      }
                    >
                      {count(tr.hallucination_count, "hallucination")}
                    </span>
                  </div>
                  <div className="tdb-trace-meta">
                    <span>{tr.prompt_version}</span>
                    <span>{tr.mode}</span>
                    <span>local {fmtPct(tr.fi_eval_score)}</span>
                  </div>
                  <div className="tdb-trace-foot">
                    <code>{shortId(tr.trace_id)}</code>
                    <span>{tr.branch}</span>
                    <span>{fmtMs(tr.duration_ms)}</span>
                  </div>
                </button>
              ))}
              {!(overview?.traces || []).length && (
                <p className="tdb-empty-note">
                  Run a review to persist spans and Merkle prefixes into
                  TrajectDB.
                </p>
              )}
            </div>
          </section>

          <div className="tdb-detail-pane">
            {traceDetail ? (
              <>
                <section className="tdb-fork-panel">
                  <div className="row tdb-pane-head">
                    <h2>
                      <GitBranch />
                      Branch from a checkpoint
                    </h2>
                    <code>{shortId(traceDetail.trace.trace_id)}</code>
                  </div>
                  <p className="tdb-hint">
                    Replay starts at the selected step. Earlier steps keep their
                    original results.
                  </p>

                  <div className="tdb-consent">
                    <label>
                      <input
                        type="checkbox"
                        checked={trust}
                        onChange={(e) => setTrust(e.target.checked)}
                      />{" "}
                      I trust this repository to run tests.
                    </label>
                    {policy === "alt-model" &&
                      (external ? (
                        <label>
                          Alternate model{" "}
                          <input
                            value={modelName}
                            maxLength={64}
                            onChange={(e) => {
                              setModelName(e.target.value);
                              setConsent(false);
                            }}
                          />
                        </label>
                      ) : (
                        <span>Offline replay uses local-deterministic.</span>
                      ))}
                    {external && (
                      <label>
                        <input
                          type="checkbox"
                          checked={consent}
                          onChange={(e) => setConsent(e.target.checked)}
                        />
                        Send this finding, code, diff, retry evidence and
                        enabled project warnings to {db.provider} for this
                        replay. Up to two requests. Fees may apply.
                      </label>
                    )}
                  </div>
                  <div className="tdb-fork-controls">
                    <label>
                      <span>Fork from step</span>
                      <select
                        aria-label="Fork from step"
                        value={forkStep}
                        disabled={busy || branching}
                        onChange={(e) => setForkStep(Number(e.target.value))}
                      >
                        {traceDetail.spans.map((sp) => (
                          <option key={sp.span_id} value={sp.step_index}>
                            Step {sp.step_index}: {sp.name} (
                            {sp.citation_verdict})
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>Branch policy</span>
                      <select
                        aria-label="Branch policy"
                        value={policy}
                        disabled={busy || branching}
                        onChange={(e) => {
                          setPolicy(e.target.value);
                          setConsent(false);
                        }}
                      >
                        {POLICY_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.value === "alt-model" && !external
                              ? "alt-model (local-deterministic)"
                              : opt.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button
                      className="primary"
                      disabled={
                        busy ||
                        branching ||
                        !trust ||
                        db.stale ||
                        traceDetail.trace.version !== db.version ||
                        traceDetail.spans[forkStep]?.name ===
                          "Human decision" ||
                        (external &&
                          (!consent ||
                            (policy === "alt-model" && !modelName.trim())))
                      }
                      onClick={runBranch}
                    >
                      {branching ? <LoaderCircle className="spin" /> : <Play />}
                      Branch &amp; Replay
                    </button>
                  </div>

                  {related.length > 0 && (
                    <div className="tdb-branch-pills">
                      <span>Existing branches:</span>
                      {related.map((b) => (
                        <button
                          key={b.branch_id}
                          className={
                            activeDiff?.branch?.branch_id === b.branch_id
                              ? "selected"
                              : ""
                          }
                          onClick={() => openBranchDiff(b.branch_id)}
                        >
                          <GitBranch />
                          {b.prompt_policy} (#{b.fork_step} /{" "}
                          {b.branch_id.slice(3, 9)})
                        </button>
                      ))}
                    </div>
                  )}

                  <details className="tdb-step-drawer" open={!activeDiff}>
                    <summary>
                      Inspect {count(traceDetail.spans.length, "step")} &amp;
                      pick fork point (selected: #{forkStep})
                    </summary>
                    <div className="tdb-step-list">
                      {traceDetail.spans.map((sp) => {
                        const isForkPoint = Number(forkStep) === sp.step_index;
                        return (
                          <button
                            key={sp.span_id}
                            className={
                              "tdb-step-row " + (isForkPoint ? "selected" : "")
                            }
                            onClick={() => setForkStep(sp.step_index)}
                          >
                            <code>#{sp.step_index}</code>
                            <b>{sp.name}</b>
                            <span className="tdb-kind">{sp.kind}</span>
                            <code className={verdictClass(sp.citation_verdict)}>
                              {sp.citation_verdict}
                            </code>
                            <span className="tdb-ms">
                              {fmtMs(sp.duration_ms)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </details>
                </section>

                <StepDiffView
                  diff={activeDiff}
                  onMerge={handleMerge}
                  busy={busy || branching}
                />
              </>
            ) : (
              <section className="tdb-fork-panel">
                <p>
                  Select a trajectory on the left to inspect steps and create a
                  branch.
                </p>
              </section>
            )}
          </div>
        </div>
      )}

      {subTab === "sql" && (
        <section className="tdb-sql-pane">
          <div className="tdb-presets">
            {presets.map((p) => (
              <button
                key={p.label}
                disabled={sqlBusy}
                onClick={() => {
                  setSqlText(p.sql);
                  runSql(p.sql);
                }}
              >
                {p.label}
              </button>
            ))}
          </div>
          <div className="tdb-sql-editor">
            <textarea
              aria-label="TrajectDB SQL or ATQL query"
              value={sqlText}
              onChange={(e) => setSqlText(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                  e.preventDefault();
                  runSql();
                }
              }}
              rows={4}
              spellCheck={false}
            />
            <div className="row tdb-sql-bar">
              <span>
                Read-only SQL &amp; ATQL: <code>SHOW TABLES</code>,{" "}
                <code>SHOW TREE</code>, <code>DIFF TRAJECTORIES</code>,{" "}
                <code>REPLAY</code>, <code>RECALL MEMORY</code>,{" "}
                <code>TRAJECTORY</code>
              </span>
              <button
                className="primary"
                disabled={sqlBusy || !sqlText.trim()}
                onClick={() => runSql()}
              >
                {sqlBusy ? <LoaderCircle className="spin" /> : <Play />}
                Run query
              </button>
            </div>
          </div>

          {sqlResult && (
            <div className="tdb-sql-results">
              <div className="row tdb-sql-meta">
                <span>
                  <Database />
                  {sqlResult.engine}
                </span>
                <code>
                  {count(sqlResult.row_count, "row")} / {sqlResult.elapsed_ms}{" "}
                  ms
                </code>
              </div>
              {sqlResult.rows.length > 0 ? (
                <div className="tdb-result-cards">
                  {sqlResult.rows.map((row, idx) => (
                    <div className="tdb-result-card" key={idx}>
                      {sqlResult.columns.map((col) => {
                        const val = row[col];
                        const text =
                          val === null || val === undefined
                            ? "NULL"
                            : String(val);
                        const cls =
                          text === "HALLUCINATION_DETECTED"
                            ? "bad"
                            : text === "pass" || text === "OK"
                              ? "good"
                              : "";
                        return (
                          <div className="tdb-kv" key={col}>
                            <span>{col}</span>
                            <code className={cls}>{text}</code>
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="tdb-empty-note">Query returned 0 rows.</p>
              )}
            </div>
          )}
        </section>
      )}

      {subTab === "memory" && (
        <section className="tdb-mem-pane">
          <div className="row tdb-pane-head">
            <h2>
              <Brain />
              Failure-to-Memory Guardrails
            </h2>
            <span className="tdb-pill good">
              <ShieldCheck />
              {count(counts.memory_guard_hits, "verified guardrail hit")}
            </span>
          </div>
          <p className="tdb-hint">
            This project stores failed citations in SQLite and TrajectDB WASM.
            Enable memory in Review to include matching warnings in the next
            proposal.
          </p>

          <form
            className="tdb-mem-search"
            onSubmit={(e) => {
              e.preventDefault();
              searchMemory();
            }}
          >
            <label className="filter">
              <Search />
              <input
                aria-label="Recall memory query"
                placeholder="RECALL MEMORY query (e.g. MER-210, line, pricing.ts)"
                value={memQuery}
                onChange={(e) => setMemQuery(e.target.value)}
              />
            </label>
            <button type="submit" className="primary">
              <Sparkles />
              Recall memory
            </button>
          </form>

          <div className="tdb-mem-list">
            {memories.map((m) => (
              <article className="tdb-mem-card" key={m.memory_id}>
                <div className="row">
                  <div className="tdb-mem-badges">
                    <code>{m.pattern_key}</code>
                    <span className="tdb-tag blue">{m.tier}</span>
                    <span className="tdb-tag good">
                      {count(m.hit_count, "hit")}
                    </span>
                  </div>
                  <button
                    onClick={() => onTestGuardrail(m.rule_id, m.failure_mode)}
                  >
                    <ShieldCheck />
                    Test guardrail in Review
                  </button>
                </div>
                <p>{m.content}</p>
                <div className="tdb-mem-foot">
                  <span>File: {m.file_path}</span>
                  <span>Symbol: {m.symbol}()</span>
                  <span>Salience: {m.salience}</span>
                  {m.bm25_score != null && <span>BM25: {m.bm25_score}</span>}
                  <span>Source: {shortId(m.source_trace_id)}</span>
                </div>
              </article>
            ))}
            {!memories.length && (
              <p className="tdb-empty-note">
                No learned failure memories match this query yet. Run a review
                with Stale line, Deprecated API, or Unknown symbol to populate
                TrajectDB memory.
              </p>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
