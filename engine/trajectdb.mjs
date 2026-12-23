import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID, webcrypto } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { base, state } from "./workspace.mjs";
import { TrajectEdgeWasm } from "../vendor/trajectdb/trajectdb_wasm.mjs";

const WASM_PATH = path.join(base, "vendor/trajectdb/trajectdb.wasm");
const MAX_SQL_ROWS = 500;

let wasmRuntimePromise = null;
const storeCache = new Map();

function ensureWebCrypto() {
  if (!globalThis.crypto) globalThis.crypto = webcrypto;
}

async function getWasmRuntime() {
  ensureWebCrypto();
  if (!wasmRuntimePromise) {
    wasmRuntimePromise = TrajectEdgeWasm.init(fs.readFileSync(WASM_PATH));
  }
  return wasmRuntimePromise;
}

function nowNs() {
  return String(BigInt(Date.now()) * 1_000_000n);
}

function sha256Hex(text) {
  return createHash("sha256")
    .update(String(text ?? ""))
    .digest("hex");
}

function sanitizeRelPath(p) {
  if (!p || typeof p !== "string") return "";
  return p.replace(/\\/g, "/").replace(/^[a-zA-Z]:\/+/, "");
}

function spanTaxonomy(name) {
  switch (name) {
    case "Git snapshot":
      return { kind: "TOOL", tool_name: "git.snapshot" };
    case "AST index":
      return { kind: "TOOL", tool_name: "ast.index" };
    case "Recall memory":
      return { kind: "RETRIEVER", tool_name: "trajectdb.recall" };
    case "Plan repair":
      return { kind: "TOOL", tool_name: "patch.plan" };
    case "Propose diff":
    case "Correct citation":
      return { kind: "LLM", tool_name: "model.propose" };
    case "Memory guardrail":
      return { kind: "GUARDRAIL", tool_name: "trajectdb.memory_guard" };
    case "Verify evidence":
      return { kind: "GUARDRAIL", tool_name: "citation.verify" };
    case "Team policy":
      return { kind: "GUARDRAIL", tool_name: "policy.check" };
    case "Baseline suite":
      return { kind: "TOOL", tool_name: "test.baseline" };
    case "Patched suite":
      return { kind: "TOOL", tool_name: "test.patched" };
    case "Future AGI eval":
      return { kind: "EVALUATOR", tool_name: "fi.evals.equals" };
    case "Human gate":
    case "Human decision":
      return { kind: "GUARDRAIL", tool_name: "human.gate" };
    default:
      return {
        kind: "TOOL",
        tool_name: name.toLowerCase().replace(/\s+/g, "."),
      };
  }
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(String(text).length / 4));
}

export function computeLocalEvalBreakdown(report) {
  const e = report?.expected;
  const lastAttempt = report?.attempts?.at(-1);
  const firstAttempt = report?.attempts?.[0];
  const c = lastAttempt?.claim;
  const faithfulness =
    Boolean(e && c) &&
    c.file === e.file &&
    c.line === e.line &&
    c.quote === e.quote
      ? 1
      : 0;
  const groundedness =
    Boolean(e && c) &&
    c.symbol === e.symbol &&
    JSON.stringify(c.apis) === JSON.stringify(e.apis)
      ? 1
      : 0;
  const compliance =
    Boolean(report?.policy) &&
    ["pending", "applied", "rejected"].includes(report?.status)
      ? 1
      : 0;
  const passRate = report?.after?.ok && report?.after?.exit === 0 ? 1 : 0;
  const firstPassCitation = firstAttempt?.result?.valid ? 1 : 0;
  const finalComposite = Number(
    ((faithfulness + groundedness + compliance + passRate) / 4).toFixed(4),
  );
  const trajectoryQuality = Number(
    (
      (faithfulness +
        groundedness +
        compliance +
        passRate +
        firstPassCitation) /
      5
    ).toFixed(4),
  );
  return {
    faithfulness,
    groundedness,
    compliance,
    passRate,
    firstPassCitation,
    finalComposite,
    trajectoryQuality,
  };
}

function transaction(sql, work) {
  sql.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    sql.exec("COMMIT");
    return result;
  } catch (error) {
    sql.exec("ROLLBACK");
    throw error;
  }
}

function migrate(sql, table, transform) {
  const ddl = sql
    .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?")
    .get(table)?.sql;
  if (!ddl) return;
  const next = transform(ddl);
  if (next === ddl) return;
  const cols = sql.prepare(`PRAGMA table_info(${table})`).all();
  const keys = cols
    .filter((c) => c.pk)
    .map((c) => c.name)
    .join(",");
  const names = cols.map((c) => c.name).join(",");
  const projection = cols.map(({ name }) =>
    ["start_ns", "end_ns"].includes(name) ? `CAST(${name} AS TEXT)` : name,
  );
  const extras = sql
    .prepare(
      "SELECT sql FROM sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL",
    )
    .all(table);
  const temp = table + "_migrating";
  sql.exec(`CREATE TABLE ${temp} ${next.slice(next.indexOf("("))};
    INSERT INTO ${temp} (${names}) SELECT ${projection.join(",")} FROM ${table}`);
  const diff = sql
    .prepare(
      `SELECT
    (SELECT COUNT(*) FROM ${table}) != (SELECT COUNT(*) FROM ${temp})
    OR EXISTS(SELECT ${keys} FROM ${table} EXCEPT SELECT ${keys} FROM ${temp})
    OR EXISTS(SELECT ${keys} FROM ${temp} EXCEPT SELECT ${keys} FROM ${table}) AS changed`,
    )
    .get();
  if (diff.changed) throw Error("Migration changed row keys");
  sql.exec(`DROP TABLE ${table}; ALTER TABLE ${temp} RENAME TO ${table}`);
  for (const extra of extras) sql.exec(extra.sql);
}

