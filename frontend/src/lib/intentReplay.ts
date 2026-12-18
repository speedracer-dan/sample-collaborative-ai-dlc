// Intent replay model — turns the assembled intent detail into lanes and
// bubbles on a time axis, and pairs every human decision with the request that
// prompted it. Pure and framework-free; the page renders it and drives playback.
//
// Sources, all already in GET /projects/{id}/intents/{intentId}:
//   events          what happened (labels come from the Timeline's own wording)
//   gates           authoritative record of every question/approval and its answer.
//                   The API synthesises an "answered" event for question gates only,
//                   so approvals appear here and nowhere else.
//   steering        course corrections
//   feedbackBatches PR review comments an agent was asked to address
// A *pause point* is a human record: an answered gate, a steering message, or a
// queued feedback batch. Other events never pause playback.

import type {
  IntentActivityEvent,
  IntentDetail,
  IntentFeedbackBatch,
  IntentGate,
  IntentStage,
  IntentSteering,
} from '@/services/intents';
import { displayStageName, humanizeSlug } from '@/lib/displayNames';
import { describeTimelineEvent, displayActor, type TimelineContext } from '@/lib/timelineEvents';

export const REPLAY_CATEGORIES = [
  { key: 'stage', label: 'Stage' },
  { key: 'human', label: 'Question / approval' },
  { key: 'review', label: 'Review' },
  { key: 'document', label: 'Document' },
  { key: 'steering', label: 'Steering' },
  { key: 'delivery', label: 'Git / delivery' },
  { key: 'error', label: 'Error' },
  { key: 'other', label: 'Other' },
] as const;

export type ReplayCategory = (typeof REPLAY_CATEGORIES)[number]['key'];

export function categorize(type: string): ReplayCategory {
  if (/fail|unresolved|\.conflict$|blocked|cancelled/.test(type)) return 'error';
  if (type === 'v2.feedback.queued') return 'human';
  if (type.startsWith('v2.feedback.')) return 'review';
  if (type.startsWith('v2.unit_pr.')) return 'delivery';
  if (
    /^v2\.question\.|stage\.parked|stage\.validated|fanout_approved|skeleton_approved|autonomy_set|sensor\.gate|^gate\./.test(
      type,
    )
  ) {
    return 'human';
  }
  if (/^v2\.review\.|sensor\.flagged/.test(type)) return 'review';
  if (/^v2\.(artifact|derive)\./.test(type)) return 'document';
  if (/rewound|recomposed|stage\.reset|^steer\./.test(type)) return 'steering';
  if (/^v2\.(git|pr|tracker)\.|unit\.merged|execution\.succeeded/.test(type)) return 'delivery';
  if (type.startsWith('v2.')) return 'stage';
  return 'other';
}

// ── Types ────────────────────────────────────────────────────────────────────

export interface ReplayQuestion {
  text: string;
  options: string[];
}

export interface ReplayAnswerRow {
  question: string | null;
  options: string[];
  /** Indexes into `options` the person picked. */
  selected: number[];
  freeText: string;
}

export interface ReplayFeedbackComment {
  author: string;
  where: string;
  body: string;
  at: number | null;
  pr: string | number | null;
}

export interface ReplayFeedback {
  comments: ReplayFeedbackComment[];
  state: IntentFeedbackBatch['state'];
  commitSha: string | null;
  files: string[];
  completedAt: number | null;
  failureReason: string | null;
}

/** One human decision, paired with its request. */
export interface ReplayInput {
  kind: 'question' | 'approval' | 'steering' | 'feedback';
  title: string;
  stage: string;
  unit: string | null;
  prompt: string | null;
  questions: ReplayQuestion[];
  requestedAt: number | null;
  respondedBy: string;
  respondedAt: number;
  decision: string | null;
  answers: ReplayAnswerRow[];
  extras: [label: string, value: string][];
  /** The answer, when it has a shape we do not recognise. */
  rawAnswer: string | null;
  revisedAt: number | null;
  feedback: ReplayFeedback | null;
}

export interface ReplayItem {
  id: string;
  t: number;
  type: string;
  category: ReplayCategory;
  label: string;
  who: string | null;
  unit: string | null;
  laneId: string;
  event: IntentActivityEvent | null;
  gate: IntentGate | null;
  /** Set on a pause point: what was asked, who answered and what they said. */
  input: ReplayInput | null;
}

