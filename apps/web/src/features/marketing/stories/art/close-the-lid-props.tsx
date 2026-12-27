/**
 * Art module for the "close the lid" story: the two screens the story holds up,
 * the laptop's terminal (the run, the battery) and the phone on the platform
 * (the change request), plus the shades that keep the captions readable. They
 * are illustrations with placeholder data, not Kortix screens.
 * `close-the-lid-scene.ts` fades them, centers them with an inline transform
 * (so no translate class here), fills the progress and the battery, keeps the
 * phone's clock on the story's clock, and flips the merge through
 * `data-merged`. Raw colors live here by design
 * (graphic-elements.md).
 */
import { cn } from '@kortix/ui';
import { CheckIcon } from '@phosphor-icons/react';

export type LaptopRunCopy = {
  repo: string;
  task: string;
  done: readonly string[];
  current: string;
  next: readonly string[];
};

/**
 * The laptop's screen, close up: a coding agent's run, half done, and the
 * battery in the corner. Two bars that rhyme: the run's progress and the
 * battery's charge. The scene quiets the `screen-quiet` lines when the battery
 * runs low, so the two bars carry the beat.
 */
export function LaptopScreen({ copy }: { copy: LaptopRunCopy }) {
  return (
    <div
      data-part="screen"
      data-low="false"
      aria-hidden
      className="group absolute top-[42%] left-1/2 w-[min(80vw,680px)] opacity-0 md:w-[min(88vw,680px)]"
    >
      <div className="relative overflow-hidden rounded-4xl border-[9px] border-[#15181d] bg-[#0b0e14] shadow-[0_34px_90px_rgba(0,0,0,.65)]">
        <div className="flex items-center justify-between border-b border-[#1b2029] px-4 py-2.5 font-mono text-xs text-[#7d8796] md:px-5 md:text-sm">
          <span data-part="screen-quiet">{copy.repo}</span>
          <span className="flex items-center gap-3 tabular-nums">
            <span data-part="screen-clock" />
            <span data-part="battery" className="flex items-center gap-1.5">
              <span className="relative block h-[12px] w-[25px] rounded-[3px] border border-[#7d8796] p-px group-data-[low=true]:border-[#ff8a6b] md:h-[14px] md:w-[29px]">
                <span
                  data-part="battery-fill"
                  className="block h-full w-[12%] rounded-[1px] bg-[#d6dbe3] group-data-[low=true]:bg-[#ff8a6b]"
                />
                <span className="absolute top-[3px] -right-[4px] h-[4px] w-[2px] rounded-r-md bg-[#7d8796] group-data-[low=true]:bg-[#ff8a6b] md:h-[5px]" />
              </span>
              <span data-part="battery-text" className="group-data-[low=true]:text-[#ff9f86]">
                12%
              </span>
            </span>
          </span>
        </div>
        <div className="px-5 pt-5 pb-6 font-mono text-[13px] leading-[1.8] text-[#c3cad5] md:px-7 md:pt-6 md:pb-7 md:text-[15px]">
          <p data-part="screen-quiet" className="m-0 text-[#eef1f5]">
            › {copy.task}
          </p>
          <ul data-part="screen-quiet" className="m-0 mt-3 list-none p-0">
            {copy.done.map((step) => (
              <li key={step}>
                <span className="text-[#6f7987]">✓</span> {step}
              </li>
            ))}
          </ul>
          <p className="m-0 flex items-center gap-3 text-[#eef1f5] md:gap-4">
            <span className="shrink-0">● {copy.current}</span>
            <span className="block h-[6px] max-w-64 flex-1 overflow-hidden rounded-full bg-[#222833]">
              <span
                data-part="progress"
                className="block h-full w-[44%] rounded-full bg-[#eef1f5]"
              />
            </span>
          </p>
          <ul data-part="screen-quiet" className="m-0 list-none p-0 text-[#535c69]">
            {copy.next.map((step) => (
              <li key={step}>○ {step}</li>
            ))}
          </ul>
        </div>
      </div>
      <div className="relative -mx-[5%] h-3.5 rounded-t-[3px] rounded-b-[14px] bg-[linear-gradient(#2a2f38,#15181d)] md:h-4">
        <span className="absolute top-0 left-1/2 h-1.5 w-[14%] -translate-x-1/2 rounded-b-lg bg-[#0d0f13]" />
      </div>
    </div>
  );
}

