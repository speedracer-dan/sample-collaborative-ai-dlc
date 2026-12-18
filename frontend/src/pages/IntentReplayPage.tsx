// Intent Replay — scrub or play back an intent's whole run: a time board with a
// row per stage and unit, a bubble per event, and (optionally) a pause at every
// point where a person answered, approved, steered or sent PR feedback, showing
// what was asked, who responded, when, and what they said.
//
// Routed page following IntentAuditPage: ids and the assembled detail come from
// IntentContext; nothing extra is fetched, so it replays exactly what the
// Workspace and Execution views show.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { ArrowLeft, Pause, Play, SkipBack, SkipForward, History } from 'lucide-react';
import { useIntent } from '@/contexts/IntentContext';
import { useAuth } from '@/contexts/AuthContext';
import { useDiscussions } from '@/components/discussion';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { CATEGORY_DOT, ReplayBoard } from '@/components/intent/replay/ReplayBoard';
import { ReplayInputView } from '@/components/intent/replay/ReplayInputView';
import {
  REPLAY_CATEGORIES,
  buildReplay,
  makeScale,
  type ReplayCategory,
  type ReplayItem,
  type ReplayModel,
} from '@/lib/intentReplay';
import type { TimelineContext, TimelinePerson } from '@/lib/timelineEvents';
import { isNativeIntent } from '@/lib/nativeIntent';
import { formatAbsolute } from '@/lib/timeAgo';
import { cn } from '@/lib/utils';

/** Idle stretches longer than this are squashed on the time axis. */
const GAP_CAP_MS = 4 * 60_000;
const NO_MEMBERS: readonly TimelinePerson[] = [];
const PLAYBACK_SECONDS = [20, 45, 90, 180] as const;
const SCRUB_STEPS = 10_000;

export default function IntentReplayPage() {
  const { projectId, intentId, detail, loading, error, stageNameOf, stageRows } = useIntent();
  const navigate = useNavigate();
  const { user } = useAuth();
  const members = useDiscussions()?.members ?? NO_MEMBERS;
  const native = isNativeIntent(detail?.intent);

  const model = useMemo(
    () =>
      detail
        ? buildReplay(detail, {
            stageNameOf,
            stages: stageRows,
            currentUser: user,
            members,
            native,
          } satisfies TimelineContext)
        : null,
    [detail, stageNameOf, stageRows, user, members, native],
  );

  const back = () => navigate(`/space/${projectId}/intent/${intentId}/observability`);
  const header = (
    <div className="flex items-center gap-3">
      <button
        type="button"
        onClick={back}
        className="text-muted-foreground transition-colors hover:text-foreground"
        aria-label="Back to intent execution"
      >
        <ArrowLeft className="h-4 w-4" />
      </button>
      <h1 className="min-w-0 truncate text-lg font-bold tracking-tight">
        {detail?.intent.title ?? 'Intent'}
      </h1>
      <Badge variant="outline" className="h-5 bg-muted/40 text-2xs">
        Replay
      </Badge>
    </div>
  );

  if (loading || (!detail && !error)) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-64 rounded-lg" />
      </div>
    );
  }
  if (error || !detail || !model) {
    return <div className="text-sm text-destructive">{error ?? 'Replay unavailable'}</div>;
  }
  if (!model.items.length) {
    return (
      <div className="space-y-6">
        {header}
        <EmptyState
          icon={History}
          title="Nothing to replay yet"
          description="The replay fills in as the intent runs: stages, questions, approvals and reviews."
        />
      </div>
    );
  }
  return <ReplayPlayer key={intentId} model={model} header={header} />;
}