export interface ReplayLane {
  id: string;
  name: string;
  sub: string;
  bars: { from: number; to: number; failed: boolean }[];
  waits: { from: number; to: number; prompt: string }[];
  items: ReplayItem[];
}

export interface ReplayModel {
  lanes: ReplayLane[];
  /** Every item in time order. */
  items: ReplayItem[];
  /** The pause points, in time order. */
  inputs: ReplayItem[];
  start: number;
  end: number;
}

// ── Parsing ──────────────────────────────────────────────────────────────────

const ms = (iso: string | null | undefined): number | null => {
  const t = Date.parse(iso ?? '');
  return Number.isFinite(t) ? t : null;
};

function parseQuestions(raw: unknown): ReplayQuestion[] {
  if (raw == null || raw === '') return [];
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [{ text: raw, options: [] }];
    }
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.map((entry): ReplayQuestion => {
    if (typeof entry === 'string') return { text: entry, options: [] };
    const q = (entry ?? {}) as {
      text?: unknown;
      question?: unknown;
      options?: unknown;
    };
    const options = Array.isArray(q.options)
      ? q.options.map((o) =>
          typeof o === 'string' ? o : String((o as { label?: unknown } | null)?.label ?? ''),
        )
      : [];
    return { text: String(q.text ?? q.question ?? ''), options };
  });
}

interface ParsedAnswer {
  decision: string | null;
  answers: ReplayAnswerRow[];
  extras: [string, string][];
  rawAnswer: string | null;
}

/** Pairs each question with its answer; other fields (feedback, learnings) become extras. */
function parseAnswer(answer: unknown, questions: ReplayQuestion[]): ParsedAnswer {
  const out: ParsedAnswer = {
    decision: null,
    answers: [],
    extras: [],
    rawAnswer: null,
  };
  if (answer == null) return out;
  if (typeof answer !== 'object') {
    out.answers.push({
      question: questions[0]?.text ?? null,
      options: [],
      selected: [],
      freeText: String(answer),
    });
    return out;
  }
  const a = answer as Record<string, unknown>;
  if (typeof a.decision === 'string') out.decision = a.decision;
  if (Array.isArray(a.answers)) {
    a.answers.forEach((entry, k) => {
      const row = (entry ?? {}) as {
        selectedOptions?: unknown;
        freeText?: unknown;
      };
      const q = questions[k];
      out.answers.push({
        question: q?.text ?? null,
        options: q?.options ?? [],
        selected: (Array.isArray(row.selectedOptions) ? row.selectedOptions : []).map(Number),
        freeText: typeof row.freeText === 'string' ? row.freeText.trim() : '',
      });
    });
  } else if (typeof a.answer === 'string') {
    out.answers.push({
      question: questions[0]?.text ?? null,
      options: [],
      selected: [],
      freeText: a.answer,
    });
  }
  for (const [key, value] of Object.entries(a)) {
    if (['decision', 'answers', 'answer'].includes(key) || value == null || value === '') continue;
    out.extras.push([humanizeSlug(key), typeof value === 'string' ? value : JSON.stringify(value)]);
  }
  if (!out.decision && !out.answers.length && !out.extras.length) {
    out.rawAnswer = JSON.stringify(answer, null, 2);
  }
  return out;
}

// ── Build ────────────────────────────────────────────────────────────────────

const titleCase = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const GATE_VERB: Record<string, string> = {
  approved: 'approved',
  rejected: 'requested changes on',
  answered: 'answered',
};

const firstActivity = (l: ReplayLane) =>
  Math.min(...l.bars.map((b) => b.from), ...l.waits.map((w) => w.from), ...l.items.map((i) => i.t));

