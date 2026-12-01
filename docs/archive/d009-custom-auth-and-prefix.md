---
id: d009
type: module-design
status: deprecated
title: "d009 — custom auth schemes & model ID prefix stripping"
parent: coding-agent
---

# d009: custom auth schemes & model ID prefix stripping

## Status

Superseded by [d186](../d186-retire-legacy-full-catalog-notes.md): d009 — the generated-catalog pipeline this note describes left the tree; the scoped-models approach replaced it. Kept as history.

## Context

Most OpenAI-compatible providers use `Authorization: Bearer <token>`. Google's
Gemini API uses `X-Goog-Api-Key` instead. Additionally, Google returns model
IDs prefixed with `models/` (for example, `models/gemini-2.0-flash`), but
`PI_MODEL_METADATA` keys and pi's own model references use the bare ID
(`gemini-2.0-flash`).

## Decisions

### 1. Per-provider `fetchAuth` option

The `fetchProviderModels()` helper accepts an optional `opts.fetchAuth`
parameter:

| Value              | Behaviour                                   |
| ------------------ | ------------------------------------------- |
| `"bearer"`         | `Authorization: Bearer ${apiKey}` (default) |
| `"x-goog-api-key"` | `X-Goog-Api-Key: ${apiKey}`                 |
| `"none"`           | No auth header                              |

Set per-provider in `BUILDIN_PROVIDERS`:

```text
{ id: "google-free", fetchAuth: "x-goog-api-key", ... }
```

### 2. Per-provider `modelIdPrefix` stripping

When set, the prefix is stripped from every model ID returned by the `/models`
endpoint before any further processing:

```text
{ id: "google-free", modelIdPrefix: "models/", ... }
```

`models/gemini-2.0-flash` → `gemini-2.0-flash`

This ensures model IDs match `PI_MODEL_METADATA` keys and pi's internal
references.

## Rationale

Both workarounds are provider-specific quirks that don't justify a custom
fetch function. Making them per-provider options keeps the generic
`fetchProviderModels()` reusable while handling the Google Gemini API's
non-standard behaviour.
