import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePromptFns } from "../src/parser.ts";
import { compilePromptFns } from "../src/promptfn-compile.ts";

const CONTRACT = {
  input: { kind: "object" as const, fields: {
    facts: { kind: "array" as const, items: { kind: "object" as const, fields: {
      id: { kind: "str" as const }, title: { kind: "str" as const },
    } } },
    scene: { kind: "str" as const },
  } },
  output: { text: { kind: "str" as const } },
};

function run(src: string) {
  const pf = parsePromptFns(src);
  assert.deepEqual(pf.errors.map((e) => e.message), [], "parse 应通过");
  return compilePromptFns(pf.fns, CONTRACT as never);
}

test("逐 fn：全部正确 → 都 ok", () => {
  const r = run(
    "promptfn a(facts: input.facts):\n  '''${for f in facts}${f.id}${endfor}'''\n\n" +
      "promptfn b(facts: input.facts):\n  '''${a(input.facts)}'''\n",
  );
  assert.equal(r.byName.get("a")!.ok, true);
  assert.equal(r.byName.get("b")!.ok, true);
});

test("逐 fn：一个 fn 报错，不影响另一个", () => {
  const r = run(
    "promptfn good(facts: input.facts):\n  '''ok'''\n\n" +
      "promptfn bad(scene: input.scene):\n  '''${for x in scene}${x}${endfor}'''\n",
  );
  assert.equal(r.byName.get("good")!.ok, true);
  assert.equal(r.byName.get("bad")!.ok, false);
  assert.ok(r.byName.get("bad")!.errors.length >= 1);
  // good 不带 bad 的错
  assert.deepEqual(r.byName.get("good")!.errors, []);
});

test("逐 fn：引用编译失败的 fn → 当前 fn 报「fn 不存在」，且不进结果", () => {
  const r = run(
    "promptfn broken(scene: input.scene):\n  '''${for x in scene}${x}${endfor}'''\n\n" +
      "promptfn usesBroken(facts: input.facts):\n  '''${broken(input.scene)}'''\n",
  );
  assert.equal(r.byName.get("broken")!.ok, false);
  assert.equal(r.byName.get("usesBroken")!.ok, false);
  const msg = r.byName.get("usesBroken")!.errors.map((e) => e.message).join("\n");
  assert.match(msg, /不可用|不存在/);
  assert.ok(!r.include.includes("usesBroken"));
  assert.ok(!r.include.includes("broken"));
});

test("逐 fn：引用根本不存在的 fn → 报不存在", () => {
  const r = run("promptfn x(facts: input.facts):\n  '''${noSuchFn(input.facts)}'''\n");
  assert.equal(r.byName.get("x")!.ok, false);
  assert.match(r.byName.get("x")!.errors.map((e) => e.message).join("\n"), /不存在|不可用|未知/);
});

test("逐 fn：循环依赖 → 环上 fn 全部失败", () => {
  const r = run(
    "promptfn a(facts: input.facts):\n  '''${b(input.facts)}'''\n\n" +
      "promptfn b(facts: input.facts):\n  '''${a(input.facts)}'''\n",
  );
  assert.equal(r.byName.get("a")!.ok, false);
  assert.equal(r.byName.get("b")!.ok, false);
});

test("逐 fn：前端只取单个 fn 的报错（其他 fn 错不混入）", () => {
  const r = run(
    "promptfn f1(scene: input.scene):\n  '''${for x in scene}${x}${endfor}'''\n\n" + // f1 错
      "promptfn f2(scene: input.scene):\n  '''${for x in scene}${x}${endfor}'''\n", // f2 也错
  );
  const f1 = r.byName.get("f1")!;
  assert.equal(f1.ok, false);
  // f1 的报错里不含 f2 的名字
  assert.ok(f1.errors.every((e) => !/f2/.test(e.message)));
});
