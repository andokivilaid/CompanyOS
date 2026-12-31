/**
 * TurnErrorDisplay — a turn's failure, inline.
 *
 * Mirrors apps/web `features/session/session-error-banner.tsx`
 * (`TurnErrorDisplay`, `UsageLimitCard`, `InsufficientCreditsCard`). Routing
 * lives in `lib/session/turn-error.ts` and is unit-tested:
 * - an abort (the user pressed Stop, or a runtime respawned) renders nothing;
 * - a connector refusal renders nothing (its notice owns the remedy);
 * - out of credits → a warning card with Buy credits (Android/web only; see
 *   iOS note below);
 * - free tier / subscription / budget limit → a warning card with Upgrade plan;
 * - anything else → a red tile with what happened and what to do next in plain
 *   words (`lib/session/session-issue.ts`); the raw text, the `provider · code ·
 *   request` line and the attempt chain are folded under "Details".
 *
 * Billing actions on mobile: Upgrade plan opens the global upgrade sheet
 * (`useUpgradeSheetStore`, the Team offer → Plans); the credit action opens
 * `/billing`, where Buy credits hands off to web billing (no in-app purchase).
 * `EXPO_PUBLIC_BILLING_ENABLED=false` (self-hosted) hides the buttons and keeps
 * the card text. There is no "Enable auto top-up" setting — the button never
 * did anything real and is gone on every platform.
 *
 * iOS (App Store guideline 3.1.1): no Buy credits button — `canPurchase`
 * (`canShowExternalPurchase`, `lib/billing/store-policy`) is false, so the
 * card shows "You ran out of credits" plus a muted "An account owner can add
 * credits." and no buttons at all.
 *
 */

import { memo } from 'react';
import { Platform, View, type StyleProp, type ViewStyle } from 'react-native';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import {
  ErrorDetails,
  ErrorRow,
  ItemContent,
  ItemDescription,
  ItemTitle,
  StatusTile,
} from '@/components/session/turn/error-row';
import { CreditCardIcon, LightningIcon, WarningCircleIcon } from '@/lib/icons';
import { canShowExternalPurchase } from '@/lib/billing/store-policy';
import { plainMessage, readsAsProse, saysItself, turnProblem } from '@/lib/session/session-issue';
import { webSpace } from '@/lib/session/user-message';
import {
  parseBalance,
  turnErrorCard,
  turnErrorSuggestion,
  type TurnErrorInput,
} from '@/lib/session/turn-error';
import { useUpgradeSheetStore } from '@/stores/upgrade-sheet-store';


/** Self-hosted builds set this to "false"; billing actions then have nowhere to go. */
const BILLING_ACTIONS_ENABLED = process.env.EXPO_PUBLIC_BILLING_ENABLED !== 'false';

/** `ROW_ACTIONS` below `sm`: its own full-width line, right-aligned, wrapping. */
function RowActions({ children }: { children: React.ReactNode }) {
  return (
    <View
      style={{
        width: '100%',
        flexDirection: 'row',
        flexWrap: 'wrap',
        justifyContent: 'flex-end',
        alignItems: 'center',
        gap: webSpace(2),
      }}
    >
      {children}
    </View>
  );
}

function UsageLimitCard({ errorText, style }: { errorText: string; style?: StyleProp<ViewStyle> }) {
  const openUpgradeSheet = useUpgradeSheetStore((state) => state.openUpgradeSheet);
  return (
    <ErrorRow accessibilityRole="summary" style={style}>
      <StatusTile tone="warning" icon={LightningIcon} />
      <ItemContent gap={webSpace(1)}>
        {/* The server sentence is already the headline — no second line restating it. */}
        <ItemTitle>{plainMessage(errorText) ?? 'Upgrade your plan to keep going'}</ItemTitle>
      </ItemContent>
      {BILLING_ACTIONS_ENABLED ? (
        <RowActions>
          <Button
            size="sm"
            className="rounded-full"
            onPress={() => openUpgradeSheet({ reason: 'subscription_required', message: errorText })}
          >
            <Icon as={LightningIcon} size={webSpace(3.5)} className="text-primary-foreground" />
            <Text>Upgrade plan</Text>
          </Button>
        </RowActions>
      ) : null}
    </ErrorRow>
  );
}

function InsufficientCreditsCard({ errorText, style }: { errorText: string; style?: StyleProp<ViewStyle> }) {
  const router = useRouter();
  const balance = parseBalance(errorText);
  // iOS never shows the button that opens web checkout (App Store
  // guideline 3.1.1) — an owner has to add credits from outside the app.
  const canPurchase = canShowExternalPurchase(Platform.OS);
  const openBilling = () => router.push('/billing');
  return (
    <ErrorRow accessibilityRole="summary" style={style}>
      <StatusTile tone="warning" icon={CreditCardIcon} />
      <ItemContent gap={webSpace(0.5)}>
        <ItemTitle>You ran out of credits</ItemTitle>
        {/* The balance is the one number the user needs; never the raw server text. */}
        <ItemDescription tabular={canPurchase}>
          {canPurchase ? (balance ? `Balance: ${balance}` : 'Add credits to keep going.') : 'A workspace owner can add credits.'}
        </ItemDescription>
      </ItemContent>
      {BILLING_ACTIONS_ENABLED && canPurchase ? (
        <RowActions>
          <Button size="sm" className="rounded-full" onPress={openBilling}>
            <Icon as={LightningIcon} size={webSpace(3.5)} className="text-primary-foreground" />
            <Text>Buy credits</Text>
          </Button>
        </RowActions>
      ) : null}
    </ErrorRow>
  );
}

export interface TurnErrorDisplayProps extends TurnErrorInput {
  style?: StyleProp<ViewStyle>;
}

function TurnErrorDisplayImpl({ style, ...input }: TurnErrorDisplayProps) {
  const { t } = useTranslation();
  const card = turnErrorCard(input);
  switch (card.kind) {
    case 'none':
      return null;
    case 'usage-limit':
      return <UsageLimitCard errorText={card.text} style={style} />;
    case 'credits':
      return <InsufficientCreditsCard errorText={card.text} style={style} />;
    case 'error': {
      // The reader gets plain words and the next step; the raw text waits under Details.
      const problem = turnProblem(card.text);
      const prose = !saysItself(problem) && readsAsProse(card.text);
      const suggestion = turnErrorSuggestion(card.text, card.gateway);
      const message =
        suggestion && readsAsProse(suggestion) ? suggestion : t(`turnProblem.${problem}.message`);
      return (
        <ErrorRow accessibilityRole="alert" style={style}>
          <StatusTile tone="error" icon={WarningCircleIcon} hasDescription />
          <ItemContent gap={webSpace(1)}>
            <ItemTitle>{prose ? card.text : t(`turnProblem.${problem}.title`)}</ItemTitle>
            <ItemDescription>{message}</ItemDescription>
            <ErrorDetails text={prose ? undefined : card.text} details={card.gateway} />
          </ItemContent>
        </ErrorRow>
      );
    }
  }
}

export const TurnErrorDisplay = memo(TurnErrorDisplayImpl);
TurnErrorDisplay.displayName = 'TurnErrorDisplay';
