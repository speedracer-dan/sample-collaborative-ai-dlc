// The replay's time board: one row per stage (and unit), a bar for how long each
// ran, striped segments for the time a person was being waited on, and a bubble
// per event that appears as the playhead passes it.

import { memo, useEffect, type RefObject } from 'react';
import { cn } from '@/lib/utils';
import { formatAge } from '@/lib/timeAgo';
import type {
  ReplayCategory,
  ReplayItem,
  ReplayLane,
  ReplayModel,
  ReplayScale,
} from '@/lib/intentReplay';

export const CATEGORY_DOT: Record<ReplayCategory, string> = {
  stage: 'bg-blue-500',
  human: 'bg-amber-500',
  review: 'bg-violet-500',
  document: 'bg-emerald-500',
  steering: 'bg-pink-500',
  delivery: 'bg-cyan-500',
  error: 'bg-red-500',
  other: 'bg-zinc-400',
};

const LANE_HEIGHT = 56;
const LANE_CENTER = LANE_HEIGHT / 2;
const BAR_HEIGHT = 18;
const AXIS_HEIGHT = 30;
const LABEL_WIDTH = 224;
/** Space left of the first instant, so the first bubble is not clipped. */
const PAD = 20;
/** Gaps shorter than this are not worth a marker. */
const GAP_LABEL_MS = 20 * 60_000;

const initials = (name: string | null) =>
  (name ?? '')
    .replace(/@.*/, '')
    .split(/[\s._-]+/)
    .filter(Boolean)
    .slice(0, 1)
    .map((part) => part[0]!.toUpperCase())
    .join('');

const Bubble = memo(function Bubble({
  item,
  x,
  shown,
  latest,
  selected,
  active,
  offset,
  onSelect,
}: {
  item: ReplayItem;
  x: number;
  shown: boolean;
  latest: boolean;
  selected: boolean;
  active: boolean;
  offset: number;
  onSelect: (item: ReplayItem) => void;
}) {
  const person = item.input && item.who ? initials(item.who) : '';
  return (
    <button
      type="button"
      tabIndex={shown ? 0 : -1}
      aria-hidden={!shown}
      aria-label={item.label}
      title={item.label}
      onClick={() => onSelect(item)}
      style={{ left: x, top: LANE_CENTER + offset }}
      className={cn(
        'absolute z-10 grid size-5 -translate-x-1/2 -translate-y-1/2 place-content-center rounded-full border-2 border-background text-2xs font-bold leading-none text-black ring-1 ring-inset ring-black/10',
        CATEGORY_DOT[item.category],
        'motion-safe:transition-[transform,opacity] motion-safe:duration-200',
        shown
          ? 'scale-100 opacity-100 hover:z-20 hover:scale-150'
          : 'pointer-events-none scale-0 opacity-0',
        latest && 'motion-safe:animate-pulse',
        (selected || active) &&
          'z-20 scale-150 outline outline-2 outline-offset-2 outline-amber-500',
      )}
    >
      {person}
    </button>
  );
});

