// The replay pairs every human decision with the request that prompted it and
// pauses only on those. These tests pin that contract against the shapes the
// intent API really returns, including the one that is easy to get wrong: the
// API synthesises an "answered" event for question gates only, so approvals
// exist as gate records and nowhere else.

import { describe, expect, it } from 'vitest';
import type {
  IntentActivityEvent,
  IntentDetail,
  IntentFeedbackBatch,
  IntentGate,
  IntentStage,
  IntentSteering,
} from '@/services/intents';
import type { TimelineContext } from './timelineEvents';
import { buildReplay, categorize, makeScale } from './intentReplay';

const at = (minutes: number) =>
  new Date(Date.UTC(2026, 11, 14, 10, 0) + minutes * 60_000).toISOString();

const ctx: TimelineContext = {
  stageNameOf: (key) =>
    ({ 'si-req': 'requirements-analysis', 'si-cg': 'code-generation' })[key] ?? key,
  currentUser: { userId: 'u-1', email: 'alex@example.com' },
  members: [{ userId: 'u-2', email: 'sam.chen@example.com', displayName: 'Sam Chen' }],
};

const stage = (id: string, stageId: string, extra: Partial<IntentStage> = {}): IntentStage => ({
  stageInstanceId: id,
  stageId,
  phase: 'inception',
  state: 'SUCCEEDED',
  attempt: 1,
  cli: null,
  runtimeError: null,
  startedAt: at(0),
  completedAt: at(30),
  updatedAt: at(30),
  ...extra,
});

let seq = 0;
const event = (
  type: string,
  minutes: number,
  extra: Partial<IntentActivityEvent> = {},
): IntentActivityEvent => ({
  eventId: `e${++seq}`,
  type,
  stageInstanceId: null,
  actor: null,
  summary: type,
  timestamp: at(minutes),
  ...extra,
});

const gate = (extra: Partial<IntentGate>): IntentGate =>
  ({
    humanTaskId: 'ht-1',
    stageInstanceId: 'si-req',
    kind: 'validation',
    status: 'approved',
    prompt: 'Approve Requirements analysis?',
    options: null,
    questions: null,
    answer: { decision: 'approve' },
    answeredBy: 'sam.chen@example.com',
    answeredAt: at(20),
    createdAt: at(10),
    ...extra,
  }) as IntentGate;

const detail = (parts: Partial<IntentDetail>): IntentDetail =>
  ({
    intent: { id: 'i-1' },
    stages: [],
    events: [],
    gates: [],
    steering: [],
    ...parts,
  }) as unknown as IntentDetail;

describe('categorize', () => {
  it('colours people-facing events apart from agent work', () => {
    expect(categorize('v2.question.asked')).toBe('human');
    expect(categorize('v2.feedback.queued')).toBe('human');
    expect(categorize('v2.feedback.succeeded')).toBe('review');
    expect(categorize('v2.unit_pr.ready')).toBe('delivery');
    expect(categorize('v2.stage.failed')).toBe('error');
    expect(categorize('v2.artifact.created')).toBe('document');
    expect(categorize('v2.stage.running')).toBe('stage');
  });
});

