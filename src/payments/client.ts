export interface CollectPaymentInput {
  userId: string;
  amountCents: number;
  type: "resolution";
  referenceType: "booking";
  referenceId: string;
  // who the 90% payout goes to once the payment is confirmed -- Payment Service has no way to
  // derive this from referenceType/referenceId alone (it doesn't know about bookings), so the
  // caller (this service) must supply it
  recipientUserId: string;
  // INR unless the session is paid in teach-to-learn credits
  currency?: "INR" | "CREDITS";
}

// the payment was never completed (still pending), so there is nothing to refund
export class PaymentNotRefundableError extends Error {}

export type PayoutDecision = "release" | "withhold" | "hold";

export interface PaymentClient {
  collectPayment(input: CollectPaymentInput): Promise<{ paymentId: string }>;
  refundPayment(paymentId: string): Promise<void>;
  // decides whether the resolver actually gets paid, based on real meeting attendance -- see the
  // booking-completion flow. Degrades gracefully on failure: a payout that never resolves either
  // way just stays undecided rather than blocking the booking from completing. holdUntil is
  // required (an ISO date string) when decision is "hold", ignored otherwise.
  releasePayout(paymentId: string, decision: PayoutDecision, holdUntil?: string): Promise<void>;
}

// same reasoning as meetings/client.ts's own bump -- a downstream Lambda cold start alone can
// eat a real chunk of a 2s budget before the actual request is even handled, causing a spurious
// abort and a needless accept-flow rollback. 8s gives real headroom for a cold start plus a
// normal round trip.
const REQUEST_TIMEOUT_MS = 8000;

// same "no silent fallback" rule as HttpDoubtClient -- a booking without a real payment record,
// or a cancel that silently fails to refund, is a real money problem. every failure here throws.
export class HttpPaymentClient implements PaymentClient {
  private baseUrl: string;
  private internalToken: string;

  constructor(baseUrl = process.env.PAYMENT_SERVICE_URL ?? "", internalToken = process.env.INTERNAL_SERVICE_TOKEN ?? "") {
    this.baseUrl = baseUrl;
    this.internalToken = internalToken;
  }

  async collectPayment(input: CollectPaymentInput): Promise<{ paymentId: string }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const url = new URL("/internal/payments/collect", this.baseUrl);
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Internal-Service-Token": this.internalToken,
        },
        body: JSON.stringify(input),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`payment service returned ${res.status} collecting payment`);
      }
      return (await res.json()) as { paymentId: string };
    } finally {
      clearTimeout(timeout);
    }
  }

  async refundPayment(paymentId: string): Promise<void> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const url = new URL(`/internal/payments/${paymentId}/refund`, this.baseUrl);
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Internal-Service-Token": this.internalToken,
        },
        body: JSON.stringify({}),
        signal: controller.signal,
      });
      if (res.status === 409) {
        throw new PaymentNotRefundableError(`payment ${paymentId} was never completed`);
      }
      if (!res.ok) {
        throw new Error(`payment service returned ${res.status} refunding payment`);
      }
    } finally {
      clearTimeout(timeout);
    }
  }

  async releasePayout(paymentId: string, decision: PayoutDecision, holdUntil?: string): Promise<void> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const url = new URL(`/internal/payments/${paymentId}/release-payout`, this.baseUrl);
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Internal-Service-Token": this.internalToken,
        },
        body: JSON.stringify({ decision, holdUntil }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`payment service returned ${res.status} releasing payout`);
      }
    } finally {
      clearTimeout(timeout);
    }
  }
}

// test-only
export class FakePaymentClient implements PaymentClient {
  public collectCalls: CollectPaymentInput[] = [];
  public refundCalls: string[] = [];
  // test seam: payments that were never completed, so refunding them is refused
  public unpaidPaymentIds = new Set<string>();
  public releasePayoutCalls: { paymentId: string; decision: PayoutDecision; holdUntil?: string }[] = [];
  private nextPaymentId = 1;

  async collectPayment(input: CollectPaymentInput): Promise<{ paymentId: string }> {
    this.collectCalls.push(input);
    return { paymentId: `fake-payment-${this.nextPaymentId++}` };
  }

  async refundPayment(paymentId: string): Promise<void> {
    if (this.unpaidPaymentIds.has(paymentId)) throw new PaymentNotRefundableError(paymentId);
    this.refundCalls.push(paymentId);
  }

  async releasePayout(paymentId: string, decision: PayoutDecision, holdUntil?: string): Promise<void> {
    this.releasePayoutCalls.push({ paymentId, decision, holdUntil });
  }
}
