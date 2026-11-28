# cflows

A DSL-based flow engine — type system, compiler, runtime, template language and trace format.

**Pure engine. Zero business knowledge. Zero framework lock-in.**

## What it does

You describe a workflow as a graph of nodes with conditions and templates:

```text
if input.user.score > 60 {
    output.text = prompt `Good job, ${input.user.name}!`;
} else {
    output.text = prompt `Keep going, ${input.user.name}.`;
}
```

cflows then:

1. **checks** it compiles (`cflows-dsl` — parser, type checker)
2. **proves** it is complete (`cflows-engine` — z3: branches mutually exclusive & exhaustive)
3. **runs** it (`cflows-engine` — DAG scheduler, parallel dispatch, write-once fields)
4. **traces** it (`cflows-traces` — a stable JSON format)

### Three kinds of callables

| | where | has z3 encoding | example |
|---|---|---|---|
| **operator** | only in `if` conditions | ✅ | `x > 0`, `xs elementOf ys`, `xs isEmpty` |
| **builtin function** | value positions | ❌ | `len(x)`, `subsetOf(xs, ys)` |
| **host helper** | only in templates `${...}` | ❌ | `fmtDate(t)` |

An operator is simply *a function with a z3 encoding*. Those without one
(`len`, `subsetOf`) live in value positions — assign to a field, then branch
on the field, and the proof works again:

```text
ok = subsetOf(tags, ["a","b"]);   # builtin function
if ok { ... }                      # bool field — fully encodable
```

## Packages

| Package | Purpose | Deps |
|---|---|---|
| `@silvermelon233/cflows-schema` | `FieldType`, operators, builtin functions, unification-based type inference | `zod` |
| `@silvermelon233/cflows-engine` | compile / dispatch / materialize / coverage proof | `zod`, `neverthrow`, `z3-solver` |
| `@silvermelon233/cflows-dsl` | the `.flow` language: lexer, parser, checker, lower, templates | `chevrotain`, schema, engine, helpers |
| `@silvermelon233/cflows-helpers` | template helper registry (**mechanism only**, no helpers) | `zod` |
| `@silvermelon233/cflows-traces` | trace format (pure types) | — |

Dependency direction is strictly one-way:

```
traces          (no deps)

schema    → zod

helpers   → zod

engine    → schema, neverthrow, zod, z3-solver

dsl       → schema, engine, helpers, chevrotain
```

`dsl → engine` (not the reverse): `lower()` produces engine's `StoredNode`.
engine never needs to know `.flow` syntax — anything requiring parsing is
**injected** by the caller (`templateRefs`, `compileExpr`, …).

## What cflows is NOT

It deliberately excludes everything that is *your* service's job:

- ❌ databases / Redis — bring your own storage
- ❌ HTTP layer, OpenAPI mounting — bring your own server
- ❌ LLM SDK integration — inject your own `callLlm`
- ❌ business scenarios — cflows does not know what an "order" is
- ❌ trace collection/storage — only the *format* is defined here

## Install

GitHub Packages requires authentication even for public packages:

```ini
# .npmrc
@silvermelon233:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

```bash
npm install @silvermelon233/cflows-schema @silvermelon233/cflows-engine \
            @silvermelon233/cflows-dsl @silvermelon233/cflows-helpers \
            @silvermelon233/cflows-traces
```

## Design

See [DESIGN.md](./DESIGN.md) for the full design: package boundaries, the type
inference algorithm (Hindley-Milner style unification + fixed-point iteration),
the coverage proof, and the test plan.

## License

MIT