/** The shades over the canvas: the night and morning scrims behind the captions, and the dim behind the laptop's screen. */
export function LidShades() {
  return (
    <>
      <div
        data-part="scrim-night"
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_top,rgba(5,7,12,.9),rgba(5,7,12,0)_44%)]"
      />
      <div
        data-part="scrim-day"
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_top,rgba(246,245,241,.94),rgba(246,245,241,0)_46%)] opacity-0"
      />
      <div
        data-part="dim"
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[#04060a] opacity-0"
      />
    </>
  );
}

/** The morning light behind the last frame's words, so they read over the sky and the train. */
export function DawnGlow() {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute -inset-x-[16%] -inset-y-[22%] -z-10 bg-[radial-gradient(closest-side,rgba(248,246,241,.94),rgba(248,246,241,0))]"
    />
  );
}

export type ArrivalPhoneCopy = {
  time: string;
  repo: string;
  kind: string;
  number: string;
  title: string;
  by: string;
  files: string;
  added: string;
  removed: string;
  diff: readonly { sign: string; code: string }[];
  view: string;
  merge: string;
  merged: string;
};

/** The phone on the platform: a change request the agent opened overnight, and a person's merge. */
export function ArrivalPhone({ copy }: { copy: ArrivalPhoneCopy }) {
  return (
    <div
      data-part="phone"
      data-merged="false"
      aria-hidden
      className="group absolute top-[42%] left-1/2 w-[min(78vw,300px)] rounded-[42px] border-[7px] border-[#17191e] bg-[#f4f4f2] px-3 pt-2.5 pb-5 text-[#1f1f1f] opacity-0 shadow-[0_30px_70px_rgba(24,28,36,.28)]"
    >
      <div className="flex items-center justify-between px-3 text-xs font-medium tabular-nums">
        <span data-part="phone-time" className="w-10">
          {copy.time}
        </span>
        <span className="h-[18px] w-[72px] rounded-full bg-[#17191e]" />
        <span className="w-10" />
      </div>
      <p className="m-0 mt-4 px-1.5 font-mono text-xs text-[#6b6b6b]">{copy.repo}</p>
      <div className="mt-2 rounded-4xl border border-[#e3e3e0] bg-white p-3.5">
        <div className="flex items-center justify-between text-xs text-[#6b6b6b]">
          <span className="flex items-center gap-1.5">
            <i className="block size-1.5 rounded-full bg-[#0099ff] shadow-[0_0_6px_1px_rgba(0,153,255,.5)]" />
            {copy.by}
          </span>
          <span className="tabular-nums">{copy.number}</span>
        </div>
        <p className="m-0 mt-2 text-base leading-snug font-medium text-balance">{copy.title}</p>
        <p className="m-0 mt-1 text-xs text-[#6b6b6b] tabular-nums">
          {copy.kind} · {copy.files} · <span className="text-[#1d7a3a]">{copy.added}</span>{' '}
          <span className="text-[#b9382e]">{copy.removed}</span>
        </p>
        <div className="mt-3 overflow-hidden rounded-xl border border-[#ececea] font-mono text-[11px] leading-[1.75]">
          {copy.diff.map((line) => (
            <p
              key={line.code}
              className={cn(
                'm-0 truncate px-2',
                line.sign === '+' ? 'bg-[#ebf6ee] text-[#1d5e2c]' : 'bg-[#fbeeec] text-[#8a2a22]',
              )}
            >
              {line.sign} {line.code}
            </p>
          ))}
        </div>
        <div className="mt-3 flex gap-2">
          <span className="grid min-h-9 flex-1 place-items-center rounded-lg border border-[#dcdcdc] text-sm font-medium">
            {copy.view}
          </span>
          <span className="grid min-h-9 flex-1 place-items-center rounded-lg border border-[#1f1f1f] bg-[#1f1f1f] text-sm font-medium text-white transition-colors duration-300 ease-out group-data-[merged=true]:border-[#dcdcdc] group-data-[merged=true]:bg-white group-data-[merged=true]:text-[#1f1f1f]">
            <span className="group-data-[merged=true]:hidden">{copy.merge}</span>
            <span className="hidden items-center gap-1 group-data-[merged=true]:inline-flex">
              {copy.merged}
              <CheckIcon size={14} weight="bold" />
            </span>
          </span>
        </div>
      </div>
    </div>
  );
}