describe('buildReplay: pause points', () => {
  it('pauses on an approval that exists only as a gate record', () => {
    const model = buildReplay(
      detail({
        stages: [stage('si-req', 'requirements-analysis')],
        gates: [gate({})],
      }),
      ctx,
    );
    expect(model.inputs).toHaveLength(1);
    const input = model.inputs[0]!.input!;
    expect(input.kind).toBe('approval');
    expect(input.prompt).toBe('Approve Requirements analysis?');
    expect(input.respondedBy).toBe('Sam Chen');
    expect(input.decision).toBe('approve');
    expect(input.respondedAt - input.requestedAt!).toBe(10 * 60_000);
    // The request is also a bubble, on the stage's lane, so the wait is visible.
    expect(model.items.map((i) => i.type)).toEqual([
      'gate.validation.requested',
      'gate.validation.approved',
    ]);
    expect(model.lanes.find((l) => l.id === 'si-req')?.waits).toHaveLength(1);
  });

  it('pairs a question with its options and the picked answer, without a second pause', () => {
    const questions = JSON.stringify([
      {
        text: 'How many cars?',
        type: 'single',
        options: [{ label: '2 only' }, { label: '2–3' }],
      },
    ]);
    const answer = {
      answers: [{ selectedOptions: [1], freeText: 'Sample data only.' }],
    };
    const model = buildReplay(
      detail({
        stages: [stage('si-req', 'requirements-analysis')],
        gates: [
          gate({
            kind: 'question',
            status: 'answered',
            prompt: null,
            questions,
            answer,
          }),
        ],
        events: [
          event('v2.question.asked', 10, {
            stageInstanceId: 'si-req',
            humanTaskId: 'ht-1',
            questions,
          }),
          event('v2.question.answered', 20, {
            stageInstanceId: 'si-req',
            humanTaskId: 'ht-1',
            actor: 'sam.chen@example.com',
            answeredBy: 'sam.chen@example.com',
            questions,
            answer,
          }),
        ],
      }),
      ctx,
    );
    expect(model.inputs).toHaveLength(1);
    const input = model.inputs[0]!.input!;
    expect(input.kind).toBe('question');
    expect(input.questions).toEqual([{ text: 'How many cars?', options: ['2 only', '2–3'] }]);
    expect(input.answers).toEqual([
      {
        question: 'How many cars?',
        options: ['2 only', '2–3'],
        selected: [1],
        freeText: 'Sample data only.',
      },
    ]);
    expect(
      model.items.filter((i) => i.type.includes('answered') || i.type.includes('.approved')),
    ).toHaveLength(1);
  });

  it('keeps extra answer fields such as learnings, and notes a revised answer', () => {
    const model = buildReplay(
      detail({
        gates: [
          gate({
            answer: {
              decision: 'approve',
              learnings: 'Call out the CSP early.',
            },
            revisedAt: at(40),
          }),
        ],
      }),
      ctx,
    );
    const input = model.inputs[0]!.input!;
    expect(input.extras).toEqual([['Learnings', 'Call out the CSP early.']]);
    expect(input.revisedAt).toBe(Date.parse(at(40)));
  });

  it('names the signed-in user as you and does not pause on a pending or superseded gate', () => {
    const model = buildReplay(
      detail({
        gates: [
          gate({ humanTaskId: 'a', answeredBy: 'alex@example.com' }),
          gate({
            humanTaskId: 'b',
            status: 'pending',
            answeredAt: null,
            answeredBy: null,
          }),
          gate({
            humanTaskId: 'c',
            status: 'superseded',
            answeredAt: null,
            answeredBy: null,
          }),
        ],
      } as Partial<IntentDetail>),
      ctx,
    );
    expect(model.inputs).toHaveLength(1);
    expect(model.inputs[0]!.input!.respondedBy).toBe('you');
  });

  it('pauses on a steering message but not on ordinary agent events', () => {
    const steer = {
      steerId: 's-1',
      kind: 'gate-steer',
      status: 'consumed',
      message: 'Keep it client-only.',
      targetGateId: null,
      targetStageId: null,
      createdBy: 'sam.chen@example.com',
      createdByName: 'Sam Chen',
      createdAt: at(15),
      consumedAt: at(16),
      consumedByStageInstanceId: 'si-req',
    } as IntentSteering;
    const model = buildReplay(
      detail({
        stages: [stage('si-req', 'requirements-analysis')],
        steering: [steer],
        events: [
          event('v2.stage.started', 1, { stageInstanceId: 'si-req' }),
          event('v2.review.ready', 9),
        ],
      }),
      ctx,
    );
    expect(model.inputs.map((i) => i.input!.kind)).toEqual(['steering']);
    expect(model.inputs[0]!.input!.answers[0]!.freeText).toBe('Keep it client-only.');
    expect(model.items.filter((i) => i.input)).toHaveLength(1);
  });
});

