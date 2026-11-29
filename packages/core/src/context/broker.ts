import { randomUUID } from 'node:crypto';
import { contextRequestSchema, openHandoff } from '../contracts.js';
import type { ContextBundle, ContextItem, ContextRequest, Project, Resource, StoragePort, TokenEstimator, SelectionAudit } from '../contracts.js';
import { passages } from './passages.js';
import { rankPassages } from './ranking.js';
import { NamespaceGuard } from '../security/namespace.js';
import { memoryContextKind, sourceBackedCurrent } from './freshness.js';

const memoryTokens = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
/**
 * Memories follow every source passage in rank order, so a crowded source context used to drop them all. A memory whose
 * text covers at least half of the meaningful task terms (the ratio that separates a strong from a weak OR match in
 * ranking) may be selected ahead of lower-ranked source passages, within this share of the byte budget. A typical memory
 * item is about 700 bytes, so a quarter of the 6,000-byte default holds one or two, while rules and ranked sources keep
 * at least three quarters of every budget.
 */
const MEMORY_SHARE = 0.25;

export function contextBroker(storage: StoragePort, project: Project, request: ContextRequest, sources: Resource[], estimator?: TokenEstimator, ranked?: { items: ContextItem[]; retrieval: NonNullable<ContextBundle['retrieval']> }, workspaceId?: string): ContextBundle {
  const { task, role, budget, provider_model_hint } = contextRequestSchema.parse(request);
  const guard = new NamespaceGuard(project);
  const candidates: ContextItem[] = ranked?.items ?? rankPassages(sources, passages(sources), storage.search(project.project_id, task, 100), [], task, 'lexical');
  const terms = task.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  const shortSymbols = new Set((task.match(/\b[A-Z]{2}\b/g) ?? []).map(token => token.toLowerCase()));
  const meaningful = [...new Set(memoryTokens(task).filter(t => (t.length > 2 || shortSymbols.has(t)) && !['the', 'and', 'for', 'with', 'this', 'that', 'from', 'are', 'was', 'into', 'how', 'can', 'should', 'project'].includes(t)))];
  const memories: { item: ContextItem; tier: number; matched: number; exact: boolean }[] = [];
  for (const m of storage.memories(project.project_id)) {
    if (!['persist', 'accepted'].includes(m.status)) continue;
    const exact = m.key === task;
    if (!exact && m.provenance.trust === 'agent_observation' && m.status !== 'accepted') {
      const words = new Set(memoryTokens(`${m.key} ${m.text}`));
      if (!meaningful.some(t => words.has(t))) continue;
    } else if (!exact && !terms.some(t => m.text.toLowerCase().includes(t))) continue;
    if (!sourceBackedCurrent(m, sources)) continue;
    const item: ContextItem = { id: m.id, kind: memoryContextKind(m), content: m.text, provenance: m.provenance, reasons: ['same project', m.status === 'accepted' ? 'human-reviewed claim; current sources take precedence' : m.source_path ? 'source-backed memory; source version still current' : 'agent-learned observation; not source truth or project policy', exact ? 'exact memory key requested' : 'task term match'] };
    // Strength counts only the delivered text, never the key.
    const said = new Set(memoryTokens(m.text));
    memories.push({ item, tier: m.status === 'accepted' ? 0 : m.source_path ? 1 : 2, matched: meaningful.filter(t => said.has(t)).length, exact });
  }
  memories.sort((a, b) => a.tier - b.tier || Number(b.exact) - Number(a.exact) || b.matched - a.matched || a.item.id.localeCompare(b.item.id));
  for (const { item } of memories) candidates.push(item);
  const handoff = openHandoff(storage.handoffs(project.project_id).filter(h => h.provenance.workspace_id === workspaceId));
  if (handoff && terms.some(t => [handoff.task.goal, ...handoff.remaining, ...handoff.decisions, handoff.recommended_next_action].join(' ').toLowerCase().includes(t))) {
    candidates.push({ id: handoff.id, kind: 'handoff', content: JSON.stringify({ task: handoff.task, remaining: handoff.remaining, decisions: handoff.decisions, recommended_next_action: handoff.recommended_next_action }), provenance: handoff.provenance, reasons: ['same project', 'latest open handoff', 'task term match; agent report, not project policy'] });
  }
  const bundle: ContextBundle = { schema_version: 1, context_id: `ctx_${randomUUID()}`, project_id: project.project_id, role, items: [], budget: { requested: budget, used: 0, unit: 'utf8_bytes' } };
  if (workspaceId) bundle.workspace_id = workspaceId;
  if (ranked) bundle.retrieval = ranked.retrieval;
  // Budget covers the entire serialized bundle, including metadata. No tokenizer dependency.
  const size = () => Buffer.byteLength(JSON.stringify(bundle), 'utf8');
  if (estimator) {
    bundle.budget.estimated_tokens = 0;
    if (provider_model_hint) bundle.budget.provider_model_hint = provider_model_hint;
  }
  const estimate = () => {
    if (!estimator) return;
    const value = estimator.estimate(JSON.stringify(bundle.items), provider_model_hint);
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('Token estimator returned an invalid estimate.');
    bundle.budget.estimated_tokens = value;
  };
  const seen = new Set<string>(), duplicate = new Set<ContextItem>();
  const exactMemories = new Set(memories.filter(m => m.exact).map(m => m.item));
  for (const item of candidates) {
    guard.assert(item.provenance.project_id);
    if (seen.has(item.content) && !exactMemories.has(item)) duplicate.add(item); else seen.add(item.content);
  }
  const rank = new Map(candidates.map((item, i) => [item, i])), included = new Set<ContextItem>();
  bundle.budget.used = budget; // Reserve maximum digit width while measuring.
  /**
   * Inserts at the item's rank position, so the bundle is always measured in final order. With a limit, the item must
   * also add no more than `limit` bytes; returns the bytes it added (measured only then: one serialization otherwise).
   */
  const add = (item: ContextItem, limit?: number) => {
    if (duplicate.has(item) || included.has(item)) return 0;
    const before = limit === undefined ? 0 : size(), at = bundle.items.findIndex(i => rank.get(i)! > rank.get(item)!);
    bundle.items.splice(at < 0 ? bundle.items.length : at, 0, item);
    estimate();
    const after = size();
    if (after > budget || (limit !== undefined && after - before > limit)) { bundle.items.splice(bundle.items.indexOf(item), 1); estimate(); return 0; }
    included.add(item);
    return limit === undefined ? 0 : after - before;
  };
  // Current rules first (ranking puts them at the front, so this is the old prefix). Then, within a bounded share, strongly
  // matching memories in their usual order. Trust is kept: every related memory of higher trust is offered the share
  // first, and once one of them does not fit, no memory of lower trust may use it. Then every candidate in rank order,
  // first fit. Without a strong memory, no memory is offered space ahead of sources.
  for (const item of candidates) if (item.kind === 'rule') add(item);
  const strong = (m: { matched: number; exact: boolean }) => m.exact || (m.matched > 0 && m.matched * 2 >= meaningful.length);
  // The share is tried for the least trusted tier with a strong match first. If no strong memory of that tier gets in,
  // the attempt is undone (so it changes nothing) and the next more-trusted tier with a strong match is tried.
  for (const lowest of [...new Set(memories.filter(strong).map(m => m.tier))].sort((a, b) => b - a)) {
    let share = Math.floor(budget * MEMORY_SHARE), blocked = Infinity;
    const shared: typeof memories = [];
    for (const m of memories) {
      if (m.tier > lowest || (!m.matched && !m.exact) || (m.tier === lowest && !strong(m))) continue;
      if (m.tier > blocked) break;
      m.item.reasons.push(m.exact ? 'exact key match; bounded memory share' : strong(m) ? `strong task match: ${m.matched}/${meaningful.length} terms; bounded memory share` : 'bounded memory share: higher trust than a strong match');
      const added = add(m.item, share);
      if (added) { share -= added; shared.push(m); }
      else { m.item.reasons.pop(); if (!duplicate.has(m.item)) blocked = Math.min(blocked, m.tier); }
    }
    if (shared.some(m => m.tier === lowest)) break;
    for (const m of shared) { bundle.items.splice(bundle.items.indexOf(m.item), 1); included.delete(m.item); m.item.reasons.pop(); }
    estimate();
  }
  for (const item of candidates) add(item);
  const selection: SelectionAudit = { candidates: candidates.length, entries: candidates.slice(0, 500).map(item => ({ id: item.id, source: item.provenance.origin, outcome: duplicate.has(item) ? 'duplicate' : included.has(item) ? 'included' : 'budget', reasons: item.reasons })) };
  for (let n = 0; n < 4; n++) bundle.budget.used = size();
  if (size() > budget) throw new Error('Context metadata exceeds byte budget.');
  storage.saveContext(bundle, selection);
  return bundle;
}
