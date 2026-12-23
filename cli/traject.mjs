import {
  openTrajectStore,
  closeAllTrajectStores,
} from "../engine/trajectdb.mjs";
import { forkAndReplay, PROMPT_POLICIES } from "../engine/agent.mjs";
import { telemetry } from "../engine/trace.mjs";

import { projectKey } from "../engine/workspace.mjs";
import { count, points } from "../web/format.mjs";

function parseFlags(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith("--")) {
      const k = tok.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[k] = next;
        i++;
      } else {
        flags[k] = true;
      }
    } else {
      pos.push(tok);
    }
  }
  return { flags, pos };
}

function usage() {
  console.log(`VeriPatch TrajectDB CLI (v1.12.0-edge WASM + SQLite Schema)

Use --dir <data directory> and --root <repository> for a local project. Branching there also requires --trust.\nUsage:
  node cli/traject.mjs stats
  node cli/traject.mjs traces [--limit 20]
  node cli/traject.mjs sql "<SELECT or ATQL query>" [--json]
  node cli/traject.mjs branch <trace_id> [--step <n>] [--policy strict-citation|memory-guarded|baseline-v1|alt-model] [--model <name>] [--json]
  node cli/traject.mjs diff <base_trace_id> <target_trace_id> [--json]
  node cli/traject.mjs diff --branch <branch_id_or_name> [--json]
  node cli/traject.mjs merge <branch_id_or_name>
  node cli/traject.mjs memory [query] [--json]`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "--help" || cmd === "-h") {
    usage();
    return;
  }
  const { flags, pos } = parseFlags(rest);
  const asJson = Boolean(flags.json);
  const project = projectKey(flags.root);
  const store = await openTrajectStore(flags.dir || process.env.TRAJECTDB_DIR);

  try {
    if (cmd === "stats") {
      const overview = store.getOverview(project);
      if (asJson) {
        console.log(JSON.stringify(overview, null, 2));
      } else {
        console.log(overview.engine);
        console.table({
          traces: overview.counts.traces,
          spans: overview.counts.spans,
          scores: overview.counts.scores,
          branches: overview.counts.branches,
          memories: overview.counts.memories,
          hallucinations: overview.counts.hallucinations,
          memory_guard_hits: overview.counts.memory_guard_hits,
          wasm_merkle_nodes: overview.storage.merkleNodes,
          tdb_bytes: overview.storage.tdbBytes,
          sqlite_bytes: overview.storage.sqliteBytes,
        });
        if (overview.unscopedLegacy.spans || overview.unscopedLegacy.memories) {
          console.log("Preserved legacy records without a project");
          console.table(overview.unscopedLegacy);
        }
      }
      return;
    }

    if (cmd === "traces") {
      const limit = Number(flags.limit || 20);
      const rows = store.listTraces(limit, project);
      if (asJson) console.log(JSON.stringify(rows, null, 2));
      else
        console.table(
          rows.map((r) => ({
            trace: r.trace_id.slice(0, 12),
            branch: r.branch,
            rule: r.rule_id,
            mode: r.mode,
            policy: r.prompt_version,
            halluc: r.hallucination_count,
            localComposite: r.fi_eval_score,
            metrics: r.metric_source,
            ms: r.duration_ms,
          })),
        );
      return;
    }

    if (cmd === "sql") {
      const query = pos.join(" ").trim();
      if (!query) throw Error("Supply a SQL or ATQL query string.");
      const res = store.executeQuery(query, project);
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else {
        console.log(
          `${res.engine} (${count(res.row_count, "row")}, ${res.elapsed_ms} ms)`,
        );
        if (res.rows.length) console.table(res.rows);
        else console.log("(0 rows)");
      }
      return;
    }

    if (cmd === "branch") {
      const traceId = pos[0];
      if (!traceId) throw Error("Supply a source trace_id to fork.");
      const policy = flags.policy || "strict-citation";
      if (!PROMPT_POLICIES.includes(policy)) {
        throw Error(
          `Unsupported policy. Choose: ${PROMPT_POLICIES.join(", ")}`,
        );
      }
      if (flags.root && flags.trust !== true)
        throw Error("Pass --trust for a repository test run.");
      const res = await forkAndReplay({
        root: flags.root,
        traceId,
        fromStep:
          flags.step === undefined
            ? undefined
            : typeof flags.step === "string" && flags.step.trim()
              ? Number(flags.step)
              : NaN,
        promptPolicy: policy,
        modelPolicy: flags.model,
        trajectDir: flags.dir || process.env.TRAJECTDB_DIR,
        env: { ...process.env, VP_OFFLINE: "1" },
      });
      if (asJson) {
        console.log(
          JSON.stringify({ branch: res.branch, diff: res.diff }, null, 2),
        );
      } else {
        const s = res.diff.summary;
        console.log(
          `Branch created: ${res.branch.name} (${count(res.diff.reuse.sharedPrefixSteps, "shared step")}, ${count(res.diff.reuse.reusedPrefixTurns, "WASM turn")} reused, ${res.diff.reuse.physicalBytesAdded} B added)`,
        );
        console.table([
          {
            metric: "Hallucinated citations",
            original: s.hallucinations.base,
            branched: s.hallucinations.target,
            delta: s.hallucinations.delta,
          },
          {
            metric: "First-pass citation",
            original: `${Math.round(s.firstPassCitation.base * 100)}%`,
            branched: `${Math.round(s.firstPassCitation.target * 100)}%`,
            delta: points(s.firstPassCitation.delta),
          },
          {
            metric: "Local composite (veripatch-local-v2)",
            original: `${Math.round(s.fiEvalScore.base * 100)}%`,
            branched: `${Math.round(s.fiEvalScore.target * 100)}%`,
            delta: points(s.fiEvalScore.delta),
          },
          {
            metric: "Trajectory quality",
            original: `${Math.round(s.trajectoryQuality.base * 100)}%`,
            branched: `${Math.round(s.trajectoryQuality.target * 100)}%`,
            delta: points(s.trajectoryQuality.delta),
          },
          {
            metric: "Proposal attempts",
            original: s.attempts.base,
            branched: s.attempts.target,
            delta: s.attempts.delta,
          },
        ]);
      }
      return;
    }

    if (cmd === "diff") {
      const diff = flags.branch
        ? store.diffBranch(String(flags.branch))
        : store.diffTrajectories(pos[0], pos[1]);
      store.checkProject(diff.baseTraceId, project);
      store.checkProject(diff.targetTraceId, project);
      if (asJson) console.log(JSON.stringify(diff, null, 2));
      else {
        console.table(
          diff.steps.map((st) => ({
            step: st.step,
            op: st.diffStatus,
            base: st.base ? `${st.base.name} [${st.base.verdict}]` : "-",
            branch: st.target
              ? `${st.target.name} [${st.target.verdict}]`
              : "-",
          })),
        );
      }
      return;
    }

    if (cmd === "merge") {
      const target = pos[0];
      if (!target) throw Error("Supply a branch_id or branch name to merge.");
      const merged = store.mergeBranch(target, project);
      console.log(JSON.stringify(merged, null, 2));
      return;
    }

    if (cmd === "memory") {
      const q = pos.join(" ").trim();
      const hits = store.recallGuardrails({
        projectKey: project,
        query: q,
        topK: Number(flags.limit || 20),
      });
      if (asJson) console.log(JSON.stringify(hits, null, 2));
      else
        console.table(
          hits.map((m) => ({
            id: m.memory_id,
            tier: m.tier,
            pattern: m.pattern_key,
            salience: m.salience,
            bm25: m.bm25_score,
            hits: m.hit_count,
          })),
        );
      return;
    }

    throw Error(`Unknown subcommand: ${cmd}`);
  } finally {
    await closeAllTrajectStores();
    await telemetry.shutdown();
  }
}

main().catch((err) => {
  console.error("TrajectDB CLI error:", err.message);
  process.exitCode = 1;
});
