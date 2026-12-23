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

function addOffsetNs(baseNsStr, offsetMs) {
  return String(
    BigInt(baseNsStr) + BigInt(Math.round((offsetMs || 0) * 1_000_000)),
  );
}

function sha256Hex(text) {
  return createHash("sha256").update(String(text ?? "")).digest("hex");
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
      return { kind: "TOOL", tool_name: name.toLowerCase().replace(/\s+/g, ".") };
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

function initSchema(sql) {
  // Migrate legacy INTEGER nanosecond columns (which exceed JS MAX_SAFE_INTEGER) to exact 19-digit TEXT nanos
  try {
    const spanCols = sql.prepare("PRAGMA table_info(spans)").all();
    const startCol = spanCols.find((c) => c.name === "start_ns");
    if (startCol && String(startCol.type).toUpperCase() === "INTEGER") {
      sql.exec(`
        DROP VIEW IF EXISTS traces;
        DROP TABLE IF EXISTS spans;
        DROP TABLE IF EXISTS scores;
        DROP TABLE IF EXISTS branches;
        DROP TABLE IF EXISTS checkpoints;
        DROP TABLE IF EXISTS memories;
        DROP TABLE IF EXISTS memory_edges;
        DROP TABLE IF EXISTS query_log;
      `);
    }
  } catch {}
  sql.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = OFF;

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
      segment_bytes_copied INTEGER NOT NULL DEFAULT 0,
      shared_prefix_steps INTEGER NOT NULL DEFAULT 0,
      fork_latency_us REAL NOT NULL DEFAULT 0,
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
      pattern_key TEXT NOT NULL UNIQUE,
      confidence REAL NOT NULL DEFAULT 1.0,
      salience REAL NOT NULL DEFAULT 0.9,
      valid_from_ns TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      hit_count INTEGER NOT NULL DEFAULT 0,
      source_trace_id TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL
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

    DROP VIEW IF EXISTS traces;
    CREATE VIEW traces AS
    SELECT
      s.trace_id AS trace_id,
      s.branch AS branch,
      MAX(CASE WHEN s.step_index = 0 THEN s.name ELSE '' END) AS name,
      MAX(s.agent_name) AS agent_name,
      MAX(s.provider) AS provider,
      MAX(s.model) AS model,
      MAX(s.prompt_version) AS prompt_version,
      MAX(s.rule_id) AS rule_id,
      MAX(s.file_path) AS file_path,
      MAX(s.mode) AS mode,
      CASE
        WHEN SUM(CASE WHEN s.status = 'ERROR' OR s.citation_verdict = 'HALLUCINATION_DETECTED' THEN 1 ELSE 0 END) > 0
          AND MAX(CASE WHEN s.name = 'Human gate' THEN s.citation_verdict ELSE '' END) = 'blocked'
        THEN 'ERROR'
        ELSE 'OK'
      END AS status,
      MAX(CASE WHEN s.name IN ('Human decision', 'Human gate') THEN s.citation_verdict ELSE '' END) AS gate_status,
      COUNT(*) AS span_count,
      ROUND(SUM(s.duration_ms), 2) AS duration_ms,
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
      MAX(s.merkle_head_hash) AS merkle_head_hash,
      MAX(s.forked_from_trace) AS forked_from_trace,
      MAX(s.forked_from_step) AS forked_from_step,
      MIN(s.start_ns) AS start_ns,
      MAX(s.end_ns) AS end_ns
    FROM spans s
    GROUP BY s.trace_id, s.branch;
  `);
}

function stripSqlComments(sql) {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .trim();
}

function splitSingleStatement(sql) {
  const cleaned = stripSqlComments(sql).replace(/;\s*$/, "").trim();
  if (!cleaned) throw Error("Enter a SQL or ATQL query.");
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === "'" && !inDouble) {
      if (cleaned[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === ";" && !inSingle && !inDouble) {
      throw Error("Execute one SQL or ATQL statement per query.");
    }
  }
  if (inSingle || inDouble) throw Error("Unterminated string literal in query.");
  return cleaned;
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

  persistWasm() {
    const bytes = this.wasm.saveBytes();
    const tmp = this.tdbPath + ".tmp." + process.pid;
    fs.writeFileSync(tmp, bytes);
    try {
      fs.renameSync(tmp, this.tdbPath);
    } catch {
      fs.writeFileSync(this.tdbPath, bytes);
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  }

  recordRun(report, meta = {}) {
    const branch = meta.branch || report.branch || "main";
    const promptPolicy =
      meta.promptPolicy || report.promptPolicy || "baseline";
    const modelName = meta.modelName || report.modelName || report.provider || "local-deterministic";
    const ruleId = report.item?.rule || "";
    const filePath = sanitizeRelPath(report.item?.file || "");
    const mode = report.mode || "clean";
    const forkedFromTrace = meta.forkedFromTrace || report.forkedFromTrace || "";
    const forkedFromStep =
      Number.isInteger(meta.forkedFromStep)
        ? meta.forkedFromStep
        : Number.isInteger(report.forkedFromStep)
          ? report.forkedFromStep
          : null;

    const evalBreakdown =
      meta.evalScores || computeLocalEvalBreakdown(report);
    const baseNs = nowNs();

    // Build canonical agent conversation turns for real BLAKE3 Merkle-DAG prefix dedup in TrajectDB Edge WASM
    const messages = [
      {
        role: "system",
        content: `VeriPatch citation policy=${promptPolicy} model=${modelName} rule=${ruleId} file=${filePath}`,
      },
      {
        role: "user",
        content: JSON.stringify({
          rule: ruleId,
          file: filePath,
          line: report.item?.line ?? null,
          symbol: report.item?.symbol ?? "",
          mode,
          guardrails: (report.memoryGuardrails || []).map((m) => m.pattern_key),
        }),
      },
    ];
    for (const [idx, att] of (report.attempts || []).entries()) {
      messages.push({
        role: "assistant",
        content: JSON.stringify({
          attempt: idx + 1,
          file: sanitizeRelPath(att.claim?.file || ""),
          line: att.claim?.line ?? -1,
          symbol: att.claim?.symbol ?? "",
          apis: att.claim?.apis ?? [],
        }),
      });
      messages.push({
        role: "tool",
        content: JSON.stringify({
          tool: "citation.verify",
          valid: Boolean(att.result?.valid),
          verdict: att.result?.valid ? "pass" : "HALLUCINATION_DETECTED",
          reason: att.result?.reason || "",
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

    const merkleHead = merkleIngest.head_hash || sha256Hex(report.traceId);

    const insertSpan = this.sql.prepare(`
      INSERT OR REPLACE INTO spans (
        trace_id, span_id, parent_span_id, branch, step_index, project_id, agent_name,
        name, kind, provider, model, prompt_name, prompt_version, tool_name,
        status, status_message, start_ns, end_ns, duration_ms,
        input_tokens, output_tokens, total_tokens, cost_usd,
        output_text, tool_args, tool_result, citation_verdict, fi_eval_score,
        guardrail_triggered, guardrail_policy, merkle_head_hash,
        forked_from_trace, forked_from_step, rule_id, file_path, mode, attributes
      ) VALUES (
        ?, ?, ?, ?, ?, 'veripatch', 'veripatch-agent',
        ?, ?, ?, ?, 'repair-citation', ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?, ?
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
      const startNs = addOffsetNs(baseNs, s.start || 0);
      const endNs = addOffsetNs(startNs, s.ms || 0);
      const startMs = Math.floor(Number(BigInt(startNs) / 1_000_000n));
      const inTok = tax.kind === "LLM" ? estimateTokens(toolInput) + 120 : 0;
      const outTok = tax.kind === "LLM" ? estimateTokens(toolOutput) + 48 : 0;
      const guardrailTriggered =
        verdict === "HALLUCINATION_DETECTED" ||
        Boolean(parsedOut.memoryIntercepted) ||
        verdict === "blocked"
          ? 1
          : 0;
      const guardrailPolicy = parsedOut.memoryIntercepted
        ? `memory:${parsedOut.memoryPattern || ruleId}`
        : verdict === "HALLUCINATION_DETECTED"
          ? "citation-anchor-v2"
          : tax.kind === "GUARDRAIL"
            ? promptPolicy
            : "";

      const stepMerkle = sha256Hex(`${merkleHead}:${i}:${s.name}:${verdict}`);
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
        report.provider || "local-deterministic",
        modelName,
        promptPolicy,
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
        JSON.stringify(attrsObj),
      );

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

      const prefixMsgs = messages.slice(0, Math.min(messages.length, i + 1));
      insertCheckpoint.run(
        `ckpt_${report.traceId.slice(0, 12)}_s${i}`,
        report.traceId,
        i,
        s.name,
        JSON.stringify(prefixMsgs),
        JSON.stringify({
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
      if (!att.result?.valid && report.item && report.expected) {
        const mem = this.learnFromFailure({
          traceId: report.traceId,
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

    this.persistWasm();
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
        reusedPrefixTurns: merkleIngest.reused_prefix_turns,
        newNodes: merkleIngest.new_nodes,
        kvCacheReuseRatio: merkleIngest.kv_cache_reuse_ratio,
      },
      evalBreakdown,
      learnedMemories,
    };
  }

  recordDecision(report) {
    if (!report?.traceId || !report?.spans?.length) return;
    const last = report.spans.at(-1);
    if (!last || last.name !== "Human decision") return;
    const branch = report.branch || "main";
    const stepIndex = report.spans.length - 1;
    const ts = nowNs();
    const verdict = last.verdict || report.status || "applied";
    const toolInput = last.attributes?.["tool.input"] || "{}";
    const toolOutput = last.attributes?.["tool.output"] || "{}";

    this.sql
      .prepare(
        `INSERT OR REPLACE INTO spans (
          trace_id, span_id, parent_span_id, branch, step_index, project_id, agent_name,
          name, kind, provider, model, prompt_name, prompt_version, tool_name,
          status, status_message, start_ns, end_ns, duration_ms,
          output_text, tool_args, tool_result, citation_verdict, fi_eval_score,
          guardrail_triggered, guardrail_policy, merkle_head_hash,
          rule_id, file_path, mode, attributes
        ) VALUES (
          ?, ?, ?, ?, ?, 'veripatch', 'veripatch-agent',
          ?, 'GUARDRAIL', ?, ?, 'repair-citation', ?, 'human.gate',
          'OK', '', ?, ?, ?,
          ?, ?, ?, ?, ?,
          0, 'human-approval', ?,
          ?, ?, ?, ?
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
        ts,
        addOffsetNs(ts, last.ms || 0),
        Number((last.ms || 0).toFixed(3)),
        `Human decision: ${verdict}`,
        toolInput,
        toolOutput,
        verdict,
        computeLocalEvalBreakdown(report).finalComposite,
        report.trajectdb?.merkleHead || "",
        report.item?.rule || "",
        sanitizeRelPath(report.item?.file || ""),
        report.mode || "clean",
        JSON.stringify(last.attributes || {}),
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
      ["faithfulness", breakdown.faithfulness ?? 0, "Exact file, line, and quote anchor"],
      ["groundedness", breakdown.groundedness ?? 0, "Enclosing symbol and ordered call list"],
      ["compliance", breakdown.compliance ?? 0, "Team policy passed with human gate held"],
      ["passRate", breakdown.passRate ?? 0, "Patched test suite exited zero with passing tests"],
      ["first_pass_citation", breakdown.firstPassCitation ?? 0, "Zero hallucination on attempt 1"],
      ["fi_eval_composite", breakdown.finalComposite ?? 0, "Mean of 4 Future AGI eval metrics"],
      ["trajectory_quality", breakdown.trajectoryQuality ?? 0, "Composite score including first-pass citation fidelity"],
    ];

    for (const [metric, val, rationale] of entries) {
      const num = Number(val ?? 0);
      const passed = num >= 1 ? 1 : 0;
      stmt.run(
        `sc_${traceId.slice(0, 12)}_${branch}_${metric}`,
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

    this.sql
      .prepare(`UPDATE spans SET fi_eval_score = ? WHERE trace_id = ? AND branch = ?`)
      .run(Number(breakdown.finalComposite ?? 0), traceId, branch);
  }

  learnFromFailure({ traceId, item, mode, claim, reason, expected }) {
    const ruleId = item.rule || "RULE";
    const filePath = sanitizeRelPath(item.file || "");
    const symbol = item.symbol || "";
    const failureMode = mode && mode !== "clean" ? mode : "citation";
    const patternKey = `${ruleId}::${failureMode}`;
    const memoryId = `mem_${sha256Hex(patternKey).slice(0, 12)}`;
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
      .prepare(`SELECT memory_id, salience, hit_count FROM memories WHERE pattern_key = ?`)
      .get(patternKey);

    if (existing) {
      const nextSalience = Math.min(1.0, Number(((existing.salience || 0.85) + 0.03).toFixed(3)));
      this.sql
        .prepare(
          `UPDATE memories SET salience = ?, valid_from_ns = ?, active = 1, source_trace_id = ?, content = ? WHERE memory_id = ?`,
        )
        .run(nextSalience, ts, traceId, content, existing.memory_id);
    } else {
      this.sql
        .prepare(
          `INSERT INTO memories (
            memory_id, tier, user_id, agent_name, rule_id, file_path, symbol,
            failure_mode, pattern_key, confidence, salience, valid_from_ns,
            active, hit_count, source_trace_id, content
          ) VALUES (?, 'PROCEDURAL', 'veripatch', 'veripatch-agent', ?, ?, ?, ?, ?, 1.0, 0.92, ?, 1, 0, ?, ?)`,
        )
        .run(
          memoryId,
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

    const ruleNodeId = `rule_${ruleId}`;
    this.sql
      .prepare(
        `INSERT OR IGNORE INTO memory_edges (from_id, relation, to_id, created_ns) VALUES (?, 'guards_rule', ?, ?)`,
      )
      .run(memoryId, ruleNodeId, ts);

    // Persist into official TrajectDB Edge WASM cognitive memory + 1-hop knowledge graph
    this.wasm.remember(memoryId, "veripatch", content, {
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

  recallGuardrails({ rule = "", file = "", symbol = "", mode = "", query = "", topK = 5 } = {}) {
    const cleanFile = sanitizeRelPath(file);
    const searchQuery =
      query ||
      [rule, cleanFile, symbol, mode && mode !== "clean" ? mode : "citation"]
        .filter(Boolean)
        .join(" ");

    let wasmHits = [];
    try {
      wasmHits = this.wasm.recall("veripatch", searchQuery, { topK: Math.max(topK, 8) }) || [];
    } catch {
      wasmHits = [];
    }
    const wasmScoreById = new Map(wasmHits.map((h) => [h.id, h.score]));

    let rows;
    if (rule || cleanFile || symbol) {
      rows = this.sql
        .prepare(
          `SELECT * FROM memories
           WHERE active = 1
             AND (
               (? != '' AND rule_id = ?)
               OR (? != '' AND file_path = ?)
               OR (? != '' AND symbol = ?)
             )
           ORDER BY salience DESC, hit_count DESC, valid_from_ns DESC
           LIMIT ?`,
        )
        .all(rule, rule, cleanFile, cleanFile, symbol, symbol, topK);
    } else if (searchQuery) {
      const like = `%${searchQuery}%`;
      rows = this.sql
        .prepare(
          `SELECT * FROM memories
           WHERE active = 1
             AND (content LIKE ? OR rule_id LIKE ? OR file_path LIKE ? OR failure_mode LIKE ? OR symbol LIKE ?)
           ORDER BY salience DESC, hit_count DESC, valid_from_ns DESC
           LIMIT ?`,
        )
        .all(like, like, like, like, like, topK);
      if (!rows.length && wasmHits.length) {
        const ids = wasmHits.map((h) => h.id);
        rows = ids
          .map((id) =>
            this.sql.prepare(`SELECT * FROM memories WHERE memory_id = ? AND active = 1`).get(id),
          )
          .filter(Boolean)
          .slice(0, topK);
      }
    } else {
      rows = this.sql
        .prepare(
          `SELECT * FROM memories WHERE active = 1 ORDER BY salience DESC, hit_count DESC, valid_from_ns DESC LIMIT ?`,
        )
        .all(topK);
    }

    return rows.map((row) => ({
      ...row,
      active: Boolean(row.active),
      bm25_score: Number((wasmScoreById.get(row.memory_id) ?? row.salience * 0.1).toFixed(5)),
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

  createBranchRecord({
    sourceTraceId,
    fromStep = 0,
    promptPolicy = "strict-citation",
    modelPolicy = "local-deterministic",
    name = "",
    description = "",
  }) {
    const t0 = performance.now();
    const srcSpans = this.sql
      .prepare(`SELECT * FROM spans WHERE trace_id = ? ORDER BY step_index ASC`)
      .all(sourceTraceId);
    if (!srcSpans.length) {
      throw Error(`Source trace not found in TrajectDB: ${sourceTraceId}`);
    }
    const clampedStep = Math.max(0, Math.min(Number(fromStep) || 0, srcSpans.length - 1));
    const ckpt = this.sql
      .prepare(
        `SELECT * FROM checkpoints WHERE trace_id = ? AND step_index <= ? ORDER BY step_index DESC LIMIT 1`,
      )
      .get(sourceTraceId, clampedStep);

    const ruleId = srcSpans[0].rule_id || "trace";
    const shortId = randomUUID().slice(0, 6);
    const branchName =
      name ||
      `fork/${ruleId.toLowerCase()}-s${clampedStep}-${promptPolicy}-${shortId}`;
    const branchId = `br_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const merkleRoot =
      ckpt?.merkle_head_hash || srcSpans[0].merkle_head_hash || sha256Hex(sourceTraceId);
    const createdNs = nowNs();
    const forkLatencyUs = Number(((performance.now() - t0) * 1000).toFixed(2));

    this.sql
      .prepare(
        `INSERT INTO branches (
          branch_id, name, parent, source_trace_id, fork_trace_id, fork_step,
          prompt_policy, model_policy, description, merkle_root,
          segment_bytes_copied, shared_prefix_steps, fork_latency_us, created_ns
        ) VALUES (?, ?, 'main', ?, '', ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(
        branchId,
        branchName,
        sourceTraceId,
        clampedStep,
        promptPolicy,
        modelPolicy,
        description ||
          `CoW fork from ${sourceTraceId.slice(0, 10)} at step ${clampedStep} (${promptPolicy})`,
        merkleRoot,
        clampedStep,
        forkLatencyUs,
        createdNs,
      );

    return this.sql
      .prepare(`SELECT * FROM branches WHERE branch_id = ?`)
      .get(branchId);
  }

  attachForkTrace(branchId, forkTraceId) {
    this.sql
      .prepare(`UPDATE branches SET fork_trace_id = ? WHERE branch_id = ?`)
      .run(forkTraceId, branchId);
    return this.sql
      .prepare(`SELECT * FROM branches WHERE branch_id = ?`)
      .get(branchId);
  }

  mergeBranch(branchIdOrName) {
    const branch = this.sql
      .prepare(`SELECT * FROM branches WHERE branch_id = ? OR name = ?`)
      .get(branchIdOrName, branchIdOrName);
    if (!branch) throw Error(`Branch not found: ${branchIdOrName}`);
    if (branch.merged_into) return branch;
    const ts = nowNs();
    this.sql
      .prepare(`UPDATE branches SET merged_into = 'main', merged_ns = ? WHERE branch_id = ?`)
      .run(ts, branch.branch_id);
    return this.sql
      .prepare(`SELECT * FROM branches WHERE branch_id = ?`)
      .get(branch.branch_id);
  }

  diffTrajectories(baseTraceId, targetTraceId, branchMeta = null) {
    const baseSpans = this.sql
      .prepare(`SELECT * FROM spans WHERE trace_id = ? ORDER BY step_index ASC`)
      .all(baseTraceId);
    const targetSpans = this.sql
      .prepare(`SELECT * FROM spans WHERE trace_id = ? ORDER BY step_index ASC`)
      .all(targetTraceId);
    if (!baseSpans.length) throw Error(`Base trace not found: ${baseTraceId}`);
    if (!targetSpans.length) throw Error(`Target trace not found: ${targetTraceId}`);

    const getScoresMap = (tid) => {
      const rows = this.sql
        .prepare(`SELECT name, value_num, pass FROM scores WHERE trace_id = ?`)
        .all(tid);
      return Object.fromEntries(rows.map((r) => [r.name, r.value_num]));
    };

    const baseScores = getScoresMap(baseTraceId);
    const targetScores = getScoresMap(targetTraceId);
    const forkStep =
      branchMeta?.fork_step ??
      targetSpans.find((s) => Number.isInteger(s.forked_from_step))?.forked_from_step ??
      0;

    const maxLen = Math.max(baseSpans.length, targetSpans.length);
    const steps = [];
    for (let i = 0; i < maxLen; i++) {
      const a = baseSpans[i] || null;
      const b = targetSpans[i] || null;
      let status = "modified";
      if (i < forkStep && a && b && a.name === b.name) {
        status = "shared_prefix";
      } else if (a && !b) {
        status = "eliminated";
      } else if (!a && b) {
        status = "added";
      } else if (
        a &&
        b &&
        a.name === b.name &&
        a.citation_verdict === b.citation_verdict &&
        a.status === b.status
      ) {
        status = "identical";
      }
      steps.push({
        step: i,
        diffStatus: status,
        zeroCopyShared: status === "shared_prefix",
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
      list.filter((s) => s.citation_verdict === "HALLUCINATION_DETECTED").length;
    const countAttempts = (list) =>
      list.filter((s) => s.name === "Propose diff" || s.name === "Correct citation").length;
    const sumMs = (list) =>
      Number(list.reduce((acc, s) => acc + (s.duration_ms || 0), 0).toFixed(2));
    const countMemGuards = (list) =>
      list.filter((s) => s.guardrail_triggered === 1 && s.guardrail_policy.startsWith("memory:")).length;

    const baseHalluc = countHallucinations(baseSpans);
    const targetHalluc = countHallucinations(targetSpans);
    const baseEval = Number((baseScores.fi_eval_composite ?? baseSpans[0].fi_eval_score ?? 0).toFixed(4));
    const targetEval = Number((targetScores.fi_eval_composite ?? targetSpans[0].fi_eval_score ?? 0).toFixed(4));
    const baseQuality = Number((baseScores.trajectory_quality ?? baseEval).toFixed(4));
    const targetQuality = Number((targetScores.trajectory_quality ?? targetEval).toFixed(4));
    const baseFirstPass = Number(baseScores.first_pass_citation ?? (baseHalluc === 0 ? 1 : 0));
    const targetFirstPass = Number(targetScores.first_pass_citation ?? (targetHalluc === 0 ? 1 : 0));

    return {
      baseTraceId,
      targetTraceId,
      branch: branchMeta || null,
      forkStep,
      zeroCopy: {
        segmentBytesCopied: branchMeta?.segment_bytes_copied ?? 0,
        sharedPrefixSteps: forkStep,
        forkLatencyUs: branchMeta?.fork_latency_us ?? 0,
        merkleRoot: branchMeta?.merkle_root || baseSpans[0].merkle_head_hash,
      },
      summary: {
        ruleId: baseSpans[0].rule_id,
        filePath: baseSpans[0].file_path,
        basePolicy: baseSpans[0].prompt_version,
        targetPolicy: targetSpans[0].prompt_version,
        baseModel: baseSpans[0].model,
        targetModel: targetSpans[0].model,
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

  executeQuery(rawSql) {
    const t0 = performance.now();
    const stmt = splitSingleStatement(rawSql);
    const upper = stmt.toUpperCase();

    const finish = (engine, columns, rows) => {
      const elapsedMs = Number((performance.now() - t0).toFixed(3));
      try {
        this.sql
          .prepare(
            `INSERT INTO query_log (query_id, sql_text, engine, row_count, elapsed_ms, created_ns) VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            `q_${randomUUID().slice(0, 10)}`,
            stmt.slice(0, 1000),
            engine,
            rows.length,
            elapsedMs,
            nowNs(),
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
      const rows = [
        { table_name: "spans", engine: "NativeColumnar (.tdb + sqlite)", description: "LLM, tool, guardrail, and evaluator step spans" },
        { table_name: "traces", engine: "NativeRollup", description: "Trace-level rollup with hallucinations, latency, and eval scores" },
        { table_name: "scores", engine: "NativeLSM", description: "Future AGI ai-evaluation & guardrail metric overlay" },
        { table_name: "branches", engine: "CoWBranchCatalog", description: "Zero-copy step-level counterfactual trajectory branches" },
        { table_name: "checkpoints", engine: "MerkleCheckpoint", description: "Step-level replay checkpoints and tool cassettes" },
        { table_name: "memories", engine: "BiTemporalMemory", description: "Failure-to-Memory procedural guardrails (WASM + SQLite)" },
        { table_name: "memory_edges", engine: "MemoryGraph", description: "1-hop knowledge graph links from failure memories to rules" },
        { table_name: "query_log", engine: "SystemLog", description: "Recent SQL and ATQL query execution history" },
      ];
      return finish("TrajectDB ATQL", ["table_name", "engine", "description"], rows);
    }

    // ATQL 2: SHOW BRANCHES
    if (/^SHOW\s+BRANCHES$/i.test(stmt)) {
      const rows = this.sql
        .prepare(
          `SELECT branch_id, name, parent, source_trace_id, fork_trace_id, fork_step, prompt_policy, model_policy, segment_bytes_copied, shared_prefix_steps, fork_latency_us, merged_into FROM branches ORDER BY created_ns DESC LIMIT 100`,
        )
        .all();
      return finish(
        "TrajectDB ATQL",
        rows.length ? Object.keys(rows[0]) : ["branch_id", "name", "prompt_policy"],
        rows,
      );
    }

    // ATQL 3: SHOW QUERIES
    const showQueries = stmt.match(/^SHOW\s+QUERIES(?:\s+LIMIT\s+(\d+))?$/i);
    if (showQueries) {
      const lim = Math.min(100, Math.max(1, Number(showQueries[1] || 25)));
      const rows = this.sql
        .prepare(`SELECT query_id, engine, row_count, elapsed_ms, sql_text FROM query_log ORDER BY created_ns DESC LIMIT ?`)
        .all(lim);
      return finish(
        "TrajectDB ATQL",
        rows.length ? Object.keys(rows[0]) : ["query_id", "engine", "row_count", "elapsed_ms", "sql_text"],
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
      ]);
      if (!allowed.has(tbl)) throw Error(`Unknown TrajectDB table: ${tbl}`);
      const cols = this.sql.prepare(`PRAGMA table_info(${tbl})`).all();
      const rows = cols.map((c) => ({
        column: c.name,
        type: c.type || "TEXT",
        nullable: c.notnull ? "NO" : "YES",
        primary_key: c.pk ? "YES" : "NO",
      }));
      return finish("TrajectDB ATQL", ["column", "type", "nullable", "primary_key"], rows);
    }

    // ATQL 5: SHOW TREE '<trace_id>'
    const treeMatch = stmt.match(/^SHOW\s+TREE\s+'([^']+)'$/i);
    if (treeMatch) {
      const tid = treeMatch[1];
      const rows = this.sql
        .prepare(
          `SELECT step_index, branch, name, kind, tool_name, citation_verdict, status, duration_ms, guardrail_policy, SUBSTR(merkle_head_hash, 1, 12) AS merkle_prefix FROM spans WHERE trace_id = ? ORDER BY step_index ASC`,
        )
        .all(tid);
      return finish(
        "TrajectDB ATQL",
        rows.length ? Object.keys(rows[0]) : ["step_index", "name", "kind", "citation_verdict", "duration_ms"],
        rows,
      );
    }

    // ATQL 6: DIFF TRAJECTORIES '<trace_a>' VS '<trace_b>'
    const diffMatch = stmt.match(
      /^DIFF\s+TRAJECTOR(?:Y|IES)\s+'([^']+)'\s+VS\s+'([^']+)'$/i,
    );
    if (diffMatch) {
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
      const ckpt = this.sql
        .prepare(`SELECT * FROM checkpoints WHERE trace_id = ? AND step_index = ?`)
        .get(tid, stepNum);
      if (!ckpt) throw Error(`Checkpoint not found for trace ${tid} at step ${stepNum}.`);
      const remaining = this.sql
        .prepare(`SELECT COUNT(*) AS n FROM spans WHERE trace_id = ? AND step_index >= ?`)
        .get(tid, stepNum);
      const rows = [
        {
          checkpoint_id: ckpt.checkpoint_id,
          trace_id: ckpt.trace_id,
          step: ckpt.step_index,
          span_name: ckpt.span_name,
          reconstructed_msgs: JSON.parse(ckpt.reconstructed_msgs || "[]").length,
          remaining_steps: remaining?.n ?? 0,
          merkle_head: ckpt.merkle_head_hash.slice(0, 16),
        },
      ];
      return finish("TrajectDB ATQL", Object.keys(rows[0]), rows);
    }

    // ATQL 8: RECALL MEMORY '<query>' [LIMIT N]
    const recallMatch = stmt.match(
      /^RECALL\s+MEMORY\s+'([^']*)'(?:\s+LIMIT\s+(\d+))?$/i,
    );
    if (recallMatch) {
      const q = recallMatch[1];
      const lim = Math.min(50, Math.max(1, Number(recallMatch[2] || 10)));
      const hits = this.recallGuardrails({ query: q, topK: lim });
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
          : ["memory_id", "tier", "rule_id", "failure_mode", "salience", "bm25_score", "hit_count", "content"],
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
    if (forbidden.test(stmt)) {
      throw Error("Write or schema-mutating SQL is blocked in the read-only query console.");
    }

    let executableSql = stmt;
    let engineLabel = "TrajectDB SQL";
    // Rewrite ATQL `TRAJECTORY '...'` predicate via official WASM `matchTrajectory`
    const trajPatternRe = /\bTRAJECTORY\s+'([^']+)'/gi;
    if (trajPatternRe.test(executableSql)) {
      engineLabel = "TrajectDB ATQL+WASM";
      executableSql = executableSql.replace(
        /\bTRAJECTORY\s+'([^']+)'/gi,
        (_, pattern) => {
          const matchedIds = this.matchTrajectoryPattern(pattern);
          if (!matchedIds.length) return "1 = 0";
          const escaped = matchedIds
            .map((id) => "'" + String(id).replace(/'/g, "''") + "'")
            .join(", ");
          return `trace_id IN (${escaped})`;
        },
      );
    }

    const prepared = this.sql.prepare(executableSql);
    const allRows = prepared.all();
    const capped = allRows.slice(0, MAX_SQL_ROWS);
    const columns = capped.length
      ? Object.keys(capped[0])
      : (prepared.columns?.() || []).map((c) => c.name);
    return finish(engineLabel, columns, capped);
  }

  matchTrajectoryPattern(pattern) {
    const wasmMatched = new Set();
    try {
      for (const tid of this.wasm.matchTrajectory(pattern) || []) {
        wasmMatched.add(tid);
      }
    } catch {}
    // Also evaluate structural `A -> B` / `A >> B` over SQLite spans for full fidelity
    const tokens = pattern
      .split(/\s*(?:->|>>)\s*/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (!tokens.length) return [...wasmMatched];

    const allSpans = this.sql
      .prepare(`SELECT trace_id, kind, name, status, citation_verdict FROM spans ORDER BY trace_id, step_index ASC`)
      .all();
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
            wasmMatched.add(tid);
            break;
          }
        }
      }
    }
    return [...wasmMatched];
  }

  listTraces(limit = 40) {
    return this.sql
      .prepare(`SELECT * FROM traces ORDER BY start_ns DESC LIMIT ?`)
      .all(limit);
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
      .prepare(`SELECT checkpoint_id, step_index, span_name, SUBSTR(merkle_head_hash, 1, 16) AS merkle_prefix FROM checkpoints WHERE trace_id = ? ORDER BY step_index ASC`)
      .all(traceId);
    const branches = this.sql
      .prepare(`SELECT * FROM branches WHERE source_trace_id = ? OR fork_trace_id = ? ORDER BY created_ns DESC`)
      .all(traceId, traceId);
    return { trace, spans, scores, checkpoints, branches };
  }

  listBranches(limit = 30) {
    return this.sql
      .prepare(`SELECT * FROM branches ORDER BY created_ns DESC LIMIT ?`)
      .all(limit);
  }

  listMemories(limit = 50) {
    return this.sql
      .prepare(`SELECT * FROM memories WHERE active = 1 ORDER BY salience DESC, hit_count DESC, valid_from_ns DESC LIMIT ?`)
      .all(limit)
      .map((m) => ({ ...m, active: Boolean(m.active) }));
  }

  getOverview() {
    const counts = this.sql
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
    let wasmStats = {};
    try {
      wasmStats = this.wasm.stats();
    } catch {}
    const tdbBytes = fs.existsSync(this.tdbPath) ? fs.statSync(this.tdbPath).size : 0;
    const sqliteBytes = fs.existsSync(this.sqlitePath) ? fs.statSync(this.sqlitePath).size : 0;
    return {
      engine: `TrajectDB ${this.wasmVersion} (WASM) + SQLite Schema v1.12`,
      wasmVersion: this.wasmVersion,
      remoteSync: remoteSyncEnabled(),
      counts,
      storage: {
        tdbBytes,
        sqliteBytes,
        merkleNodes: wasmStats.merkle_nodes ?? 0,
        kvCacheReuseRatio: Number((wasmStats.kv_cache?.kv_cache_reuse_ratio ?? 0).toFixed(3)),
        dedupRatio: Number((wasmStats.dedup?.dedup_ratio ?? 1).toFixed(2)),
        wasmSpans: wasmStats.spans ?? 0,
        wasmMemories: wasmStats.memories ?? 0,
      },
      traces: this.listTraces(25),
      branches: this.listBranches(20),
      memories: this.listMemories(30),
    };
  }

  close() {
    try {
      this.persistWasm();
    } catch {}
    try {
      this.wasm.close();
    } catch {}
    try {
      this.sql.close();
    } catch {}
    storeCache.delete(this.dir);
  }
}

export async function openTrajectStore(dir = process.env.TRAJECTDB_DIR || state) {
  const resolved = path.resolve(dir);
  if (storeCache.has(resolved)) return storeCache.get(resolved);
  fs.mkdirSync(resolved, { recursive: true });
  const sql = new DatabaseSync(path.join(resolved, "trajectdb.sqlite"));
  initSchema(sql);
  const wasmRt = await getWasmRuntime();
  const tdbPath = path.join(resolved, "trajectdb.tdb");
  let wasmDb;
  if (fs.existsSync(tdbPath)) {
    try {
      wasmDb = wasmRt.openBytes(fs.readFileSync(tdbPath));
    } catch {
      wasmDb = wasmRt.open();
    }
  } else {
    wasmDb = wasmRt.open();
  }
  const store = new TrajectStore(resolved, sql, wasmRt, wasmDb);
  storeCache.set(resolved, store);
  return store;
}

export async function closeAllTrajectStores() {
  for (const store of [...storeCache.values()]) {
    store.close();
  }
}
