# 013: Bounded memory share in context selection

## Problem

`continuity_context` spent its byte budget greedily in presentation order: rules,
every ranked source passage, then memories. The lexical query is an FTS5 OR over the
task terms, so a project's documentation usually yields dozens of candidate
passages. A durable lesson that matched the task well was still evaluated last and
dropped for budget, even at 20 KB. The startup bootstrap listed it, so it was
retrievable only by coincidence of recency, not by relevance.

## Decision

Keep candidate generation, source ranking and presentation order. Change only how
bytes are allocated:

1. Current source rules are selected first, as before.
2. Memories that strongly match the task, covering at least half of its meaningful
   terms (the same threshold ranking uses to call a passage a weak OR match), may
   claim up to a quarter of the byte budget, in trust order.
3. Everything else fills the remaining bytes in presentation order.

Items are inserted at their rank position, so the bundle is measured and returned
in its final order. With no strong memory, selection is identical to before.

## Alternatives

- **Cross-kind relevance ranking** needs comparable scores for passages and memories.
  Token coverage cannot separate them: documentation that mentions the same terms
  scores like the lesson. Any tie-break would place memories above equally relevant
  sources.
- **Memories before sources** makes lower-trust observations crowd out current
  project truth.
- **Reserved share for every kind** adds parameters without a second failing case.
- **Per-memory boosts** only move the threshold at which starvation happens.

The bounded share mirrors bootstrap's "diversity first, then fill" and keeps both
properties measurable: a strong memory is present when it fits in the share, and
sources lose at most a quarter of the budget to memories.

## Consequences

- A memory larger than the share (a long lesson at a small budget) still competes
  only for leftover bytes; a larger `budget` admits it.
- The latest handoff keeps its old position. Its term match accepts any task word,
  so reserving bytes for it would displace sources on nearly every request.
- Coverage is lexical: no stemming ("removal" does not match "remove") and no
  semantic memory matching.
