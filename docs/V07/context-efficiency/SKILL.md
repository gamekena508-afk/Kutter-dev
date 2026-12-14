---
name: context-efficiency
description: Audit and optimize Kutter context preparation, cache usage, provider compatibility and measured latency without weakening execution policy or leaking user data.
---

# Context Efficiency

Use when a mission changes context assembly, provider adapters, memory, Skills, tools, caching, history, or token telemetry.

1. Read ../OTIMIZACAO-V07.md and the provider documentation linked there. Identify the actual inference transport; never assume model name implies a provider-specific feature.
2. Measure before/after with synthetic local fixtures. Separate payload character/token estimates, provider input/output counts, cached-read/write tokens, observed cost, TTFT and total duration. Unknown stays unknown.
3. Preserve effective policy, latest request, approved module versions, project scope and original history. Use bounded selective retrieval; disclose omitted content. No automatic replay of mutations or paid requests.
4. Stable deterministic prefix first; variable context later. Enable native fields only after endpoint-specific capability and user retention/cost policy are confirmed.
5. Validate in tests/optimization-v07.test.mjs, scripts/verify-optimization-v07-e2e.mjs, npm run verify and npm run web:build. For real API tests obtain a route and budget; use synthetic prompts only.
6. Record every discovery, source, reproduction, changes, test result and limitation in ../OTIMIZACAO-V07.md (or a dated follow-up). Record failed tests and corrections. No claim of universal native cache without proof.

Do not activate this Skill automatically in the user's profile. It is an authorial maintenance guide in the repository, not an active runtime Skill.
