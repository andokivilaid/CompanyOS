/**
 * Art module for the "one table" story: the paper things that lie on the
 * table, drawn in the DOM so their words stay crisp at every zoom. They are
 * illustrations, not Kortix screens. `one-table-scene.ts` places each one on
 * the floor plan with an inline transform (one CSS pixel is one world unit at
 * scale 1), fades it, presses the approval and lands its stamp. Raw colors
 * live here by design (graphic-elements.md).
 */
import { CheckIcon } from '@phosphor-icons/react';

/** The messages in the shared session: a card each, with a dot and the name of who sent it. */
export function TableMessages({ messages }: { messages: readonly { who: string }[] }) {
  return messages.map((m) => (
    <div
      key={m.who}
      data-part="message"
      aria-hidden
      className="invisible absolute top-0 left-0 w-[86px] rounded-md border border-[#e6dfd2] bg-[#fffdf9] px-[7px] pt-[7px] pb-[8px] opacity-0 shadow-[0_2px_6px_rgba(92,72,44,.16)]"
    >
      <p className="m-0 flex items-center gap-[4px] text-[9px] leading-none font-medium whitespace-nowrap text-[#3b352c]">
        <i className="block size-[5px] flex-none rounded-full bg-[#b08c70]" />
        {m.who}
      </p>
      <i className="mt-[7px] block h-[3px] w-full rounded-full bg-[#e7e1d6]" />
      <i className="mt-[4px] block h-[3px] w-[62%] rounded-full bg-[#e7e1d6]" />
    </div>
  ));
}

export type ApprovalCopy = {
  app: string;
  action: string;
  deny: string;
  approve: string;
  approved: string;
};

/**
 * The one exact action the agent holds until a person decides. The scene
 * presses the Approve button and lands the stamp (`approve`, `stamp`), both
 * from the scroll position.
 */
export function ApprovalCard({ copy }: { copy: ApprovalCopy }) {
  return (
    <div
      data-part="approval"
      aria-hidden
      className="invisible absolute top-0 left-0 w-[150px] rounded-lg border border-[#e6dfd2] bg-[#fffdf9] p-[9px] text-[#2c2720] opacity-0 shadow-[0_3px_10px_rgba(92,72,44,.2)]"
    >
      <p className="m-0 flex items-center gap-[4px] text-[7.5px] leading-none whitespace-nowrap text-[#8a8174]">
        <i className="block size-[5px] flex-none rounded-full bg-[#0099ff]" />
        {copy.app}
      </p>
      <span
        data-part="stamp"
        className="absolute top-[6px] right-[8px] flex items-center gap-[2px] rounded-[3px] border border-[#2c2720] px-[4px] py-[2px] text-[7px] leading-none font-medium whitespace-nowrap opacity-0"
      >
        {copy.approved}
        <CheckIcon size={7} weight="bold" />
      </span>
      <p className="m-0 mt-[6px] text-[10.5px] leading-[1.25] font-medium">{copy.action}</p>
      <div className="mt-[8px] flex gap-[5px] text-[8px] leading-none font-medium">
        <span className="grid h-[18px] flex-1 place-items-center rounded-sm border border-[#e1d9cb]">
          {copy.deny}
        </span>
        <span
          data-part="approve"
          className="grid h-[18px] flex-1 place-items-center rounded-sm border border-[#2c2720] bg-[#2c2720] text-[#fffdf9]"
        >
          {copy.approve}
        </span>
      </div>
    </div>
  );
}

/**
 * The approving person's forearm and hand, reaching onto the card. The arm
 * tapers from the shoulder to the wrist; the hand is a rounded mitten. The
 * scene sets the arm's length and both angles.
 */
export function ReachingHand() {
  return (
    <>
      <i
        data-part="arm"
        aria-hidden
        className="invisible absolute top-0 left-0 block h-[8px] origin-[0_50%] rounded-l-full bg-[#bb9a7e] opacity-0 [clip-path:polygon(0_0,100%_14%,100%_86%,0_100%)]"
      />
      <i
        data-part="hand"
        aria-hidden
        className="invisible absolute top-0 left-0 block h-[9px] w-[12px] rounded-[45%_55%_55%_45%/50%] bg-[#a8876b] opacity-0 shadow-[0_1px_2px_rgba(92,72,44,.3)]"
      />
    </>
  );
}

/** The daylight scrim under the captions, so the words read over the floor plan. */
export function FloorScrim() {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_top,rgba(243,239,231,.96),rgba(243,239,231,.78)_16%,rgba(243,239,231,0)_40%)]"
    />
  );
}

/** Soft daylight behind the last frame's words, so they read over the floor plan. */
export function PaperGlow() {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute -inset-x-[16%] -inset-y-[24%] -z-10 bg-[radial-gradient(closest-side,rgba(243,239,231,.95),rgba(243,239,231,.7)_55%,rgba(243,239,231,0))]"
    />
  );
}
