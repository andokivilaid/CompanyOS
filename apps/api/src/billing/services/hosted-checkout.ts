import type Stripe from "stripe";
import { BillingError } from "../../errors";

export function createHostedCheckout(
  stripe: Stripe,
  params: Stripe.Checkout.SessionCreateParams,
  options: {
    /** false: the return carries no account (it is not a Billing return). */
    returnToBilling?: boolean;
    /** Stripe returns the same session for the same key and parameters (24 h). */
    idempotencyKey?: string;
  } = {},
) {
  const parsedSuccessUrl = URL.parse(params.success_url ?? "");
  if ((!params.ui_mode || params.ui_mode === "hosted") &&
      (!parsedSuccessUrl || !["http:", "https:"].includes(parsedSuccessUrl.protocol))) {
    throw new BillingError("success_url must be an absolute HTTP or HTTPS URL");
  }
  // Only the server knows the account chosen by an unscoped checkout. Carry
  // that same resolved identity back to Billing, not the browser's selection.
  const accountId = params.metadata?.account_id;
  const successUrl =
    params.success_url && accountId && options.returnToBilling !== false ? new URL(params.success_url) : null;
  if (successUrl && typeof accountId === "string") {
    successUrl.searchParams.set("accountId", accountId);
    successUrl.searchParams.set("accountTab", "billing");
  }
  // Link display control was added in Basil; keep other requests on their existing version.
  const checkoutParams = {
    ...params,
    ...(successUrl ? { success_url: successUrl.toString() } : {}),
    wallet_options: { link: { display: "never" } },
  };
  return stripe.checkout.sessions.create(checkoutParams, {
    apiVersion: "2025-04-30.basil",
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
  });
}