export function buildReplay(detail: IntentDetail, ctx: TimelineContext): ReplayModel {
  const stages = detail.stages ?? [];
  const gates = detail.gates ?? [];
  const batches = detail.feedbackBatches ?? [];
  const gateById = new Map(gates.map((g) => [g.humanTaskId, g]));
  const stageById = new Map<string, IntentStage>(stages.map((s) => [s.stageInstanceId, s]));

  const lanes = new Map<string, ReplayLane>();
  const lane = (id: string, make: () => Pick<ReplayLane, 'name' | 'sub'>): ReplayLane => {
    let l = lanes.get(id);
    if (!l) {
      l = { id, ...make(), bars: [], waits: [], items: [] };
      lanes.set(id, l);
    }
    return l;
  };
  const runLane = lane('run', () => ({
    name: 'Run',
    sub: 'workspace, fan-in, delivery',
  }));
  const stageName = (stageInstanceId: string | null | undefined): string => {
    if (!stageInstanceId) return 'Run';
    const name = ctx.stageNameOf(stageInstanceId);
    if (name && name !== stageInstanceId) return displayStageName(name);
    const stage = stageById.get(stageInstanceId);
    return stage?.stageId ? displayStageName(stage.stageId) : humanizeSlug(stageInstanceId);
  };
  const stageLane = (stageInstanceId: string): ReplayLane =>
    lane(stageInstanceId, () => {
      const stage = stageById.get(stageInstanceId);
      const sub = [
        stage?.phase,
        stage?.unitSlug && `unit ${stage.unitSlug}`,
        stage && stage.attempt > 1 && `attempt ${stage.attempt}`,
        stage?.state?.toLowerCase(),
      ]
        .filter(Boolean)
        .join(' · ');
      return { name: stageName(stageInstanceId), sub };
    });
  // Unit-level events (PR ready, feedback, merge) carry a unit but no stage instance.
  const unitLane = (slug: string): ReplayLane =>
    lane(`unit:${slug}`, () => ({
      name: `Unit ${slug}`,
      sub: 'reviews, feedback, merge',
    }));
  const laneFor = (
    stageInstanceId: string | null | undefined,
    unitSlug: string | null | undefined,
  ): ReplayLane => {
    if (stageInstanceId) return stageLane(stageInstanceId);
    return unitSlug ? unitLane(unitSlug) : runLane;
  };
  for (const stage of stages) stageLane(stage.stageInstanceId);

  const who = (actor: string | null | undefined, fallbackName?: string | null) =>
    displayActor(actor, ctx, fallbackName);

  const items: ReplayItem[] = [];
  const push = (item: Omit<ReplayItem, 'input'> & { input?: ReplayInput | null }) => {
    const full: ReplayItem = { input: null, ...item };
    items.push(full);
    return full;
  };

  // Request text for a gate: the structured questions, or the approval prompt.
  const gateInput = (gate: IntentGate, label: string, at: number): ReplayInput => {
    const questions = parseQuestions(gate.questions);
    const parsed = parseAnswer(gate.answer, questions);
    return {
      kind: gate.kind === 'question' ? 'question' : 'approval',
      title: label,
      stage: stageName(gate.stageInstanceId),
      unit: gate.unitSlug ?? null,
      prompt: questions.length ? null : (gate.prompt ?? null),
      questions,
      requestedAt: ms(gate.createdAt),
      respondedBy: who(gate.answeredBy, gate.answeredByName) ?? 'Someone',
      respondedAt: at,
      ...parsed,
      revisedAt: ms(gate.revisedAt),
      feedback: null,
    };
  };

  const answeredQuestion = new Set<string>();
  const eventTaskIds = new Set(
    (detail.events ?? []).flatMap((e) => (e.humanTaskId ? [e.humanTaskId] : [])),
  );
  for (const e of detail.events ?? []) {
    const t = ms(e.timestamp);
    if (t == null) continue;
    const gate = e.humanTaskId ? (gateById.get(e.humanTaskId) ?? null) : null;
    const label = describeTimelineEvent(e, ctx).label;
    const actor = who(e.answeredBy ?? e.actor, e.answeredByName);
    let input: ReplayInput | null = null;
    if (e.type === 'v2.question.answered' && gate) {
      answeredQuestion.add(gate.humanTaskId);
      input = gateInput(gate, label, t);
    }
    push({
      id: e.eventId,
      t,
      type: e.type,
      category: categorize(e.type),
      label,
      who: actor,
      unit: e.unitSlug ?? null,
      laneId: laneFor(e.stageInstanceId, e.unitSlug).id,
      event: e,
      gate,
      input,
    });
  }

  // Gates with no answered event of their own: approvals and engine gates, plus any
  // question gate the event feed lacks. The request is a bubble; the answer is the pause.
  for (const gate of gates) {
    const target = laneFor(gate.stageInstanceId, gate.unitSlug);
    const asked = ms(gate.createdAt);
    const answered = ms(gate.answeredAt);
    if (asked != null) {
      target.waits.push({
        from: asked,
        to: answered ?? ms(gate.supersededAt) ?? asked,
        prompt: gate.prompt ?? 'Waiting for a person',
      });
    }
    if (gate.kind === 'question' && answeredQuestion.has(gate.humanTaskId)) continue;
    // A question's request is already in the feed ("asked", "parked"); other gates have none.
    if (asked != null && (gate.kind !== 'question' || !eventTaskIds.has(gate.humanTaskId))) {
      push({
        id: `${gate.humanTaskId}:asked`,
        t: asked,
        type: `gate.${gate.kind}.requested`,
        category: 'human',
        label: gate.prompt || `${titleCase(humanizeSlug(gate.kind))} requested`,
        who: null,
        unit: gate.unitSlug ?? null,
        laneId: target.id,
        event: null,
        gate,
      });
    }
    if (answered != null && gate.status !== 'pending' && gate.status !== 'superseded') {
      const person = who(gate.answeredBy, gate.answeredByName);
      const verb = GATE_VERB[gate.status] ?? gate.status;
      const label = `${titleCase(person ?? 'Someone')} ${verb} ${stageName(gate.stageInstanceId)}`;
      push({
        id: `${gate.humanTaskId}:answered`,
        t: answered,
        type: `gate.${gate.kind}.${gate.status}`,
        category: 'human',
        label,
        who: person,
        unit: gate.unitSlug ?? null,
        laneId: target.id,
        event: null,
        gate,
        input: gateInput(gate, label, answered),
      });
    }
  }

  for (const s of detail.steering ?? []) {
    const t = ms(s.createdAt);
    if (t == null) continue;
    const person = who(s.createdBy, s.createdByName);
    const target = laneFor(s.consumedByStageInstanceId, null);
    push({
      id: s.steerId,
      t,
      type: `steer.${s.kind}`,
      category: 'steering',
      label: `${titleCase(person ?? 'Someone')} steered the run`,
      who: person,
      unit: null,
      laneId: target.id,
      event: null,
      gate: null,
      input: steeringInput(s, person, stageName(s.consumedByStageInstanceId), t),
    });
  }

  const feedbackEvents = items.filter((i) => i.type === 'v2.feedback.queued');
  for (const batch of batches) {
    const t = ms(batch.createdAt);
    if (t == null) continue;
    // The queued event of the same unit nearest the batch is its bubble; without
    // one the batch still gets a bubble of its own.
    const near = feedbackEvents
      .filter((i) => i.unit === batch.unitSlug && !i.input && Math.abs(i.t - t) < 15 * 60_000)
      .toSorted((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t))[0];
    const person = who(batch.requestedBy, batch.requestedByName);
    const count = batch.comments?.length ?? 0;
    const input = feedbackInput(batch, person, items, t);
    if (near) {
      near.input = input;
    } else {
      push({
        id: `feedback:${batch.batchId}`,
        t,
        type: 'v2.feedback.queued',
        category: 'human',
        label: `${titleCase(person ?? 'Someone')} queued ${count} review comment${count === 1 ? '' : 's'} for unit ${batch.unitSlug}`,
        who: person,
        unit: batch.unitSlug,
        laneId: laneFor(null, batch.unitSlug).id,
        event: null,
        gate: null,
        input,
      });
    }
  }

  items.sort((a, b) => a.t - b.t);
  const stageEnds = stages.map((s) => ms(s.completedAt) ?? ms(s.updatedAt) ?? -Infinity);
  const end = Math.max(...items.map((i) => i.t), ...stageEnds);
  for (const s of stages) {
    const from = ms(s.startedAt);
    if (from != null) {
      stageLane(s.stageInstanceId).bars.push({
        from,
        to: ms(s.completedAt) ?? end,
        failed: /FAIL/.test(s.state ?? ''),
      });
    }
  }
  for (const item of items) lanes.get(item.laneId)?.items.push(item);

  const ordered = [...lanes.values()]
    .filter((l) => l.id === 'run' || l.items.length || l.bars.length)
    .toSorted((a, b) =>
      a.id === 'run' ? -1 : b.id === 'run' ? 1 : firstActivity(a) - firstActivity(b),
    );
  return {
    lanes: ordered,
    items,
    inputs: items.filter((i) => i.input),
    start: items[0]?.t ?? 0,
    end: Number.isFinite(end) ? end : (items[0]?.t ?? 0),
  };
}

