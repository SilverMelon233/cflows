/**
 * traces 包的测试（此前为 0 测试）。
 *
 * 覆盖可测的运行时行为：(de)serialize 往返、字段保真。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { serializeTrace, deserializeTrace, TRACE_VERSION, type Trace } from "../src/trace.ts";

function sample(): Trace {
  return {
    version: TRACE_VERSION,
    request: { input: { "input.q": "hi" }, startedAt: 1000 },
    nodes: [
      {
        id: "promptP",
        kind: "prompt",
        startedAt: 1001,
        ms: 2,
        status: "ok",
        fields: { "prompt.p": "hello" },
      },
    ],
    events: [],
    sources: [],
    steps: [],
  } as unknown as Trace;
}

test("serialize → deserialize 往返保真", () => {
  const t = sample();
  const back = deserializeTrace(serializeTrace(t));
  assert.deepEqual(back, t);
});

test("serializeTrace 输出合法 JSON 且保留 version", () => {
  const s = serializeTrace(sample());
  const j = JSON.parse(s);
  assert.equal(j.version, TRACE_VERSION);
  assert.equal(j.request.input["input.q"], "hi");
});

test("deserializeTrace 对 JSON 错误抛出（调用方负责兜）", () => {
  assert.throws(() => deserializeTrace("{not json"));
});

test("TRACE_VERSION 为 2", () => {
  assert.equal(TRACE_VERSION, 2);
});
