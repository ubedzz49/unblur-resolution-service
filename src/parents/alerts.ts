import { FastifyBaseLogger } from "fastify";
import { NotificationClient } from "../notifications/client.js";
import { UserClient } from "../users/client.js";
import { formatPrice } from "../money.js";
import { Booking } from "../resolution/repository.js";

// Tells a learner's linked parents (if any) about bookings. Linking a parent is optional and most
// learners have none, so this is one cheap lookup that usually returns nothing. Alerts are
// best-effort: a failure is logged and never affects the booking itself.
export class ParentAlerts {
  constructor(
    private readonly users: UserClient,
    private readonly notifications: NotificationClient,
  ) {}

  async bookingConfirmed(booking: Booking, doubtTitle: string, log: FastifyBaseLogger): Promise<void> {
    try {
      const parentIds = await this.users.parentIdsOf(booking.posterUserId);
      if (parentIds.length === 0) return;
      const [learner] = await this.users.getUsersByIds([booking.posterUserId]);
      const who = learner?.name ?? "Your child";
      const price = formatPrice(booking.amountCents, booking.paymentMethod);
      await Promise.allSettled(
        parentIds.map((parentUserId) =>
          this.notifications.notify({
            userId: parentUserId,
            type: "child_booking_confirmed",
            referenceType: "booking",
            referenceId: booking.id,
            title: `${who} booked a session`,
            body: `${who} booked a ${booking.durationMins} min session on "${doubtTitle}" for ${price}.`,
          }),
        ),
      );
    } catch (err) {
      log.warn({ bookingId: booking.id, err }, "parent alert failed, booking unaffected");
    }
  }
}