function initSchema(sql) {
  sql.exec(
    "PRAGMA busy_timeout=15000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=OFF",
  );
  transaction(sql, () => {
    sql.exec("DROP VIEW IF EXISTS traces");
    migrate(sql, "spans", (ddl) =>
      ddl.replace(/\b(start_ns|end_ns)\s+INTEGER/gi, "$1 TEXT"),
    );
    migrate(sql, "memories", (ddl) =>
      ddl.includes("project_key")
        ? ddl
        : ddl
            .replace(/(pattern_key\s+TEXT\s+NOT NULL)\s+UNIQUE/i, "$1")
            .replace(
              /\)\s*$/,
              ", project_key TEXT NOT NULL DEFAULT '', UNIQUE(project_key, pattern_key))",
            ),
    );
    migrate(sql, "branches", (ddl) =>
      ddl.replace(
        /((?:segment_bytes_copied INTEGER|fork_latency_us REAL)) NOT NULL DEFAULT 0/g,
        "$1",
      ),
    );
    sql.exec(`
    CREATE TABLE IF NOT EXISTS spans (
      trace_id TEXT NOT NULL,
      span_id TEXT NOT NULL,
      parent_span_id TEXT,
      branch TEXT NOT NULL DEFAULT 'main',
      step_index INTEGER NOT NULL DEFAULT 0,
      project_id TEXT NOT NULL DEFAULT 'veripatch',
      agent_name TEXT NOT NULL DEFAULT 'veripatch-agent',
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'TOOL',
      provider TEXT NOT NULL DEFAULT 'local-deterministic',
      model TEXT NOT NULL DEFAULT 'local-deterministic',
      prompt_name TEXT NOT NULL DEFAULT 'repair-citation',
      prompt_version TEXT NOT NULL DEFAULT 'baseline',
      tool_name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'OK',
      status_message TEXT NOT NULL DEFAULT '',
      start_ns TEXT NOT NULL,
      end_ns TEXT NOT NULL,
      duration_ms REAL NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      output_text TEXT NOT NULL DEFAULT '',
      tool_args TEXT NOT NULL DEFAULT '{}',
      tool_result TEXT NOT NULL DEFAULT '{}',
      citation_verdict TEXT NOT NULL DEFAULT 'pass',
      fi_eval_score REAL,
      guardrail_triggered INTEGER NOT NULL DEFAULT 0,
      guardrail_policy TEXT NOT NULL DEFAULT '',
      merkle_head_hash TEXT NOT NULL DEFAULT '',
      forked_from_trace TEXT NOT NULL DEFAULT '',
      forked_from_step INTEGER,
      rule_id TEXT NOT NULL DEFAULT '',
      file_path TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL DEFAULT 'clean',
      attributes TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (trace_id, span_id, branch)
    );

    CREATE INDEX IF NOT EXISTS idx_spans_trace ON spans(trace_id, step_index);
    CREATE INDEX IF NOT EXISTS idx_spans_verdict ON spans(citation_verdict);
    CREATE INDEX IF NOT EXISTS idx_spans_rule ON spans(rule_id);
    CREATE INDEX IF NOT EXISTS idx_spans_branch ON spans(branch);
    CREATE INDEX IF NOT EXISTS idx_spans_kind ON spans(kind);

    CREATE TABLE IF NOT EXISTS scores (
      score_id TEXT PRIMARY KEY,
      trace_id TEXT NOT NULL,
      span_id TEXT,
      branch TEXT NOT NULL DEFAULT 'main',
      name TEXT NOT NULL,
      value_num REAL NOT NULL,
      value_bool INTEGER NOT NULL,
      value_cat TEXT NOT NULL DEFAULT '',
      pass INTEGER NOT NULL,
      source TEXT NOT NULL DEFAULT 'PROGRAMMATIC',
      experiment_id TEXT NOT NULL DEFAULT '',
      dataset_item_id TEXT NOT NULL DEFAULT '',
      evaluator_version TEXT NOT NULL DEFAULT 'veripatch-v2',
      rationale TEXT NOT NULL DEFAULT '',
      created_ns TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_scores_trace ON scores(trace_id, name);

    CREATE TABLE IF NOT EXISTS branches (
      branch_id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      parent TEXT NOT NULL DEFAULT 'main',
      source_trace_id TEXT NOT NULL,
      fork_trace_id TEXT NOT NULL DEFAULT '',
      fork_step INTEGER NOT NULL DEFAULT 0,
      prompt_policy TEXT NOT NULL DEFAULT 'strict-citation',
      model_policy TEXT NOT NULL DEFAULT 'local-deterministic',
      description TEXT NOT NULL DEFAULT '',
      merkle_root TEXT NOT NULL DEFAULT '',
      segment_bytes_copied INTEGER,
      shared_prefix_steps INTEGER NOT NULL DEFAULT 0,
      fork_latency_us REAL,
      merged_into TEXT NOT NULL DEFAULT '',
      merged_ns TEXT,
      created_ns TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_branches_source ON branches(source_trace_id);

    CREATE TABLE IF NOT EXISTS checkpoints (
      checkpoint_id TEXT PRIMARY KEY,
      trace_id TEXT NOT NULL,
      step_index INTEGER NOT NULL,
      span_name TEXT NOT NULL,
      reconstructed_msgs TEXT NOT NULL DEFAULT '[]',
      tool_cassettes TEXT NOT NULL DEFAULT '{}',
      merkle_head_hash TEXT NOT NULL DEFAULT '',
      created_ns TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_checkpoints_trace ON checkpoints(trace_id, step_index);

    CREATE TABLE IF NOT EXISTS memories (
      memory_id TEXT PRIMARY KEY,
      tier TEXT NOT NULL DEFAULT 'PROCEDURAL',
      user_id TEXT NOT NULL DEFAULT 'veripatch',
      agent_name TEXT NOT NULL DEFAULT 'veripatch-agent',
      rule_id TEXT NOT NULL DEFAULT '',
      file_path TEXT NOT NULL DEFAULT '',
      symbol TEXT NOT NULL DEFAULT '',
      failure_mode TEXT NOT NULL DEFAULT '',
      project_key TEXT NOT NULL DEFAULT '',
      pattern_key TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 1.0,
      salience REAL NOT NULL DEFAULT 0.9,
      valid_from_ns TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      hit_count INTEGER NOT NULL DEFAULT 0,
      source_trace_id TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      UNIQUE(project_key, pattern_key)
    );

    CREATE INDEX IF NOT EXISTS idx_memories_rule ON memories(rule_id, active);

    CREATE TABLE IF NOT EXISTS memory_edges (
      from_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      to_id TEXT NOT NULL,
      created_ns TEXT NOT NULL,
      PRIMARY KEY (from_id, relation, to_id)
    );

    CREATE TABLE IF NOT EXISTS query_log (
      query_id TEXT PRIMARY KEY,
      sql_text TEXT NOT NULL,
      engine TEXT NOT NULL,
      row_count INTEGER NOT NULL,
      elapsed_ms REAL NOT NULL,
      created_ns TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS promotions (
      branch_id TEXT PRIMARY KEY, project_key TEXT NOT NULL, trace_id TEXT NOT NULL,
      prompt_policy TEXT NOT NULL, model_policy TEXT NOT NULL, promoted_ns TEXT NOT NULL
    );
    `);
    for (const [table, additions] of Object.entries({
      spans: [
        "project_key TEXT NOT NULL DEFAULT ''",
        "finding_id TEXT NOT NULL DEFAULT ''",
        "version TEXT NOT NULL DEFAULT ''",
        "shared_from TEXT NOT NULL DEFAULT ''",
        "terminal TEXT NOT NULL DEFAULT ''",
      ],
      branches: ["reused_prefix_turns INTEGER", "physical_bytes_added INTEGER"],
      query_log: ["project_key TEXT NOT NULL DEFAULT ''"],
    })) {
      const names = sql
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((c) => c.name);
      for (const column of additions) {
        if (!names.includes(column.split(" ")[0]))
          sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
      }
    }
    sql.exec(`
    CREATE VIEW traces AS
    SELECT
      s.trace_id AS trace_id,
      s.project_key, s.finding_id, s.version,
      s.branch AS branch,
      MAX(CASE WHEN s.step_index = 0 THEN s.name ELSE '' END) AS name,
      MAX(s.agent_name) AS agent_name,
      MAX(CASE WHEN shared_from='' THEN s.provider END) AS provider,
      MAX(CASE WHEN shared_from='' THEN s.model END) AS model,
      MAX(CASE WHEN shared_from='' THEN s.prompt_version END) AS prompt_version,
      MAX(s.rule_id) AS rule_id, MAX(s.file_path) AS file_path, MAX(s.mode) AS mode,
      CASE WHEN MAX(terminal) IN ('blocked','error') THEN 'ERROR'
        WHEN MAX(terminal)='' AND MAX(CASE WHEN name='Human gate' THEN citation_verdict END) IS NULL
          AND SUM(status='ERROR')>0 THEN 'ERROR'
        ELSE 'OK' END AS status,
      COALESCE((SELECT COALESCE(NULLIF(g.terminal,''),g.citation_verdict)
        FROM spans g WHERE g.trace_id=s.trace_id AND (g.terminal!='' OR g.name IN ('Human decision','Human gate'))
        ORDER BY g.step_index DESC LIMIT 1), 'blocked') AS gate_status,
      'veripatch-local-v2' AS composite_source,
      (SELECT evaluator_version FROM scores sc WHERE sc.trace_id=s.trace_id AND sc.name='faithfulness' ORDER BY sc.created_ns DESC, rowid DESC LIMIT 1) AS metric_source,
      COUNT(*) AS span_count,
      ROUND(SUM(CASE WHEN shared_from='' THEN s.duration_ms ELSE 0 END), 2) AS duration_ms,
      SUM(CASE WHEN s.status = 'ERROR' THEN 1 ELSE 0 END) AS error_count,
      SUM(CASE WHEN s.citation_verdict = 'HALLUCINATION_DETECTED' THEN 1 ELSE 0 END) AS hallucination_count,
      SUM(CASE WHEN s.guardrail_triggered = 1 AND s.guardrail_policy LIKE 'memory:%' THEN 1 ELSE 0 END) AS memory_guard_hits,
      COALESCE(
        (SELECT sc.value_num FROM scores sc WHERE sc.trace_id = s.trace_id AND sc.name = 'fi_eval_composite' ORDER BY sc.created_ns DESC LIMIT 1),
        MAX(s.fi_eval_score),
        0.0
      ) AS fi_eval_score,
      COALESCE(
        (SELECT sc.value_num FROM scores sc WHERE sc.trace_id = s.trace_id AND sc.name = 'trajectory_quality' ORDER BY sc.created_ns DESC LIMIT 1),
        0.0
      ) AS trajectory_quality,
      COALESCE(
        (SELECT sc.value_num FROM scores sc WHERE sc.trace_id = s.trace_id AND sc.name = 'first_pass_citation' ORDER BY sc.created_ns DESC LIMIT 1),
        0.0
      ) AS first_pass_citation,
      (SELECT last.merkle_head_hash FROM spans last WHERE last.trace_id=s.trace_id
        ORDER BY last.step_index DESC LIMIT 1) AS merkle_head_hash,
      MAX(s.forked_from_trace) AS forked_from_trace,
      MAX(s.forked_from_step) AS forked_from_step,
      MIN(CASE WHEN shared_from='' THEN s.start_ns END) AS start_ns,
      MAX(s.end_ns) AS end_ns
    FROM spans s
    GROUP BY s.trace_id, s.branch;
  `);
  });
}

function splitSingleStatement(raw) {
  const sql = raw.trim();
  if (!sql || sql.includes("\0")) throw Error("Enter a SQL or ATQL query.");
  let mask = "";
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (sql.startsWith("--", i) || sql.startsWith("/*", i))
      throw Error("Comments are not supported.");
    if (ch === ";") {
      if (i !== sql.length - 1)
        throw Error("Execute one SQL or ATQL statement per query.");
      break;
    }
    if (!["'", '"', "`", "["].includes(ch)) {
      mask += ch;
      continue;
    }
    const end = ch === "[" ? "]" : ch;
    const start = i;
    for (;;) {
      if (++i >= sql.length)
        throw Error("Unterminated string literal in query.");
      if (sql[i] !== end) continue;
      if (end !== "]" && sql[i + 1] === end) {
        i++;
        continue;
      }
      break;
    }
    if (
      sql.slice(start + 1, i).toLowerCase() === "main" &&
      /^\s*\./.test(sql.slice(i + 1))
    )
      throw Error("Use project views");
    mask += " ".repeat(i - start + 1);
  }
  if (/\bmain\s*\./i.test(mask)) throw Error("Use project views");
  return { stmt: sql.slice(0, mask.length).trimEnd(), mask };
}

function loadSnapshot(runtime, file) {
  if (!fs.existsSync(file)) return runtime.open();
  const bytes = fs.readFileSync(file);
  try {
    if (!bytes.length) throw Error("Empty snapshot");
    return runtime.openBytes(bytes);
  } catch (cause) {
    const backup = file + ".corrupt." + Date.now() + ".bak";
    fs.writeFileSync(backup, bytes, { flag: "wx", mode: 0o600 });
    throw Error(
      "Corrupt TrajectDB snapshot preserved in " + path.basename(backup),
      { cause },
    );
  }
}