function steeringInput(
  steer: IntentSteering,
  person: string | null,
  stage: string,
  at: number,
): ReplayInput {
  return {
    kind: 'steering',
    title: 'Course correction',
    stage,
    unit: null,
    prompt: null,
    questions: [],
    requestedAt: null,
    respondedBy: person ?? 'Someone',
    respondedAt: at,
    decision: null,
    answers: steer.message
      ? [{ question: null, options: [], selected: [], freeText: steer.message }]
      : [],
    extras: [],
    rawAnswer: null,
    revisedAt: null,
    feedback: null,
  };
}

function feedbackInput(
  batch: IntentFeedbackBatch,
  person: string | null,
  earlier: ReplayItem[],
  at: number,
): ReplayInput {
  const comments = (batch.comments ?? [])
    .map((c): ReplayFeedbackComment => ({
      author: c.user?.login ?? 'unknown',
      where: c.path ? `${c.path}${c.line ? `:${c.line}` : ''}` : 'PR conversation',
      body: c.body ?? '',
      at: ms(c.createdAt),
      pr: c.prNumber ?? null,
    }))
    .toSorted((a, b) => (a.at ?? 0) - (b.at ?? 0));
  // The request: the latest "PR ready" of this unit before the comments were queued.
  const ready = earlier
    .filter((i) => i.unit === batch.unitSlug && i.type.startsWith('v2.unit_pr.') && i.t <= at)
    .at(-1);
  const pr = comments[0]?.pr;
  const authors = [...new Set(comments.map((c) => c.author))];
  const files =
    batch.changedFiles ??
    (batch.changedFileProvenance?.state === 'known' ? batch.changedFileProvenance.files : []);
  return {
    kind: 'feedback',
    title: `Review feedback on unit ${batch.unitSlug}`,
    stage: `Unit ${batch.unitSlug}`,
    unit: batch.unitSlug,
    prompt: ready ? `${ready.label}${pr ? ` (PR #${pr})` : ''}` : pr ? `Review of PR #${pr}` : null,
    questions: [],
    requestedAt: ready?.t ?? null,
    respondedBy: authors.length
      ? `${authors.join(', ')} on GitHub, queued by ${person ?? 'someone'}`
      : (person ?? 'Someone'),
    respondedAt: at,
    decision: null,
    answers: [],
    extras: [],
    rawAnswer: null,
    revisedAt: null,
    feedback: {
      comments,
      state: batch.state,
      commitSha: batch.commitSha,
      files: files ?? [],
      completedAt: ms(batch.completedAt),
      failureReason: batch.failureReason,
    },
  };
}

// ── Time scale ───────────────────────────────────────────────────────────────

export interface ReplayScale {
  toVis: (t: number) => number;
  toReal: (v: number) => number;
  total: number;
  /** Squashed stretches: where (in visual time) and how long they really were. */
  gaps: { at: number; real: number }[];
}

/** Index of the last element of a sorted array that is <= x. */
const find = (arr: number[], x: number) => {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (arr[mid]! <= x) lo = mid;
    else hi = mid - 1;
  }
  return lo;
};

