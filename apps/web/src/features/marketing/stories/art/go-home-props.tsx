/**
 * Art module for the "go home" story: the two objects the story holds up, the
 * outcome you type and the phone you wake up to. They are illustrations, not
 * Kortix screens. `go-home-scene.ts` types the outcome, fades both in and out,
 * centers them with an inline transform (so no translate class here), and
 * flips the phone's approval through `data-approved`. Raw colors live
 * here by design (graphic-elements.md).
 */
import { ArrowRightIcon, CheckIcon } from '@phosphor-icons/react';

export function OutcomePrompt() {
  return (
    <div
      data-part="prompt"
      aria-hidden
      className="absolute top-[40%] left-1/2 w-[min(88vw,640px)] opacity-0"
    >
      <div className="flex min-h-28 items-end gap-3 rounded-[18px] border border-[#2c2c2c] bg-[#141414] py-5 pr-4 pl-5 text-lg leading-snug text-white shadow-[0_24px_60px_rgba(0,0,0,.55)] md:text-xl">
        <p className="m-0 flex-1 self-start">
          <span data-part="typed" />
          <i className="ml-0.5 inline-block h-[1.1em] w-0.5 bg-[#0099ff] align-[-0.18em]" />
        </p>
        <span
          data-part="send"
          className="grid size-10 flex-none place-items-center rounded-full bg-white text-[#090909] transition-transform duration-200 ease-out data-[go=true]:scale-90"
        >
          <ArrowRightIcon size={18} weight="bold" />
        </span>
      </div>
    </div>
  );
}

/**
 * The shades over the scene: a dim behind the outcome, and the night and morning scrims that keep the captions readable.
 * The opening scrim reaches higher while the first caption and its kicker line show, so the street lamps never cross the words.
 */
export function StageShades() {
  return (
    <>
      <div
        data-part="dim"
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-black opacity-0"
      />
      <div
        data-part="scrim-open"
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_top,rgba(7,8,10,.7),rgba(7,8,10,.7)_24%,rgba(7,8,10,0)_50%)]"
      />
      <div
        data-part="scrim-night"
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_top,rgba(7,8,10,.9),rgba(7,8,10,0)_42%)]"
      />
      <div
        data-part="scrim-day"
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_top,rgba(247,247,245,.92),rgba(247,247,245,0)_46%)] opacity-0"
      />
    </>
  );
}

/** The morning light behind the last frame's words, so they read over the rooftops. */
export function MorningGlow() {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute -inset-x-[14%] -inset-y-[18%] -z-10 bg-[radial-gradient(closest-side,rgba(247,247,245,.92),rgba(247,247,245,0))]"
    />
  );
}

export function Spark() {
  return (
    <div
      data-part="spark"
      aria-hidden
      className="absolute top-0 left-0 -mt-1.5 -ml-1.5 size-3 rounded-full bg-[#0099ff] opacity-0 shadow-[0_0_22px_6px_rgba(0,153,255,.55)]"
    />
  );
}

export type MorningPhoneCopy = {
  time: string;
  day: string;
  app: string;
  when: string;
  title: string;
  body: string;
  review: string;
  approve: string;
  approved: string;
};

export function MorningPhone({ copy }: { copy: MorningPhoneCopy }) {
  return (
    <div
      data-part="phone"
      data-approved="false"
      aria-hidden
      className="group absolute top-[40%] left-1/2 w-[min(76vw,290px)] rounded-[40px] border-8 border-[#1d1d1f] bg-gradient-to-b from-[#dfe3e8] to-[#f3f2ee] px-3 pt-5 pb-6 text-[#1f1f1f] opacity-0 shadow-[0_30px_70px_rgba(31,31,31,.25)]"
    >
      <p className="m-0 text-center text-6xl font-medium tracking-tight tabular-nums">
        {copy.time}
      </p>
      <p className="m-0 mb-5 text-center text-sm text-[#666]">{copy.day}</p>
      <div className="rounded-[18px] border border-[#dcdcdc] bg-white p-3.5">
        <div className="flex justify-between text-xs text-[#666]">
          <span>{copy.app}</span>
          <span>{copy.when}</span>
        </div>
        <p className="m-0 mt-1.5 text-base leading-snug font-medium">{copy.title}</p>
        <p className="m-0 text-sm leading-snug text-[#666]">{copy.body}</p>
        <div className="mt-3 flex gap-2">
          <span className="grid min-h-9 flex-1 place-items-center rounded-lg border border-[#dcdcdc] text-sm font-medium">
            {copy.review}
          </span>
          <span className="grid min-h-9 flex-1 place-items-center rounded-lg border border-[#1f1f1f] bg-[#1f1f1f] text-sm font-medium text-white transition-colors duration-300 ease-out group-data-[approved=true]:border-[#dcdcdc] group-data-[approved=true]:bg-white group-data-[approved=true]:text-[#1f1f1f]">
            <span className="group-data-[approved=true]:hidden">{copy.approve}</span>
            <span className="hidden items-center gap-1 group-data-[approved=true]:inline-flex">
              {copy.approved}
              <CheckIcon size={14} weight="bold" />
            </span>
          </span>
        </div>
      </div>
    </div>
  );
}
