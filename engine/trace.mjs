import {
  register,
  ProjectType,
  SimpleSpanProcessor,
  createSpanExporter,
  BatchSpanProcessor,
} from "@traceai/fi-core";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { ROOT_CONTEXT, trace, SpanStatusCode } from "@opentelemetry/api";
import fs from "node:fs";
import path from "node:path";
import { state } from "./workspace.mjs";

fs.mkdirSync(state, { recursive: true });
const local = {
  export(spans, done) {
    try {
      for (const span of spans) {
        const bytes = JsonTraceSerializer.serializeRequest([span]);
        fs.appendFileSync(
          path.join(state, "traces.jsonl"),
          Buffer.from(bytes).toString() + "\n",
          { mode: 0o600 },
        );
      }
      done({ code: 0 });
    } catch (error) {
      done({ code: 1, error });
    }
  },
  async shutdown() {},
};
const processors = [new SimpleSpanProcessor(local)];
export const remote = Boolean(
  process.env.VP_OFFLINE !== "1" &&
  process.env.FI_API_KEY &&
  process.env.FI_SECRET_KEY,
);
if (remote) processors.push(new BatchSpanProcessor(createSpanExporter()));
export const telemetry = register({
  resource: resourceFromAttributes({ "service.name": "veripatch-agent" }),
  projectName: "VeriPatch",
  projectType: ProjectType.OBSERVE,
  setGlobalTracerProvider: false,
  spanProcessors: processors,
});
const tracer = telemetry.getTracer("veripatch.agent", "1.0.0");
export function startRun(emit) {
  const root = tracer.startSpan("Repair review");
  const parent = trace.setSpan(ROOT_CONTEXT, root);
  const { traceId, spanId } = root.spanContext();
  const spans = [];
  async function step(name, input, fn, describe) {
    const s = tracer.startSpan(name, {}, parent);
    let output,
      verdict = "pass";
    try {
      const value = await fn();
      output = describe(value);
      verdict = output.verdict || verdict;
      return value;
    } catch (e) {
      verdict = "error";
      s.setStatus({ code: SpanStatusCode.ERROR });
      output = { verdict };
      throw e;
    } finally {
      const attributes = {
        "tool.input": JSON.stringify(input),
        "tool.output": JSON.stringify(output),
        "guard.verdict": verdict,
      };
      s.setAttributes(attributes);
      s.end();
      const raw = JSON.parse(
        Buffer.from(JsonTraceSerializer.serializeRequest([s])),
      ).resourceSpans[0].scopeSpans[0].spans[0];
      spans.push({
        name,
        spanId: raw.spanId,
        startNs: String(raw.startTimeUnixNano),
        endNs: String(raw.endTimeUnixNano),
        start:
          Number(
            BigInt(raw.startTimeUnixNano) -
              BigInt(root.startTime[0]) * 1000000000n -
              BigInt(root.startTime[1]),
          ) / 1e6,
        ms:
          Number(BigInt(raw.endTimeUnixNano) - BigInt(raw.startTimeUnixNano)) /
          1e6,
        verdict,
        attributes,
      });
      emit({ traceId, spanId, spans });
    }
  }
  function end(status) {
    root.setAttribute("guard.verdict", status);
    root.end();
  }
  return { traceId, spanId, spans, step, end };
}
