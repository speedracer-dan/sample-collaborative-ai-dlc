// The replay page's contract: playback stops at every point where a person
// responded and shows what was asked and answered, Continue resumes, and the
// pause can be switched off. Animation frames are driven by hand so the test
// controls exactly how much of the run has played.

import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const at = (minutes: number) =>
  new Date(Date.UTC(2026, 11, 14, 10, 0) + minutes * 60_000).toISOString();

const questions = JSON.stringify([
  { text: 'How many cars?', type: 'single', options: [{ label: '2 only' }, { label: '2–3' }] },
]);

const { context } = vi.hoisted(() => ({
  context: {
    projectId: 'p1',
    intentId: 'i1',
    loading: false,
    error: null as string | null,
    detail: null as unknown,
    stageNameOf: (key: string) => (key === 'si-req' ? 'requirements-analysis' : key),
    stageRows: [] as unknown[],
  },
}));
vi.mock('@/contexts/IntentContext', () => ({ useIntent: () => context }));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { userId: 'u-1', email: 'alex@example.com' } }),
}));
vi.mock('@/components/discussion', () => ({
  useDiscussions: () => ({
    members: [{ userId: 'u-2', email: 'sam.chen@example.com', displayName: 'Sam Chen' }],
  }),
}));
import IntentReplayPage from './IntentReplayPage';

const detail = () => ({
  intent: { id: 'i1', title: 'Favorites', status: 'SUCCEEDED' },
  stages: [
    {
      stageInstanceId: 'si-req',
      stageId: 'requirements-analysis',
      phase: 'inception',
      state: 'SUCCEEDED',
      attempt: 1,
      startedAt: at(0),
      completedAt: at(40),
      updatedAt: at(40),
    },
  ],
  events: [
    {
      eventId: 'e1',
      type: 'v2.stage.started',
      stageInstanceId: 'si-req',
      actor: null,
      summary: 'Stage requirements-analysis started',
      timestamp: at(1),
    },
    {
      eventId: 'e2',
      type: 'v2.question.asked',
      stageInstanceId: 'si-req',
      humanTaskId: 'ht-q',
      questions,
      actor: null,
      summary: '1 question',
      timestamp: at(5),
    },
    {
      eventId: 'e3',
      type: 'v2.question.answered',
      stageInstanceId: 'si-req',
      humanTaskId: 'ht-q',
      questions,
      answer: { answers: [{ selectedOptions: [1], freeText: 'Sample data only.' }] },
      actor: 'sam.chen@example.com',
      answeredBy: 'sam.chen@example.com',
      summary: 'answered',
      timestamp: at(15),
    },
    {
      eventId: 'e4',
      type: 'v2.stage.succeeded',
      stageInstanceId: 'si-req',
      actor: null,
      summary: 'Stage completed',
      timestamp: at(40),
    },
  ],
  gates: [
    {
      humanTaskId: 'ht-q',
      stageInstanceId: 'si-req',
      kind: 'question',
      status: 'answered',
      prompt: null,
      questions,
      answer: { answers: [{ selectedOptions: [1], freeText: 'Sample data only.' }] },
      answeredBy: 'sam.chen@example.com',
      answeredAt: at(15),
      createdAt: at(5),
    },
    {
      humanTaskId: 'ht-a',
      stageInstanceId: 'si-req',
      kind: 'validation',
      status: 'approved',
      prompt: 'Approve Requirements analysis?',
      questions: null,
      answer: { decision: 'approve' },
      answeredBy: 'sam.chen@example.com',
      answeredAt: at(35),
      createdAt: at(30),
    },
  ],
  steering: [],
});

let clock = 0;
let frames: FrameRequestCallback[] = [];
beforeEach(() => {
  clock = 0;
  frames = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal('cancelAnimationFrame', () => {});
  context.detail = detail();
  context.loading = false;
  context.error = null;
});
afterEach(() => vi.unstubAllGlobals());

/** Advance playback by running the queued animation frames, one second apart. */
const advance = (seconds: number) => {
  for (let i = 0; i < seconds; i++) {
    act(() => {
      clock += 1000;
      const due = frames;
      frames = [];
      for (const frame of due) frame(clock);
    });
  }
};

