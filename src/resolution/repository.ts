export type ResolutionRequestStatus = "pending" | "accepted" | "rejected";
// missed: the slot passed and the resolver didn't attend enough of it, so the poster was refunded
export type BookingStatus = "scheduled" | "completed" | "cancelled" | "missed";
// money: amountCents is paise. credits: amountCents is a number of teach-to-learn credits.
export type PaymentMethod = "money" | "credits";

export interface ResolutionRequest {
  id: string;
  doubtId: string;
  resolverUserId: string;
  durationMins: number;
  amountCents: number;
  paymentMethod: PaymentMethod;
  proposedSlots: string[];
  status: ResolutionRequestStatus;
  acceptedSlotAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateResolutionRequestInput {
  doubtId: string;
  resolverUserId: string;
  durationMins: number;
  amountCents: number;
  paymentMethod?: PaymentMethod;
  proposedSlots: string[];
}

export interface Booking {
  id: string;
  doubtId: string;
  resolutionRequestId: string;
  posterUserId: string;
  resolverUserId: string;
  slotAt: string;
  durationMins: number;
  amountCents: number;
  paymentMethod: PaymentMethod;
  paymentId: string | null;
  providerRoomId: string | null;
  joinUrl: string | null;
  // resolver-specific join link, tagged with their user id so Daily can attribute their session
  // to them -- the plain joinUrl above stays anonymous and is what the poster uses
  resolverJoinUrl: string | null;
  attendedSeconds: number | null;
  attendanceRatio: number | null;
  status: BookingStatus;
  completedAt: string | null;
  createdAt: string;
}

export interface Rating {
  id: string;
  bookingId: string;
  raterUserId: string;
  ratedUserId: string;
  rating: number;
  feedbackText: string | null;
  createdAt: string;
}

export interface CreateRatingInput {
  bookingId: string;
  raterUserId: string;
  ratedUserId: string;
  rating: number;
  feedbackText: string | null;
}

export interface CreateBookingInput {
  doubtId: string;
  resolutionRequestId: string;
  posterUserId: string;
  resolverUserId: string;
  slotAt: string;
  durationMins: number;
  amountCents: number;
  paymentMethod?: PaymentMethod;
}

export interface ResolutionRequestFilters {
  doubtId?: string;
  resolverUserId?: string;
  status?: ResolutionRequestStatus;
}

export interface BookingFilters {
  posterUserId?: string;
  resolverUserId?: string;
  status?: BookingStatus;
}

// thrown by acceptRequest when the DB's partial unique index (one accepted request per doubt)
// rejects the write -- callers turn this into a clean 409, never a raw DB error
export class DuplicateAcceptedRequestError extends Error {
  constructor(doubtId: string) {
    super(`doubt ${doubtId} already has an accepted resolution request`);
    this.name = "DuplicateAcceptedRequestError";
  }
}

// thrown by createRating when the DB's unique index on bookings.id (one rating per booking)
// rejects the write -- callers turn this into a clean 409, never a raw DB error
export class DuplicatePendingRequestError extends Error {
  constructor(doubtId: string) {
    super(`resolver already has a pending request for doubt ${doubtId}`);
    this.name = "DuplicatePendingRequestError";
  }
}

export class DuplicateRatingError extends Error {
  constructor(bookingId: string) {
    super(`booking ${bookingId} has already been rated`);
    this.name = "DuplicateRatingError";
  }
}

export interface ResolutionRepository {
  // throws DuplicatePendingRequestError if this resolver already has a pending request for the doubt
  createRequest(input: CreateResolutionRequestInput): Promise<ResolutionRequest>;
  getRequestById(id: string): Promise<ResolutionRequest | null>;
  listRequests(filters: ResolutionRequestFilters): Promise<ResolutionRequest[]>;
  // moves a pending request to accepted + inserts the booking in one transaction; throws
  // DuplicateAcceptedRequestError if another request for the same doubt already won the race
  acceptRequest(requestId: string, chosenSlot: string, booking: CreateBookingInput): Promise<Booking>;
  // compensating action for when accept succeeded at the DB layer but a downstream step
  // (payment collection, meeting room creation) then failed -- deletes the booking and puts the
  // request back to 'pending' in one transaction, so the poster can simply retry accepting
  // instead of being left with a request stuck in a half-accepted state they can't act on.
  revertAcceptedRequest(requestId: string, bookingId: string): Promise<void>;
  rejectRequest(id: string): Promise<ResolutionRequest | null>;
  setBookingPaymentId(bookingId: string, paymentId: string): Promise<Booking | null>;
  setBookingMeetingInfo(
    bookingId: string,
    providerRoomId: string,
    joinUrl: string,
    resolverJoinUrl: string,
  ): Promise<Booking | null>;
  setBookingAttendance(bookingId: string, attendedSeconds: number, attendanceRatio: number): Promise<Booking | null>;
  getBookingById(id: string): Promise<Booking | null>;
  listBookings(filters: BookingFilters): Promise<Booking[]>;
  // a learner's most recent bookings, newest first (the parent view)
  listRecentBookingsForPoster(posterUserId: string, limit: number): Promise<Booking[]>;
  completeBooking(id: string): Promise<Booking | null>;
  cancelBooking(id: string): Promise<Booking | null>;
  markBookingMissed(id: string): Promise<Booking | null>;
  // scheduled bookings whose booked time (slot plus duration) ended before the given time
  listScheduledBookingsEndedBefore(before: Date): Promise<Booking[]>;
  // throws DuplicateRatingError if the booking already has a rating
  createRating(input: CreateRatingInput): Promise<Rating>;
  listRatingsForBookings(bookingIds: string[]): Promise<Rating[]>;
}

// test-only -- avoids CI needing real Postgres
export class InMemoryResolutionRepository implements ResolutionRepository {
  private requests = new Map<string, ResolutionRequest>();
  private bookings = new Map<string, Booking>();
  // mirrors the DB's unique index on ratings.booking_id
  private ratingsByBooking = new Map<string, Rating>();