function ReplayPlayer({ model, header }: { model: ReplayModel; header: ReactNode }) {
  const [compress, setCompress] = useState(true);
  const [zoom, setZoom] = useState(2);
  const [seconds, setSeconds] = useState<(typeof PLAYBACK_SECONDS)[number]>(45);
  const [pauseOnInput, setPauseOnInput] = useState(true);
  const [hidden, setHidden] = useState<ReadonlySet<ReplayCategory>>(new Set());
  const [playhead, setPlayhead] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [card, setCard] = useState<ReplayItem | null>(null);
  const [cardSide, setCardSide] = useState<'left' | 'right'>('right');
  const [selected, setSelected] = useState<ReplayItem | null>(null);
  const [boardWidth, setBoardWidth] = useState(900);
  const viewportRef = useRef<HTMLDivElement>(null);
  const playheadRef = useRef(0);
  /** Pause points already stopped at (or passed), so continuing does not stop again. */
  const stoppedRef = useRef(new Set<string>());

  const scale = useMemo(() => makeScale(model, compress ? GAP_CAP_MS : null), [model, compress]);

  const move = useCallback((value: number, total: number) => {
    const next = Math.min(Math.max(value, 0), total);
    playheadRef.current = next;
    setPlayhead(next);
  }, []);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    // Observing reports the initial size right away, so no separate read is needed.
    const observer = new ResizeObserver(() => setBoardWidth(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  /** After a seek, pause points before the playhead count as passed; later ones fire again. */
  const rearm = useCallback(
    (at: number) => {
      stoppedRef.current = new Set(
        model.inputs.filter((i) => scale.toVis(i.t) < at - 1e-9).map((i) => i.id),
      );
    },
    [model, scale],
  );

  const nextStop = useCallback(
    (from: number, to: number) =>
      model && scale
        ? (model.inputs.find((i) => {
            const v = scale.toVis(i.t);
            return (
              v >= from - 1e-9 &&
              v <= to &&
              !stoppedRef.current.has(i.id) &&
              !hidden.has(i.category)
            );
          }) ?? null)
        : null,
    [model, scale, hidden],
  );

  useEffect(() => {
    if (!playing || !scale) return;
    let raf = 0;
    let last = 0;
    const tick = (now: number) => {
      const dt = last ? now - last : 0;
      last = now;
      const from = playheadRef.current;
      const to = from + dt * (scale.total / (seconds * 1000));
      const stop = pauseOnInput ? nextStop(from, to) : null;
      if (stop) {
        stoppedRef.current.add(stop.id);
        move(scale.toVis(stop.t), scale.total);
        setPlaying(false);
        setCard(stop);
        setSelected(stop);
        return;
      }
      move(to, scale.total);
      if (to >= scale.total) {
        setPlaying(false);
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, scale, seconds, pauseOnInput, nextStop, move]);

  const play = useCallback(() => {
    setCard(null);
    if (playheadRef.current >= scale.total) {
      stoppedRef.current = new Set();
      move(0, scale.total);
    }
    setPlaying(true);
  }, [scale, move]);

  const seek = useCallback(
    (value: number) => {
      if (!scale) return;
      setPlaying(false);
      setCard(null);
      move(value, scale.total);
      rearm(Math.min(Math.max(value, 0), scale.total));
    },
    [scale, move, rearm],
  );

  const step = useCallback(
    (direction: 1 | -1) => {
      const visible = model.items.filter((i) => !hidden.has(i.category));
      const here = playheadRef.current;
      const target =
        direction > 0
          ? visible.find((i) => scale.toVis(i.t) > here + 1e-6)
          : visible.findLast((i) => scale.toVis(i.t) < here - 1e-6);
      if (!target) return;
      seek(scale.toVis(target.t));
      setSelected(target);
    },
    [model, scale, hidden, seek],
  );

  const changeCompress = (next: boolean) => {
    const real = scale.toReal(playheadRef.current);
    const nextScale = makeScale(model, next ? GAP_CAP_MS : null);
    setCompress(next);
    move(nextScale.toVis(real), nextScale.total);
  };

  // Keyboard: space plays or pauses, Enter continues from a pause, arrows step, Esc closes the card.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, button, [role="combobox"], [role="slider"]'))
        return;
      if (event.code === 'Space') {
        event.preventDefault();
        if (playing) setPlaying(false);
        else play();
      } else if ((event.code === 'Enter' || event.code === 'NumpadEnter') && card) {
        event.preventDefault();
        play();
      } else if (event.code === 'Escape' && card) {
        setCard(null);
      } else if (event.code === 'ArrowRight' || event.code === 'ArrowLeft') {
        event.preventDefault();
        step(event.code === 'ArrowRight' ? 1 : -1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [playing, card, play, step]);

  // Keep the pause card off the paused bubble: it opens on the side with more room.
  // Runs after the board has scrolled the playhead into view.
  useEffect(() => {
    const el = viewportRef.current;
    if (!card || !el) return;
    const x = (playheadRef.current / scale.total) * (boardWidth * zoom) - el.scrollLeft;
    setCardSide(x > el.clientWidth / 2 ? 'left' : 'right');
  }, [card, scale, boardWidth, zoom]);

  const phReal = scale.toReal(playhead);
  const passed = model.items.filter(
    (i) => scale.toVis(i.t) <= playhead + 1e-9 && !hidden.has(i.category),
  );
  const counts = Object.fromEntries(
    REPLAY_CATEGORIES.map(({ key }) => [key, model.items.filter((i) => i.category === key).length]),
  );
  const visibleCategories = REPLAY_CATEGORIES.filter(({ key }) => counts[key]).map(
    ({ key }) => key,
  );
  const shownCategories = visibleCategories.filter((key) => !hidden.has(key));

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      {header}
      <p className="text-xs text-muted-foreground">
        {model.items.length} events · {model.inputs.length} human decision
        {model.inputs.length === 1 ? '' : 's'} · {formatAbsolute(model.start)} to{' '}
        {formatAbsolute(model.end)}
      </p>

      <div className="relative grid min-h-0 flex-1 grid-cols-[1fr_340px] overflow-hidden rounded-lg border bg-card">
        <ReplayBoard
          model={model}
          scale={scale}
          width={Math.max(boardWidth - 60, 400) * zoom}
          playhead={playhead}
          hidden={hidden}
          selectedId={selected?.id ?? null}
          activeId={card?.id ?? null}
          onSelect={(item) => {
            setSelected(item);
            if (item.input) {
              setPlaying(false);
              setCard(null);
            }
          }}
          viewportRef={viewportRef}
        />

        <aside className="flex min-h-0 flex-col border-l">
          <div className="max-h-[55%] overflow-y-auto p-3" aria-live="polite">
            {selected ? (
              selected.input ? (
                <ReplayInputView input={selected.input} withHeading />
              ) : (
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold">{selected.label}</h3>
                  <p className="text-xs text-muted-foreground">
                    {[formatAbsolute(selected.t), selected.who, selected.type]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                </div>
              )
            ) : (
              <p className="text-sm text-muted-foreground">Select a bubble for details.</p>
            )}
          </div>
          <h2 className="border-t px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            Activity ({passed.length} of {model.items.length})
          </h2>
          <ol className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-2">
            {passed
              .slice(-150)
              .toReversed()
              .map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => setSelected(item)}
                    className={cn(
                      'grid w-full grid-cols-[10px_1fr] gap-2 rounded-md p-1.5 text-left hover:bg-accent',
                      selected?.id === item.id && 'bg-accent',
                    )}
                  >
                    <span
                      className={cn('mt-1.5 size-2.5 rounded-full', CATEGORY_DOT[item.category])}
                    />
                    <span className="min-w-0">
                      <span className="block break-words text-sm">{item.label}</span>
                      <span className="block text-[11px] text-muted-foreground">
                        {new Date(item.t).toLocaleTimeString()} ·{' '}
                        {model.lanes.find((l) => l.id === item.laneId)?.name}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
          </ol>
        </aside>

        {card?.input ? (
          <section
            aria-label="Human input"
            className={cn(
              'absolute top-12 z-30 max-h-[calc(100%-4rem)] w-[480px] max-w-[calc(100%-360px)] overflow-y-auto rounded-xl border border-amber-500/60 bg-popover p-4 shadow-2xl',
              cardSide === 'left' ? 'left-4' : 'right-[356px]',
            )}
          >
            <div className="mb-2 flex items-center justify-between">
              <Badge variant="warning">Human input</Badge>
              <span className="text-xs text-muted-foreground">
                {model.inputs.indexOf(card) + 1} of {model.inputs.length}
              </span>
            </div>
            <ReplayInputView input={card.input} withHeading />
            <div className="sticky -bottom-4 -mx-4 mt-3 flex justify-end gap-2 bg-popover px-4 py-3">
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setPauseOnInput(false);
                  play();
                }}
              >
                Play without pausing
              </Button>
              <Button size="sm" autoFocus onClick={play}>
                Continue
                <Play aria-hidden="true" />
              </Button>
            </div>
          </section>
        ) : null}
      </div>

      <div className="space-y-2 rounded-lg border bg-card p-3">
        <div className="flex flex-wrap items-center gap-3">
          <Button
            size="icon"
            variant="outline"
            onClick={() => step(-1)}
            aria-label="Previous event"
          >
            <SkipBack aria-hidden="true" />
          </Button>
          <Button
            size="icon"
            onClick={() => (playing ? setPlaying(false) : play())}
            aria-label={playing ? 'Pause' : 'Play'}
          >
            {playing ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
          </Button>
          <Button size="icon" variant="outline" onClick={() => step(1)} aria-label="Next event">
            <SkipForward aria-hidden="true" />
          </Button>
          <input
            type="range"
            min={0}
            max={SCRUB_STEPS}
            value={Math.round((playhead / scale.total) * SCRUB_STEPS)}
            onChange={(e) => seek((Number(e.target.value) / SCRUB_STEPS) * scale.total)}
            aria-label="Position in the run"
            aria-valuetext={formatAbsolute(phReal)}
            className="min-w-60 flex-1 accent-primary"
          />
          <span className="min-w-36 text-xs tabular-nums text-muted-foreground">
            {formatAbsolute(phReal)}
          </span>
          <Select
            value={String(seconds)}
            onValueChange={(v) => setSeconds(Number(v) as (typeof PLAYBACK_SECONDS)[number])}
          >
            <SelectTrigger className="h-8 w-24 text-xs" aria-label="Playback length">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PLAYBACK_SECONDS.map((s) => (
                <SelectItem key={s} value={String(s)}>
                  {s < 60 ? `${s} s` : `${s / 60} min`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <div className="flex items-center gap-2">
            <Switch id="replay-pause" checked={pauseOnInput} onCheckedChange={setPauseOnInput} />
            <Label htmlFor="replay-pause" className="text-xs">
              Pause at human input
            </Label>
          </div>
          <div className="flex items-center gap-2">
            <Switch id="replay-compress" checked={compress} onCheckedChange={changeCompress} />
            <Label htmlFor="replay-compress" className="text-xs">
              Compress idle gaps
            </Label>
          </div>
          <div className="flex items-center gap-2">
            <Label htmlFor="replay-zoom" className="text-xs">
              Zoom
            </Label>
            <input
              id="replay-zoom"
              type="range"
              min={1}
              max={12}
              step={0.5}
              value={zoom}
              onChange={(e) => setZoom(Number(e.target.value))}
              className="w-28 accent-primary"
            />
          </div>
          <ToggleGroup
            type="multiple"
            value={shownCategories}
            onValueChange={(value) =>
              setHidden(new Set(visibleCategories.filter((key) => !value.includes(key))))
            }
            aria-label="Event kinds shown"
            className="flex-wrap gap-1"
          >
            {visibleCategories.map((key) => (
              <ToggleGroupItem
                key={key}
                value={key}
                className="h-6 gap-1.5 px-2 text-2xs font-medium"
              >
                <span className={cn('size-2 rounded-full', CATEGORY_DOT[key])} />
                {REPLAY_CATEGORIES.find((c) => c.key === key)?.label} ({counts[key]})
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
      </div>
    </div>
  );
}