/**
 * Piecewise-linear map from real time to a visual axis. With `capMs`, any idle
 * stretch longer than the cap is squashed to it, so overnight waits do not
 * flatten the activity either side of them.
 */
export function makeScale(model: ReplayModel, capMs: number | null): ReplayScale {
  const points = [
    ...new Set([
      model.start,
      model.end,
      ...model.items.map((i) => i.t),
      ...model.lanes.flatMap((l) => [...l.bars, ...l.waits].flatMap((b) => [b.from, b.to])),
    ]),
  ].toSorted((a, b) => a - b);
  const vis = [0];
  const gaps: ReplayScale['gaps'] = [];
  for (let k = 1; k < points.length; k++) {
    const real = points[k]! - points[k - 1]!;
    const v = capMs ? Math.min(real, capMs) : real;
    if (capMs && real > capMs * 1.5) gaps.push({ at: vis[k - 1]! + v / 2, real });
    vis.push(vis[k - 1]! + v);
  }
  const last = vis.length - 1;
  const lerp = (xs: number[], ys: number[], x: number) => {
    if (x <= xs[0]!) return ys[0]!;
    if (x >= xs[last]!) return ys[last]!;
    const k = find(xs, x);
    const span = xs[k + 1]! - xs[k]!;
    return span ? ys[k]! + ((x - xs[k]!) / span) * (ys[k + 1]! - ys[k]!) : ys[k]!;
  };
  return {
    toVis: (t) => lerp(points, vis, t),
    toReal: (v) => lerp(vis, points, v),
    total: Math.max(vis[last] ?? 0, 1),
    gaps,
  };
}
