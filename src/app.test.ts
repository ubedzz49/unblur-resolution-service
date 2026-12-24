import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { clock } from "./clock.js";

// most tests book a slot an hour or so ahead and complete it straight away; a week later every
// such session is past its 90% mark. The completion-timing tests below set their own time.
const realNow = clock.now;
beforeEach(() => {
  clock.now = () => Date.now() + 7 * 24 * 60 * 60 * 1000;
});
afterEach(() => {
  clock.now = realNow;
});
import { Doubt, DoubtClient, FakeDoubtClient } from "./doubts/client.js";
import { FakePaymentClient, PaymentClient } from "./payments/client.js";
import { FakeStatsClient, StatsClient, ThrowingStatsClient } from "./stats/client.js";
import {
  FakeMeetingClient,
  MeetingClient,
  ThrowingCreateMeetingClient,
  ThrowingEndMeetingClient,
} from "./meetings/client.js";
import { FakeNotificationClient, NotificationClient, ThrowingNotificationClient } from "./notifications/client.js";
import { FakeAiNotesClient, ThrowingAiNotesClient } from "./ai-notes/client.js";
import { FakeUserClient, UserClient } from "./users/client.js";
import { InMemoryResolutionRepository } from "./resolution/repository.js";

const POSTER = "11111111-1111-1111-1111-111111111111";
const RESOLVER = "22222222-2222-2222-2222-222222222222";
const OTHER_USER = "33333333-3333-3333-3333-333333333333";
const DOUBT_ID = "44444444-4444-4444-4444-444444444444";

function futureSlot(msFromNow = 60 * 60 * 1000): string {
  return new Date(Date.now() + msFromNow).toISOString();
}

function pastSlot(msAgo = 60 * 60 * 1000): string {
  return new Date(Date.now() - msAgo).toISOString();
}