export function ReplayBoard({
  model,
  scale,
  width,
  playhead,
  hidden,
  selectedId,
  activeId,
  onSelect,
  viewportRef,
}: {
  model: ReplayModel;
  scale: ReplayScale;
  /** Pixel width of the whole axis. */
  width: number;
  /** Playhead position on the visual axis. */
  playhead: number;
  hidden: ReadonlySet<ReplayCategory>;
  selectedId: string | null;
  /** The pause point currently open, if any. */
  activeId: string | null;
  onSelect: (item: ReplayItem) => void;
  viewportRef: RefObject<HTMLDivElement | null>;
}) {
  const perVis = width / scale.total;
  const x = (t: number) => PAD + scale.toVis(t) * perVis;
  const playheadX = PAD + playhead * perVis;
  // Follow the playhead, without fighting a reader who scrolls while it is still.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    if (playheadX < el.scrollLeft + 40 || playheadX > el.scrollLeft + el.clientWidth * 0.8) {
      el.scrollLeft = playheadX - el.clientWidth * 0.3;
    }
  }, [playheadX, viewportRef]);
  const latest = model.items.findLast((i) => x(i.t) <= playheadX + 0.5 && !hidden.has(i.category));
  const ticks = Array.from({ length: Math.max(2, Math.floor(width / 130)) }, (_, k) => {
    const visual = (k * scale.total) / Math.max(1, Math.floor(width / 130) - 1);
    return { left: PAD + visual * perVis, t: scale.toReal(visual) };
  });

  // The lane of the open pause point, or of the selected bubble, is marked in both columns.
  const focusId = activeId ?? selectedId;
  const focusLaneId = focusId
    ? model.lanes.find((lane) => lane.items.some((item) => item.id === focusId))?.id
    : undefined;

  const renderLane = (lane: ReplayLane, index: number) => {
    let prevX = -Infinity;
    let flip = 0;
    return (
      <div
        key={lane.id}
        className={cn(
          'relative border-b',
          lane.id === focusLaneId ? 'bg-amber-500/15' : index % 2 === 1 && 'bg-muted/40',
        )}
        style={{ height: LANE_HEIGHT }}
      >
        {lane.bars.map((bar) => {
          const x0 = x(bar.from);
          const w = Math.max(Math.min(playheadX, x(bar.to)) - x0, 2);
          return playheadX < x0 ? null : (
            <div
              key={`bar-${bar.from}`}
              style={{ left: x0, width: w, top: LANE_CENTER - BAR_HEIGHT / 2, height: BAR_HEIGHT }}
              className={cn(
                'absolute rounded-full border',
                bar.failed
                  ? 'border-red-500/60 bg-red-500/25'
                  : 'border-blue-500/60 bg-blue-500/25',
              )}
            />
          );
        })}
        {lane.waits.map((wait) => {
          const x0 = x(wait.from);
          const w = Math.max(Math.min(playheadX, x(wait.to)) - x0, 2);
          return playheadX < x0 ? null : (
            <div
              key={`wait-${wait.from}`}
              title={`Waiting for a person: ${wait.prompt} (${formatAge(wait.from, wait.to)})`}
              style={{
                left: x0,
                width: w,
                top: LANE_CENTER - BAR_HEIGHT / 2,
                height: BAR_HEIGHT,
                backgroundImage:
                  'repeating-linear-gradient(135deg, rgb(245 158 11 / 0.45) 0 5px, transparent 5px 10px)',
              }}
              className="absolute z-[1] rounded-full border border-amber-500/70"
            />
          );
        })}
        {lane.items.map((item) => {
          const bx = x(item.t);
          // Bubbles that would overlap alternate above and below the bar.
          flip = bx - prevX < 18 ? (flip === 1 ? -1 : 1) : 0;
          if (!flip) prevX = bx;
          return (
            <Bubble
              key={item.id}
              item={item}
              x={bx}
              shown={bx <= playheadX + 0.5 && !hidden.has(item.category)}
              latest={latest?.id === item.id}
              selected={selectedId === item.id}
              active={activeId === item.id}
              offset={flip * 10}
              onSelect={onSelect}
            />
          );
        })}
      </div>
    );
  };

  return (
    <div
      className="grid min-h-0 grid-cols-[var(--replay-labels)_1fr] overflow-y-auto"
      style={{ ['--replay-labels' as string]: `${LABEL_WIDTH}px` }}
    >
      <div className="sticky left-0 z-20 border-r bg-card" style={{ paddingTop: AXIS_HEIGHT }}>
        {model.lanes.map((lane, index) => (
          <div
            key={lane.id}
            className={cn(
              'flex flex-col justify-center overflow-hidden border-b border-l-4 px-3',
              lane.id === focusLaneId
                ? 'border-l-amber-500 bg-amber-500/15'
                : cn('border-l-transparent', index % 2 === 1 && 'bg-muted/40'),
            )}
            style={{ height: LANE_HEIGHT }}
            title={`${lane.name}${lane.sub ? `\n${lane.sub}` : ''}`}
          >
            <span className="truncate text-sm font-medium">{lane.name}</span>
            <span className="truncate text-xs text-muted-foreground">{lane.sub}</span>
          </div>
        ))}
      </div>
      <div ref={viewportRef} className="overflow-x-auto overflow-y-hidden">
        <div className="relative min-h-full" style={{ width: width + PAD * 2 }}>
          <div
            className="sticky top-0 z-[5] border-b bg-background"
            style={{ height: AXIS_HEIGHT }}
            aria-hidden="true"
          >
            {ticks.map((tick) => (
              <span
                key={tick.left}
                className="absolute top-0 h-full whitespace-nowrap border-l pl-1 pt-1.5 text-[11px] text-muted-foreground"
                style={{ left: tick.left }}
              >
                {new Date(tick.t).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </span>
            ))}
          </div>
          {model.lanes.map(renderLane)}
          {scale.gaps
            .filter((gap) => gap.real >= GAP_LABEL_MS)
            .map((gap) => (
              <div
                key={gap.at}
                aria-hidden="true"
                className="pointer-events-none absolute bottom-0 border-l border-dashed"
                style={{ left: PAD + gap.at * perVis, top: AXIS_HEIGHT }}
              >
                <span className="ml-1 whitespace-nowrap bg-background px-1 text-2xs text-muted-foreground">
                  ⋯ {formatAge(0, gap.real)}
                </span>
              </div>
            ))}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 z-[6] w-0.5 bg-foreground/70"
            style={{ left: playheadX }}
          />
        </div>
      </div>
    </div>
  );
}
