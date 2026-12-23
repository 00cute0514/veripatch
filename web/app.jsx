import React, { useState, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { diffRows } from "./diff.mjs";
import { count } from "./format.mjs";
import { TrajectDBView } from "./traject.jsx";
import {
  GitBranch,
  GitPullRequest,
  ChevronsUpDown,
  ChevronRight,
  Sun,
  Moon,
  Play,
  ScanLine,
  Activity,
  Table2,
  Database,
  Brain,
  Search,
  ShieldCheck,
  FileCode2,
  CheckCircle2,
  XCircle,
  X,
  RefreshCw,
  FolderGit2,
  Braces,
  LoaderCircle,
  ClipboardCheck,
  LockKeyhole,
  Copy,
  Check,
  Layers,
  TriangleAlert,
  ChevronDown,
} from "lucide-react";
import "@fontsource-variable/ibm-plex-sans";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "./screen.css";

async function api(input, progress = () => {}) {
  const response = await fetch("./api", {
    method: "POST",
    headers: { "content-type": "application/json", "x-veripatch": "review" },
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw Object.assign(Error(error.error || "Server refused this request."), {
      reindex: error.reindex,
    });
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "",
    last;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    const records = buffer.split("\n");
    buffer = records.pop();
    for (const row of records) {
      last = JSON.parse(row);
      if (last.error)
        throw Object.assign(Error(last.error), { reindex: last.reindex });
      progress(last);
    }
  }
  if (!last || buffer)
    throw Error("Connection interrupted. Refresh before continuing.");
  return last;
}
const ms = (v) =>
  v < 1 ? v.toFixed(2) + " ms" : Math.round(v).toLocaleString("en-US") + " ms";
const compact = (s) => s?.slice(0, 8);
function Icon({ icon: I, ...props }) {
  return (
    <button className="icon" aria-label={props.title} {...props}>
      <I />
    </button>
  );
}
function CopyText({ value }) {
  const [label, set] = useState("Copy diff");
  return (
    <button
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          set("Copied");
        } catch {
          set("Clipboard unavailable");
        }
        setTimeout(() => set("Copy diff"), 2200);
      }}
    >
      {label === "Copied" ? <Check /> : <Copy />}
      {label}
    </button>
  );
}
function Sheet({ title, close, children }) {
  const ref = useRef();
  useEffect(() => {
    ref.current.showModal();
  }, []);
  return (
    <dialog ref={ref} onCancel={close} aria-label={title}>
      <div className="row">
        <h2>{title}</h2>
        <Icon icon={X} title="Close" onClick={close} />
      </div>
      {children}
    </dialog>
  );
}
function Queue({ db, item, select, busy }) {
  const [query, set] = useState("");
  const rows = db.findings.filter((f) =>
    [f.title, f.file, f.symbol, f.rule, ...f.duplicates]
      .join(" ")
      .toLowerCase()
      .includes(query.toLowerCase()),
  );
  return (
    <aside>
      <div className="row">
        <h2>
          Findings <small>{db.findings.length}</small>
        </h2>
        <ScanLine />
      </div>
      <label className="filter">
        <Search />
        <input
          aria-label="Filter findings"
          placeholder="Filter by file or rule"
          value={query}
          onChange={(e) => set(e.target.value)}
        />
      </label>
      <div className="queue">
        {rows.map((f) => (
          <button
            key={f.id}
            className={item?.id === f.id ? "selected" : ""}
            onClick={() => select(f)}
            disabled={busy}
          >
            <div className="row">
              <code>{f.rule}</code>
              {f.risk ? (
                <LockKeyhole className="amber" aria-label="Protected" />
              ) : (
                <FileCode2 />
              )}
            </div>
            <b>{f.title}</b>
            <span>
              {f.file.split("/").at(-1)}:{f.line}
              {f.duplicates.length > 0
                ? " / linked " + f.duplicates.length
                : ""}
            </span>
          </button>
        ))}
        {!rows.length && (
          <p>{query ? "No matching findings." : "No matching policy rules."}</p>
        )}
      </div>
    </aside>
  );
}
function Code({ text }) {
  return text
    .split(
      /(\b(?:return|export|import|if|throw|function|const|from|true|false|number|string|boolean|\d+)\b|[a-zA-Z_$]\w*(?=\())/g,
    )
    .map((part, i) =>
      i % 2 ? (
        <span
          className={
            /^\d/.test(part)
              ? "amber"
              : /^(return|export|import|if|throw|function|const|from|true|false|number|string|boolean)$/.test(
                    part,
                  )
                ? "blue"
                : "call"
          }
          key={i}
        >
          {part}
        </span>
      ) : (
        part
      ),
    );
}
function Diff({ r }) {
  return (
    <section className="diff">
      <div className="row cap">
        <span>
          <FileCode2 />
          {r.item.file}
        </span>
        <CopyText value={r.expected.diff} />
      </div>
      {diffRows(r.expected.diff).map(({ text: v, number }, i) => {
        const kind = v[0];
        if (kind === "@")
          return (
            <code className="hunk" key={i}>
              {v}
            </code>
          );
        return (
          <code
            className={
              "source " +
              (kind === "+" ? "added" : kind === "-" ? "removed" : "")
            }
            key={i}
          >
            <span>{number}</span>
            <b>{kind}</b>
            <span>
              <Code text={v.slice(1)} />
            </span>
          </code>
        );
      })}
    </section>
  );
}
function Evidence({ r, trace, openTraject }) {
  return (
    <section className="inspect">
      <div className="row">
        <h2>
          <ScanLine />
          Citation inspector
        </h2>
        <div className="inspect-actions">
          <button onClick={openTraject}>
            <GitBranch />
            Branch in TrajectDB
          </button>
          <button onClick={trace}>
            View trace
            <ChevronRight />
          </button>
        </div>
      </div>
      {r.memoryIntercepted &&
        r.attempts[0]?.result.valid &&
        r.status !== "blocked" && (
          <div className="mem-banner">
            <Brain className="good" />
            <div>
              <b>Memory guardrail verified on the first attempt</b>
              <span>
                The citation matched the source after applying{" "}
                <code>{r.memoryInterceptedPattern}</code>.
              </span>
            </div>
          </div>
        )}
      {r.attempts.map(({ claim: c, result }, i) => (
        <div key={i} className="anchor">
          {result.valid ? (
            <CheckCircle2 className="good" />
          ) : (
            <XCircle className="bad" />
          )}
          <div>
            <b>{i ? "Recheck" : "First pass"}</b>{" "}
            <code>
              {typeof c?.file === "string" ? c.file : "Unknown"}:
              {Number.isInteger(c?.line) ? c.line : "?"}
            </code>
            <div className={result.valid ? "good" : "bad"}>{result.reason}</div>
            {!result.valid && (
              <code>
                {JSON.stringify({ symbol: c?.symbol, apis: c?.apis }).slice(
                  0,
                  140,
                )}
              </code>
            )}
          </div>
        </div>
      ))}
      <details>
        <summary>Symbol and call evidence</summary>
        <code>{r.signature || r.item.symbol}</code>
        <p>{r.expected.apis.join(", ") || "No call on the changed line"}</p>
        <code>{r.expected.quote}</code>
      </details>
    </section>
  );
}
function Results({ r }) {
  return (
    <div className="results">
      {[
        ["Baseline", r.before],
        ["Patched", r.after],
      ].map(
        ([name, s]) =>
          s && (
            <div key={name}>
              <div className="row">
                <b>{name}</b>
                <strong className={s.ok ? "good" : "bad"}>
                  {s.pass} passed / {s.fail} failed
                </strong>
              </div>
              <span>
                Exit {s.exit ?? "unknown"} &nbsp; / &nbsp; {ms(s.ms)} &nbsp; /
                &nbsp; {s.skipped} skipped
              </span>
            </div>
          ),
      )}
    </div>
  );
}
function Gate({ r, open, refresh }) {
  const pending = r.status === "pending";
  const closed = r.status === "closed";
  return (
    <div className="gate">
      <h2>
        <ShieldCheck />
        Human review
      </h2>
      <h3
        className={
          pending ? "amber" : closed || r.status === "blocked" ? "bad" : "blue"
        }
      >
        {
          {
            pending: "Awaiting approval",
            closed: "Review closed",
            applied: "Patch applied",
            rejected: "Patch rejected",
            blocked: "Write blocked",
          }[r.status]
        }
      </h3>
      <p>
        {r.item.risk ? "Protected path. " : ""}
        {pending
          ? "Only your approval can write this file."
          : r.reason ||
            {
              applied: "The working tree now includes this edit.",
              closed: "Reindex files to check the current source and policy.",
              blocked: !r.policy
                ? "Check the patch budget, protected test files, API policy or conflicting rules."
                : "The review needs grounded evidence, a failing baseline and a green rerun.",
              rejected: "The original is unchanged.",
            }[r.status]}
      </p>
      <div className="rule" />
      <h4>Test evidence</h4>
      <Results r={r} />
      <div className="rule" />
      <h4>Change controls</h4>
      <div className="pair">
        Team policy{" "}
        <b className={closed ? "amber" : r.policy ? "good" : "bad"}>
          {closed ? "Stale" : r.policy ? "Passed" : "Blocked"}
        </b>
      </div>
      <div className="pair">
        File classification <b>{r.item.risk ? "Protected" : "Standard"}</b>
      </div>
      <div className="pair">
        Linked reports <b>{r.item.duplicates.join(", ") || "None"}</b>
      </div>
      <div className="pair">
        Snapshot <code>{compact(r.version)}</code>
      </div>
      {pending ? (
        <button className="primary wide" onClick={open}>
          <ClipboardCheck />
          Review decision
        </button>
      ) : (
        <button className="wide" onClick={refresh}>
          <RefreshCw />
          Reindex files
        </button>
      )}
    </div>
  );
}
function Trace({ r, remote, onForkStep }) {
  const spans = r?.spans || [];
  const [active, set] = useState(null);
  if (!spans.length) return <p>Run a review to inspect its spans.</p>;
  const current =
    spans.find((s) => s.spanId === active) ||
    spans.find((s) => s.verdict === "HALLUCINATION_DETECTED") ||
    spans.at(-1);
  const currentIdx = Math.max(0, spans.indexOf(current));
  const total = Math.max(...spans.map((s) => s.start + s.ms), 0.01);
  return (
    <div className="trace">
      <div className="row">
        <h1>Trace waterfall</h1>
        <span className="blue">
          <Activity />
          traceAI
        </span>
      </div>
      <p>
        <code>{r.traceId}</code> &nbsp; / &nbsp; {count(spans.length, "span")}{" "}
        &nbsp; / &nbsp; {ms(total)}
      </p>
      <div className="plot">
        <div className="track axis">
          <span>Operation</span>
          <div>
            {[0, 0.5, 1].map((n) => (
              <span key={n}>{ms(n * total)}</span>
            ))}
          </div>
          <span>Duration</span>
        </div>
        {spans.map((s) => {
          const color =
            s.verdict === "pass"
              ? "good"
              : s.verdict === "pending"
                ? "amber"
                : s.verdict === "applied"
                  ? "blue"
                  : "bad";
          return (
            <button
              className={"track " + (s === current ? "selected" : "")}
              key={s.spanId}
              onClick={() => set(s.spanId)}
            >
              <span>
                <i className={color} />
                {s.name}
              </span>
              <div>
                <b
                  className={color}
                  style={{
                    left:
                      "min(calc(100% - 3px), " + (100 * s.start) / total + "%)",
                    width: (100 * s.ms) / total + "%",
                  }}
                />
              </div>
              <code>{ms(s.ms)}</code>
            </button>
          );
        })}
      </div>
      <section className="detail">
        <div className="row">
          <h2>{current.name}</h2>
          <div className="inspect-actions">
            {onForkStep && (
              <button onClick={() => onForkStep(r.traceId, currentIdx)}>
                <GitBranch />
                Fork from step {currentIdx}
              </button>
            )}
            <code>{current.spanId}</code>
          </div>
        </div>
        {Object.entries(current.attributes).map(([key, v]) => (
          <div className="pair" key={key}>
            <span>{key}</span>
            <code className={v === "HALLUCINATION_DETECTED" ? "bad" : ""}>
              {v}
            </code>
          </div>
        ))}
      </section>
      <p>
        OpenTelemetry /{" "}
        {remote
          ? "Local OTLP + Future AGI exporter enabled"
          : "Local OTLP JSONL"}{" "}
        / Select a span to inspect its attributes.
      </p>
    </div>
  );
}
const metrics = {
  faithfulness: "Faithfulness",
  groundedness: "Grounding",
  compliance: "Policy",
  passRate: "Tests",
};
function Evaluation({ data, run, busy, done, compare }) {
  const rows = data?.rows;
  return (
    <div className="eval">
      <div className="row">
        <h1>Evaluations</h1>
        <button disabled={busy} className="primary" onClick={run}>
          {done != null ? (
            <>
              <LoaderCircle className="spin" />
              {done} / 12
            </>
          ) : (
            <>
              <Play />
              Run benchmark
            </>
          )}
        </button>
      </div>
      <p>
        {data
          ? data.engine + " / " + new Date(data.at).toLocaleString("en-GB")
          : "Run all 12 cases against a fresh copy of the bundled repository."}
      </p>
      {done != null && <progress max={12} value={done} />}
      {compare && (
        <section className="compare">
          <h2>Unsupported claims accepted</h2>
          <div>
            {["v1", "v2"].map((v, i) => (
              <div key={v}>
                <span>
                  {v} &nbsp; {i ? "Line and symbol check" : "Quote only"}
                </span>
                <div>
                  <b
                    className={i ? "good" : "bad"}
                    style={{ width: (100 * compare[v]) / compare.total + "%" }}
                  />
                </div>
                <strong>
                  {compare[v]} / {compare.total}
                </strong>
              </div>
            ))}
          </div>
          <p>
            The same diff can pass tests with a false citation. Replay each
            altered claim against both verifiers.
          </p>
        </section>
      )}
      {rows && (
        <>
          <div className="matrix">
            <div className="metrics head">
              <span>Contract</span>
              <span>Challenge</span>
              {Object.entries(metrics).map(([k, v]) => (
                <b key={k}>
                  {v}{" "}
                  <span className="good">
                    {rows.reduce((a, r) => a + r[k], 0)}/{rows.length}
                  </span>
                </b>
              ))}
            </div>
            {rows.map((r) => (
              <details key={r.rule}>
                <summary className="metrics">
                  <span>
                    <ChevronDown />
                    <code>{r.rule}</code> {r.title}
                  </span>
                  <span>{r.mode}</span>
                  {Object.entries(metrics).map(([k, v]) => (
                    <strong className={r[k] ? "good" : "bad"} key={k}>
                      <span>{v}</span>
                      {r[k] ? "100%" : "0%"}
                    </strong>
                  ))}
                </summary>
                <div className="data">
                  <code>{r.traceId}</code>
                  <p>
                    {r.attempts} proposal{" "}
                    {r.attempts === 1 ? "attempt" : "attempts"}
                  </p>
                  <Results r={r} />
                </div>
              </details>
            ))}
          </div>
          <p>
            Scores cover the final proposal. Each case runs the shared tests and
            one selected contract. Open a row for both runs and the trace ID.
          </p>
        </>
      )}
    </div>
  );
}
function App() {
  const [db, setDB] = useState(),
    [item, pick] = useState(),
    [tab, go] = useState("Review"),
    [dark, theme] = useState(true);
  const [busy, setBusy] = useState(false),
    [error, fail] = useState(""),
    [r, report] = useState(),
    [dialog, show] = useState(""),
    [mode, setMode] = useState("line");
  const [data, setData] = useState(),
    [done, setDone] = useState(null),
    [comparison, compare] = useState();
  const [reason, setReason] = useState(""),
    [folder, location] = useState(""),
    [trust, setTrust] = useState(false),
    [model, consent] = useState(null),
    [memoryGuard, setMemoryGuard] = useState(false),
    [trajectFocus, setTrajectFocus] = useState({
      traceId: "",
      step: undefined,
    });
  async function task(fn) {
    setBusy(true);
    fail("");
    try {
      await fn();
    } catch (e) {
      if (e.reindex) {
        consent(null);
        setDB((d) => ({ ...d, stale: true }));
        report((previous) =>
          previous?.expected ? { ...previous, status: "closed" } : null,
        );
      }
      fail(e.message);
      show("");
    } finally {
      setBusy(false);
      setDone(null);
    }
  }
  function select(f) {
    consent(null);
    setTrajectFocus({ traceId: "" });
    pick(f);
    report(null);
    go("Review");
    fail("");
  }
  async function open(args) {
    const { db: d } = await api({ op: "index", ...args });
    setDB(d);
    select(d.findings[0]);
    setTrust(false);
    show("");
    if (d.commerce && d.findings.length && d.provider === "local-deterministic")
      await review(d, d.findings[0]);
  }
  async function review(d, f, overrides = {}) {
    consent(null);
    setTrajectFocus({ traceId: "" });
    setReason("");
    report(null);
    const useMode = overrides.mode ?? mode;
    const useGuard = overrides.applyMemoryGuardrail ?? memoryGuard;
    const res = await api(
      {
        op: "run",
        id: f.id,
        key: d.key,
        mode: useMode,
        version: d.version,
        trust,
        applyMemoryGuardrail: useGuard,
        model: d.provider === "local-deterministic" ? null : model,
      },
      (part) => {
        if (part.event) report(part.event);
      },
    );
    report(res.report);
  }
  function openTrajectFor(traceId, step) {
    setTrajectFocus({ traceId: traceId || r?.traceId || "", step });
    go("TrajectDB");
  }
  function testGuardrailFromMemory(ruleId, failureMode) {
    if (!db) return;
    const found = db.findings.find((f) => f.rule === ruleId);
    if (!found) return fail("This finding is no longer available.");
    if ((!db.commerce && !trust) || db.provider !== "local-deterministic") {
      select(found);
      setMemoryGuard(true);
      setMode(failureMode === "citation" ? "clean" : failureMode);
      return;
    }
    const targetMode = ["line", "api", "symbol", "clean"].includes(failureMode)
      ? failureMode
      : "line";
    setMode(targetMode);
    setMemoryGuard(true);
    pick(found);
    go("Review");
    task(() =>
      review(db, found, {
        mode: targetMode,
        applyMemoryGuardrail: true,
      }),
    );
  }
  useEffect(() => {
    task(async () => {
      const previous = await api({ op: "results" });
      if (!previous.stale && previous.result?.verifier === "v2")
        setData(previous.result);
      compare(previous.comparison);
      await open({ fresh: true });
    });
  }, []);
  function decide(action) {
    task(async () => {
      const res = await api({
        op: "decide",
        key: db.key,
        traceId: r.traceId,
        action,
        reason,
      });
      report(res.report);
      show("");
    });
  }
  const benchmark = () =>
    task(async () => {
      setDone(0);
      const res = await api({ op: "benchmark" }, (p) => {
        if (p.done) setDone(p.done);
      });
      setData(res.result);
      compare(res.comparison);
    });
  const refresh = () => task(() => open({ key: db.key }));
  const local = db?.provider === "local-deterministic";
  return (
    <div className={dark ? "app" : "app light"}>
      <header>
        <button className="brand" onClick={() => go("Review")}>
          <svg viewBox="0 0 32 32" aria-hidden="true">
            <path
              d="M3 6h8l6 12-4 8zM15 6h14L18 27l-3-6 5-10h-3z"
              fill="currentColor"
            />
          </svg>
          VeriPatch
        </button>
        <button className="repo" onClick={() => show("repo")} disabled={busy}>
          <FolderGit2 />
          {db?.name || "Repository"}
          <ChevronsUpDown />
        </button>
        <nav>
          {[
            ["Review", GitPullRequest],
            ["Trace", Activity],
            ["TrajectDB", Database],
            ["Evaluations", Table2],
          ].map(([name, I]) => (
            <button
              key={name}
              aria-current={tab === name ? "page" : undefined}
              onClick={() => go(name)}
            >
              <I />
              {name}
            </button>
          ))}
        </nav>
        <div className="tools">
          <span>{db?.provider}</span>
          <Icon
            title={dark ? "Light mode" : "Dark mode"}
            icon={dark ? Sun : Moon}
            onClick={() => theme(!dark)}
          />
        </div>
      </header>
      {error && (
        <div role="alert">
          <TriangleAlert />
          {error}
          {db?.stale && (
            <button disabled={busy} onClick={refresh}>
              Reindex
            </button>
          )}
          <Icon title="Dismiss" icon={X} onClick={() => fail("")} />
        </div>
      )}
      <div className="body">
        {db && tab !== "Evaluations" && tab !== "TrajectDB" && (
          <Queue db={db} item={item} select={select} busy={busy} />
        )}
        <main key={tab + (item?.id || "")}>
          {db && tab !== "Evaluations" && tab !== "TrajectDB" && (
            <div className="row meta">
              <button onClick={() => show("index")}>
                <Braces />
                {count(db.catalog.length, "file")} / {db.changes.length} changed
                {db.excluded.length + db.skipped.length > 0
                  ? " / " +
                    (db.excluded.length + db.skipped.length) +
                    " skipped"
                  : ""}
                <ChevronRight />
              </button>
              <span>
                <GitBranch />
                {compact(db.head)}
                <Icon
                  title="Reindex"
                  icon={RefreshCw}
                  onClick={refresh}
                  disabled={busy}
                />
              </span>
            </div>
          )}
          {db &&
            tab !== "Evaluations" &&
            tab !== "TrajectDB" &&
            db.findings.length > 0 && (
              <select
                className="mobile"
                aria-label="Finding"
                value={item.id}
                disabled={busy}
                onChange={(e) =>
                  select(db.findings.find((f) => f.id === e.target.value))
                }
              >
                {db.findings.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.rule} / {f.title}
                  </option>
                ))}
              </select>
            )}
          {tab === "Evaluations" ? (
            <Evaluation
              data={data}
              run={benchmark}
              busy={busy}
              done={done}
              compare={comparison}
            />
          ) : tab === "TrajectDB" ? (
            <TrajectDBView
              api={api}
              trust={trust}
              setTrust={setTrust}
              onPromote={(policy) =>
                setMemoryGuard(policy === "memory-guarded")
              }
              db={db}
              activeTraceId={trajectFocus.traceId || r?.traceId || ""}
              initialForkStep={trajectFocus.step}
              busy={busy}
              setBusy={setBusy}
              onError={fail}
              onTestGuardrail={testGuardrailFromMemory}
            />
          ) : tab === "Trace" ? (
            <Trace r={r} remote={db?.remote} onForkStep={openTrajectFor} />
          ) : item ? (
            <div className="review">
              <article>
                <h1>{item.title}</h1>
                <div className="context">
                  <code>{item.rule}</code>
                  <span>
                    {item.risk ? (
                      <>
                        <LockKeyhole />
                        Protected
                      </>
                    ) : (
                      "Standard"
                    )}
                  </span>
                  <code>{item.symbol}()</code>
                </div>
                <div className="controls">
                  <select
                    aria-label="Challenge"
                    disabled={busy}
                    value={mode}
                    onChange={(e) => {
                      setMode(e.target.value);
                      report(null);
                    }}
                  >
                    <option value="clean">Current source</option>
                    <option value="line">Stale line</option>
                    <option value="api">Deprecated API</option>
                    <option value="symbol">Unknown symbol</option>
                  </select>
                  <button
                    type="button"
                    className={memoryGuard ? "guard-on" : ""}
                    aria-pressed={memoryGuard}
                    disabled={busy}
                    onClick={() => setMemoryGuard(!memoryGuard)}
                  >
                    <Brain />
                    Memory guardrail {memoryGuard ? "ON" : "OFF"}
                  </button>
                  <button
                    className="primary"
                    disabled={
                      busy ||
                      db.stale ||
                      (!db.commerce && !trust) ||
                      (!local && !model)
                    }
                    onClick={() => task(() => review(db, item))}
                  >
                    {busy ? <LoaderCircle className="spin" /> : <Play />}Run
                    review
                  </button>
                </div>
                {!db.commerce && (
                  <label>
                    <input
                      type="checkbox"
                      checked={trust}
                      onChange={(e) => setTrust(e.target.checked)}
                    />
                    I trust this repository to execute tests with my OS
                    permissions.
                  </label>
                )}
                {!local && (
                  <label>
                    <input
                      type="checkbox"
                      checked={Boolean(model)}
                      disabled={busy || db.stale}
                      onChange={(e) =>
                        consent(
                          e.target.checked
                            ? {
                                key: db.key,
                                version: db.version,
                                id: item.id,
                                provider: db.provider,
                              }
                            : null,
                        )
                      }
                    />
                    Send the diff, quoted line, declaration, file location,
                    rule, calls and retry evidence to {db.provider} for this
                    review. When memory is enabled, project warnings are
                    included. Up to two requests. Fees may apply.
                  </label>
                )}
                {r?.expected ? (
                  <>
                    <Diff r={r} />
                    <Evidence
                      r={r}
                      trace={() => go("Trace")}
                      openTraject={() => openTrajectFor(r.traceId)}
                    />
                  </>
                ) : (
                  <section className="preview">
                    <h2>
                      <FileCode2 />
                      {item.file}:{item.line}
                    </h2>
                    <code>{item.before}</code>
                    <p>
                      {busy
                        ? "Review running. Open Trace for live steps."
                        : "Run a review to verify this rule against the current checkout."}
                    </p>
                    {r?.spans?.map((s) => (
                      <div className="row" key={s.spanId}>
                        {s.name}
                        <code>{ms(s.ms)}</code>
                      </div>
                    ))}
                  </section>
                )}
              </article>
              {r?.status && (
                <Gate r={r} open={() => show("decision")} refresh={refresh} />
              )}
            </div>
          ) : (
            <div className="empty">
              <h1>
                {busy
                  ? "Reading working tree"
                  : db
                    ? "No matching findings"
                    : "Open a repository"}
              </h1>
              <p>
                {db
                  ? "Inspect the AST index for skipped files. A clean queue does not establish correctness."
                  : "Select a trusted local Git checkout or open a new commerce workspace."}
              </p>
              <button disabled={busy} onClick={() => show("repo")}>
                Choose repository
              </button>
            </div>
          )}
        </main>
      </div>
      {dialog === "repo" && (
        <Sheet title="Repository" close={() => show("")}>
          <p>
            Each commerce workspace has its own Git history. Its files stay on
            disk after you switch.
          </p>
          <button
            disabled={busy}
            onClick={() => task(() => open({ fresh: true }))}
          >
            <Layers />
            New commerce copy
          </button>
          <div className="rule" />
          <h3>Local Git root</h3>
          <input
            value={folder}
            onChange={(e) => location(e.target.value)}
            placeholder="Absolute directory"
            aria-label="Absolute directory"
          />
          <p>
            Open a trusted checkout. Indexing reads non-ignored files. Only an
            approved edit can change source.
          </p>
          <button
            disabled={!folder.trim() || busy}
            className="primary"
            onClick={() => task(() => open({ directory: folder.trim() }))}
          >
            Index repository
          </button>
          <p>Current location</p>
          <code>{db?.root}</code>
        </Sheet>
      )}
      {dialog === "index" && (
        <Sheet title="Source index" close={() => show("")}>
          <p>Git diff against HEAD</p>
          <code>{db.changes.join("\n") || "No tracked changes"}</code>
          {[
            ["Excluded files", db.excluded],
            ["Analysis failures", db.skipped],
          ].map(([label, files]) => (
            <div key={label}>
              <p>
                {label} ({files.length})
              </p>
              {files.map(({ file, reason }) => (
                <code key={file}>
                  {file} / {reason}
                </code>
              ))}
            </div>
          ))}
          <div className="rule" />
          {db.catalog.map((f) => (
            <details key={f.file}>
              <summary>{f.file}</summary>
              <p>Imports</p>
              {f.imports.map((i, n) => (
                <code key={n}>
                  {i.line} {i.name} from {i.module}
                </code>
              ))}
              <p>Exports</p>
              <code>{f.exports.join(", ")}</code>
              <p>Definitions</p>
              {f.symbols.map((s, n) => (
                <code key={n}>
                  {s.line}-{s.end} {s.signature}
                </code>
              ))}
              <p>Calls</p>
              {f.calls.map((c, n) => (
                <code key={n}>
                  {c.line} {c.caller} → {c.name}
                </code>
              ))}
            </details>
          ))}
        </Sheet>
      )}
      {dialog === "decision" && r?.status === "pending" && (
        <Sheet title="Human approval" close={() => show("")}>
          <h3>{item.title}</h3>
          <code>
            {item.file}:{item.line}
          </code>
          <p>
            {db.commerce
              ? "Write only to this commerce copy."
              : "This writes to your working tree."}
          </p>
          <code>
            {db.commerce
              ? ".veripatch/" + db.root.split(/[\\/]/).at(-1)
              : db.root}
          </code>
          <div className="rule" />
          <Results r={r} />
          <p>Trace</p>
          <code>{r.traceId}</code>
          <p>Verified source</p>
          <code>{r.expected.quote}</code>
          <p>Replacement</p>
          <code className="good">{item.after}</code>
          <button
            className="primary wide"
            disabled={busy}
            onClick={() => decide("approve")}
          >
            <ShieldCheck />
            Approve &amp; Apply Patch
          </button>
          <div className="rule" />
          <textarea
            aria-label="Reason"
            placeholder="Reason for rejecting this change"
            value={reason}
            maxLength={320}
            onChange={(e) => setReason(e.target.value)}
          />
          <button
            className="bad wide"
            disabled={busy || !reason.trim()}
            onClick={() => decide("reject")}
          >
            Reject with Reason
          </button>
        </Sheet>
      )}
    </div>
  );
}
createRoot(document.getElementById("root")).render(<App />);