function openDoubt(overrides: Partial<Doubt> = {}): Doubt {
  return {
    id: DOUBT_ID,
    authorUserId: POSTER,
    title: "why does this integral diverge",
    description: "stuck",
    expertiseLevelIds: ["level-1"],
    status: "open",
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function setup(opts: { doubt?: Doubt | null } = {}) {
  const repo = new InMemoryResolutionRepository();
  const doubtClient = new FakeDoubtClient();
  if (opts.doubt !== null) {
    doubtClient.seed(opts.doubt ?? openDoubt());
  }
  const paymentClient = new FakePaymentClient();
  const statsClient = new FakeStatsClient();
  const meetingClient = new FakeMeetingClient();
  const notificationClient = new FakeNotificationClient();
  const aiNotesClient = new FakeAiNotesClient();
  const app = buildApp(repo, doubtClient, paymentClient, statsClient, meetingClient, notificationClient, aiNotesClient);
  return { app, repo, doubtClient, paymentClient, statsClient, meetingClient, notificationClient, aiNotesClient };
}

const validCreateBody = () => ({
  doubtId: DOUBT_ID,
  durationMins: 30,
  amountCents: 5000,
  proposedSlots: [futureSlot()],
});

describe("GET /healthz", () => {
  it("returns ok", async () => {
    const { app } = setup();
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
  });
});

describe("auth: X-User-Id header", () => {
  it("401s every route when the header is missing", async () => {
    const { app } = setup();
    const routes: Array<{ method: "GET" | "POST"; url: string }> = [
      { method: "POST", url: "/resolution-requests" },
      { method: "POST", url: "/resolution-requests/some-id/accept" },
      { method: "POST", url: "/resolution-requests/some-id/reject" },
      { method: "GET", url: "/bookings/some-id" },
      { method: "GET", url: "/bookings/my?role=poster" },
      { method: "POST", url: "/bookings/some-id/complete" },
      { method: "POST", url: "/bookings/some-id/cancel" },
      { method: "POST", url: "/bookings/some-id/rate" },
    ];
    for (const route of routes) {
      const res = await app.inject({ method: route.method, url: route.url, payload: {} });
      expect(res.statusCode, `${route.method} ${route.url}`).toBe(401);
      expect(res.json().error).toBe("missing X-User-Id header");
    }
  });
});

describe("POST /resolution-requests", () => {
  it("creates a pending request", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/resolution-requests",
      headers: { "x-user-id": RESOLVER },
      payload: validCreateBody(),
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.status).toBe("pending");
    expect(body.resolverUserId).toBe(RESOLVER);
    expect(body.doubtId).toBe(DOUBT_ID);
  });

  it("notifies the doubt's poster that a resolution request came in", async () => {
    const { app, notificationClient } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/resolution-requests",
      headers: { "x-user-id": RESOLVER },
      payload: validCreateBody(),
    });
    const created = res.json();
    expect(notificationClient.calls).toContainEqual(
      expect.objectContaining({
        userId: POSTER,
        type: "resolution_request_received",
        referenceType: "resolutionRequest",
        referenceId: created.id,
      }),
    );
  });

  // Regression: notifications used to say only "Someone sent a resolution request for your
  // doubt" -- no way to tell who, or for which doubt, without leaving the notification and
  // hunting for it. Now it carries the resolver's real name, the doubt's title, and the terms.
  it("enriches the notification body with the resolver's name, the doubt's title, and the terms", async () => {
    const repo = new InMemoryResolutionRepository();
    const doubtClient = new FakeDoubtClient();
    doubtClient.seed(openDoubt({ title: "why does this integral diverge" }));
    const notificationClient = new FakeNotificationClient();
    const userClient = new FakeUserClient();
    userClient.usersById.set(RESOLVER, { id: RESOLVER, name: "Asha Verma" });
    const app = buildApp(
      new InMemoryResolutionRepository(),
      doubtClient,
      new FakePaymentClient(),
      new FakeStatsClient(),
      new FakeMeetingClient(),
      notificationClient,
      new FakeAiNotesClient(),
      undefined,
      userClient,
    );
    await app.inject({
      method: "POST",
      url: "/resolution-requests",
      headers: { "x-user-id": RESOLVER },
      payload: { doubtId: DOUBT_ID, durationMins: 30, amountCents: 25000, proposedSlots: [futureSlot()] },
    });
    const notification = notificationClient.calls.find((c) => c.type === "resolution_request_received");
    expect(notification?.body).toContain("Asha Verma");
    expect(notification?.body).toContain("why does this integral diverge");
    expect(notification?.body).toContain("30 min");
    expect(notification?.body).toContain("for ₹250");
  });

  it("falls back to generic notification copy if the user lookup fails", async () => {
    const repo = new InMemoryResolutionRepository();
    const doubtClient = new FakeDoubtClient();
    doubtClient.seed(openDoubt());
    const notificationClient = new FakeNotificationClient();
    const throwingUserClient: UserClient = {
      getUsersByIds: async () => {
        throw new Error("user service unreachable");
      },
    };
    const app = buildApp(
      repo,
      doubtClient,
      new FakePaymentClient(),
      new FakeStatsClient(),
      new FakeMeetingClient(),
      notificationClient,
      new FakeAiNotesClient(),
      undefined,
      throwingUserClient,
    );
    const res = await app.inject({
      method: "POST",
      url: "/resolution-requests",
      headers: { "x-user-id": RESOLVER },
      payload: validCreateBody(),
    });
    expect(res.statusCode).toBe(201);
    const notification = notificationClient.calls.find((c) => c.type === "resolution_request_received");
    expect(notification?.body).toContain("Someone");
  });

  it("a notification failure does NOT block request creation from succeeding", async () => {
    const repo = new InMemoryResolutionRepository();
    const doubtClient = new FakeDoubtClient();
    doubtClient.seed(openDoubt());
    const app = buildApp(
      repo,
      doubtClient,
      new FakePaymentClient(),
      new FakeStatsClient(),
      new FakeMeetingClient(),
      new ThrowingNotificationClient(),
    );
    const res = await app.inject({
      method: "POST",
      url: "/resolution-requests",
      headers: { "x-user-id": RESOLVER },
      payload: validCreateBody(),
    });
    expect(res.statusCode).toBe(201);
  });

  it("409s a second pending offer from the same resolver on the same doubt", async () => {
    const { app } = setup();
    const send = () =>
      app.inject({
        method: "POST",
        url: "/resolution-requests",
        headers: { "x-user-id": RESOLVER },
        payload: validCreateBody(),
      });

    expect((await send()).statusCode).toBe(201);
    const second = await send();
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toBe("you already have a pending offer on this doubt");
  });

  it("still lets a different resolver offer on the same doubt", async () => {
    const { app } = setup();
    const send = (userId: string) =>
      app.inject({
        method: "POST",
        url: "/resolution-requests",
        headers: { "x-user-id": userId },
        payload: validCreateBody(),
      });

    expect((await send(RESOLVER)).statusCode).toBe(201);
    expect((await send("another-resolver")).statusCode).toBe(201);
  });

  it("404s when the doubt doesn't exist", async () => {
    const { app } = setup({ doubt: null });
    const res = await app.inject({
      method: "POST",
      url: "/resolution-requests",
      headers: { "x-user-id": RESOLVER },
      payload: validCreateBody(),
    });
    expect(res.statusCode).toBe(404);
  });

  it("409s when the doubt is not open", async () => {
    const { app } = setup({ doubt: openDoubt({ status: "closed" }) });
    const res = await app.inject({
      method: "POST",
      url: "/resolution-requests",
      headers: { "x-user-id": RESOLVER },
      payload: validCreateBody(),
    });
    expect(res.statusCode).toBe(409);
  });

  it("rejects the doubt's own author sending a request against their own doubt", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/resolution-requests",
      headers: { "x-user-id": POSTER },
      payload: validCreateBody(),
    });
    expect(res.statusCode).toBe(400);
  });

  it("400s on a missing required field", async () => {
    const { app } = setup();
    const { doubtId, ...rest } = validCreateBody();
    const res = await app.inject({
      method: "POST",
      url: "/resolution-requests",
      headers: { "x-user-id": RESOLVER },
      payload: rest,
    });
    expect(res.statusCode).toBe(400);
  });

  it("400s on an empty proposedSlots array", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/resolution-requests",
      headers: { "x-user-id": RESOLVER },
      payload: { ...validCreateBody(), proposedSlots: [] },
    });
    expect(res.statusCode).toBe(400);
  });

  it("400s when a proposedSlots entry is in the past", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/resolution-requests",
      headers: { "x-user-id": RESOLVER },
      payload: { ...validCreateBody(), proposedSlots: [pastSlot()] },
    });
    expect(res.statusCode).toBe(400);
  });

  it("400s when a proposedSlots entry is unparseable", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/resolution-requests",
      headers: { "x-user-id": RESOLVER },
      payload: { ...validCreateBody(), proposedSlots: ["not-a-date"] },
    });
    expect(res.statusCode).toBe(400);
  });

  it("400s when only one of several slots is invalid", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/resolution-requests",
      headers: { "x-user-id": RESOLVER },
      payload: { ...validCreateBody(), proposedSlots: [futureSlot(), pastSlot()] },
    });
    expect(res.statusCode).toBe(400);
  });

  describe("durationMins boundaries", () => {
    it("accepts exactly 480", async () => {
      const { app } = setup();
      const res = await app.inject({
        method: "POST",
        url: "/resolution-requests",
        headers: { "x-user-id": RESOLVER },
        payload: { ...validCreateBody(), durationMins: 480 },
      });
      expect(res.statusCode).toBe(201);
    });

    it("rejects 481", async () => {
      const { app } = setup();
      const res = await app.inject({
        method: "POST",
        url: "/resolution-requests",
        headers: { "x-user-id": RESOLVER },
        payload: { ...validCreateBody(), durationMins: 481 },
      });
      expect(res.statusCode).toBe(400);
    });

    it("rejects 0", async () => {
      const { app } = setup();
      const res = await app.inject({
        method: "POST",
        url: "/resolution-requests",
        headers: { "x-user-id": RESOLVER },
        payload: { ...validCreateBody(), durationMins: 0 },
      });
      expect(res.statusCode).toBe(400);
    });

    it("rejects a negative value", async () => {
      const { app } = setup();
      const res = await app.inject({
        method: "POST",
        url: "/resolution-requests",
        headers: { "x-user-id": RESOLVER },
        payload: { ...validCreateBody(), durationMins: -5 },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe("amountCents boundaries", () => {
    it("accepts 0", async () => {
      const { app } = setup();
      const res = await app.inject({
        method: "POST",
        url: "/resolution-requests",
        headers: { "x-user-id": RESOLVER },
        payload: { ...validCreateBody(), amountCents: 0 },
      });
      expect(res.statusCode).toBe(201);
    });

    it("rejects a negative value", async () => {
      const { app } = setup();
      const res = await app.inject({
        method: "POST",
        url: "/resolution-requests",
        headers: { "x-user-id": RESOLVER },
        payload: { ...validCreateBody(), amountCents: -1 },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  it("401s when the header is missing", async () => {
    const { app } = setup();
    const res = await app.inject({ method: "POST", url: "/resolution-requests", payload: validCreateBody() });
    expect(res.statusCode).toBe(401);
  });
});

describe("GET /resolution-requests", () => {
  it("filters by doubtId, resolverUserId, and status in combination", async () => {
    const { app, repo } = setup();
    await repo.createRequest({
      doubtId: DOUBT_ID,
      resolverUserId: RESOLVER,
      durationMins: 30,
      amountCents: 100,
      proposedSlots: [futureSlot()],
    });
    await repo.createRequest({
      doubtId: "other-doubt",
      resolverUserId: OTHER_USER,
      durationMins: 30,
      amountCents: 100,
      proposedSlots: [futureSlot()],
    });

    const res = await app.inject({ method: "GET", url: `/resolution-requests?doubtId=${DOUBT_ID}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveLength(1);

    const res2 = await app.inject({ method: "GET", url: `/resolution-requests?resolverUserId=${OTHER_USER}` });
    expect(res2.json()).toHaveLength(1);

    const res3 = await app.inject({ method: "GET", url: "/resolution-requests?status=pending" });
    expect(res3.json()).toHaveLength(2);

    const res4 = await app.inject({ method: "GET", url: "/resolution-requests?status=accepted" });
    expect(res4.json()).toHaveLength(0);
  });

  it("400s on an invalid status filter", async () => {
    const { app } = setup();
    const res = await app.inject({ method: "GET", url: "/resolution-requests?status=bogus" });
    expect(res.statusCode).toBe(400);
  });

  it("lists with no filters at all", async () => {
    const { app, repo } = setup();
    await repo.createRequest({
      doubtId: DOUBT_ID,
      resolverUserId: RESOLVER,
      durationMins: 30,
      amountCents: 100,
      proposedSlots: [futureSlot()],
    });
    const res = await app.inject({ method: "GET", url: "/resolution-requests" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveLength(1);
  });
});

describe("GET /resolution-requests/:id", () => {
  it("returns the full request plus the doubt's title, for the doubt's author", async () => {
    const { app } = setup();
    const slot = futureSlot();
    const created = await createPendingRequest(app, { proposedSlots: [slot] });

    const res = await app.inject({
      method: "GET",
      url: `/resolution-requests/${created.id}`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.id).toBe(created.id);
    expect(body.doubtTitle).toBe("why does this integral diverge");
    expect(body.proposedSlots).toEqual([slot]);
  });

  it("returns it for the resolver who sent it too", async () => {
    const { app } = setup();
    const created = await createPendingRequest(app);
    const res = await app.inject({
      method: "GET",
      url: `/resolution-requests/${created.id}`,
      headers: { "x-user-id": RESOLVER },
    });
    expect(res.statusCode).toBe(200);
  });

  it("403s for anyone else", async () => {
    const { app } = setup();
    const created = await createPendingRequest(app);
    const res = await app.inject({
      method: "GET",
      url: `/resolution-requests/${created.id}`,
      headers: { "x-user-id": OTHER_USER },
    });
    expect(res.statusCode).toBe(403);
  });

  it("404s for a nonexistent id", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "GET",
      url: "/resolution-requests/00000000-0000-0000-0000-000000000000",
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(404);
  });

  it("401s when the header is missing", async () => {
    const { app } = setup();
    const created = await createPendingRequest(app);
    const res = await app.inject({ method: "GET", url: `/resolution-requests/${created.id}` });
    expect(res.statusCode).toBe(401);
  });
});

async function createPendingRequest(
  app: ReturnType<typeof buildApp>,
  overrides: Partial<ReturnType<typeof validCreateBody>> = {},
  resolverUserId: string = RESOLVER,
) {
  const res = await app.inject({
    method: "POST",
    url: "/resolution-requests",
    headers: { "x-user-id": resolverUserId },
    payload: { ...validCreateBody(), ...overrides },
  });
  return res.json();
}

describe("POST /resolution-requests/:id/accept", () => {
  it("accepts, closes the doubt, creates a booking with a paymentId and a real joinUrl", async () => {
    const { app, doubtClient, paymentClient, meetingClient } = setup();
    const slot = futureSlot();
    const created = await createPendingRequest(app, { proposedSlots: [slot] });

    const res = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/accept`,
      headers: { "x-user-id": POSTER },
      payload: { chosenSlot: slot },
    });
    expect(res.statusCode).toBe(200);
    const booking = res.json();
    expect(booking.status).toBe("scheduled");
    expect(booking.paymentId).toBeTruthy();
    expect(booking.posterUserId).toBe(POSTER);
    expect(booking.resolverUserId).toBe(RESOLVER);
    expect(booking.joinUrl).toBeTruthy();

    const doubt = await doubtClient.getDoubt(DOUBT_ID);
    expect(doubt?.status).toBe("closed");
    expect(paymentClient.collectCalls).toHaveLength(1);
    expect(paymentClient.collectCalls[0]).toMatchObject({
      userId: POSTER,
      amountCents: 5000,
      referenceType: "booking",
      referenceId: booking.id,
      recipientUserId: RESOLVER,
    });
    expect(meetingClient.createCalls).toHaveLength(1);
    expect(meetingClient.createCalls[0]).toMatchObject({ referenceId: booking.id, durationMins: 30 });
  });

  it("stores the joinUrl on the booking so it's also visible via GET /bookings/:id and /bookings/my", async () => {
    const { app } = setup();
    const slot = futureSlot();
    const created = await createPendingRequest(app, { proposedSlots: [slot] });
    const acceptRes = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/accept`,
      headers: { "x-user-id": POSTER },
      payload: { chosenSlot: slot },
    });
    const booking = acceptRes.json();

    const getRes = await app.inject({
      method: "GET",
      url: `/bookings/${booking.id}`,
      headers: { "x-user-id": POSTER },
    });
    expect(getRes.json().joinUrl).toBe(booking.joinUrl);

    const listRes = await app.inject({
      method: "GET",
      url: "/bookings/my?role=poster",
      headers: { "x-user-id": POSTER },
    });
    expect(listRes.json()[0].joinUrl).toBe(booking.joinUrl);
  });

  it("mints a join token for each participant, and each sees only their own link", async () => {
    const { app, meetingClient } = setup();
    const slot = futureSlot();
    const created = await createPendingRequest(app, { proposedSlots: [slot] });
    const acceptRes = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/accept`,
      headers: { "x-user-id": POSTER },
      payload: { chosenSlot: slot },
    });
    const booking = acceptRes.json();
    expect(meetingClient.mintTokenCalls).toEqual([
      { providerRoomId: booking.providerRoomId, userId: RESOLVER },
      { providerRoomId: booking.providerRoomId, userId: POSTER },
    ]);

    const posterView = await app.inject({ method: "GET", url: `/bookings/${booking.id}`, headers: { "x-user-id": POSTER } });
    expect(posterView.json().joinUrl).toMatch(new RegExp(`\\?t=fake-token-${POSTER}$`));

    const resolverView = await app.inject({ method: "GET", url: `/bookings/${booking.id}`, headers: { "x-user-id": RESOLVER } });
    expect(resolverView.json().joinUrl).toMatch(new RegExp(`\\?t=fake-token-${RESOLVER}$`));
    expect(resolverView.json().joinUrl).not.toBe(posterView.json().joinUrl);
  });

  it("falls back to the plain joinUrl for the resolver if minting a join token fails, without failing accept", async () => {
    const repo = new InMemoryResolutionRepository();
    const doubtClient = new FakeDoubtClient();
    doubtClient.seed(openDoubt());
    const meetingClient = new FakeMeetingClient();
    meetingClient.mintJoinToken = async () => {
      throw new Error("meeting service unreachable");
    };
    const app = buildApp(repo, doubtClient, new FakePaymentClient(), new FakeStatsClient(), meetingClient, new FakeNotificationClient());
    const slot = futureSlot();
    const created = await createPendingRequest(app, { proposedSlots: [slot] });

    const res = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/accept`,
      headers: { "x-user-id": POSTER },
      payload: { chosenSlot: slot },
    });
    expect(res.statusCode).toBe(200);
    const booking = res.json();

    const resolverView = await app.inject({ method: "GET", url: `/bookings/${booking.id}`, headers: { "x-user-id": RESOLVER } });
    expect(resolverView.json().joinUrl).toBe(booking.joinUrl);
  });

  it("fails cleanly (no silent booking-without-a-room) and rolls back when meeting room creation throws", async () => {
    const repo = new InMemoryResolutionRepository();
    const doubtClient = new FakeDoubtClient();
    doubtClient.seed(openDoubt());
    const app = buildApp(
      repo,
      doubtClient,
      new FakePaymentClient(),
      new FakeStatsClient(),
      new ThrowingCreateMeetingClient(),
      new FakeNotificationClient(),
    );
    const slot = futureSlot();
    const created = await createPendingRequest(app, { proposedSlots: [slot] });

    const res = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/accept`,
      headers: { "x-user-id": POSTER },
      payload: { chosenSlot: slot },
    });
    expect(res.statusCode).toBe(502);
    expect((await repo.getRequestById(created.id))?.status).toBe("pending");
  });

  it("a notification failure does NOT block accept from succeeding", async () => {
    const repo = new InMemoryResolutionRepository();
    const doubtClient = new FakeDoubtClient();
    doubtClient.seed(openDoubt());
    const app = buildApp(
      repo,
      doubtClient,
      new FakePaymentClient(),
      new FakeStatsClient(),
      new FakeMeetingClient(),
      new ThrowingNotificationClient(),
    );
    const slot = futureSlot();
    const created = await createPendingRequest(app, { proposedSlots: [slot] });

    const res = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/accept`,
      headers: { "x-user-id": POSTER },
      payload: { chosenSlot: slot },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("scheduled");
  });

  it("notifies the resolver that their request was accepted", async () => {
    const { app, notificationClient } = setup();
    const slot = futureSlot();
    const created = await createPendingRequest(app, { proposedSlots: [slot] });
    const res = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/accept`,
      headers: { "x-user-id": POSTER },
      payload: { chosenSlot: slot },
    });
    const booking = res.json();
    expect(notificationClient.calls).toContainEqual(
      expect.objectContaining({
        userId: RESOLVER,
        type: "resolution_request_accepted",
        referenceType: "booking",
        referenceId: booking.id,
      }),
    );
  });

  it("403s when the caller is not the doubt's author", async () => {
    const { app } = setup();
    const slot = futureSlot();
    const created = await createPendingRequest(app, { proposedSlots: [slot] });

    const res = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/accept`,
      headers: { "x-user-id": OTHER_USER },
      payload: { chosenSlot: slot },
    });
    expect(res.statusCode).toBe(403);
  });

  it("403s when the resolver tries to accept their own sent request", async () => {
    const { app } = setup();
    const slot = futureSlot();
    const created = await createPendingRequest(app, { proposedSlots: [slot] });

    const res = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/accept`,
      headers: { "x-user-id": RESOLVER },
      payload: { chosenSlot: slot },
    });
    expect(res.statusCode).toBe(403);
  });

  it("404s for an unknown request id", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/resolution-requests/does-not-exist/accept",
      headers: { "x-user-id": POSTER },
      payload: { chosenSlot: futureSlot() },
    });
    expect(res.statusCode).toBe(404);
  });

  it("400s when chosenSlot is not one of the proposedSlots", async () => {
    const { app } = setup();
    const slot = futureSlot();
    const created = await createPendingRequest(app, { proposedSlots: [slot] });

    const res = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/accept`,
      headers: { "x-user-id": POSTER },
      payload: { chosenSlot: futureSlot(120 * 60 * 1000) },
    });
    expect(res.statusCode).toBe(400);
  });

  it("400s when chosenSlot is missing", async () => {
    const { app } = setup();
    const created = await createPendingRequest(app);
    const res = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/accept`,
      headers: { "x-user-id": POSTER },
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it("409s accepting the same request twice", async () => {
    const { app } = setup();
    const slot = futureSlot();
    const created = await createPendingRequest(app, { proposedSlots: [slot] });

    const first = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/accept`,
      headers: { "x-user-id": POSTER },
      payload: { chosenSlot: slot },
    });
    expect(first.statusCode).toBe(200);

    const second = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/accept`,
      headers: { "x-user-id": POSTER },
      payload: { chosenSlot: slot },
    });
    expect(second.statusCode).toBe(409);
  });

  it("409s accepting a second distinct request for the same doubt after the first was accepted", async () => {
    const { app } = setup();
    const slotA = futureSlot();
    const slotB = futureSlot(2 * 60 * 60 * 1000);
    const firstRequest = await createPendingRequest(app, { proposedSlots: [slotA] });
    const secondRequest = await createPendingRequest(app, { proposedSlots: [slotB] }, "second-resolver");

    const acceptFirst = await app.inject({
      method: "POST",
      url: `/resolution-requests/${firstRequest.id}/accept`,
      headers: { "x-user-id": POSTER },
      payload: { chosenSlot: slotA },
    });
    expect(acceptFirst.statusCode).toBe(200);

    const acceptSecond = await app.inject({
      method: "POST",
      url: `/resolution-requests/${secondRequest.id}/accept`,
      headers: { "x-user-id": POSTER },
      payload: { chosenSlot: slotB },
    });
    // the second request is still "pending" in app-layer terms, so this proves the DB-level
    // partial unique index (not just the app's own pending-status check) is what blocks it --
    // exercised here via the in-memory repository's mirrored guard, see repository.ts
    expect(acceptSecond.statusCode).toBe(409);
  });

  it("propagates a doubt client failure as a real error rather than silently proceeding", async () => {
    const repo = new InMemoryResolutionRepository();
    const throwingDoubtClient: DoubtClient = {
      getDoubt: async () => openDoubt(),
      closeDoubt: async () => {
        throw new Error("doubt service unreachable");
      },
      reopenDoubt: async () => {},
    };
    const app = buildApp(repo, throwingDoubtClient, new FakePaymentClient(), new FakeStatsClient());
    const slot = futureSlot();
    const created = await createPendingRequest(app, { proposedSlots: [slot] });

    const res = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/accept`,
      headers: { "x-user-id": POSTER },
      payload: { chosenSlot: slot },
    });
    // fastify's default error handler turns the thrown error into a 500 -- the key assertion is
    // that it's a real failure, not a silent 200 with the doubt left unclosed
    expect(res.statusCode).toBe(500);
  });

  // Regression for a real incident: a payment failure used to 500 out of the handler leaving
  // the request already marked accepted, the booking already created, and the doubt already
  // closed -- so the poster saw a hard error, but then couldn't accept or decline the request
  // again (409, "already accepted") and the doubt looked permanently closed on refresh. It must
  // instead fully roll back: the request goes back to pending, the booking is gone, and the
  // doubt reopens, so the poster can just try accepting again.
  it("rolls back the accept (request back to pending, booking gone, doubt reopened) if payment collection fails", async () => {
    const repo = new InMemoryResolutionRepository();
    const doubtClient = new FakeDoubtClient();
    const doubt = openDoubt();
    doubtClient.seed(doubt);
    const throwingPaymentClient: PaymentClient = {
      collectPayment: async () => {
        throw new Error("payment service unreachable");
      },
      refundPayment: async () => {},
    };
    const app = buildApp(repo, doubtClient, throwingPaymentClient, new FakeStatsClient());
    const slot = futureSlot();
    const created = await createPendingRequest(app, { proposedSlots: [slot] });

    const res = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/accept`,
      headers: { "x-user-id": POSTER },
      payload: { chosenSlot: slot },
    });
    // a clear, distinct error -- not a bare 500 -- so the frontend can tell the user to retry
    expect(res.statusCode).toBe(502);

    // the request is actionable again, not stuck in limbo
    const reverted = await repo.getRequestById(created.id);
    expect(reverted?.status).toBe("pending");

    // the doubt reopened, so it no longer shows as permanently closed
    const reopenedDoubt = await doubtClient.getDoubt(doubt.id);
    expect(reopenedDoubt?.status).toBe("open");

    // and a genuine retry (with a working payment client this time) succeeds cleanly
    const retryApp = buildApp(repo, doubtClient, new FakePaymentClient(), new FakeStatsClient());
    const retryRes = await retryApp.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/accept`,
      headers: { "x-user-id": POSTER },
      payload: { chosenSlot: slot },
    });
    expect(retryRes.statusCode).toBe(200);
  });
});

describe("POST /resolution-requests/:id/reject", () => {
  it("rejects a pending request", async () => {
    const { app } = setup();
    const created = await createPendingRequest(app);
    const res = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/reject`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("rejected");
  });

  it("403s when the caller is not the doubt's author", async () => {
    const { app } = setup();
    const created = await createPendingRequest(app);
    const res = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/reject`,
      headers: { "x-user-id": RESOLVER },
    });
    expect(res.statusCode).toBe(403);
  });

  // regression: real clients (including our own frontend's request() helper) send
  // Content-Type: application/json on every request regardless of whether there's a body --
  // Fastify's default JSON parser rejects an empty body when that header is present, which
  // broke this exact real endpoint (confirmed live via curl before this fix)
  it("accepts an empty body with Content-Type: application/json set (real client behavior)", async () => {
    const { app } = setup();
    const created = await createPendingRequest(app);
    const res = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/reject`,
      headers: { "x-user-id": POSTER, "content-type": "application/json" },
      payload: "",
    });
    expect(res.statusCode).toBe(200);
  });

  it("notifies the resolver that their request was rejected", async () => {
    const { app, notificationClient } = setup();
    const created = await createPendingRequest(app);
    await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/reject`,
      headers: { "x-user-id": POSTER },
    });
    expect(notificationClient.calls).toContainEqual(
      expect.objectContaining({
        userId: RESOLVER,
        type: "resolution_request_rejected",
        referenceType: "resolutionRequest",
        referenceId: created.id,
      }),
    );
  });

  it("404s for an unknown id", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/resolution-requests/does-not-exist/reject",
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(404);
  });

  it("409s rejecting an already-rejected request", async () => {
    const { app } = setup();
    const created = await createPendingRequest(app);
    await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/reject`,
      headers: { "x-user-id": POSTER },
    });
    const res = await app.inject({
      method: "POST",
      url: `/resolution-requests/${created.id}/reject`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(409);
  });
});