const renderPage = () =>
  render(
    <MemoryRouter>
      <IntentReplayPage />
    </MemoryRouter>,
  );
const humanCard = () => screen.queryByRole('region', { name: 'Human input' });

describe('IntentReplayPage', () => {
  it('pauses at each human decision, showing the request, the responder and the answer', () => {
    renderPage();
    expect(screen.getByText(/2 human decisions/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    advance(60);

    // First stop: the question, with its options and what was chosen.
    let card = humanCard()!;
    expect(card).toBeTruthy();
    expect(card.textContent).toContain('1 of 2');
    expect(card.textContent).toContain('How many cars?');
    expect(card.textContent).toContain('Sam Chen');
    expect(card.textContent).toContain('2–3');
    expect(card.textContent).toContain('Sample data only.');
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
    // The lane that asked is marked while its pause is open, and only that lane.
    expect(document.querySelectorAll('.border-l-amber-500')).toHaveLength(1);

    // Continuing runs to the second stop: the approval.
    fireEvent.click(screen.getByRole('button', { name: /Continue/ }));
    expect(humanCard()).toBeNull();
    advance(60);
    card = humanCard()!;
    expect(card.textContent).toContain('2 of 2');
    expect(card.textContent).toContain('Approve Requirements analysis?');
    expect(card.textContent).toContain('approve');
    expect(document.querySelectorAll('.border-l-amber-500')).toHaveLength(1);

    // After the last stop it plays on to the end without stopping again.
    fireEvent.click(screen.getByRole('button', { name: /Continue/ }));
    advance(60);
    expect(humanCard()).toBeNull();
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
  });

  it('replays the gate-only approval once with its original wait after seeking between decisions', () => {
    renderPage();
    const position = screen.getByRole('slider', {
      name: 'Position in the run',
    }) as HTMLInputElement;
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    advance(60);
    expect(humanCard()?.textContent).toContain('How many cars?');
    const question = position.valueAsNumber;

    fireEvent.click(screen.getByRole('button', { name: /Continue/ }));
    advance(60);
    expect(humanCard()?.textContent).toContain('after 5 minutes');

    // Use the displayed positions so this also works with idle gaps compressed.
    const between = Math.round((question + position.valueAsNumber) / 2);
    fireEvent.change(position, { target: { value: String(between) } });
    expect(humanCard()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    advance(60);
    expect(humanCard()?.textContent).toContain('Approve Requirements analysis?');
    expect(humanCard()?.textContent).toContain('after 5 minutes');

    fireEvent.click(screen.getByRole('button', { name: /Continue/ }));
    advance(60);
    expect(humanCard()).toBeNull();
    expect(position.value).toBe(position.max);
  });

  it('plays straight through when pausing is switched off', () => {
    renderPage();
    fireEvent.click(screen.getByRole('switch', { name: 'Pause at human input' }));
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    advance(60);
    expect(humanCard()).toBeNull();
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
  });

  it('stops again at a decision the reader scrubs back before', () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    advance(60);
    fireEvent.click(screen.getByRole('button', { name: /Continue/ }));
    advance(60);
    expect(humanCard()?.textContent).toContain('2 of 2');

    fireEvent.change(screen.getByRole('slider', { name: 'Position in the run' }), {
      target: { value: '0' },
    });
    expect(humanCard()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    advance(60);
    expect(humanCard()?.textContent).toContain('1 of 2');
  });

  it('shows an empty state when the run has no events yet', () => {
    context.detail = {
      intent: { id: 'i1', title: 'New' },
      stages: [],
      events: [],
      gates: [],
      steering: [],
    };
    renderPage();
    expect(screen.getByText('Nothing to replay yet')).toBeTruthy();
  });

  it('shows the error rather than an empty board', () => {
    context.detail = null;
    context.error = 'Failed to load intent';
    renderPage();
    expect(screen.getByText('Failed to load intent')).toBeTruthy();
  });
});