describe('buildReplay: PR review feedback', () => {
  const batch = {
    sectionIndex: 1,
    unitSlug: 'favorites-core',
    batchId: 'b-1',
    comments: [
      {
        id: 2,
        repository: 'o/r',
        prNumber: '7',
        type: 'issue',
        body: 'Please update the summary.',
        user: { login: 'reviewer' },
        path: null,
        line: null,
        createdAt: at(22),
        updatedAt: at(22),
        version: 'v',
        bot: false,
        system: false,
      },
      {
        id: 1,
        repository: 'o/r',
        prNumber: '7',
        type: 'review',
        body: 'Add a 16 KB guard.',
        user: { login: 'reviewer' },
        path: 'src/storage.ts',
        line: 31,
        createdAt: at(21),
        updatedAt: at(21),
        version: 'v',
        bot: false,
        system: false,
      },
    ],
    state: 'SUCCEEDED',
    requestedBy: 'sam.chen@example.com',
    requestedByName: null,
    stageInstanceId: null,
    output: null,
    changedFileProvenance: null,
    changedFiles: ['src/storage.ts'],
    verification: null,
    commitSha: '35b36157aa',
    failureReason: null,
    createdAt: at(25),
    updatedAt: at(28),
    completedAt: at(28),
  } as IntentFeedbackBatch;

  it('turns the queued event into one pause with the comments in order and the outcome', () => {
    const model = buildReplay(
      detail({
        feedbackBatches: [batch],
        events: [
          event('v2.unit_pr.ready', 20, {
            unitSlug: 'favorites-core',
            summary: 'Unit favorites-core is ready to integrate',
          }),
          event('v2.feedback.queued', 25, {
            unitSlug: 'favorites-core',
            actor: 'sam.chen@example.com',
          }),
        ],
      }),
      ctx,
    );
    expect(model.inputs).toHaveLength(1);
    const input = model.inputs[0]!.input!;
    expect(input.kind).toBe('feedback');
    expect(input.feedback!.comments.map((c) => c.where)).toEqual([
      'src/storage.ts:31',
      'PR conversation',
    ]);
    expect(input.feedback!.files).toEqual(['src/storage.ts']);
    expect(input.feedback!.commitSha).toBe('35b36157aa');
    expect(input.respondedBy).toBe('reviewer on GitHub, queued by Sam Chen');
    expect(input.requestedAt).toBe(Date.parse(at(20)));
    expect(input.prompt).toContain('PR #7');
    expect(model.items.find((i) => i.input)?.laneId).toBe('unit:favorites-core');
  });

  it('still shows the batch when the queued event is missing', () => {
    const model = buildReplay(detail({ feedbackBatches: [batch] }), ctx);
    expect(model.inputs).toHaveLength(1);
    expect(model.inputs[0]!.label).toBe(
      'Sam Chen queued 2 review comments for unit favorites-core',
    );
  });
});

describe('makeScale', () => {
  const quiet = detail({
    events: [
      event('v2.stage.started', 0),
      event('v2.stage.succeeded', 5),
      event('v2.stage.started', 600),
    ],
  });

  it('squashes long idle stretches and maps back to the same instant', () => {
    const model = buildReplay(quiet, ctx);
    const cap = 4 * 60_000;
    const scale = makeScale(model, cap);
    expect(scale.total).toBeLessThan(10 * 60_000);
    expect(scale.gaps).toHaveLength(1);
    const t = Date.parse(at(5)) + 60_000;
    expect(Math.abs(scale.toReal(scale.toVis(t)) - t)).toBeLessThan(1);
    // Uncompressed, the axis is the real duration.
    expect(makeScale(model, null).total).toBe(600 * 60_000);
  });

  it('is monotonic and clamps outside the run', () => {
    const model = buildReplay(quiet, ctx);
    const scale = makeScale(model, 4 * 60_000);
    expect(scale.toVis(model.start - 1e9)).toBe(0);
    expect(scale.toVis(model.end + 1e9)).toBe(scale.total);
    expect(scale.toVis(Date.parse(at(1)))).toBeLessThan(scale.toVis(Date.parse(at(2))));
  });
});

describe('buildReplay: lanes', () => {
  it('puts unit-level events on a unit lane and orders lanes by first activity', () => {
    const model = buildReplay(
      detail({
        stages: [
          stage('si-cg', 'code-generation', {
            startedAt: at(50),
            completedAt: at(60),
          }),
          stage('si-req', 'requirements-analysis'),
        ],
        events: [event('v2.unit_pr.ready', 61, { unitSlug: 'favorites-core' })],
      }),
      ctx,
    );
    expect(model.lanes.map((l) => l.id)).toEqual(['run', 'si-req', 'si-cg', 'unit:favorites-core']);
    expect(model.lanes.find((l) => l.id === 'si-cg')?.bars).toEqual([
      { from: Date.parse(at(50)), to: Date.parse(at(60)), failed: false },
    ]);
  });
});