function remoteSyncEnabled(env = process.env) {
  return Boolean(env.VP_OFFLINE !== "1" && env.TRAJECTDB_URL);
}

async function mirrorRemote(endpoint, payload, env = process.env) {
  if (!remoteSyncEnabled(env)) return null;
  try {
    const baseUrl = new URL(env.TRAJECTDB_URL);
    if (!["http:", "https:"].includes(baseUrl.protocol)) return null;
    const url = baseUrl.href.replace(/\/$/, "") + endpoint;
    const headers = { "content-type": "application/json" };
    if (env.TRAJECTDB_API_KEY)
      headers.authorization = "Bearer " + env.TRAJECTDB_API_KEY;
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(4000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export class TrajectStore {
  constructor(dir, sql, wasmRt, wasmDb) {
    this.dir = dir;
    this.sqlitePath = path.join(dir, "trajectdb.sqlite");
    this.tdbPath = path.join(dir, "trajectdb.tdb");
    this.sql = sql;
    this.wasmRt = wasmRt;
    this.wasm = wasmDb;
    this.wasmVersion = wasmRt.version;
  }

  refresh() {
    const fresh = loadSnapshot(this.wasmRt, this.tdbPath);
    this.wasm.close();
    this.wasm = fresh;
  }

  // SQLite's cross-process writer lock covers the entire read/modify/rename cycle.
  writeSnapshot(work) {
    return transaction(this.sql, () => {
      this.refresh();
      const result = work();
      const tmp = this.tdbPath + ".tmp." + randomUUID();
      try {
        fs.writeFileSync(tmp, this.wasm.saveBytes(), {
          flag: "wx",
          flush: true,
          mode: 0o600,
        });
        fs.renameSync(tmp, this.tdbPath);
      } finally {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      }
      return result;
    });
  }

  recordRun(report, meta) {
    return this.writeSnapshot(() => this.insertRun(report, meta));
  }

  insertRun(report, meta = {}) {
    const branch = meta.branch || report.branch || "main";
    const promptPolicy = meta.promptPolicy || report.promptPolicy || "baseline";
    const modelName =
      meta.modelName ||
      report.modelName ||
      report.provider ||
      "local-deterministic";
    const ruleId = report.item?.rule || "";
    const filePath = sanitizeRelPath(report.item?.file || "");
    const mode = report.mode || "clean";
    const forkedFromTrace =
      meta.forkedFromTrace || report.forkedFromTrace || "";
    const forkedFromStep = Number.isInteger(meta.forkedFromStep)
      ? meta.forkedFromStep
      : Number.isInteger(report.forkedFromStep)
        ? report.forkedFromStep
        : null;

    const evalBreakdown = meta.evalScores || computeLocalEvalBreakdown(report);
    const { projectKey, item, version } = report;
    const shared = meta.prefix || [];
    const messages = shared.length
      ? this.wasm.reconstructConversation(shared.at(-1).merkle_head_hash)
      : [];
    if (messages.length !== shared.length)
      throw Error("Incomplete WASM checkpoint");
    for (const s of report.spans.slice(shared.length)) {
      messages.push({
        role:
          s.name === "Git snapshot"
            ? "system"
            : s.name === "Plan repair"
              ? "user"
              : spanTaxonomy(s.name).kind === "LLM"
                ? "assistant"
                : "tool",
        content: JSON.stringify({
          projectKey,
          version,
          name: s.name,
          input: s.attributes["tool.input"],
          output: s.attributes["tool.output"],
        }),
      });
    }

    const merkleIngest = this.wasm.ingestMessages(report.traceId, messages, {
      span_id: report.spanId || randomUUID().replace(/-/g, "").slice(0, 16),
      name: "Repair review",
      kind: "AGENT",
      model: modelName,
      status: report.status === "blocked" ? "ERROR" : "OK",
      latency_ms: (report.spans || []).reduce((a, s) => a + (s.ms || 0), 0),
      output_text: `${ruleId} ${filePath} status=${report.status} policy=${promptPolicy}`,
      attrs: {
        rule_id: ruleId,
        file_path: filePath,
        prompt_version: promptPolicy,
        branch,
        fi_eval_score: evalBreakdown.finalComposite,
      },
    });

    const merkleHead = merkleIngest.head_hash;
    if (!merkleHead || merkleIngest.reused_prefix_turns < shared.length)
      throw Error("WASM failed to reuse the saved conversation");
    // Compute prefix addresses in an isolated instance so the store only records one review root.
    const scratch = this.wasmRt.open();
    let heads;
    try {
      heads = messages.map(
        (_, i) =>
          shared[i]?.merkle_head_hash ||
          scratch.ingestMessages(report.traceId, messages.slice(0, i + 1))
            .head_hash,
      );
      if (heads.at(-1) !== merkleHead)
        throw Error("WASM checkpoint head mismatch");
    } finally {
      scratch.close();
    }

    const insertSpan = this.sql.prepare(`
      INSERT OR REPLACE INTO spans (
        trace_id, span_id, parent_span_id, branch, step_index, project_id, agent_name,
        name, kind, provider, model, prompt_name, prompt_version, tool_name,
        status, status_message, start_ns, end_ns, duration_ms,
        input_tokens, output_tokens, total_tokens, cost_usd,
        output_text, tool_args, tool_result, citation_verdict, fi_eval_score,
        guardrail_triggered, guardrail_policy, merkle_head_hash,
        forked_from_trace, forked_from_step, rule_id, file_path, mode, attributes,
        project_key, finding_id, version, shared_from, terminal
      ) VALUES (
        ?, ?, ?, ?, ?, 'veripatch', 'veripatch-agent',
        ?, ?, ?, ?, 'repair-citation', ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
    `);

    const insertCheckpoint = this.sql.prepare(`
      INSERT OR REPLACE INTO checkpoints (
        checkpoint_id, trace_id, step_index, span_name,
        reconstructed_msgs, tool_cassettes, merkle_head_hash, created_ns
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const spansToMirror = [];
    const spanList = report.spans || [];
    for (let i = 0; i < spanList.length; i++) {
      const s = spanList[i];
      const source = shared[i];
      const tax = spanTaxonomy(s.name);
      const toolInput = s.attributes?.["tool.input"] || "{}";
      const toolOutput = s.attributes?.["tool.output"] || "{}";
      let parsedOut = {};
      try {
        parsedOut = JSON.parse(toolOutput);
      } catch {}
      const verdict = s.verdict || parsedOut.verdict || "pass";
      const isErr =
        verdict === "HALLUCINATION_DETECTED" ||
        verdict === "error" ||
        verdict === "failed" ||
        verdict === "blocked";
      const status = isErr ? "ERROR" : "OK";
      const statusMessage =
        parsedOut.reason ||
        (verdict === "HALLUCINATION_DETECTED"
          ? "Citation verification failed"
          : "");
      const startNs = s.startNs;
      const endNs = s.endNs;
      const startMs = Math.floor(Number(BigInt(startNs) / 1_000_000n));
      const inTok = tax.kind === "LLM" ? estimateTokens(toolInput) + 120 : 0;
      const outTok = tax.kind === "LLM" ? estimateTokens(toolOutput) + 48 : 0;
      const guardrailTriggered =
        !source &&
        (verdict === "HALLUCINATION_DETECTED" ||
          Boolean(parsedOut.memoryIntercepted) ||
          verdict === "blocked")
          ? 1
          : 0;
      const guardrailPolicy = parsedOut.memoryIntercepted
        ? `memory:${parsedOut.memoryPattern || ruleId}`
        : verdict === "HALLUCINATION_DETECTED"
          ? "citation-anchor-v2"
          : tax.kind === "GUARDRAIL"
            ? promptPolicy
            : "";

      const stepMerkle = heads[i];
      const attrsObj = {
        "tool.input": toolInput,
        "tool.output": toolOutput,
        "guard.verdict": verdict,
        "trajectdb.branch": branch,
        "trajectdb.prompt_policy": promptPolicy,
        "trajectdb.merkle_head": merkleHead,
      };
      const outText =
        parsedOut.reason ||
        (parsedOut.memoryIntercepted
          ? `Memory guardrail prevented ${parsedOut.memoryPattern}`
          : `${s.name}: ${verdict}`);

      insertSpan.run(
        report.traceId,
        s.spanId,
        report.spanId || null,
        branch,
        i,
        s.name,
        tax.kind,
        source?.provider || report.provider,
        source?.model || modelName,
        source?.prompt_version || promptPolicy,
        tax.tool_name,
        status,
        statusMessage,
        startNs,
        endNs,
        Number((s.ms || 0).toFixed(3)),
        inTok,
        outTok,
        inTok + outTok,
        0,
        outText,
        toolInput,
        toolOutput,
        verdict,
        evalBreakdown.finalComposite,
        guardrailTriggered,
        guardrailPolicy,
        merkleHead,
        forkedFromTrace,
        forkedFromStep,
        ruleId,
        filePath,
        mode,
        source?.attributes || JSON.stringify(attrsObj),
        projectKey,
        item.id,
        version,
        source?.trace_id || "",
        i === spanList.length - 1 ? report.status : "",
      );

      if (!source)
        this.wasm.ingestSpan({
          span_id: `${branch}:${s.spanId}`,
          trace_id: report.traceId,
          parent_span_id: report.spanId || undefined,
          name: s.name,
          kind: tax.kind,
          model: modelName,
          tool_name: tax.tool_name,
          tool_args: toolInput,
          tool_result: toolOutput,
          status,
          error_message: statusMessage || undefined,
          timestamp_ms: startMs,
          latency_ms: Math.round(s.ms || 0),
          input_tokens: inTok,
          output_tokens: outTok,
          cost_usd: 0,
          prompt_head_hash: merkleHead,
          output_text: outText,
          attrs: {
            branch,
            step_index: i,
            rule_id: ruleId,
            citation_verdict: verdict,
            prompt_version: promptPolicy,
          },
        });

      const prefixMsgs = messages.slice(0, i + 1);
      insertCheckpoint.run(
        `ckpt_${report.traceId.slice(0, 12)}_s${i}`,
        report.traceId,
        i,
        s.name,
        JSON.stringify(prefixMsgs),
        JSON.stringify({
          value: meta.values[i],
          rule_id: ruleId,
          file_path: filePath,
          mode,
          span_name: s.name,
          verdict,
          tool_input: toolInput,
          tool_output: toolOutput,
        }),
        stepMerkle,
        endNs,
      );

      if (!source)
        spansToMirror.push({
          trace_id: report.traceId,
          span_id: s.spanId,
          parent_span_id: report.spanId || undefined,
          branch,
          step_index: i,
          project_id: "veripatch",
          agent_name: "veripatch-agent",
          name: s.name,
          kind: tax.kind,
          model: modelName,
          tool_name: tax.tool_name,
          status,
          start_ns: startNs,
          end_ns: endNs,
          output_text: outText,
          attributes: attrsObj,
        });
    }

    this.recordEvalScores(
      report.traceId,
      branch,
      evalBreakdown,
      meta.evalEngine || "veripatch-local-v2",
      ruleId,
    );

    // Failure-to-Memory automatic learning from any hallucinated citation attempt
    const learnedMemories = [];
    for (const [idx, att] of (report.attempts || []).entries()) {
      if (!att.result.valid && att.verifiedAt >= shared.length) {
        const mem = this.learnFromFailure({
          traceId: report.traceId,
          projectKey,
          item: report.item,
          mode,
          claim: att.claim,
          reason: att.result?.reason || "Citation verification failed",
          expected: report.expected,
          attemptIndex: idx + 1,
        });
        if (mem) learnedMemories.push(mem);
      }
    }

    if (report.memoryHitId) this.recordMemoryHit([report.memoryHitId]);
    if (meta.fork) {
      const { id, traceId, fromStep, parent } = meta.fork;
      this.sql
        .prepare(
          `INSERT INTO branches
        (branch_id,name,parent,source_trace_id,fork_trace_id,fork_step,prompt_policy,model_policy,merkle_root,shared_prefix_steps,reused_prefix_turns,physical_bytes_added,created_ns)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          branch,
          parent,
          traceId,
          report.traceId,
          fromStep,
          promptPolicy,
          modelName,
          shared.at(-1)?.merkle_head_hash || "",
          shared.length,
          merkleIngest.reused_prefix_turns,
          merkleIngest.physical_bytes_added,
          nowNs(),
        );
    }
    if (remoteSyncEnabled()) {
      mirrorRemote("/api/v1/spans/batch", { spans: spansToMirror }).catch(
        () => {},
      );
    }

    return {
      traceId: report.traceId,
      branch,
      merkleHead,
      merkleStats: {
        totalTurns: merkleIngest.total_turns,
        physicalBytesAdded: merkleIngest.physical_bytes_added,
        reusedPrefixTurns: merkleIngest.reused_prefix_turns,
        newNodes: merkleIngest.new_nodes,
        kvCacheReuseRatio: merkleIngest.kv_cache_reuse_ratio,
      },
      evalBreakdown,
      learnedMemories,
    };
  }

  recordDecision(report) {
    const head = this.writeSnapshot(() => this.insertDecision(report));
    if (head) report.trajectdb.merkleHead = head;
    return head;
  }

  insertDecision(report) {
    if (!report?.traceId || !report?.spans?.length) return;
    const last = report.spans.at(-1);
    if (!last || last.name !== "Human decision") return;
    const branch = report.branch || "main";
    const stepIndex = report.spans.length - 1;
    const ts = last.startNs;
    const verdict = report.status;
    const terminal = this.sql
      .prepare(
        "SELECT * FROM spans WHERE trace_id=? ORDER BY step_index DESC LIMIT 1",
      )
      .get(report.traceId);
    if (!terminal || terminal.terminal !== "pending")
      throw Error("Decision already closed.");
    this.sql
      .prepare("UPDATE spans SET terminal='' WHERE trace_id=?")
      .run(report.traceId);
    const toolInput = last.attributes?.["tool.input"] || "{}";
    const toolOutput = last.attributes?.["tool.output"] || "{}";
    const status = verdict === "blocked" ? "ERROR" : "OK";
    const conversation = this.wasm.reconstructConversation(
      terminal.merkle_head_hash,
    );
    if (conversation.length !== stepIndex)
      throw Error("Incomplete review before decision");
    conversation.push({
      role: "tool",
      content: JSON.stringify({
        projectKey: terminal.project_key,
        version: terminal.version,
        name: last.name,
        input: toolInput,
        output: toolOutput,
        verdict,
      }),
    });
    const decision = this.wasm.ingestMessages(report.traceId, conversation, {
      span_id: branch + ":" + last.spanId,
      parent_span_id: report.spanId,
      name: last.name,
      kind: "GUARDRAIL",
      tool_name: "human.gate",
      tool_args: toolInput,
      tool_result: toolOutput,
      output_text: verdict,
      status,
      timestamp_ms: Number(BigInt(ts) / 1000000n),
      latency_ms: Math.round(last.ms),
      attrs: { branch, step_index: stepIndex, citation_verdict: verdict },
    });
    if (!decision.head_hash || decision.reused_prefix_turns < stepIndex)
      throw Error("Decision did not extend the saved review");

    this.sql
      .prepare(
        `INSERT OR REPLACE INTO spans (
          trace_id, span_id, parent_span_id, branch, step_index, project_id, agent_name,
          name, kind, provider, model, prompt_name, prompt_version, tool_name,
          status, status_message, start_ns, end_ns, duration_ms,
          output_text, tool_args, tool_result, citation_verdict, fi_eval_score,
          guardrail_triggered, guardrail_policy, merkle_head_hash,
          rule_id, file_path, mode, attributes, project_key, finding_id, version, terminal
        ) VALUES (
          ?, ?, ?, ?, ?, 'veripatch', 'veripatch-agent',
          ?, 'GUARDRAIL', ?, ?, 'repair-citation', ?, 'human.gate',
          ?, '', ?, ?, ?,
          ?, ?, ?, ?, ?,
          0, 'human-approval', ?,
          ?, ?, ?, ?, ?, ?, ?, ?
        )`,
      )
      .run(
        report.traceId,
        last.spanId,
        report.spanId || null,
        branch,
        stepIndex,
        last.name,
        report.provider || "local-deterministic",
        report.modelName || report.provider || "local-deterministic",
        report.promptPolicy || "baseline",
        status,
        ts,
        last.endNs,
        Number((last.ms || 0).toFixed(3)),
        `Human decision: ${verdict}`,
        toolInput,
        toolOutput,
        verdict,
        computeLocalEvalBreakdown(report).finalComposite,
        decision.head_hash,
        report.item?.rule || "",
        sanitizeRelPath(report.item?.file || ""),
        report.mode || "clean",
        JSON.stringify(last.attributes || {}),
        terminal.project_key,
        terminal.finding_id,
        terminal.version,
        verdict,
      );
    this.sql.prepare(`INSERT INTO checkpoints VALUES(?,?,?,?,?,?,?,?)`).run(
      "decision_" + report.traceId,
      report.traceId,
      stepIndex,
      last.name,
      JSON.stringify(conversation),
      JSON.stringify({
        tool_input: toolInput,
        tool_output: toolOutput,
        value: verdict,
      }),
      decision.head_hash,
      last.endNs,
    );

    this.sql
      .prepare(
        `INSERT OR REPLACE INTO scores (
          score_id, trace_id, span_id, branch, name, value_num, value_bool,
          value_cat, pass, source, evaluator_version, rationale, created_ns
        ) VALUES (?, ?, ?, ?, 'human_decision', ?, ?, ?, ?, 'HUMAN', 'veripatch-gate', ?, ?)`,
      )
      .run(
        `sc_${report.traceId.slice(0, 12)}_human`,
        report.traceId,
        last.spanId,
        branch,
        verdict === "applied" ? 1.0 : 0.0,
        verdict === "applied" ? 1 : 0,
        verdict,
        verdict === "applied" ? 1 : 0,
        `Decision recorded (${verdict})`,
        ts,
      );
    return decision.head_hash;
  }

  recordEvalScores(
    traceId,
    branch = "main",
    breakdown = {},
    evaluatorVersion = "veripatch-local-v2",
    datasetItemId = "",
  ) {
    const ts = nowNs();
    const stmt = this.sql.prepare(`
      INSERT OR REPLACE INTO scores (
        score_id, trace_id, span_id, branch, name, value_num, value_bool,
        value_cat, pass, source, experiment_id, dataset_item_id,
        evaluator_version, rationale, created_ns
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, 'PROGRAMMATIC', ?, ?, ?, ?, ?)
    `);

    const entries = [
      [
        "faithfulness",
        breakdown.faithfulness ?? 0,
        "Exact file, line, and quote anchor",
      ],
      [
        "groundedness",
        breakdown.groundedness ?? 0,
        "Enclosing symbol and ordered call list",
      ],
      [
        "compliance",
        breakdown.compliance ?? 0,
        "Team policy passed with human gate held",
      ],
      [
        "passRate",
        breakdown.passRate ?? 0,
        "Patched test suite exited zero with passing tests",
      ],
      [
        "first_pass_citation",
        breakdown.firstPassCitation ?? 0,
        "Zero hallucination on attempt 1",
      ],
      [
        "fi_eval_composite",
        breakdown.finalComposite ?? 0,
        "Local mean of four runtime checks",
      ],
      [
        "trajectory_quality",
        breakdown.trajectoryQuality ?? 0,
        "Composite score including first-pass citation fidelity",
      ],
    ];

    const runtime = evaluatorVersion === "veripatch-local-v2";
    for (const [metric, val, rationale] of runtime
      ? entries
      : entries.slice(0, 4)) {
      const num = Number(val ?? 0);
      const passed = num >= 1 ? 1 : 0;
      stmt.run(
        `sc_${traceId}_${evaluatorVersion}_${metric}`,
        traceId,
        branch,
        metric,
        num,
        passed,
        passed ? "pass" : "fail",
        passed,
        branch,
        datasetItemId,
        evaluatorVersion,
        rationale,
        ts,
      );
    }

    if (runtime)
      this.sql
        .prepare(
          `UPDATE spans SET fi_eval_score = ? WHERE trace_id = ? AND branch = ?`,
        )
        .run(Number(breakdown.finalComposite ?? 0), traceId, branch);
  }

  learnFromFailure({
    traceId,
    projectKey,
    item,
    mode,
    claim,
    reason,
    expected,
  }) {
    const ruleId = item.rule || "RULE";
    const filePath = sanitizeRelPath(item.file || "");
    const symbol = item.symbol || "";
    const failureMode = mode && mode !== "clean" ? mode : "citation";
    const patternKey = `${ruleId}::${failureMode}`;
    const memoryId = `mem_${sha256Hex(projectKey + ":" + patternKey).slice(0, 12)}`;
    const ts = nowNs();
    const badSnippet =
      failureMode === "line"
        ? `rejected line ${claim?.line} vs anchor ${expected.line}`
        : failureMode === "api"
          ? `rejected APIs ${JSON.stringify(claim?.apis || [])} vs allowed ${JSON.stringify(expected.apis || [])}`
          : failureMode === "symbol"
            ? `rejected symbol ${claim?.symbol} vs enclosing ${expected.symbol}`
            : reason;
    const content = `[${ruleId}] ${filePath}:${expected.line} (${symbol}) guardrail for ${failureMode}: ${reason}. Never repeat (${badSnippet}); anchor exact line ${expected.line}, symbol ${expected.symbol}, calls ${JSON.stringify(expected.apis || [])}.`;

    const existing = this.sql
      .prepare(
        `SELECT memory_id, salience, hit_count FROM memories WHERE project_key = ? AND pattern_key = ?`,
      )
      .get(projectKey, patternKey);

    if (existing) {
      const nextSalience = Math.min(
        1.0,
        Number(((existing.salience || 0.85) + 0.03).toFixed(3)),
      );
      this.sql
        .prepare(
          `UPDATE memories SET salience = ?, valid_from_ns = ?, active = 1, source_trace_id = ?, content = ? WHERE memory_id = ?`,
        )
        .run(nextSalience, ts, traceId, content, existing.memory_id);
    } else {
      this.sql
        .prepare(
          `INSERT INTO memories (
            memory_id, project_key, tier, user_id, agent_name, rule_id, file_path, symbol,
            failure_mode, pattern_key, confidence, salience, valid_from_ns,
            active, hit_count, source_trace_id, content
          ) VALUES (?, ?, 'PROCEDURAL', 'veripatch', 'veripatch-agent', ?, ?, ?, ?, ?, 1.0, 0.92, ?, 1, 0, ?, ?)`,
        )
        .run(
          memoryId,
          projectKey,
          ruleId,
          filePath,
          symbol,
          failureMode,
          patternKey,
          ts,
          traceId,
          content,
        );
    }

    const ruleNodeId = `rule_${projectKey}_${ruleId}`;
    this.sql
      .prepare(
        `INSERT OR IGNORE INTO memory_edges (from_id, relation, to_id, created_ns) VALUES (?, 'guards_rule', ?, ?)`,
      )
      .run(memoryId, ruleNodeId, ts);

    // Persist into official TrajectDB Edge WASM cognitive memory + 1-hop knowledge graph
    this.wasm.remember(memoryId, projectKey, content, {
      validFromMs: Date.now(),
      importance: 0.95,
    });
    try {
      this.wasm.addMemoryEdge(memoryId, "guards_rule", ruleNodeId);
    } catch {}

    return this.sql
      .prepare(`SELECT * FROM memories WHERE memory_id = ?`)
      .get(memoryId);
  }

  recallGuardrails({
    projectKey = "sample",
    rule = "",
    file = "",
    symbol = "",
    mode = "",
    query = "",
    topK = 5,
  } = {}) {
    const cleanFile = sanitizeRelPath(file);
    const searchQuery =
      query ||
      [rule, cleanFile, symbol, mode && mode !== "clean" ? mode : "citation"]
        .filter(Boolean)
        .join(" ");

    this.refresh();
    let wasmHits = [];
    try {
      wasmHits =
        this.wasm.recall(projectKey, searchQuery, {
          topK: Math.max(topK, 8),
        }) || [];
    } catch {
      wasmHits = [];
    }
    const wasmScoreById = new Map(wasmHits.map((h) => [h.id, h.score]));

    let rows;
    if (rule || cleanFile || symbol) {
      rows = this.sql
        .prepare(
          `SELECT * FROM memories
           WHERE project_key = ? AND active = 1
             AND (
               (? != '' AND rule_id = ?)
               OR (? != '' AND file_path = ?)
               OR (? != '' AND symbol = ?)
             )
           ORDER BY salience DESC, hit_count DESC, valid_from_ns DESC
           LIMIT ?`,
        )
        .all(
          projectKey,
          rule,
          rule,
          cleanFile,
          cleanFile,
          symbol,
          symbol,
          topK,
        );
    } else if (searchQuery) {
      const like = `%${searchQuery}%`;
      rows = this.sql
        .prepare(
          `SELECT * FROM memories
           WHERE project_key = ? AND active = 1
             AND (content LIKE ? OR rule_id LIKE ? OR file_path LIKE ? OR failure_mode LIKE ? OR symbol LIKE ?)
           ORDER BY salience DESC, hit_count DESC, valid_from_ns DESC
           LIMIT ?`,
        )
        .all(projectKey, like, like, like, like, like, topK);
      if (!rows.length && wasmHits.length) {
        const ids = wasmHits.map((h) => h.id);
        rows = ids
          .map((id) =>
            this.sql
              .prepare(
                `SELECT * FROM memories WHERE memory_id = ? AND project_key = ? AND active = 1`,
              )
              .get(id, projectKey),
          )
          .filter(Boolean)
          .slice(0, topK);
      }
    } else {
      rows = this.sql
        .prepare(
          `SELECT * FROM memories WHERE project_key = ? AND active = 1 ORDER BY salience DESC, hit_count DESC, valid_from_ns DESC LIMIT ?`,
        )
        .all(projectKey, topK);
    }

    return rows.map((row) => ({
      ...row,
      active: Boolean(row.active),
      bm25_score: Number(
        (wasmScoreById.get(row.memory_id) ?? row.salience * 0.1).toFixed(5),
      ),
      mode_match: Boolean(mode && row.failure_mode === mode),
    }));
  }

  recordMemoryHit(memoryIds = []) {
    if (!memoryIds.length) return;
    const stmt = this.sql.prepare(
      `UPDATE memories SET hit_count = hit_count + 1, salience = MIN(1.0, ROUND(salience + 0.02, 3)) WHERE memory_id = ?`,
    );
    for (const id of memoryIds) stmt.run(id);
  }

  restorePrefix(traceId, fromStep) {
    const rows = this.sql
      .prepare(
        `SELECT s.*, c.tool_cassettes, c.merkle_head_hash AS checkpoint_head
      FROM spans s JOIN checkpoints c USING(trace_id,step_index)
      WHERE s.trace_id=? AND s.step_index<? ORDER BY s.step_index`,
      )
      .all(traceId, fromStep);
    if (
      rows.length !== fromStep ||
      rows.some((s, i) => s.step_index !== i || !s.project_key)
    )
      throw Object.assign(Error("Missing replay state. Run a fresh review."), {
        status: 409,
      });
    if (!fromStep) return [];
    this.refresh();
    const messages = this.wasm.reconstructConversation(
      rows.at(-1).checkpoint_head,
    );
    if (messages.length !== fromStep) throw Error("Missing checkpoint turns");
    return rows.map((s, i) => {
      const { name, input, output, projectKey, version } = JSON.parse(
        messages[i].content,
      );
      if (
        name !== s.name ||
        input !== s.tool_args ||
        output !== s.tool_result ||
        projectKey !== s.project_key ||
        version !== s.version
      )
        throw Error("Checkpoint does not match the original span");
      return {
        ...s,
        merkle_head_hash: s.checkpoint_head,
        value: JSON.parse(s.tool_cassettes).value,
      };
    });
  }

  mainPolicy(projectKey) {
    return this.sql
      .prepare(
        "SELECT * FROM promotions WHERE project_key=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(projectKey);
  }

  mergeBranch(branchIdOrName, projectKey) {
    return transaction(this.sql, () => {
      const branch = this.sql
        .prepare("SELECT * FROM branches WHERE branch_id=? OR name=?")
        .get(branchIdOrName, branchIdOrName);
      if (!branch) throw Error("Branch not found");
      const trace = this.getTraceDetail(branch.fork_trace_id)?.trace;
      if (
        !trace?.project_key ||
        (projectKey && trace.project_key !== projectKey)
      )
        throw Error("Trace not found");
      if (branch.merged_into) return branch;
      if (
        !["pending", "applied"].includes(trace.gate_status) ||
        trace.fi_eval_score !== 1 ||
        branch.prompt_policy === "baseline-v1"
      )
        throw Object.assign(
          Error("Only verified, passing reviews can be promoted."),
          { status: 409 },
        );
      this.refresh();
      this.wasm.reconstructConversation(trace.merkle_head_hash);
      const ts = nowNs();
      this.sql
        .prepare("INSERT INTO promotions VALUES(?,?,?,?,?,?)")
        .run(
          branch.branch_id,
          trace.project_key,
          trace.trace_id,
          branch.prompt_policy,
          branch.model_policy,
          ts,
        );
      this.sql
        .prepare(
          "UPDATE branches SET merged_into='main', merged_ns=? WHERE branch_id=?",
        )
        .run(ts, branch.branch_id);
      return { ...branch, merged_into: "main", merged_ns: ts };
    });
  }

  diffTrajectories(baseTraceId, targetTraceId, branchMeta = null) {
    const baseSpans = this.sql
      .prepare(`SELECT * FROM spans WHERE trace_id = ? ORDER BY step_index ASC`)
      .all(baseTraceId);
    const targetSpans = this.sql
      .prepare(`SELECT * FROM spans WHERE trace_id = ? ORDER BY step_index ASC`)
      .all(targetTraceId);
    if (!baseSpans.length) throw Error(`Base trace not found: ${baseTraceId}`);
    if (!targetSpans.length)
      throw Error(`Target trace not found: ${targetTraceId}`);

    branchMeta ??= this.sql
      .prepare(
        "SELECT * FROM branches WHERE source_trace_id=? AND fork_trace_id=?",
      )
      .get(baseTraceId, targetTraceId);
    const getScoresMap = (tid) => {
      const rows = this.sql
        .prepare(
          `SELECT name, value_num, pass FROM scores WHERE trace_id = ? AND evaluator_version='veripatch-local-v2'`,
        )
        .all(tid);
      return Object.fromEntries(rows.map((r) => [r.name, r.value_num]));
    };

    const baseScores = getScoresMap(baseTraceId);
    const targetScores = getScoresMap(targetTraceId);
    const forkStep =
      branchMeta?.fork_step ??
      targetSpans.find((s) => Number.isInteger(s.forked_from_step))
        ?.forked_from_step ??
      0;

    const sharedStates = new Set(
      this.sql
        .prepare(
          `SELECT a.step_index FROM checkpoints a JOIN checkpoints b ON a.step_index=b.step_index AND a.merkle_head_hash=b.merkle_head_hash AND a.tool_cassettes=b.tool_cassettes WHERE a.trace_id=? AND b.trace_id=?`,
        )
        .all(baseTraceId, targetTraceId)
        .map((row) => row.step_index),
    );
    const maxLen = Math.max(baseSpans.length, targetSpans.length);
    const steps = [];
    for (let i = 0; i < maxLen; i++) {
      const a = baseSpans[i] || null;
      const b = targetSpans[i] || null;
      let status = "modified";
      const same =
        a &&
        b &&
        a.name === b.name &&
        a.tool_args === b.tool_args &&
        a.tool_result === b.tool_result &&
        a.citation_verdict === b.citation_verdict &&
        a.status === b.status;
      if (
        i < forkStep &&
        same &&
        a.span_id === b.span_id &&
        b.shared_from === baseTraceId &&
        sharedStates.has(i) &&
        steps.every((row) => row.diffStatus === "shared_prefix")
      ) {
        status = "shared_prefix";
      } else if (a && !b) {
        status = "eliminated";
      } else if (!a && b) {
        status = "added";
      } else if (same) {
        status = "identical";
      }
      steps.push({
        step: i,
        diffStatus: status,
        shared: status === "shared_prefix",
        base: a
          ? {
              spanId: a.span_id,
              name: a.name,
              kind: a.kind,
              tool: a.tool_name,
              verdict: a.citation_verdict,
              status: a.status,
              durationMs: a.duration_ms,
              message: a.status_message || a.output_text,
            }
          : null,
        target: b
          ? {
              spanId: b.span_id,
              name: b.name,
              kind: b.kind,
              tool: b.tool_name,
              verdict: b.citation_verdict,
              status: b.status,
              durationMs: b.duration_ms,
              message: b.status_message || b.output_text,
            }
          : null,
      });
    }

    const countHallucinations = (list) =>
      list.filter((s) => s.citation_verdict === "HALLUCINATION_DETECTED")
        .length;
    const countAttempts = (list) =>
      list.filter(
        (s) => s.name === "Propose diff" || s.name === "Correct citation",
      ).length;
    const sumMs = (list) =>
      Number(
        list
          .reduce((acc, s) => acc + (s.shared_from ? 0 : s.duration_ms), 0)
          .toFixed(2),
      );
    const countMemGuards = (list) =>
      list.filter(
        (s) =>
          s.guardrail_triggered === 1 &&
          s.guardrail_policy.startsWith("memory:"),
      ).length;

    const baseHalluc = countHallucinations(baseSpans);
    const targetHalluc = countHallucinations(targetSpans);
    const baseEval = Number(
      (baseScores.fi_eval_composite ?? baseSpans[0].fi_eval_score ?? 0).toFixed(
        4,
      ),
    );
    const targetEval = Number(
      (
        targetScores.fi_eval_composite ??
        targetSpans[0].fi_eval_score ??
        0
      ).toFixed(4),
    );
    const baseQuality = Number(
      (baseScores.trajectory_quality ?? baseEval).toFixed(4),
    );
    const targetQuality = Number(
      (targetScores.trajectory_quality ?? targetEval).toFixed(4),
    );
    const baseFirstPass = Number(
      baseScores.first_pass_citation ?? (baseHalluc === 0 ? 1 : 0),
    );
    const targetFirstPass = Number(
      targetScores.first_pass_citation ?? (targetHalluc === 0 ? 1 : 0),
    );

    return {
      baseTraceId,
      targetTraceId,
      branch: branchMeta || null,
      forkStep,
      reuse: {
        sharedPrefixSteps: steps.filter((s) => s.shared).length,
        reusedPrefixTurns: branchMeta?.reused_prefix_turns,
        physicalBytesAdded: branchMeta?.physical_bytes_added,
        merkleRoot: branchMeta?.merkle_root,
      },
      summary: {
        evaluator: "veripatch-local-v2",
        ruleId: baseSpans[0].rule_id,
        filePath: baseSpans[0].file_path,
        basePolicy: baseSpans.at(-1).prompt_version,
        targetPolicy: targetSpans.at(-1).prompt_version,
        baseModel: baseSpans.at(-1).model,
        targetModel: targetSpans.at(-1).model,
        hallucinations: {
          base: baseHalluc,
          target: targetHalluc,
          delta: targetHalluc - baseHalluc,
        },
        firstPassCitation: {
          base: baseFirstPass,
          target: targetFirstPass,
          delta: Number((targetFirstPass - baseFirstPass).toFixed(4)),
        },
        fiEvalScore: {
          base: baseEval,
          target: targetEval,
          delta: Number((targetEval - baseEval).toFixed(4)),
        },
        trajectoryQuality: {
          base: baseQuality,
          target: targetQuality,
          delta: Number((targetQuality - baseQuality).toFixed(4)),
        },
        attempts: {
          base: countAttempts(baseSpans),
          target: countAttempts(targetSpans),
          delta: countAttempts(targetSpans) - countAttempts(baseSpans),
        },
        durationMs: {
          base: sumMs(baseSpans),
          target: sumMs(targetSpans),
          delta: Number((sumMs(targetSpans) - sumMs(baseSpans)).toFixed(2)),
        },
        memoryGuardHits: {
          base: countMemGuards(baseSpans),
          target: countMemGuards(targetSpans),
        },
        metrics: {
          faithfulness: {
            base: baseScores.faithfulness ?? 0,
            target: targetScores.faithfulness ?? 0,
          },
          groundedness: {
            base: baseScores.groundedness ?? 0,
            target: targetScores.groundedness ?? 0,
          },
          compliance: {
            base: baseScores.compliance ?? 0,
            target: targetScores.compliance ?? 0,
          },
          passRate: {
            base: baseScores.passRate ?? 0,
            target: targetScores.passRate ?? 0,
          },
        },
      },
      steps,
    };
  }

  diffBranch(branchIdOrName) {
    const branch = this.sql
      .prepare(`SELECT * FROM branches WHERE branch_id = ? OR name = ?`)
      .get(branchIdOrName, branchIdOrName);
    if (!branch) throw Error(`Branch not found: ${branchIdOrName}`);
    if (!branch.fork_trace_id)
      throw Error(`Branch ${branch.name} has not been replayed yet.`);
    return this.diffTrajectories(
      branch.source_trace_id,
      branch.fork_trace_id,
      branch,
    );
  }

  executeQuery(rawSql, projectKey = "sample") {
    const t0 = performance.now();
    const { stmt, mask } = splitSingleStatement(rawSql);
    const upper = stmt.toUpperCase();

    const finish = (engine, columns, rows) => {
      const elapsedMs = Number((performance.now() - t0).toFixed(3));
      try {
        this.sql
          .prepare(
            `INSERT INTO query_log (query_id, sql_text, engine, row_count, elapsed_ms, created_ns,project_key) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            `q_${randomUUID().slice(0, 10)}`,
            stmt.slice(0, 1000),
            engine,
            rows.length,
            elapsedMs,
            nowNs(),
            projectKey,
          );
      } catch {}
      return {
        engine,
        sql: stmt,
        columns,
        rows,
        row_count: rows.length,
        elapsed_ms: elapsedMs,
      };
    };

    // ATQL 1: SHOW TABLES
    if (/^SHOW\s+TABLES$/i.test(stmt)) {
      const rows = this.sql
        .prepare(
          "SELECT name AS table_name, type FROM sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all()
        .map(({ table_name, type }) => ({
          table_name,
          engine: ["spans", "memories", "memory_edges"].includes(table_name)
            ? "SQLite + TrajectDB WASM"
            : "SQLite",
          description: type,
        }));
      return finish(
        "TrajectDB ATQL",
        ["table_name", "engine", "description"],
        rows,
      );
    }

    // ATQL 2: SHOW BRANCHES
    if (/^SHOW\s+BRANCHES$/i.test(stmt)) {
      const rows = this.sql
        .prepare(
          `SELECT branch_id, name, parent, source_trace_id, fork_trace_id, fork_step, prompt_policy, model_policy, shared_prefix_steps, reused_prefix_turns, physical_bytes_added, merged_into FROM branches WHERE source_trace_id IN (SELECT trace_id FROM traces WHERE project_key=?) ORDER BY created_ns DESC LIMIT 100`,
        )
        .all(projectKey);
      return finish(
        "TrajectDB ATQL",
        rows.length
          ? Object.keys(rows[0])
          : ["branch_id", "name", "prompt_policy"],
        rows,
      );
    }

    // ATQL 3: SHOW QUERIES
    const showQueries = stmt.match(/^SHOW\s+QUERIES(?:\s+LIMIT\s+(\d+))?$/i);
    if (showQueries) {
      const lim = Math.min(100, Math.max(1, Number(showQueries[1] || 25)));
      const rows = this.sql
        .prepare(
          `SELECT query_id, engine, row_count, elapsed_ms, sql_text FROM query_log WHERE project_key=? ORDER BY created_ns DESC LIMIT ?`,
        )
        .all(projectKey, lim);
      return finish(
        "TrajectDB ATQL",
        rows.length
          ? Object.keys(rows[0])
          : ["query_id", "engine", "row_count", "elapsed_ms", "sql_text"],
        rows,
      );
    }

    // ATQL 4: DESCRIBE <table>
    const descMatch = stmt.match(/^(?:DESCRIBE|DESC)\s+([a-zA-Z_]\w*)$/i);
    if (descMatch) {
      const tbl = descMatch[1];
      const allowed = new Set([
        "spans",
        "traces",
        "scores",
        "branches",
        "checkpoints",
        "memories",
        "memory_edges",
        "query_log",
        "promotions",
      ]);
      if (!allowed.has(tbl)) throw Error(`Unknown TrajectDB table: ${tbl}`);
      const cols = this.sql.prepare(`PRAGMA table_info(${tbl})`).all();
      const rows = cols.map((c) => ({
        column: c.name,
        type: c.type || "TEXT",
        nullable: c.notnull ? "NO" : "YES",
        primary_key: c.pk ? "YES" : "NO",
      }));
      return finish(
        "TrajectDB ATQL",
        ["column", "type", "nullable", "primary_key"],
        rows,
      );
    }

    // ATQL 5: SHOW TREE '<trace_id>'
    const treeMatch = stmt.match(/^SHOW\s+TREE\s+'([^']+)'$/i);
    if (treeMatch) {
      const tid = treeMatch[1];
      this.checkProject(tid, projectKey);
      const rows = this.sql
        .prepare(
          `SELECT step_index, branch, name, kind, tool_name, citation_verdict, status, duration_ms, guardrail_policy, SUBSTR(merkle_head_hash, 1, 12) AS merkle_prefix FROM spans WHERE trace_id = ? ORDER BY step_index ASC`,
        )
        .all(tid);
      return finish(
        "TrajectDB ATQL",
        rows.length
          ? Object.keys(rows[0])
          : ["step_index", "name", "kind", "citation_verdict", "duration_ms"],
        rows,
      );
    }

    // ATQL 6: DIFF TRAJECTORIES '<trace_a>' VS '<trace_b>'
    const diffMatch = stmt.match(
      /^DIFF\s+TRAJECTOR(?:Y|IES)\s+'([^']+)'\s+VS\s+'([^']+)'$/i,
    );
    if (diffMatch) {
      for (const id of diffMatch.slice(1)) this.checkProject(id, projectKey);
      const diff = this.diffTrajectories(diffMatch[1], diffMatch[2]);
      const rows = diff.steps.map((s) => ({
        step: s.step,
        op: s.diffStatus,
        base_step: s.base ? `${s.base.name} (${s.base.verdict})` : "-",
        branch_step: s.target ? `${s.target.name} (${s.target.verdict})` : "-",
        base_ms: s.base?.durationMs ?? 0,
        branch_ms: s.target?.durationMs ?? 0,
      }));
      return finish(
        "TrajectDB ATQL",
        ["step", "op", "base_step", "branch_step", "base_ms", "branch_ms"],
        rows,
      );
    }

    // ATQL 7: REPLAY '<trace_id>' FROM STEP <n>
    const replayMatch = stmt.match(
      /^REPLAY\s+'([^']+)'\s+FROM\s+STEP\s+(\d+)$/i,
    );
    if (replayMatch) {
      const tid = replayMatch[1];
      const stepNum = Number(replayMatch[2]);
      this.checkProject(tid, projectKey);
      const spans = this.getTraceDetail(tid).spans;
      if (!spans[stepNum]) throw Error("Invalid replay step.");
      this.restorePrefix(tid, stepNum);
      const rows = this.sql
        .prepare(
          `SELECT s.step_index AS step, s.name, s.tool_args AS input, s.tool_result AS output, s.citation_verdict AS verdict, c.merkle_head_hash AS head_after_step
        FROM spans s JOIN checkpoints c USING(trace_id,step_index)
        WHERE s.trace_id=? AND s.step_index>=? ORDER BY s.step_index`,
        )
        .all(tid, stepNum);
      return finish(
        "Recorded replay (read-only, no execution)",
        Object.keys(rows[0]),
        rows,
      );
    }

    // ATQL 8: RECALL MEMORY '<query>' [LIMIT N]
    const recallMatch = stmt.match(
      /^RECALL\s+MEMORY\s+'([^']*)'(?:\s+LIMIT\s+(\d+))?$/i,
    );
    if (recallMatch) {
      const q = recallMatch[1];
      const lim = Math.min(50, Math.max(1, Number(recallMatch[2] || 10)));
      const hits = this.recallGuardrails({ projectKey, query: q, topK: lim });
      const rows = hits.map((m) => ({
        memory_id: m.memory_id,
        tier: m.tier,
        rule_id: m.rule_id,
        failure_mode: m.failure_mode,
        salience: m.salience,
        bm25_score: m.bm25_score,
        hit_count: m.hit_count,
        content: m.content,
      }));
      return finish(
        "TrajectDB WASM+SQL",
        rows.length
          ? Object.keys(rows[0])
          : [
              "memory_id",
              "tier",
              "rule_id",
              "failure_mode",
              "salience",
              "bm25_score",
              "hit_count",
              "content",
            ],
        rows,
      );
    }

    // Standard Read-Only Analytical SQL (with optional ATQL TRAJECTORY '...' predicate rewrite!)
    if (!/^(SELECT|WITH|EXPLAIN\s+QUERY\s+PLAN\s+SELECT)\b/i.test(upper)) {
      throw Error(
        "Only read-only SELECT/WITH SQL and TrajectDB ATQL (SHOW TABLES, SHOW TREE, SHOW BRANCHES, DIFF TRAJECTORIES, REPLAY, RECALL MEMORY, DESCRIBE) are permitted.",
      );
    }
    const forbidden =
      /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|REPLACE|TRIGGER|LOAD_EXTENSION)\b/i;
    if (forbidden.test(mask)) {
      throw Error(
        "Write or schema-mutating SQL is blocked in the read-only query console.",
      );
    }

    let engineLabel = "SQLite";
    let sources;
    const executableSql = stmt.replace(
      /\bTRAJECTORY\s+'([^']+)'/gi,
      (match, pattern, offset) => {
        if (!/^TRAJECTORY/i.test(mask.slice(offset))) return match;
        const { ids, wasm, sequence } = this.matchTrajectoryPattern(
          pattern,
          projectKey,
        );
        sources = { wasm, sequence };
        engineLabel = `SQLite sequence (${sequence.length}) + TrajectDB WASM (${wasm.length})`;
        if (!ids.length) return "1 = 0";
        return (
          "trace_id IN (" +
          ids.map((id) => "'" + id.replace(/'/g, "''") + "'").join(", ") +
          ")"
        );
      },
    );
    const reader = this.reader(projectKey);
    try {
      const prepared = reader.prepare(executableSql);
      const capped = [];
      for (const row of prepared.iterate()) {
        capped.push(row);
        if (capped.length === MAX_SQL_ROWS) break;
      }
      const columns = capped.length
        ? Object.keys(capped[0])
        : (prepared.columns?.() || []).map((c) => c.name);
      return { ...finish(engineLabel, columns, capped), sources };
    } finally {
      reader.close();
    }
  }

  checkProject(traceId, projectKey) {
    if (
      !this.sql
        .prepare("SELECT 1 FROM spans WHERE trace_id=? AND project_key=?")
        .get(traceId, projectKey)
    )
      throw Object.assign(Error("Trace not found in this project."), {
        status: 404,
      });
  }

  reader(projectKey) {
    const db = new DatabaseSync(this.sqlitePath, { readOnly: true });
    db.function("current_project", () => projectKey);
    for (const name of [
      "spans",
      "traces",
      "memories",
      "query_log",
      "promotions",
    ]) {
      db.exec(
        `CREATE TEMP VIEW ${name} AS SELECT * FROM main.${name} WHERE project_key=current_project()`,
      );
    }
    for (const name of ["scores", "checkpoints", "branches"]) {
      const col = name === "branches" ? "source_trace_id" : "trace_id";
      db.exec(
        `CREATE TEMP VIEW ${name} AS SELECT * FROM main.${name} WHERE ${col} IN (SELECT trace_id FROM temp.spans)`,
      );
    }
    db.exec(
      "CREATE TEMP VIEW memory_edges AS SELECT * FROM main.memory_edges WHERE from_id IN (SELECT memory_id FROM temp.memories); PRAGMA query_only=ON",
    );
    return db;
  }

  matchTrajectoryPattern(pattern, projectKey) {
    this.refresh();
    const eligible = new Set(
      this.sql
        .prepare("SELECT DISTINCT trace_id FROM spans WHERE project_key=?")
        .all(projectKey)
        .map((r) => r.trace_id),
    );
    const sequence = [];
    const wasmMatched = new Set();
    try {
      for (const tid of this.wasm.matchTrajectory(pattern) || []) {
        if (eligible.has(tid)) wasmMatched.add(tid);
      }
    } catch {}
    // Also evaluate structural `A -> B` / `A >> B` over SQLite spans for full fidelity
    const tokens = pattern
      .split(/\s*(?:->|>>)\s*/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (!tokens.length) throw Error("Empty trajectory pattern");

    const allSpans = this.sql
      .prepare(
        `SELECT trace_id, kind, name, status, citation_verdict FROM spans WHERE project_key=? ORDER BY trace_id, step_index ASC`,
      )
      .all(projectKey);
    const byTrace = new Map();
    for (const row of allSpans) {
      if (!byTrace.has(row.trace_id)) byTrace.set(row.trace_id, []);
      byTrace.get(row.trace_id).push(row);
    }
    const matchesToken = (span, tok) => {
      const m = tok.match(/^([A-Z_]+)(?:\(([^)]+)\))?$/i);
      if (!m) return false;
      const kind = m[1].toUpperCase();
      if (span.kind.toUpperCase() !== kind) return false;
      if (!m[2]) return true;
      const args = m[2].split(",").map((s) => s.trim().toUpperCase());
      return args.every(
        (arg) =>
          span.status.toUpperCase() === arg ||
          span.citation_verdict.toUpperCase() === arg ||
          span.name.toUpperCase().includes(arg),
      );
    };
    for (const [tid, list] of byTrace) {
      let cursor = 0;
      for (const s of list) {
        if (matchesToken(s, tokens[cursor])) {
          cursor++;
          if (cursor === tokens.length) {
            sequence.push(tid);
            break;
          }
        }
      }
    }
    return {
      ids: [...new Set([...wasmMatched, ...sequence])],
      wasm: [...wasmMatched],
      sequence,
    };
  }

  listTraces(limit = 40, projectKey = "sample") {
    return this.sql
      .prepare(
        `SELECT * FROM traces WHERE project_key=? ORDER BY start_ns DESC LIMIT ?`,
      )
      .all(projectKey, limit);
  }

  getTraceDetail(traceId) {
    const trace = this.sql
      .prepare(`SELECT * FROM traces WHERE trace_id = ? LIMIT 1`)
      .get(traceId);
    if (!trace) return null;
    const spans = this.sql
      .prepare(`SELECT * FROM spans WHERE trace_id = ? ORDER BY step_index ASC`)
      .all(traceId);
    const scores = this.sql
      .prepare(`SELECT * FROM scores WHERE trace_id = ? ORDER BY name ASC`)
      .all(traceId);
    const checkpoints = this.sql
      .prepare(
        `SELECT checkpoint_id, step_index, span_name, SUBSTR(merkle_head_hash, 1, 16) AS merkle_prefix FROM checkpoints WHERE trace_id = ? ORDER BY step_index ASC`,
      )
      .all(traceId);
    const branches = this.sql
      .prepare(
        `SELECT * FROM branches WHERE source_trace_id = ? OR fork_trace_id = ? ORDER BY created_ns DESC`,
      )
      .all(traceId, traceId);
    return { trace, spans, scores, checkpoints, branches };
  }

  listBranches(limit = 30, projectKey = "sample") {
    return this.sql
      .prepare(
        `SELECT * FROM branches WHERE source_trace_id IN (SELECT trace_id FROM traces WHERE project_key=?) ORDER BY created_ns DESC LIMIT ?`,
      )
      .all(projectKey, limit);
  }

  listMemories(limit = 50, projectKey = "sample") {
    return this.sql
      .prepare(
        `SELECT * FROM memories WHERE project_key = ? AND active = 1 ORDER BY salience DESC, hit_count DESC, valid_from_ns DESC LIMIT ?`,
      )
      .all(projectKey, limit)
      .map((m) => ({ ...m, active: Boolean(m.active) }));
  }

  getOverview(projectKey = "sample") {
    this.refresh();
    const reader = this.reader(projectKey);
    const counts = reader
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM spans) AS spans,
          (SELECT COUNT(*) FROM traces) AS traces,
          (SELECT COUNT(*) FROM scores) AS scores,
          (SELECT COUNT(*) FROM branches) AS branches,
          (SELECT COUNT(*) FROM memories WHERE active = 1) AS memories,
          (SELECT COUNT(*) FROM spans WHERE citation_verdict = 'HALLUCINATION_DETECTED') AS hallucinations,
          (SELECT COALESCE(SUM(hit_count), 0) FROM memories WHERE active = 1) AS memory_guard_hits`,
      )
      .get();
    reader.close();
    const wasmStats = this.wasm.stats();
    const tdbBytes = fs.existsSync(this.tdbPath)
      ? fs.statSync(this.tdbPath).size
      : 0;
    const sqliteBytes = fs.existsSync(this.sqlitePath)
      ? fs.statSync(this.sqlitePath).size
      : 0;
    return {
      engine: `TrajectDB ${this.wasmVersion} (WASM) + SQLite Schema v1.12`,
      wasmVersion: this.wasmVersion,
      remoteSync: remoteSyncEnabled(),
      counts,
      unscopedLegacy: this.sql
        .prepare(
          `SELECT (SELECT COUNT(*) FROM spans WHERE project_key='') AS spans, (SELECT COUNT(*) FROM traces WHERE project_key='') AS traces, (SELECT COUNT(*) FROM scores WHERE trace_id IN (SELECT trace_id FROM spans WHERE project_key='')) AS scores, (SELECT COUNT(*) FROM memories WHERE project_key='') AS memories`,
        )
        .get(),
      storage: {
        tdbBytes,
        sqliteBytes,
        merkleNodes: wasmStats.merkle_nodes ?? 0,
        kvCacheReuseRatio: Number(
          (wasmStats.kv_cache?.kv_cache_reuse_ratio ?? 0).toFixed(3),
        ),
        dedupRatio: Number((wasmStats.dedup?.dedup_ratio ?? 1).toFixed(2)),
        wasmSpans: wasmStats.spans ?? 0,
        wasmMemories: wasmStats.memories ?? 0,
      },
      traces: this.listTraces(25, projectKey),
      branches: this.listBranches(20, projectKey),
      memories: this.listMemories(30, projectKey),
    };
  }

  close() {
    try {
      this.wasm.close();
    } catch {}
    try {
      this.sql.close();
    } catch {}
    storeCache.delete(this.dir);
  }
}

export async function openTrajectStore(
  dir = process.env.TRAJECTDB_DIR || state,
) {
  const resolved = path.resolve(dir);
  if (storeCache.has(resolved)) return storeCache.get(resolved);
  fs.mkdirSync(resolved, { recursive: true });
  const wasmRt = await getWasmRuntime();
  if (storeCache.has(resolved)) return storeCache.get(resolved);
  const sql = new DatabaseSync(path.join(resolved, "trajectdb.sqlite"));
  let store;
  try {
    initSchema(sql);
    store = new TrajectStore(
      resolved,
      sql,
      wasmRt,
      loadSnapshot(wasmRt, path.join(resolved, "trajectdb.tdb")),
    );
  } catch (error) {
    sql.close();
    throw error;
  }
  storeCache.set(resolved, store);
  return store;
}

export async function closeAllTrajectStores() {
  for (const store of [...storeCache.values()]) {
    store.close();
  }
}
