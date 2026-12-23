export const count = (n, unit) => `${n} ${unit}${Math.abs(n) === 1 ? "" : "s"}`;
export const points = (delta) =>
  delta === 0
    ? "Matched"
    : (delta > 0 ? "+" : "") +
      count(Math.round(delta * 100), "percentage point");
export const branchesFor = (branches, id) =>
  branches.filter((b) => b.source_trace_id === id && b.fork_trace_id);
export const diffFor = (diff, id) => (diff?.baseTraceId === id ? diff : null);