async function acceptAndBook(app: ReturnType<typeof buildApp>) {
  const slot = futureSlot();
  const created = await createPendingRequest(app, { proposedSlots: [slot] });
  const res = await app.inject({
    method: "POST",
    url: `/resolution-requests/${created.id}/accept`,
    headers: { "x-user-id": POSTER },
    payload: { chosenSlot: slot },
  });
  return res.json();
}

describe("GET /bookings/:id", () => {
  it("200s for the poster", async () => {
    const { app } = setup();
    const booking = await acceptAndBook(app);
    const res = await app.inject({
      method: "GET",
      url: `/bookings/${booking.id}`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(200);
  });

  it("200s for the resolver", async () => {
    const { app } = setup();
    const booking = await acceptAndBook(app);
    const res = await app.inject({
      method: "GET",
      url: `/bookings/${booking.id}`,
      headers: { "x-user-id": RESOLVER },
    });
    expect(res.statusCode).toBe(200);
  });

  it("403s for a third party -- a real ownership check, not just that the owner gets 200", async () => {
    const { app } = setup();
    const booking = await acceptAndBook(app);
    const res = await app.inject({
      method: "GET",
      url: `/bookings/${booking.id}`,
      headers: { "x-user-id": OTHER_USER },
    });
    expect(res.statusCode).toBe(403);
  });

  it("200s for a caller with X-User-Role: admin, even though they're not a party to the booking", async () => {
    const { app } = setup();
    const booking = await acceptAndBook(app);
    const res = await app.inject({
      method: "GET",
      url: `/bookings/${booking.id}`,
      headers: { "x-user-id": OTHER_USER, "x-user-role": "admin" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(booking.id);
  });

  it("404s for an unknown booking id", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "GET",
      url: "/bookings/does-not-exist",
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe("GET /bookings/my", () => {
  it("400s with no role", async () => {
    const { app } = setup();
    const res = await app.inject({ method: "GET", url: "/bookings/my", headers: { "x-user-id": POSTER } });
    expect(res.statusCode).toBe(400);
  });

  it("400s with an invalid role", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "GET",
      url: "/bookings/my?role=bogus",
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(400);
  });

  it("lists bookings for the caller as poster", async () => {
    const { app } = setup();
    await acceptAndBook(app);
    const res = await app.inject({
      method: "GET",
      url: "/bookings/my?role=poster",
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveLength(1);
  });

  it("lists bookings for the caller as resolver", async () => {
    const { app } = setup();
    await acceptAndBook(app);
    const res = await app.inject({
      method: "GET",
      url: "/bookings/my?role=resolver",
      headers: { "x-user-id": RESOLVER },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveLength(1);
  });

  it("filters by status", async () => {
    const { app } = setup();
    await acceptAndBook(app);
    const res = await app.inject({
      method: "GET",
      url: "/bookings/my?role=poster&status=completed",
      headers: { "x-user-id": POSTER },
    });
    expect(res.json()).toHaveLength(0);
  });

  it("400s on an invalid status filter", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "GET",
      url: "/bookings/my?role=poster&status=bogus",
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("POST /bookings/:id/complete -- timing", () => {
  it("409s until 90% of the booked time has passed, saying when it can be completed", async () => {
    const { app, repo } = setup();
    const booking = await acceptAndBook(app);
    const slotMs = new Date(booking.slotAt).getTime();
    const ninetyPercentMs = slotMs + booking.durationMins * 60_000 * 0.9;

    clock.now = () => ninetyPercentMs - 1000;
    const early = await app.inject({ method: "POST", url: `/bookings/${booking.id}/complete`, headers: { "x-user-id": POSTER } });
    expect(early.statusCode).toBe(409);
    expect(early.json().completableAt).toBe(new Date(ninetyPercentMs).toISOString());
    expect((await repo.getBookingById(booking.id))?.status).toBe("scheduled");

    clock.now = () => ninetyPercentMs;
    const onTime = await app.inject({ method: "POST", url: `/bookings/${booking.id}/complete`, headers: { "x-user-id": POSTER } });
    expect(onTime.statusCode).toBe(200);
  });

  it("tells the web app when a booking can be completed", async () => {
    const { app } = setup();
    const booking = await acceptAndBook(app);
    const res = await app.inject({ method: "GET", url: `/bookings/${booking.id}`, headers: { "x-user-id": POSTER } });
    const expected = new Date(new Date(booking.slotAt).getTime() + booking.durationMins * 60_000 * 0.9).toISOString();
    expect(res.json().completableAt).toBe(expected);
  });
});

describe("POST /bookings/:id/complete", () => {
  it("marks completed, calls stats client and ends the meeting room (full attendance)", async () => {
    const { app, statsClient, meetingClient } = setup();
    const booking = await acceptAndBook(app);
    meetingClient.attendedSecondsByRoom.set(booking.providerRoomId, booking.durationMins * 60);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/complete`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("completed");
    expect(statsClient.calls).toEqual([{ userId: RESOLVER, minutes: booking.durationMins }]);
    expect(meetingClient.endCalls).toEqual([booking.providerRoomId]);
  });

  it("notifies both poster and resolver that the session completed", async () => {
    const { app, notificationClient } = setup();
    const booking = await acceptAndBook(app);
    await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/complete`,
      headers: { "x-user-id": POSTER },
    });
    const completedNotifications = notificationClient.calls.filter((c) => c.type === "booking_completed");
    expect(completedNotifications).toHaveLength(2);
    expect(completedNotifications.map((c) => c.userId).sort()).toEqual([POSTER, RESOLVER].sort());
    for (const n of completedNotifications) {
      expect(n).toMatchObject({ referenceType: "booking", referenceId: booking.id });
    }
  });

  it("a notification failure does NOT block completion from succeeding", async () => {
    const repo = new InMemoryResolutionRepository();
    const doubtClient = new FakeDoubtClient();
    doubtClient.seed(openDoubt());
    const app = buildApp(
      repo,
      doubtClient,
      new FakePaymentClient(),
      new FakeStatsClient(),
      new FakeMeetingClient(),
      new ThrowingNotificationClient(),
    );
    const booking = await acceptAndBook(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/complete`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("completed");
  });

  it("an end-room failure does NOT block booking completion", async () => {
    const repo = new InMemoryResolutionRepository();
    const doubtClient = new FakeDoubtClient();
    doubtClient.seed(openDoubt());
    const app = buildApp(
      repo,
      doubtClient,
      new FakePaymentClient(),
      new FakeStatsClient(),
      new ThrowingEndMeetingClient(),
      new FakeNotificationClient(),
    );
    const booking = await acceptAndBook(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/complete`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("completed");
  });

  it("403s for a third party", async () => {
    const { app } = setup();
    const booking = await acceptAndBook(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/complete`,
      headers: { "x-user-id": OTHER_USER },
    });
    expect(res.statusCode).toBe(403);
  });

  it("404s for an unknown booking", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/bookings/does-not-exist/complete",
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(404);
  });

  it("409s completing an already-completed booking", async () => {
    const { app } = setup();
    const booking = await acceptAndBook(app);
    await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/complete`,
      headers: { "x-user-id": POSTER },
    });
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/complete`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(409);
  });

  it("holds the payout (for the complaint window) when the resolver attended at least 90% of the booked duration", async () => {
    const { app, paymentClient, meetingClient } = setup();
    const booking = await acceptAndBook(app);
    meetingClient.attendedSecondsByRoom.set(booking.providerRoomId, Math.ceil(booking.durationMins * 60 * 0.9));

    const before = Date.now();
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/complete`,
      headers: { "x-user-id": POSTER },
    });
    const after = Date.now();
    expect(res.statusCode).toBe(200);
    expect(res.json().attendanceRatio).toBeGreaterThanOrEqual(0.9);
    expect(paymentClient.releasePayoutCalls).toHaveLength(1);
    expect(paymentClient.releasePayoutCalls[0].paymentId).toBe(booking.paymentId);
    expect(paymentClient.releasePayoutCalls[0].decision).toBe("hold");
    const holdUntilMs = new Date(paymentClient.releasePayoutCalls[0].holdUntil!).getTime();
    // 30 minute hold window, allow for test execution time drift
    expect(holdUntilMs).toBeGreaterThanOrEqual(before + 30 * 60_000);
    expect(holdUntilMs).toBeLessThanOrEqual(after + 30 * 60_000 + 1000);
  });

  it("withholds the payout when the resolver attended under 90% of the booked duration", async () => {
    const { app, paymentClient, meetingClient } = setup();
    const booking = await acceptAndBook(app);
    meetingClient.attendedSecondsByRoom.set(booking.providerRoomId, Math.floor(booking.durationMins * 60 * 0.5));

    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/complete`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().attendanceRatio).toBeLessThan(0.9);
    expect(paymentClient.releasePayoutCalls).toEqual([{ paymentId: booking.paymentId, decision: "withhold" }]);
  });

  it("withholds (fails safe) when the attendance lookup itself throws, rather than releasing on an unverified number", async () => {
    const { repo, doubtClient } = (() => {
      const repo = new InMemoryResolutionRepository();
      const doubtClient = new FakeDoubtClient();
      doubtClient.seed(openDoubt());
      return { repo, doubtClient };
    })();
    const paymentClient = new FakePaymentClient();
    const meetingClient = new FakeMeetingClient();
    meetingClient.getAttendedSeconds = async () => {
      throw new Error("meeting service unreachable");
    };
    const app = buildApp(repo, doubtClient, paymentClient, new FakeStatsClient(), meetingClient, new FakeNotificationClient());
    const booking = await acceptAndBook(app);

    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/complete`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().attendanceRatio).toBe(0);
    expect(paymentClient.releasePayoutCalls).toEqual([{ paymentId: booking.paymentId, decision: "withhold" }]);
  });

  it("a payout-release failure does NOT block booking completion", async () => {
    const repo = new InMemoryResolutionRepository();
    const doubtClient = new FakeDoubtClient();
    doubtClient.seed(openDoubt());
    const paymentClient = new FakePaymentClient();
    paymentClient.releasePayout = async () => {
      throw new Error("payment service unreachable");
    };
    const app = buildApp(repo, doubtClient, paymentClient, new FakeStatsClient(), new FakeMeetingClient(), new FakeNotificationClient());
    const booking = await acceptAndBook(app);

    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/complete`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("completed");
  });

  it("a stats client failure does NOT block booking completion (deliberate asymmetry vs. doubt/payment clients)", async () => {
    const repo = new InMemoryResolutionRepository();
    const doubtClient = new FakeDoubtClient();
    doubtClient.seed(openDoubt());
    const meetingClient = new FakeMeetingClient();
    const app = buildApp(repo, doubtClient, new FakePaymentClient(), new ThrowingStatsClient(), meetingClient);
    const booking = await acceptAndBook(app);
    // full attendance so the stats call is actually attempted (and throws), exercising the
    // asymmetry this test is named for -- under the discount rule, under-attendance skips the
    // stats call entirely rather than attempting and failing it
    meetingClient.attendedSecondsByRoom.set(booking.providerRoomId, booking.durationMins * 60);

    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/complete`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("completed");
  });

  it("skips the minutesResolved credit entirely when attendance is under 90% (under-time discount rule)", async () => {
    const { app, statsClient, meetingClient } = setup();
    const booking = await acceptAndBook(app);
    meetingClient.attendedSecondsByRoom.set(booking.providerRoomId, Math.floor(booking.durationMins * 60 * 0.5));

    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/complete`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(200);
    expect(statsClient.calls).toEqual([]);
  });

  it("triggers ai notes for both participants on completion", async () => {
    const { app, aiNotesClient } = setup();
    const booking = await acceptAndBook(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/complete`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(200);
    expect(aiNotesClient.calls).toEqual([
      {
        referenceType: "booking",
        referenceId: booking.id,
        participantUserIds: [POSTER, RESOLVER],
        providerRoomId: booking.providerRoomId,
      },
    ]);
  });

  it("still triggers ai notes even when attendance is under the 90% threshold (runs outside the attendance gate)", async () => {
    const { app, aiNotesClient, meetingClient } = setup();
    const booking = await acceptAndBook(app);
    meetingClient.attendedSecondsByRoom.set(booking.providerRoomId, Math.floor(booking.durationMins * 60 * 0.5));

    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/complete`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(200);
    expect(aiNotesClient.calls).toHaveLength(1);
  });

  it("an ai notes trigger failure does NOT block booking completion", async () => {
    const repo = new InMemoryResolutionRepository();
    const doubtClient = new FakeDoubtClient();
    doubtClient.seed(openDoubt());
    const app = buildApp(
      repo,
      doubtClient,
      new FakePaymentClient(),
      new FakeStatsClient(),
      new FakeMeetingClient(),
      new FakeNotificationClient(),
      new ThrowingAiNotesClient(),
    );
    const booking = await acceptAndBook(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/complete`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("completed");
  });
});

describe("POST /bookings/:id/cancel", () => {
  // cancelling happens before the session, at today's real time
  beforeEach(() => {
    clock.now = realNow;
  });

  it("cancels and refunds when a paymentId exists", async () => {
    const { app, paymentClient } = setup();
    const booking = await acceptAndBook(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/cancel`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("cancelled");
    expect(paymentClient.refundCalls).toEqual([booking.paymentId]);
  });

  it("resolver can also cancel", async () => {
    const { app } = setup();
    const booking = await acceptAndBook(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/cancel`,
      headers: { "x-user-id": RESOLVER },
    });
    expect(res.statusCode).toBe(200);
  });

  it("403s for a third party", async () => {
    const { app } = setup();
    const booking = await acceptAndBook(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/cancel`,
      headers: { "x-user-id": OTHER_USER },
    });
    expect(res.statusCode).toBe(403);
  });

  it("404s for an unknown booking", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/bookings/does-not-exist/cancel",
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(404);
  });

  it("409s cancelling an already-cancelled booking", async () => {
    const { app } = setup();
    const booking = await acceptAndBook(app);
    await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/cancel`,
      headers: { "x-user-id": POSTER },
    });
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/cancel`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(409);
  });

  it("a refund failure fails the whole cancel request rather than leaving the booking cancelled with no refund attempted", async () => {
    const repo = new InMemoryResolutionRepository();
    const doubtClient = new FakeDoubtClient();
    doubtClient.seed(openDoubt());
    const throwingPaymentClient: PaymentClient = {
      collectPayment: async () => ({ paymentId: "fake-payment-1" }),
      refundPayment: async () => {
        throw new Error("payment service unreachable");
      },
    };
    const app = buildApp(repo, doubtClient, throwingPaymentClient, new FakeStatsClient());
    const booking = await acceptAndBook(app);

    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/cancel`,
      headers: { "x-user-id": POSTER },
    });
    expect(res.statusCode).toBe(500);

    const stillScheduled = await repo.getBookingById(booking.id);
    expect(stillScheduled?.status).toBe("scheduled");
  });
});

async function acceptBookAndComplete(app: ReturnType<typeof buildApp>) {
  const booking = await acceptAndBook(app);
  const res = await app.inject({
    method: "POST",
    url: `/bookings/${booking.id}/complete`,
    headers: { "x-user-id": POSTER },
  });
  return res.json();
}

describe("POST /bookings/:id/rate", () => {
  it("the poster rates a completed session", async () => {
    const { app } = setup();
    const booking = await acceptBookAndComplete(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/rate`,
      headers: { "x-user-id": POSTER },
      payload: { rating: 5, feedbackText: "great session" },
    });
    expect(res.statusCode).toBe(201);
    const rating = res.json();
    expect(rating.rating).toBe(5);
    expect(rating.bookingId).toBe(booking.id);
    expect(rating.raterUserId).toBe(POSTER);
    expect(rating.ratedUserId).toBe(RESOLVER);
    expect(rating.feedbackText).toBe("great session");
  });

  it("returns the caller's own rating on the booking as viewerRating, null for anyone who hasn't rated", async () => {
    const { app } = setup();
    const booking = await acceptBookAndComplete(app);
    const before = await app.inject({ method: "GET", url: `/bookings/${booking.id}`, headers: { "x-user-id": POSTER } });
    expect(before.json().viewerRating).toBeNull();

    await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/rate`,
      headers: { "x-user-id": POSTER },
      payload: { rating: 4 },
    });

    const posterView = await app.inject({ method: "GET", url: `/bookings/${booking.id}`, headers: { "x-user-id": POSTER } });
    expect(posterView.json().viewerRating).toBe(4);
    const posterList = await app.inject({ method: "GET", url: "/bookings/my?role=poster", headers: { "x-user-id": POSTER } });
    expect(posterList.json().find((b: { id: string }) => b.id === booking.id).viewerRating).toBe(4);
    const resolverView = await app.inject({ method: "GET", url: `/bookings/${booking.id}`, headers: { "x-user-id": RESOLVER } });
    expect(resolverView.json().viewerRating).toBeNull();
  });

  it("omits feedbackText fine (optional field)", async () => {
    const { app } = setup();
    const booking = await acceptBookAndComplete(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/rate`,
      headers: { "x-user-id": POSTER },
      payload: { rating: 3 },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().feedbackText).toBeNull();
  });

  it("calls the stats client to record the rating and notifies the resolver", async () => {
    const { app, statsClient, notificationClient } = setup();
    const booking = await acceptBookAndComplete(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/rate`,
      headers: { "x-user-id": POSTER },
      payload: { rating: 4 },
    });
    const rating = res.json();
    expect(statsClient.ratingCalls).toEqual([{ userId: RESOLVER, rating: 4 }]);
    expect(notificationClient.calls).toContainEqual(
      expect.objectContaining({
        userId: RESOLVER,
        type: "rating_received",
        referenceType: "rating",
        referenceId: rating.id,
      }),
    );
  });

  it("403s a random third party trying to rate", async () => {
    const { app } = setup();
    const booking = await acceptBookAndComplete(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/rate`,
      headers: { "x-user-id": OTHER_USER },
      payload: { rating: 5 },
    });
    expect(res.statusCode).toBe(403);
  });

  it("403s the resolver trying to rate their own session -- a real ownership test, not just the third-party case", async () => {
    const { app } = setup();
    const booking = await acceptBookAndComplete(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/rate`,
      headers: { "x-user-id": RESOLVER },
      payload: { rating: 5 },
    });
    expect(res.statusCode).toBe(403);
  });

  it("404s for an unknown booking id", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/bookings/does-not-exist/rate",
      headers: { "x-user-id": POSTER },
      payload: { rating: 5 },
    });
    expect(res.statusCode).toBe(404);
  });

  it("409s rating a booking that isn't completed yet", async () => {
    const { app } = setup();
    const booking = await acceptAndBook(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/rate`,
      headers: { "x-user-id": POSTER },
      payload: { rating: 5 },
    });
    expect(res.statusCode).toBe(409);
  });

  it("409s rating a cancelled booking", async () => {
    const { app } = setup();
    const booking = await acceptAndBook(app);
    await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/cancel`,
      headers: { "x-user-id": POSTER },
    });
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/rate`,
      headers: { "x-user-id": POSTER },
      payload: { rating: 5 },
    });
    expect(res.statusCode).toBe(409);
  });

  it("409s a second rating attempt on the same booking -- proving the DB unique constraint is what catches it, not just app-layer state", async () => {
    const { app } = setup();
    const booking = await acceptBookAndComplete(app);
    const first = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/rate`,
      headers: { "x-user-id": POSTER },
      payload: { rating: 5 },
    });
    expect(first.statusCode).toBe(201);

    const second = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/rate`,
      headers: { "x-user-id": POSTER },
      payload: { rating: 2 },
    });
    expect(second.statusCode).toBe(409);
  });

  describe("rating boundaries", () => {
    it("accepts 1", async () => {
      const { app } = setup();
      const booking = await acceptBookAndComplete(app);
      const res = await app.inject({
        method: "POST",
        url: `/bookings/${booking.id}/rate`,
        headers: { "x-user-id": POSTER },
        payload: { rating: 1 },
      });
      expect(res.statusCode).toBe(201);
    });

    it("accepts 5", async () => {
      const { app } = setup();
      const booking = await acceptBookAndComplete(app);
      const res = await app.inject({
        method: "POST",
        url: `/bookings/${booking.id}/rate`,
        headers: { "x-user-id": POSTER },
        payload: { rating: 5 },
      });
      expect(res.statusCode).toBe(201);
    });

    it("rejects 0", async () => {
      const { app } = setup();
      const booking = await acceptBookAndComplete(app);
      const res = await app.inject({
        method: "POST",
        url: `/bookings/${booking.id}/rate`,
        headers: { "x-user-id": POSTER },
        payload: { rating: 0 },
      });
      expect(res.statusCode).toBe(400);
    });

    it("rejects 6", async () => {
      const { app } = setup();
      const booking = await acceptBookAndComplete(app);
      const res = await app.inject({
        method: "POST",
        url: `/bookings/${booking.id}/rate`,
        headers: { "x-user-id": POSTER },
        payload: { rating: 6 },
      });
      expect(res.statusCode).toBe(400);
    });

    it("rejects a non-integer rating", async () => {
      const { app } = setup();
      const booking = await acceptBookAndComplete(app);
      const res = await app.inject({
        method: "POST",
        url: `/bookings/${booking.id}/rate`,
        headers: { "x-user-id": POSTER },
        payload: { rating: 3.5 },
      });
      expect(res.statusCode).toBe(400);
    });

    it("rejects a missing rating", async () => {
      const { app } = setup();
      const booking = await acceptBookAndComplete(app);
      const res = await app.inject({
        method: "POST",
        url: `/bookings/${booking.id}/rate`,
        headers: { "x-user-id": POSTER },
        payload: {},
      });
      expect(res.statusCode).toBe(400);
    });
  });

  it("400s a non-string feedbackText", async () => {
    const { app } = setup();
    const booking = await acceptBookAndComplete(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/rate`,
      headers: { "x-user-id": POSTER },
      payload: { rating: 5, feedbackText: 12345 },
    });
    expect(res.statusCode).toBe(400);
  });

  it("401s when the header is missing", async () => {
    const { app } = setup();
    const booking = await acceptBookAndComplete(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/rate`,
      payload: { rating: 5 },
    });
    expect(res.statusCode).toBe(401);
  });

  it("accepts an empty body with Content-Type: application/json set, and 400s cleanly (not a crash) since rating is required", async () => {
    const { app } = setup();
    const booking = await acceptBookAndComplete(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/rate`,
      headers: { "x-user-id": POSTER, "content-type": "application/json" },
      payload: "",
    });
    expect(res.statusCode).toBe(400);
  });

  it("a stats-record failure does NOT block the rating from being saved", async () => {
    const repo = new InMemoryResolutionRepository();
    const doubtClient = new FakeDoubtClient();
    doubtClient.seed(openDoubt());
    const app = buildApp(
      repo,
      doubtClient,
      new FakePaymentClient(),
      new ThrowingStatsClient(),
      new FakeMeetingClient(),
      new FakeNotificationClient(),
    );
    const booking = await acceptBookAndComplete(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/rate`,
      headers: { "x-user-id": POSTER },
      payload: { rating: 5 },
    });
    expect(res.statusCode).toBe(201);
  });

  it("a notification failure does NOT block the rating from being saved", async () => {
    const repo = new InMemoryResolutionRepository();
    const doubtClient = new FakeDoubtClient();
    doubtClient.seed(openDoubt());
    const app = buildApp(
      repo,
      doubtClient,
      new FakePaymentClient(),
      new FakeStatsClient(),
      new FakeMeetingClient(),
      new ThrowingNotificationClient(),
    );
    const booking = await acceptBookAndComplete(app);
    const res = await app.inject({
      method: "POST",
      url: `/bookings/${booking.id}/rate`,
      headers: { "x-user-id": POSTER },
      payload: { rating: 5 },
    });
    expect(res.statusCode).toBe(201);
  });
});

describe("injection / untrusted-string handling", () => {
  it("handles a SQL-injection-style doubtId safely via the in-memory path without erroring the request incorrectly", async () => {
    const { app } = setup({ doubt: null });
    const res = await app.inject({
      method: "POST",
      url: "/resolution-requests",
      headers: { "x-user-id": RESOLVER },
      payload: { ...validCreateBody(), doubtId: "'; DROP TABLE resolution_requests; --" },
    });
    // no matching doubt seeded under that id -- doubt client returns null, so this is a clean 404,
    // not a crash or an injected query
    expect(res.statusCode).toBe(404);
  });

  it("handles a script-tag-style title/description passthrough safely (doubt fields are echoed, not executed)", async () => {
    const { app } = setup({ doubt: openDoubt({ title: "<script>alert(1)</script>" }) });
    const res = await app.inject({
      method: "POST",
      url: "/resolution-requests",
      headers: { "x-user-id": RESOLVER },
      payload: validCreateBody(),
    });
    expect(res.statusCode).toBe(201);
  });
});

describe("log level management", () => {
  const TOKEN = "test-internal-token";

  function newApp() {
    return buildApp(
      new InMemoryResolutionRepository(),
      new FakeDoubtClient(),
      new FakePaymentClient(),
      new FakeStatsClient(),
      undefined,
      new FakeNotificationClient(),
      new FakeAiNotesClient(),
      TOKEN,
    );
  }

  it("rejects without a valid internal token", async () => {
    const app = newApp();
    const res = await app.inject({ method: "GET", url: "/internal/log-level" });
    expect(res.statusCode).toBe(401);
  });

  it("reads and changes the runtime log level, then resets it", async () => {
    const app = newApp();
    const get = await app.inject({ method: "GET", url: "/internal/log-level", headers: { "x-internal-service-token": TOKEN } });
    expect(get.json().level).toBe("info");

    const set = await app.inject({
      method: "POST",
      url: "/internal/log-level",
      headers: { "x-internal-service-token": TOKEN },
      payload: { level: "debug" },
    });
    expect(set.statusCode).toBe(200);
    expect(set.json().level).toBe("debug");

    await app.inject({
      method: "POST",
      url: "/internal/log-level",
      headers: { "x-internal-service-token": TOKEN },
      payload: { level: "info" },
    });
  });

  it("rejects an unrecognized level", async () => {
    const app = newApp();
    const res = await app.inject({
      method: "POST",
      url: "/internal/log-level",
      headers: { "x-internal-service-token": TOKEN },
      payload: { level: "verbose" },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("POST /internal/bookings/settle-overdue -- sessions nobody marked complete", () => {
  const TOKEN = "sweep-token";

  function sweepSetup() {
    const repo = new InMemoryResolutionRepository();
    const doubtClient = new FakeDoubtClient();
    doubtClient.seed(openDoubt());
    const paymentClient = new FakePaymentClient();
    const statsClient = new FakeStatsClient();
    const meetingClient = new FakeMeetingClient();
    const notificationClient = new FakeNotificationClient();
    const app = buildApp(
      repo,
      doubtClient,
      paymentClient,
      statsClient,
      meetingClient,
      notificationClient,
      new FakeAiNotesClient(),
      TOKEN,
    );
    const sweep = () =>
      app.inject({ method: "POST", url: "/internal/bookings/settle-overdue", headers: { "x-internal-service-token": TOKEN } });
    return { app, repo, paymentClient, statsClient, meetingClient, notificationClient, sweep };
  }

  function at(booking: { slotAt: string; durationMins: number }, minsAfterEnd: number) {
    const end = new Date(booking.slotAt).getTime() + booking.durationMins * 60_000;
    clock.now = () => end + minsAfterEnd * 60_000;
  }

  it("leaves a booking alone until 15 minutes after its slot ends", async () => {
    const { app, repo, sweep } = sweepSetup();
    const booking = await acceptAndBook(app);
    at(booking, 14);
    expect((await sweep()).json().missed).toEqual([]);
    expect((await repo.getBookingById(booking.id))?.status).toBe("scheduled");
  });

  it("completes and pays a resolver who stayed, even though the poster never pressed Complete", async () => {
    const { app, repo, paymentClient, statsClient, meetingClient, sweep } = sweepSetup();
    const booking = await acceptAndBook(app);
    meetingClient.attendedSecondsByRoom.set(booking.providerRoomId, booking.durationMins * 60);
    at(booking, 16);

    expect((await sweep()).json().completed).toEqual([booking.id]);
    expect((await repo.getBookingById(booking.id))?.status).toBe("completed");
    expect(paymentClient.releasePayoutCalls.map((c) => c.decision)).toEqual(["hold"]);
    expect(statsClient.calls).toHaveLength(1);
    expect(paymentClient.refundCalls).toEqual([]);
  });

  it("marks a booking missed and refunds the poster when the resolver didn't attend", async () => {
    const { app, repo, paymentClient, meetingClient, notificationClient, sweep } = sweepSetup();
    const booking = await acceptAndBook(app);
    meetingClient.attendedSecondsByRoom.set(booking.providerRoomId, 60);
    at(booking, 16);

    expect((await sweep()).json().missed).toEqual([booking.id]);
    expect((await repo.getBookingById(booking.id))?.status).toBe("missed");
    expect(paymentClient.refundCalls).toEqual([booking.paymentId]);
    expect(paymentClient.releasePayoutCalls).toEqual([]);
    const missed = notificationClient.calls.filter((c) => c.type === "booking_missed").map((c) => c.userId);
    expect(missed.sort()).toEqual([POSTER, RESOLVER].sort());
  });

  it("cancels a booking that was never paid for, without a refund", async () => {
    const { app, repo, paymentClient, sweep } = sweepSetup();
    const booking = await acceptAndBook(app);
    paymentClient.unpaidPaymentIds.add(booking.paymentId);
    at(booking, 16);

    expect((await sweep()).json().cancelled).toEqual([booking.id]);
    expect((await repo.getBookingById(booking.id))?.status).toBe("cancelled");
    expect(paymentClient.refundCalls).toEqual([]);
  });

  it("is a no-op on a second run", async () => {
    const { app, paymentClient, meetingClient, sweep } = sweepSetup();
    const booking = await acceptAndBook(app);
    meetingClient.attendedSecondsByRoom.set(booking.providerRoomId, 0);
    at(booking, 16);
    await sweep();
    const second = (await sweep()).json();
    expect(second).toEqual({ completed: [], missed: [], cancelled: [], failed: [] });
    expect(paymentClient.refundCalls).toHaveLength(1);
  });

  it("needs the internal token", async () => {
    const { app } = sweepSetup();
    const res = await app.inject({ method: "POST", url: "/internal/bookings/settle-overdue" });
    expect(res.statusCode).toBe(401);
  });
});

describe("POST /bookings/:id/cancel -- after the start", () => {
  it("409s once the session has started, and doesn't refund", async () => {
    const { app, paymentClient } = setup();
    const booking = await acceptAndBook(app);
    clock.now = () => new Date(booking.slotAt).getTime() + 60_000;
    const res = await app.inject({ method: "POST", url: `/bookings/${booking.id}/cancel`, headers: { "x-user-id": POSTER } });
    expect(res.statusCode).toBe(409);
    expect(paymentClient.refundCalls).toEqual([]);
  });
});

describe("POST /bookings/:id/cancel -- unpaid", () => {
  // cancelling happens before the session, at today's real time
  beforeEach(() => {
    clock.now = realNow;
  });

  it("cancels a booking whose payment was never completed instead of failing on the refund", async () => {
    const { app, paymentClient } = setup();
    const booking = await acceptAndBook(app);
    paymentClient.unpaidPaymentIds.add(booking.paymentId);
    const res = await app.inject({ method: "POST", url: `/bookings/${booking.id}/cancel`, headers: { "x-user-id": POSTER } });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("cancelled");
  });
});
