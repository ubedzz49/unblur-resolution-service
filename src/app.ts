import { formatPrice } from "./money.js";
import { ParentAlerts } from "./parents/alerts.js";
import Fastify, { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { logger } from "./logger.js";
import { clock } from "./clock.js";
import { DoubtClient, FakeDoubtClient } from "./doubts/client.js";
import { FakePaymentClient, PaymentClient, PaymentNotRefundableError } from "./payments/client.js";
import { FakeStatsClient, StatsClient } from "./stats/client.js";
import { FakeMeetingClient, MeetingClient } from "./meetings/client.js";
import { FakeNotificationClient, NotificationClient } from "./notifications/client.js";
import { AiNotesClient, FakeAiNotesClient } from "./ai-notes/client.js";
import { FakeUserClient, UserClient } from "./users/client.js";
import {
  Booking,
  BookingFilters,
  BookingStatus,
  DuplicateAcceptedRequestError,
  DuplicatePendingRequestError,
  DuplicateRatingError,
  InMemoryResolutionRepository,
  Rating,
  ResolutionRepository,
  ResolutionRequestFilters,
  ResolutionRequestStatus,
} from "./resolution/repository.js";

const MAX_DURATION_MINS = 480;
// under this attendance ratio (see the design doc's anti-gaming rules), a resolver's payout is
// withheld rather than released -- prevents a resolver from banking paid minutes for a session
// they barely attended
const MIN_ATTENDANCE_RATIO = 0.9;

// A session can be marked complete once 90% of its booked time has passed, the same share the
// resolver has to attend to be paid. Completing earlier ended the call and failed the payout of
// a resolver who was still on it.
export function completableAt(booking: Pick<Booking, "slotAt" | "durationMins">): Date {
  return new Date(new Date(booking.slotAt).getTime() + booking.durationMins * 60_000 * MIN_ATTENDANCE_RATIO);
}
// released payouts sit held for this long after completion before Payment Service actually pays
// out, giving the poster a window to file a complaint (see Payment Service's hold-sweep)
const PAYOUT_HOLD_WINDOW_MINS = 30;
// how long after a slot ends before an unfinished booking is settled automatically: the same
// buffer the video room stays open past the slot, so a running call is never cut off
export const MISSED_GRACE_MINS = 15;


// the resolver sees their own attribution-tagged join link (so their real attendance can be
// measured); everyone else sees joinUrl, which for bookings made since recording started is the
// poster's own tagged link. The stored resolverJoinUrl/joinUrl fields never leave this service.
// viewerRating is the caller's own rating of the session (null if they haven't rated it), so the
// web can show "you rated this" instead of offering a rating form that would only 409
function serializeBooking(booking: Booking, callerUserId: string, ratings: Rating[] = []) {
  const { resolverJoinUrl, ...rest } = booking;
  const mine = ratings.find((r) => r.bookingId === booking.id && r.raterUserId === callerUserId);
  return {
    ...rest,
    joinUrl: callerUserId === booking.resolverUserId ? resolverJoinUrl ?? booking.joinUrl : booking.joinUrl,
    viewerRating: mine ? mine.rating : null,
    completableAt: completableAt(booking).toISOString(),
  };
}

interface CreateRequestBody {
  doubtId?: string;
  durationMins?: number;
  amountCents?: number;
  paymentMethod?: string;
  proposedSlots?: string[];
}

interface AcceptRequestBody {
  chosenSlot?: string;
}

interface RateBookingBody {
  rating?: number;
  feedbackText?: string;
}

interface ListRequestsQuery {
  doubtId?: string;
  resolverUserId?: string;
  status?: string;
}

interface ListBookingsQuery {
  role?: string;
  status?: string;
}

const VALID_REQUEST_STATUSES: ResolutionRequestStatus[] = ["pending", "accepted", "rejected"];
const VALID_BOOKING_STATUSES: BookingStatus[] = ["scheduled", "completed", "cancelled"];

export function buildApp(
  resolutionRepository: ResolutionRepository = new InMemoryResolutionRepository(),
  doubtClient: DoubtClient = new FakeDoubtClient(),
  paymentClient: PaymentClient = new FakePaymentClient(),
  statsClient: StatsClient = new FakeStatsClient(),
  meetingClient: MeetingClient = new FakeMeetingClient(),
  notificationClient: NotificationClient = new FakeNotificationClient(),
  aiNotesClient: AiNotesClient = new FakeAiNotesClient(),
  internalServiceToken: string | undefined = process.env.INTERNAL_SERVICE_TOKEN,
  userClient: UserClient = new FakeUserClient(),
): FastifyInstance {
  const parentAlerts = new ParentAlerts(userClient, notificationClient);
  const app = Fastify(
    process.env.NODE_ENV === "test"
      ? { logger: false }
      : { loggerInstance: logger as unknown as FastifyBaseLogger },
  );

  // Fastify's default JSON parser rejects an empty body when Content-Type: application/json is
  // set, even for methods like DELETE/POST-with-no-body (accept, reject, complete, cancel all
  // legitimately have none) -- our own frontend sends that header unconditionally on every
  // request, so this bites any no-body call otherwise. Confirmed live: a real POST .../reject
  // with an empty body and Content-Type: application/json failed with FST_ERR_CTP_EMPTY_JSON_BODY
  // before this fix.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) => {
    if (body === "") {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(body as string));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  app.get("/healthz", async () => ({ status: "ok" }));

  // one booking for another service (ai-notes-service checks it before making an answer clip)
  app.get<{ Params: { id: string } }>("/internal/bookings/:id", async (request, reply) => {
    const booking = await resolutionRepository.getBookingById(request.params.id);
    if (!booking) return reply.code(404).send({ error: "booking not found" });
    return {
      id: booking.id,
      doubtId: booking.doubtId,
      posterUserId: booking.posterUserId,
      resolverUserId: booking.resolverUserId,
      providerRoomId: booking.providerRoomId,
      status: booking.status,
      durationMins: booking.durationMins,
      completedAt: booking.completedAt,
    };
  });

  // a learner's recent sessions for their linked parent's view (user-service composes it)
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>("/internal/users/:id/bookings", async (request) => {
    const limit = Math.min(Math.max(Number(request.query.limit) || 10, 1), 50);
    const bookings = await resolutionRepository.listRecentBookingsForPoster(request.params.id, limit);
    let titles = new Map<string, string>();
    try {
      titles = await doubtClient.titlesByIds([...new Set(bookings.map((b) => b.doubtId))]);
    } catch (err) {
      request.log.warn({ err }, "doubt titles unavailable, sessions listed without them");
    }
    return bookings.map((b) => ({
      id: b.id,
      scheduledAt: b.slotAt,
      durationMins: b.durationMins,
      amountCents: b.amountCents,
      paymentMethod: b.paymentMethod,
      status: b.status,
      resolverUserId: b.resolverUserId,
      doubtTitle: titles.get(b.doubtId) ?? null,
    }));
  });

  // gated on the shared internal-service token, never the end-user identity header -- same
  // pattern as every other service's /internal/ routes
  app.addHook("preHandler", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.url.startsWith("/internal/")) return;
    const token = request.headers["x-internal-service-token"];
    if (!token || token !== internalServiceToken) {
      request.log.warn("rejected internal request with missing/invalid service token");
      return reply.code(401).send({ error: "invalid internal service token" });
    }
  });

  const VALID_LOG_LEVELS = ["info", "debug", "error"];

  // runtime-mutable logging verbosity, no redeploy needed -- see src/logger.ts for the custom
  // info<debug<error severity ordering this project uses (not pino's default trace<debug<info<
  // warn<error<fatal).
  app.get("/internal/log-level", async (_request, reply) => {
    return reply.send({ level: logger.level });
  });

  app.post<{ Body: { level?: string } }>("/internal/log-level", async (request, reply) => {
    const { level } = request.body ?? {};
    if (typeof level !== "string" || !VALID_LOG_LEVELS.includes(level)) {
      return reply.code(400).send({ error: `level must be one of ${VALID_LOG_LEVELS.join(", ")}` });
    }
    logger.level = level;
    request.log.info({ level }, "log level changed at runtime");
    return reply.send({ level: logger.level });
  });

  // the gateway verifies the caller's JWT and injects this header -- this service never verifies
  // a token itself, per ARCHITECTURE_DECISIONS.md's gateway-trust decision. still defends against
  // a missing header (e.g. a stray direct call bypassing the gateway) rather than assuming it.
  function requireUserId(request: FastifyRequest): string | null {
    const userId = request.headers["x-user-id"];
    if (!userId || Array.isArray(userId)) return null;
    return userId;
  }

  // trusts the gateway-forwarded role header the same way every X-User-Id check already trusts
  // gateway-verified identity -- used to let the admin dashboard (via Recording Service, looking
  // up a complaint's recording) read a booking it isn't a party to
  function isAdminCaller(request: FastifyRequest): boolean {
    return request.headers["x-user-role"] === "admin";
  }

  function validateSlots(slots: unknown): string[] | null {
    if (!Array.isArray(slots) || slots.length === 0) return null;
    const now = Date.now();
    for (const slot of slots) {
      if (typeof slot !== "string") return null;
      const parsed = new Date(slot).getTime();
      if (Number.isNaN(parsed) || parsed <= now) return null;
    }
    return slots;
  }

  app.post<{ Body: CreateRequestBody }>("/resolution-requests", async (request, reply) => {
    const callerUserId = requireUserId(request);
    if (!callerUserId) {
      return reply.code(401).send({ error: "missing X-User-Id header" });
    }

    const { doubtId, durationMins, proposedSlots, paymentMethod = "money" } = request.body ?? {};
    if (paymentMethod !== "money" && paymentMethod !== "credits") {
      return reply.code(400).send({ error: "paymentMethod must be money or credits" });
    }
    // teach-to-learn: a credits offer costs one credit per minute, so the price is never chosen
    const amountCents = paymentMethod === "credits" ? durationMins : request.body?.amountCents;
    if (!doubtId || durationMins === undefined || amountCents === undefined || proposedSlots === undefined) {
      return reply.code(400).send({ error: "doubtId, durationMins, amountCents and proposedSlots are required" });
    }

    if (!Number.isInteger(durationMins) || durationMins <= 0 || durationMins > MAX_DURATION_MINS) {
      return reply.code(400).send({ error: `durationMins must be an integer between 1 and ${MAX_DURATION_MINS}` });
    }

    if (!Number.isInteger(amountCents) || amountCents < 0) {
      return reply.code(400).send({ error: "amountCents must be a non-negative integer" });
    }

    const validSlots = validateSlots(proposedSlots);
    if (!validSlots) {
      return reply.code(400).send({ error: "proposedSlots must be a non-empty array of future ISO timestamps" });
    }

    const doubt = await doubtClient.getDoubt(doubtId);
    if (!doubt) {
      return reply.code(404).send({ error: "doubt not found" });
    }

    if (doubt.status !== "open") {
      return reply.code(409).send({ error: `doubt is ${doubt.status}, not open` });
    }

    if (doubt.authorUserId === callerUserId) {
      return reply.code(400).send({ error: "cannot send a resolution request for your own doubt" });
    }

    let created;
    try {
      created = await resolutionRepository.createRequest({
        doubtId,
        resolverUserId: callerUserId,
        durationMins,
        amountCents,
        paymentMethod,
        proposedSlots: validSlots,
      });
    } catch (err) {
      if (err instanceof DuplicatePendingRequestError) {
        request.log.warn({ doubtId }, "resolution request rejected: resolver already has a pending offer");
        return reply.code(409).send({ error: "you already have a pending offer on this doubt" });
      }
      throw err;
    }
    // best-effort enrichment -- a notification with the resolver's real name and the doubt's
    // title is far more useful than a bare "someone sent a request", but a lookup failure here
    // must never block request creation, same "degrades gracefully" rule as the notify() call
    // itself right below
    let resolverName = "Someone";
    try {
      const [resolver] = await userClient.getUsersByIds([callerUserId]);
      if (resolver?.name) resolverName = resolver.name;
    } catch (err) {
      request.log.warn({ requestId: created.id, err }, "resolver name lookup failed, using generic notification copy");
    }

    try {
      await notificationClient.notify({
        userId: doubt.authorUserId,
        type: "resolution_request_received",
        referenceType: "resolutionRequest",
        referenceId: created.id,
        title: "New resolution request",
        body: `${resolverName} wants to resolve "${doubt.title}": ${durationMins} min for ${formatPrice(amountCents, paymentMethod)}`,
      });
    } catch (err) {
      request.log.warn({ requestId: created.id, err }, "notification failed, request still created");
    }

    request.log.info({ requestId: created.id, doubtId }, "resolution request created");
    return reply.code(201).send(created);
  });

  app.get<{ Querystring: ListRequestsQuery }>("/resolution-requests", async (request, reply) => {
    const { doubtId, resolverUserId, status } = request.query;
    if (status !== undefined && !VALID_REQUEST_STATUSES.includes(status as ResolutionRequestStatus)) {
      return reply.code(400).send({ error: "status must be one of 'pending', 'accepted', 'rejected'" });
    }

    const filters: ResolutionRequestFilters = {};
    if (doubtId) filters.doubtId = doubtId;
    if (resolverUserId) filters.resolverUserId = resolverUserId;
    if (status) filters.status = status as ResolutionRequestStatus;

    const requests = await resolutionRepository.listRequests(filters);
    return reply.send(requests);
  });

  // single-item lookup, primarily for the notifications UI -- a "new resolution request"
  // notification only carries a referenceId, so the accept/decline action there needs to fetch
  // the full request (proposedSlots, amountCents, durationMins, doubtId) to render anything
  // useful, rather than forcing the user over to the doubt's own page first.
  app.get<{ Params: { id: string } }>("/resolution-requests/:id", async (request, reply) => {
    const callerUserId = requireUserId(request);
    if (!callerUserId) {
      return reply.code(401).send({ error: "missing X-User-Id header" });
    }

    const resolutionRequest = await resolutionRepository.getRequestById(request.params.id);
    if (!resolutionRequest) {
      return reply.code(404).send({ error: "resolution request not found" });
    }

    const doubt = await doubtClient.getDoubt(resolutionRequest.doubtId);
    // only the doubt's author or the resolver who sent it may view a single request this way
    if (!doubt || (doubt.authorUserId !== callerUserId && resolutionRequest.resolverUserId !== callerUserId)) {
      return reply.code(403).send({ error: "not authorized to view this resolution request" });
    }

    return reply.send({ ...resolutionRequest, doubtTitle: doubt.title });
  });

  app.post<{ Params: { id: string }; Body: AcceptRequestBody }>(
    "/resolution-requests/:id/accept",
    async (request, reply) => {
      const callerUserId = requireUserId(request);
      if (!callerUserId) {
        return reply.code(401).send({ error: "missing X-User-Id header" });
      }

      const { chosenSlot } = request.body ?? {};
      if (!chosenSlot) {
        return reply.code(400).send({ error: "chosenSlot is required" });
      }

      const resolutionRequest = await resolutionRepository.getRequestById(request.params.id);
      if (!resolutionRequest) {
        return reply.code(404).send({ error: "resolution request not found" });
      }

      const doubt = await doubtClient.getDoubt(resolutionRequest.doubtId);
      if (!doubt) {
        return reply.code(404).send({ error: "doubt not found" });
      }

      // only the doubt's original author may accept a request sent against it
      if (doubt.authorUserId !== callerUserId) {
        return reply.code(403).send({ error: "only the doubt's author can accept this request" });
      }

      if (resolutionRequest.status !== "pending") {
        return reply.code(409).send({ error: `resolution request is already ${resolutionRequest.status}` });
      }

      if (!resolutionRequest.proposedSlots.includes(chosenSlot)) {
        return reply.code(400).send({ error: "chosenSlot must be one of the request's proposedSlots" });
      }

      let booking: Booking;
      try {
        booking = await resolutionRepository.acceptRequest(resolutionRequest.id, chosenSlot, {
          doubtId: resolutionRequest.doubtId,
          resolutionRequestId: resolutionRequest.id,
          posterUserId: callerUserId,
          resolverUserId: resolutionRequest.resolverUserId,
          slotAt: chosenSlot,
          durationMins: resolutionRequest.durationMins,
          amountCents: resolutionRequest.amountCents,
          paymentMethod: resolutionRequest.paymentMethod,
        });
      } catch (err) {
        // relies on the DB's partial unique index to actually catch this race -- app-layer
        // check-then-accept alone can't close the gap between two concurrent accepts
        if (err instanceof DuplicateAcceptedRequestError) {
          return reply.code(409).send({ error: "doubt already has an accepted resolution request" });
        }
        throw err;
      }

      await doubtClient.closeDoubt(resolutionRequest.doubtId);

      // Everything from here on (payment collection, meeting room creation) is a real external
      // call that can fail. It used to be allowed to just throw and 500 straight out of this
      // handler -- but by that point the request was already marked accepted, the booking
      // already existed, and the doubt was already closed, so a mid-flow failure left the poster
      // stuck: the doubt looked closed, yet accept/decline both 409'd on retry since the request
      // was no longer 'pending'. Now any failure here is caught and fully compensated -- the
      // booking is deleted, the request goes back to 'pending', and the doubt reopens -- so the
      // poster sees a clear error and can simply try accepting again.
      let finalBooking: Booking;
      try {
        const { paymentId } = await paymentClient.collectPayment({
          userId: callerUserId,
          amountCents: resolutionRequest.amountCents,
          type: "resolution",
          referenceType: "booking",
          referenceId: booking.id,
          recipientUserId: booking.resolverUserId,
          currency: resolutionRequest.paymentMethod === "credits" ? "CREDITS" : "INR",
        });
        const withPayment = await resolutionRepository.setBookingPaymentId(booking.id, paymentId);

        const room = await meetingClient.createRoom({
          referenceId: booking.id,
          durationMins: resolutionRequest.durationMins,
        });

        // tags the resolver's join link with their user id so their real attendance can be
        // attributed to them later -- this is allowed to degrade gracefully (fall back to the
        // plain, anonymous joinUrl) since a missing attribution just means attendance reads as 0
        // at completion time, which safely defaults the payout decision to "withhold"
        let resolverJoinUrl = room.joinUrl;
        try {
          resolverJoinUrl = await meetingClient.mintJoinToken(
            room.providerRoomId,
            room.joinUrl,
            resolutionRequest.resolverUserId,
            room.expiresAt,
          );
        } catch (err) {
          request.log.warn({ bookingId: booking.id, err }, "minting resolver join token failed, falling back to plain joinUrl");
        }

        // the poster's link is tagged with their id too, so the call, its recording and the
        // transcript know who they are; the plain link joins them as an anonymous guest
        let posterJoinUrl = room.joinUrl;
        try {
          posterJoinUrl = await meetingClient.mintJoinToken(room.providerRoomId, room.joinUrl, callerUserId, room.expiresAt);
        } catch (err) {
          request.log.warn({ bookingId: booking.id, err }, "minting poster join token failed, falling back to plain joinUrl");
        }

        const withMeeting = await resolutionRepository.setBookingMeetingInfo(
          booking.id,
          room.providerRoomId,
          posterJoinUrl,
          resolverJoinUrl,
        );

        finalBooking =
          withMeeting ??
          { ...(withPayment ?? { ...booking, paymentId }), providerRoomId: room.providerRoomId, joinUrl: posterJoinUrl, resolverJoinUrl };
      } catch (err) {
        request.log.error({ bookingId: booking.id, requestId: resolutionRequest.id, err }, "accept failed after booking was created -- rolling back");
        try {
          await resolutionRepository.revertAcceptedRequest(resolutionRequest.id, booking.id);
          await doubtClient.reopenDoubt(resolutionRequest.doubtId);
        } catch (rollbackErr) {
          // the rollback itself failing is the one case this can't recover from cleanly --
          // logged loudly since it needs a human, but the caller still gets a real error either way
          request.log.error({ bookingId: booking.id, requestId: resolutionRequest.id, rollbackErr }, "rollback after failed accept also failed");
        }
        return reply.code(502).send({ error: "Couldn't finish accepting this request (payment or meeting setup failed). Please try again." });
      }

      try {
        await notificationClient.notify({
          userId: resolutionRequest.resolverUserId,
          type: "resolution_request_accepted",
          referenceType: "booking",
          referenceId: booking.id,
          title: "Your request was accepted",
          body: `Your resolution request for "${doubt.title}" was accepted. Your session is booked.`,
        });
      } catch (err) {
        request.log.warn({ bookingId: booking.id, err }, "notification failed, booking still accepted");
      }

      await parentAlerts.bookingConfirmed(finalBooking, doubt.title, request.log);

      request.log.info({ bookingId: booking.id, requestId: resolutionRequest.id }, "resolution request accepted");
      return reply.send(finalBooking);
    },
  );

  app.post<{ Params: { id: string } }>("/resolution-requests/:id/reject", async (request, reply) => {
    const callerUserId = requireUserId(request);
    if (!callerUserId) {
      return reply.code(401).send({ error: "missing X-User-Id header" });
    }

    const resolutionRequest = await resolutionRepository.getRequestById(request.params.id);
    if (!resolutionRequest) {
      return reply.code(404).send({ error: "resolution request not found" });
    }

    const doubt = await doubtClient.getDoubt(resolutionRequest.doubtId);
    if (!doubt) {
      return reply.code(404).send({ error: "doubt not found" });
    }

    if (doubt.authorUserId !== callerUserId) {
      return reply.code(403).send({ error: "only the doubt's author can reject this request" });
    }

    if (resolutionRequest.status !== "pending") {
      return reply.code(409).send({ error: `resolution request is already ${resolutionRequest.status}` });
    }

    const updated = await resolutionRepository.rejectRequest(resolutionRequest.id);

    try {
      await notificationClient.notify({
        userId: resolutionRequest.resolverUserId,
        type: "resolution_request_rejected",
        referenceType: "resolutionRequest",
        referenceId: resolutionRequest.id,
        title: "Your request was rejected",
        body: `Your resolution request for "${doubt.title}" was declined.`,
      });
    } catch (err) {
      request.log.warn({ requestId: resolutionRequest.id, err }, "notification failed, request still rejected");
    }

    request.log.info({ requestId: resolutionRequest.id }, "resolution request rejected");
    return reply.send(updated);
  });

  app.get<{ Params: { id: string } }>("/bookings/:id", async (request, reply) => {
    const callerUserId = requireUserId(request);
    if (!callerUserId) {
      return reply.code(401).send({ error: "missing X-User-Id header" });
    }

    const booking = await resolutionRepository.getBookingById(request.params.id);
    if (!booking) {
      return reply.code(404).send({ error: "booking not found" });
    }

    if (booking.posterUserId !== callerUserId && booking.resolverUserId !== callerUserId && !isAdminCaller(request)) {
      return reply.code(403).send({ error: "not authorized to view this booking" });
    }

    const ratings = await resolutionRepository.listRatingsForBookings([booking.id]);
    return reply.send(serializeBooking(booking, callerUserId, ratings));
  });

  app.get<{ Querystring: ListBookingsQuery }>("/bookings/my", async (request, reply) => {
    const callerUserId = requireUserId(request);
    if (!callerUserId) {
      return reply.code(401).send({ error: "missing X-User-Id header" });
    }

    const { role, status } = request.query;
    if (role !== "poster" && role !== "resolver") {
      return reply.code(400).send({ error: "role must be 'poster' or 'resolver'" });
    }

    if (status !== undefined && !VALID_BOOKING_STATUSES.includes(status as BookingStatus)) {
      return reply.code(400).send({ error: "status must be one of 'scheduled', 'completed', 'cancelled'" });
    }

    const filters: BookingFilters = role === "poster" ? { posterUserId: callerUserId } : { resolverUserId: callerUserId };
    if (status) filters.status = status as BookingStatus;

    const bookings = await resolutionRepository.listBookings(filters);
    const ratings = await resolutionRepository.listRatingsForBookings(bookings.map((b) => b.id));
    return reply.send(bookings.map((b) => serializeBooking(b, callerUserId, ratings)));
  });

  // Everything that follows a session being completed, whether the poster pressed Complete or
  // the missed-session sweep found the resolver attended: close the room, record attendance,
  // credit minutes and hold (or withhold) the payout, notify both people and start AI notes.
  async function settleCompletedBooking(booking: Booking, log: FastifyBaseLogger): Promise<Booking | null> {
    const updated = await resolutionRepository.completeBooking(booking.id);
    if (!updated) return null;

    // same graceful-degradation rule as stats below -- tearing down the room is cleanup, not a
    // reason to fail a completion that already happened
    if (booking.providerRoomId) {
      try {
        await meetingClient.endRoom(booking.providerRoomId);
      } catch (err) {
        log.warn({ bookingId: booking.id, err }, "ending meeting room failed, booking still completed");
      }
    }

    // under-time discount rule: a resolver who didn't actually attend at least 90% of the
    // booked duration gets neither the minutesResolved credit nor the payout. A failed/missing
    // attendance lookup fails safe to 0 attended seconds -- never credit or pay on an unverified
    // number.
    let attendedSeconds = 0;
    if (booking.providerRoomId) {
      try {
        attendedSeconds = await meetingClient.getAttendedSeconds(booking.providerRoomId, booking.resolverUserId);
      } catch (err) {
        log.warn({ bookingId: booking.id, err }, "attendance lookup failed, treating as 0 attended seconds");
      }
    }
    const attendanceRatio = booking.durationMins > 0 ? attendedSeconds / (booking.durationMins * 60) : 0;
    await resolutionRepository.setBookingAttendance(booking.id, attendedSeconds, attendanceRatio);
    const attendedEnough = attendanceRatio >= MIN_ATTENDANCE_RATIO;

    // stats update degrades gracefully -- see stats/client.ts's comment. never let this block
    // or fail the completion itself. Skipped entirely under the discount rule above.
    if (attendedEnough) {
      try {
        await statsClient.incrementMinutesResolved(booking.resolverUserId, booking.durationMins);
      } catch (err) {
        log.warn({ bookingId: booking.id, err }, "stats update failed, booking still completed");
      }
    }

    if (booking.paymentId) {
      try {
        if (attendedEnough) {
          // released, not paid immediately -- Payment Service holds it for
          // PAYOUT_HOLD_WINDOW_MINS so a poster's complaint filed in that window can still stop it
          const holdUntil = new Date(Date.now() + PAYOUT_HOLD_WINDOW_MINS * 60_000).toISOString();
          await paymentClient.releasePayout(booking.paymentId, "hold", holdUntil);
        } else {
          await paymentClient.releasePayout(booking.paymentId, "withhold");
        }
      } catch (err) {
        log.warn({ bookingId: booking.id, err }, "releasing payout failed, booking still completed");
      }
    }

    for (const userId of [booking.posterUserId, booking.resolverUserId]) {
      try {
        await notificationClient.notify({
          userId,
          type: "booking_completed",
          referenceType: "booking",
          referenceId: booking.id,
          title: "Session completed",
        });
      } catch (err) {
        log.warn({ bookingId: booking.id, userId, err }, "notification failed, booking still completed");
      }
    }

    // fire-and-forget -- notes generation runs regardless of attendance/payout outcome, and a
    // failure here is never a reason to hold up or revert a completion that already happened
    aiNotesClient
      .trigger("booking", booking.id, [booking.posterUserId, booking.resolverUserId], booking.providerRoomId ?? undefined)
      .catch((err) => log.warn({ bookingId: booking.id, err }, "ai notes trigger failed, booking still completed"));

    log.info({ bookingId: booking.id }, "booking completed");
    return { ...updated, attendedSeconds, attendanceRatio };
  }

  // A booking whose slot ended over MISSED_GRACE_MINS ago and that nobody marked complete is
  // settled on attendance alone:
  // - the resolver stayed 90% of the slot: completed as usual, so they are paid even when the
  //   poster never turned up or forgot to press Complete;
  // - the resolver didn't: "missed", the poster gets a full refund and the resolver nothing;
  // - it was never paid for: cancelled.
  async function settleOverdueBooking(booking: Booking, log: FastifyBaseLogger): Promise<"completed" | "missed" | "cancelled"> {
    if (!booking.paymentId) {
      await resolutionRepository.cancelBooking(booking.id);
      return "cancelled";
    }

    // unlike a manual completion, an unknown attendance is not treated as zero here: that would
    // refund a session that may have happened. The booking is left for the next sweep instead.
    const attendedSeconds = booking.providerRoomId
      ? await meetingClient.getAttendedSeconds(booking.providerRoomId, booking.resolverUserId)
      : 0;
    const attendanceRatio = booking.durationMins > 0 ? attendedSeconds / (booking.durationMins * 60) : 0;
    if (attendanceRatio >= MIN_ATTENDANCE_RATIO) {
      await settleCompletedBooking(booking, log);
      return "completed";
    }

    try {
      await paymentClient.refundPayment(booking.paymentId);
    } catch (err) {
      if (!(err instanceof PaymentNotRefundableError)) throw err;
      await resolutionRepository.cancelBooking(booking.id);
      await notifyQuietly(log, booking.posterUserId, booking.id, "Booking cancelled", "The session time passed before the payment was completed.");
      return "cancelled";
    }

    await resolutionRepository.setBookingAttendance(booking.id, attendedSeconds, attendanceRatio);
    await resolutionRepository.markBookingMissed(booking.id);
    if (booking.providerRoomId) {
      await meetingClient.endRoom(booking.providerRoomId).catch((err) => log.warn({ bookingId: booking.id, err }, "ending room failed"));
    }
    await notifyQuietly(
      log,
      booking.posterUserId,
      booking.id,
      "Your resolver didn't make it",
      "They missed most of the session, so we've refunded you in full. You can post the doubt again any time.",
    );
    await notifyQuietly(
      log,
      booking.resolverUserId,
      booking.id,
      "You missed a session",
      "You attended less than 90% of a booked session, so the poster was refunded and there is no payout for it.",
    );
    return "missed";
  }

  async function notifyQuietly(log: FastifyBaseLogger, userId: string, bookingId: string, title: string, body: string) {
    try {
      await notificationClient.notify({ userId, type: "booking_missed", referenceType: "booking", referenceId: bookingId, title, body });
    } catch (err) {
      log.warn({ bookingId, userId, err }, "notification failed");
    }
  }

  app.post("/internal/bookings/settle-overdue", async (request, reply) => {
    const before = new Date(clock.now() - MISSED_GRACE_MINS * 60_000);
    const overdue = await resolutionRepository.listScheduledBookingsEndedBefore(before);
    const result: Record<"completed" | "missed" | "cancelled" | "failed", string[]> = {
      completed: [],
      missed: [],
      cancelled: [],
      failed: [],
    };
    for (const booking of overdue) {
      try {
        result[await settleOverdueBooking(booking, request.log)].push(booking.id);
      } catch (err) {
        request.log.warn({ bookingId: booking.id, err }, "settling overdue booking failed, will retry next sweep");
        result.failed.push(booking.id);
      }
    }
    if (overdue.length > 0) request.log.info(result, "overdue bookings settled");
    return reply.send(result);
  });

  app.post<{ Params: { id: string } }>("/bookings/:id/complete", async (request, reply) => {
    const callerUserId = requireUserId(request);
    if (!callerUserId) {
      return reply.code(401).send({ error: "missing X-User-Id header" });
    }

    const booking = await resolutionRepository.getBookingById(request.params.id);
    if (!booking) {
      return reply.code(404).send({ error: "booking not found" });
    }

    if (booking.posterUserId !== callerUserId && booking.resolverUserId !== callerUserId) {
      return reply.code(403).send({ error: "not authorized to complete this booking" });
    }

    if (booking.status !== "scheduled") {
      return reply.code(409).send({ error: `booking is already ${booking.status}` });
    }

    const earliest = completableAt(booking);
    if (clock.now() < earliest.getTime()) {
      return reply.code(409).send({
        error: "this session can be marked complete once 90% of its time has passed",
        completableAt: earliest.toISOString(),
      });
    }

    const settled = await settleCompletedBooking(booking, request.log);
    if (!settled) {
      return reply.code(404).send({ error: "booking not found" });
    }
    return reply.send(serializeBooking(settled, callerUserId));
  });

  app.post<{ Params: { id: string }; Body: RateBookingBody }>("/bookings/:id/rate", async (request, reply) => {
    const callerUserId = requireUserId(request);
    if (!callerUserId) {
      return reply.code(401).send({ error: "missing X-User-Id header" });
    }

    const booking = await resolutionRepository.getBookingById(request.params.id);
    if (!booking) {
      return reply.code(404).send({ error: "booking not found" });
    }

    // only the poster rates the session -- the resolver rating their own session doesn't make
    // sense here, same as any other ownership check in this file
    if (booking.posterUserId !== callerUserId) {
      return reply.code(403).send({ error: "only the booking's poster can rate this session" });
    }

    const { rating, feedbackText } = request.body ?? {};
    if (rating === undefined || !Number.isInteger(rating) || rating < 1 || rating > 5) {
      return reply.code(400).send({ error: "rating must be an integer between 1 and 5" });
    }
    if (feedbackText !== undefined && typeof feedbackText !== "string") {
      return reply.code(400).send({ error: "feedbackText must be a string" });
    }

    if (booking.status !== "completed") {
      return reply.code(409).send({ error: `booking is ${booking.status}, not completed yet` });
    }

    let created: Rating;
    try {
      created = await resolutionRepository.createRating({
        bookingId: booking.id,
        raterUserId: callerUserId,
        ratedUserId: booking.resolverUserId,
        rating,
        feedbackText: feedbackText ?? null,
      });
    } catch (err) {
      // relies on the DB's unique index on booking_id to actually catch this race -- app-layer
      // check-then-insert alone can't close the gap between two concurrent rate calls
      if (err instanceof DuplicateRatingError) {
        return reply.code(409).send({ error: "booking has already been rated" });
      }
      throw err;
    }

    // matches the stats-increment precedent in complete -- a rating that doesn't update the
    // resolver's average is a data-quality gap, not a reason to fail the rating itself
    try {
      await statsClient.recordRating(booking.resolverUserId, rating);
    } catch (err) {
      request.log.warn({ bookingId: booking.id, err }, "recording rating stat failed, rating still saved");
    }

    try {
      await notificationClient.notify({
        userId: booking.resolverUserId,
        type: "rating_received",
        referenceType: "rating",
        referenceId: created.id,
        title: "You got a rating",
      });
    } catch (err) {
      request.log.warn({ ratingId: created.id, err }, "notification failed, rating still saved");
    }

    request.log.info({ bookingId: booking.id, ratingId: created.id }, "booking rated");
    return reply.code(201).send(created);
  });

  app.post<{ Params: { id: string } }>("/bookings/:id/cancel", async (request, reply) => {
    const callerUserId = requireUserId(request);
    if (!callerUserId) {
      return reply.code(401).send({ error: "missing X-User-Id header" });
    }

    const booking = await resolutionRepository.getBookingById(request.params.id);
    if (!booking) {
      return reply.code(404).send({ error: "booking not found" });
    }

    if (booking.posterUserId !== callerUserId && booking.resolverUserId !== callerUserId) {
      return reply.code(403).send({ error: "not authorized to cancel this booking" });
    }

    if (booking.status !== "scheduled") {
      return reply.code(409).send({ error: `booking is already ${booking.status}` });
    }

    // once the session has started it can only be completed, or settled on attendance after it
    // ends; cancelling then would refund a session the poster may already have had
    if (clock.now() >= new Date(booking.slotAt).getTime()) {
      return reply.code(409).send({ error: "this session has already started, so it can't be cancelled" });
    }

    // refund must not silently fail -- if it throws, the whole cancel request fails so it can
    // be retried, rather than leaving the booking cancelled with no refund attempted
    if (booking.paymentId) {
      try {
        await paymentClient.refundPayment(booking.paymentId);
      } catch (err) {
        // a booking that was never paid for has nothing to refund and can still be cancelled
        if (!(err instanceof PaymentNotRefundableError)) throw err;
      }
    }

    const updated = await resolutionRepository.cancelBooking(booking.id);
    request.log.info({ bookingId: booking.id }, "booking cancelled");
    return reply.send(updated);
  });

  return app;
}
