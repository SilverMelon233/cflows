# cflows

A DSL-based flow engine — type system, compiler, runtime, template language and trace format.

**Pure engine. Zero business knowledge. Zero framework lock-in.**

## What it does

You describe a workflow as a graph of nodes with conditions and templates:

```text
input request.user;
if request.user.score > 60 {
    result.text = prompt 'Good job, ${request.user.name}!';
} else {
    result.text = prompt 'Keep going, ${request.user.name}.';
}
```

cflows then:

1. **checks** it compiles (`@cflows/dsl` — parser, type checker)
2. **proves** it is complete (`@cflows/engine` — z3: branches mutually exclusive & exhaustive)
3. **runs** it (`@cflows/engine` — DAG scheduler, parallel dispatch, write-once fields)
4. **traces** it (`@cflows/traces` — a stable JSON format)

## Packages

| Package | Purpose | Deps |
|---|---|---|
| `@silvermelon233/cflows-schema` | `FieldType`, conditions, unification-based type inference | `zod` |
| `@silvermelon233/cflows-engine` | compile / dispatch / materialize / coverage proof | `zod`, `neverthrow`, *optional* `z3-solver` |
| `@silvermelon233/cflows-dsl` | the `.flow` language: lexer, parser, checker, lower, templates | `chevrotain`, schema, engine |
| `@silvermelon233/cflows-traces` | trace format (pure types) | — |

Dependency direction is strictly one-way:

```
traces          (no deps)

schema    → zod

engine    → schema

dsl       → schema, engine
```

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
            @silvermelon233/cflows-dsl @silvermelon233/cflows-traces
```

## Design

See [DESIGN.md](./DESIGN.md) for the full design: package boundaries, the type
inference algorithm (Hindley-Milner style unification + fixed-point iteration),
the coverage proof, and the test plan.

## License

MIT
