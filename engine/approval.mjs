import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  snapshot,
  digest,
  sample,
  git,
  materialize,
  state,
} from "./workspace.mjs";
import { verify } from "./proposal.mjs";
import { openTrajectStore } from "./trajectdb.mjs";

export function newCommerce(
  root = fs.mkdtempSync(path.join(state, "meridian-")),
) {
  materialize(snapshot(sample), root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "core.autocrlf", "false");
  git(root, "add", "--", ".");
  git(
    root,
    "-c",
    "commit.gpgsign=false",
    "-c",
    "user.name=Team NoA",
    "-c",
    "user.email=team-noa@users.noreply.github.com",
    "commit",
    "-qm",
    "Record commerce baseline",
  );
  return root;
}
export async function decide(review, root, action, reason) {
  const { report, patch, step } = review;
  if (report.status !== "pending" || !patch)
    throw Error("This review is closed.");
  if (!["approve", "reject"].includes(action))
    throw Error("Choose a decision.");
  if (
    action === "reject" &&
    (typeof reason !== "string" || !reason.trim() || reason.length > 320)
  )
    throw Error("Supply a short reason.");
  report.status = "checking";
  try {
    report.status = await step(
      "Human decision",
      { action },
      () => {
        if (action === "reject") {
          report.reason = reason.trim();
          return "rejected";
        }
        const current = snapshot(root);
        if (
          current.bundled ||
          current.version !== report.version ||
          !verify(patch, report.attempts.at(-1).claim).valid
        )
          throw Error("Source or policy changed. Run a new review.");
        const dest = path.join(root, patch.item.file);
        const tmp = path.join(path.dirname(dest), ".veripatch-" + randomUUID());
        const info = fs.lstatSync(dest);
        if (
          !info.isFile() ||
          info.nlink !== 1 ||
          fs.realpathSync(dest) !== dest ||
          fs.readFileSync(dest, "utf8") !== patch.source
        )
          throw Error("Unsafe source target.");
        fs.writeFileSync(tmp, patch.next, {
          flag: "wx",
          mode: info.mode,
          flush: true,
        });
        if (fs.readFileSync(dest, "utf8") !== patch.source)
          throw Error("Source moved while applying. Review again.");
        fs.renameSync(tmp, dest);
        return "applied";
      },
      (verdict) => ({ verdict }),
    );
    const receipt = {
      traceId: report.traceId,
      status: report.status,
      time: new Date().toISOString(),
      diff: digest(report.expected.diff),
      reasonDigest: report.reason && digest(report.reason),
    };
    fs.appendFileSync(
      path.join(state, "decisions.jsonl"),
      JSON.stringify(receipt) + "\n",
      { mode: 0o600 },
    );
    if (report.trajectdb)
      (await openTrajectStore(review.trajectDir)).recordDecision(report);
    return report;
  } catch (error) {
    if (report.status === "checking") {
      report.status = "closed";
      if (report.trajectdb)
        (await openTrajectStore(review.trajectDir)).recordDecision({
          ...report,
          status: "blocked",
        });
    }
    throw error;
  }
}
