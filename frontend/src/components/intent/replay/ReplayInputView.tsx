// One human decision as request → response (→ outcome): what was asked, who
// answered, when, and what they said. Shown in the replay's pause card and in
// the detail panel, so both read the same.

import type { ReactNode } from 'react';
import { Check } from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatAbsolute, formatAge } from '@/lib/timeAgo';
import type { ReplayInput } from '@/lib/intentReplay';

function Block({
  tone,
  label,
  children,
}: {
  tone: 'request' | 'response' | 'outcome';
  label: string;
  children: ReactNode;
}) {
  return (
    <section
      className={cn(
        'space-y-1.5 border-l-2 py-0.5 pl-3',
        tone === 'request' && 'border-blue-500',
        tone === 'response' && 'border-amber-500',
        tone === 'outcome' && 'border-emerald-500',
      )}
    >
      <h4 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </h4>
      {children}
    </section>
  );
}

const Quote = ({ children }: { children: ReactNode }) => (
  <p className="whitespace-pre-wrap break-words rounded-md border bg-muted/40 px-2.5 py-1.5 text-sm">
    {children}
  </p>
);

function Options({ options, picked }: { options: string[]; picked?: number[] }) {
  if (!options.length) return null;
  return (
    <ul className="flex flex-wrap gap-1.5" aria-label={picked ? 'Chosen options' : 'Options'}>
      {options.map((option, index) => {
        const chosen = picked?.includes(index) ?? false;
        if (picked && !chosen) return null;
        return (
          <li
            key={option}
            className={cn(
              'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs',
              chosen ? 'border-amber-500 bg-amber-500/15' : 'text-muted-foreground',
            )}
          >
            {chosen ? <Check aria-hidden="true" className="size-3 text-warning-fg" /> : null}
            {option}
          </li>
        );
      })}
    </ul>
  );
}

function Meta({ children }: { children: ReactNode }) {
  return <p className="text-xs text-muted-foreground">{children}</p>;
}

export function ReplayInputView({
  input,
  withHeading = false,
}: {
  input: ReplayInput;
  withHeading?: boolean;
}) {
  const { feedback } = input;
  const negative = /reject|change|abort|fail/i.test(input.decision ?? '');
  const waited = input.requestedAt != null ? formatAge(input.requestedAt, input.respondedAt) : null;
  return (
    <div className="space-y-3">
      {withHeading ? (
        <header>
          <h3 className="text-base font-semibold">{input.title}</h3>
          <Meta>
            {[input.stage, input.unit && `unit ${input.unit}`].filter(Boolean).join(' · ')}
          </Meta>
        </header>
      ) : null}

      <Block tone="request" label="Requested">
        <Meta>
          {input.requestedAt != null
            ? formatAbsolute(input.requestedAt)
            : 'Request time not recorded'}
        </Meta>
        {input.prompt ? <p className="text-sm">{input.prompt}</p> : null}
        {input.questions.map((question, index) => (
          <div key={question.text} className="space-y-1">
            <p className="text-sm font-medium">
              {input.questions.length > 1 ? `${index + 1}. ` : ''}
              {question.text}
            </p>
            <Options options={question.options} />
          </div>
        ))}
        {!input.prompt && !input.questions.length ? (
          <Meta>
            {input.kind === 'steering'
              ? 'Unprompted: a person steered the run.'
              : 'No request text recorded.'}
          </Meta>
        ) : null}
      </Block>

      <Block tone="response" label="Response">
        <p className="text-xs">
          <span className="font-semibold">{input.respondedBy}</span>
          <span className="text-muted-foreground">
            {' · '}
            {formatAbsolute(input.respondedAt)}
            {waited ? ` · after ${waited}` : ''}
          </span>
        </p>
        {input.decision ? (
          <p
            className={cn(
              'text-sm font-semibold capitalize',
              negative ? 'text-destructive' : 'text-emerald-600 dark:text-emerald-400',
            )}
          >
            {input.decision.replace(/[-_]+/g, ' ')}
          </p>
        ) : null}
        {input.answers.map((row, index) => (
          <div key={`${row.question ?? 'answer'}-${index}`} className="space-y-1">
            {row.question && input.answers.length > 1 ? (
              <p className="text-sm font-medium">
                {index + 1}. {row.question}
              </p>
            ) : null}
            {row.options.length ? (
              <Options options={row.options} picked={row.selected} />
            ) : row.selected.length ? (
              <Meta>Selected option {row.selected.map((n) => n + 1).join(', ')}</Meta>
            ) : null}
            {row.freeText ? <Quote>{row.freeText}</Quote> : null}
          </div>
        ))}
        {input.extras.map(([label, value]) => (
          <div key={label} className="space-y-1">
            <p className="text-sm font-medium">{label}</p>
            <Quote>{value}</Quote>
          </div>
        ))}
        {input.rawAnswer ? (
          <pre className="max-h-40 overflow-auto rounded-md border bg-muted/40 p-2 text-xs">
            {input.rawAnswer}
          </pre>
        ) : null}
        {feedback?.comments.map((comment, index) => (
          <div key={`${comment.where}-${index}`} className="space-y-1">
            <p className="font-mono text-xs font-medium">{comment.where}</p>
            <Meta>
              {comment.author}
              {comment.at != null ? ` · ${formatAbsolute(comment.at)}` : ''}
            </Meta>
            <Quote>{comment.body}</Quote>
          </div>
        ))}
        {feedback && !feedback.comments.length ? (
          <Meta>The selected comments are not part of this record.</Meta>
        ) : null}
        {input.revisedAt != null ? (
          <Meta>This answer was revised later, {formatAbsolute(input.revisedAt)}.</Meta>
        ) : null}
      </Block>

      {feedback ? (
        <Block tone="outcome" label="Outcome">
          <p className="text-sm font-medium">
            {feedback.state === 'SUCCEEDED'
              ? 'The agent revised the unit'
              : feedback.state === 'FAILED'
                ? 'The revision failed'
                : `Revision ${feedback.state.toLowerCase()}`}
          </p>
          {feedback.completedAt != null ? (
            <Meta>
              {formatAbsolute(feedback.completedAt)} ·{' '}
              {formatAge(input.respondedAt, feedback.completedAt)} after the comments were queued
            </Meta>
          ) : null}
          {feedback.commitSha ? (
            <p className="text-sm">
              Commit <code className="text-xs">{feedback.commitSha.slice(0, 8)}</code> pushed to the
              unit PR
            </p>
          ) : null}
          {feedback.files.length ? (
            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">
                {feedback.files.length} file
                {feedback.files.length === 1 ? '' : 's'} changed
              </p>
              <ul className="flex flex-wrap gap-1.5">
                {feedback.files.map((file) => (
                  <li key={file} className="rounded-md border px-2 py-0.5 font-mono text-xs">
                    {file}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {feedback.failureReason ? <Quote>{feedback.failureReason}</Quote> : null}
        </Block>
      ) : null}
    </div>
  );
}