  async createRequest(input: CreateResolutionRequestInput): Promise<ResolutionRequest> {
    for (const existing of this.requests.values()) {
      if (
        existing.doubtId === input.doubtId &&
        existing.resolverUserId === input.resolverUserId &&
        existing.status === "pending"
      ) {
        throw new DuplicatePendingRequestError(input.doubtId);
      }
    }
    const now = new Date().toISOString();
    const request: ResolutionRequest = {
      id: crypto.randomUUID(),
      doubtId: input.doubtId,
      resolverUserId: input.resolverUserId,
      durationMins: input.durationMins,
      amountCents: input.amountCents,
      paymentMethod: input.paymentMethod ?? "money",
      proposedSlots: input.proposedSlots,
      status: "pending",
      acceptedSlotAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.requests.set(request.id, request);
    return request;
  }

  async getRequestById(id: string): Promise<ResolutionRequest | null> {
    return this.requests.get(id) ?? null;
  }

  async listRequests(filters: ResolutionRequestFilters): Promise<ResolutionRequest[]> {
    return Array.from(this.requests.values())
      .filter((r) => (filters.doubtId ? r.doubtId === filters.doubtId : true))
      .filter((r) => (filters.resolverUserId ? r.resolverUserId === filters.resolverUserId : true))
      .filter((r) => (filters.status ? r.status === filters.status : true))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async acceptRequest(requestId: string, chosenSlot: string, bookingInput: CreateBookingInput): Promise<Booking> {
    const existing = this.requests.get(requestId);
    if (!existing) {
      throw new Error("resolution request not found");
    }

    // mirrors the DB partial unique index: only one accepted request per doubt
    const alreadyAccepted = Array.from(this.requests.values()).some(
      (r) => r.doubtId === existing.doubtId && r.status === "accepted",
    );
    if (alreadyAccepted) {
      throw new DuplicateAcceptedRequestError(existing.doubtId);
    }

    const now = new Date().toISOString();
    const updated: ResolutionRequest = {
      ...existing,
      status: "accepted",
      acceptedSlotAt: chosenSlot,
      updatedAt: now,
    };
    this.requests.set(requestId, updated);

    const booking: Booking = {
      id: crypto.randomUUID(),
      doubtId: bookingInput.doubtId,
      resolutionRequestId: bookingInput.resolutionRequestId,
      posterUserId: bookingInput.posterUserId,
      resolverUserId: bookingInput.resolverUserId,
      slotAt: bookingInput.slotAt,
      durationMins: bookingInput.durationMins,
      amountCents: bookingInput.amountCents,
      paymentMethod: bookingInput.paymentMethod ?? "money",
      paymentId: null,
      providerRoomId: null,
      joinUrl: null,
      resolverJoinUrl: null,
      attendedSeconds: null,
      attendanceRatio: null,
      status: "scheduled",
      completedAt: null,
      createdAt: now,
    };
    this.bookings.set(booking.id, booking);
    return booking;
  }

  async revertAcceptedRequest(requestId: string, bookingId: string): Promise<void> {
    this.bookings.delete(bookingId);
    const existing = this.requests.get(requestId);
    if (existing) {
      this.requests.set(requestId, { ...existing, status: "pending", acceptedSlotAt: null, updatedAt: new Date().toISOString() });
    }
  }

  async rejectRequest(id: string): Promise<ResolutionRequest | null> {
    const existing = this.requests.get(id);
    if (!existing) return null;
    const updated: ResolutionRequest = { ...existing, status: "rejected", updatedAt: new Date().toISOString() };
    this.requests.set(id, updated);
    return updated;
  }

  async setBookingPaymentId(bookingId: string, paymentId: string): Promise<Booking | null> {
    const existing = this.bookings.get(bookingId);
    if (!existing) return null;
    const updated: Booking = { ...existing, paymentId };
    this.bookings.set(bookingId, updated);
    return updated;
  }

  async setBookingMeetingInfo(
    bookingId: string,
    providerRoomId: string,
    joinUrl: string,
    resolverJoinUrl: string,
  ): Promise<Booking | null> {
    const existing = this.bookings.get(bookingId);
    if (!existing) return null;
    const updated: Booking = { ...existing, providerRoomId, joinUrl, resolverJoinUrl };
    this.bookings.set(bookingId, updated);
    return updated;
  }

  async setBookingAttendance(bookingId: string, attendedSeconds: number, attendanceRatio: number): Promise<Booking | null> {
    const existing = this.bookings.get(bookingId);
    if (!existing) return null;
    const updated: Booking = { ...existing, attendedSeconds, attendanceRatio };
    this.bookings.set(bookingId, updated);
    return updated;
  }

  async getBookingById(id: string): Promise<Booking | null> {
    return this.bookings.get(id) ?? null;
  }

  async listBookings(filters: BookingFilters): Promise<Booking[]> {
    return Array.from(this.bookings.values())
      .filter((b) => (filters.posterUserId ? b.posterUserId === filters.posterUserId : true))
      .filter((b) => (filters.resolverUserId ? b.resolverUserId === filters.resolverUserId : true))
      .filter((b) => (filters.status ? b.status === filters.status : true))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async listRecentBookingsForPoster(posterUserId: string, limit: number): Promise<Booking[]> {
    return Array.from(this.bookings.values())
      .filter((b) => b.posterUserId === posterUserId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }

  async completeBooking(id: string): Promise<Booking | null> {
    const existing = this.bookings.get(id);
    if (!existing) return null;
    const updated: Booking = { ...existing, status: "completed", completedAt: new Date().toISOString() };
    this.bookings.set(id, updated);
    return updated;
  }

  async cancelBooking(id: string): Promise<Booking | null> {
    const existing = this.bookings.get(id);
    if (!existing) return null;
    const updated: Booking = { ...existing, status: "cancelled" };
    this.bookings.set(id, updated);
    return updated;
  }

  async markBookingMissed(id: string): Promise<Booking | null> {
    const existing = this.bookings.get(id);
    if (!existing) return null;
    const updated: Booking = { ...existing, status: "missed" };
    this.bookings.set(id, updated);
    return updated;
  }

  async listScheduledBookingsEndedBefore(before: Date): Promise<Booking[]> {
    return Array.from(this.bookings.values()).filter(
      (b) => b.status === "scheduled" && new Date(b.slotAt).getTime() + b.durationMins * 60_000 < before.getTime(),
    );
  }

  async createRating(input: CreateRatingInput): Promise<Rating> {
    if (this.ratingsByBooking.has(input.bookingId)) {
      throw new DuplicateRatingError(input.bookingId);
    }
    const rating: Rating = {
      id: crypto.randomUUID(),
      bookingId: input.bookingId,
      raterUserId: input.raterUserId,
      ratedUserId: input.ratedUserId,
      rating: input.rating,
      feedbackText: input.feedbackText,
      createdAt: new Date().toISOString(),
    };
    this.ratingsByBooking.set(input.bookingId, rating);
    return rating;
  }

  async listRatingsForBookings(bookingIds: string[]): Promise<Rating[]> {
    return bookingIds.flatMap((id) => {
      const rating = this.ratingsByBooking.get(id);
      return rating ? [rating] : [];
    });
  }
}
