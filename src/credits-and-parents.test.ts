import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { clock } from "./clock.js";
import { FakeDoubtClient } from "./doubts/client.js";
import { FakePaymentClient } from "./payments/client.js";
import { FakeStatsClient } from "./stats/client.js";
import { FakeMeetingClient } from "./meetings/client.js";
import { FakeNotificationClient } from "./notifications/client.js";
import { FakeAiNotesClient } from "./ai-notes/client.js";
import { FakeUserClient } from "./users/client.js";
import { InMemoryResolutionRepository } from "./resolution/repository.js";

const POSTER = "11111111-1111-1111-1111-111111111111";
const RESOLVER = "22222222-2222-2222-2222-222222222222";
const PARENT = "55555555-5555-5555-5555-555555555555";
const DOUBT_ID = "44444444-4444-4444-4444-444444444444";
const TOKEN = "internal";

const realNow = clock.now;
beforeEach(() => {
  clock.now = () => Date.now() + 7 * 24 * 60 * 60 * 1000;
});
afterEach(() => {
  clock.now = realNow;
});

function setup() {
  const doubtClient = new FakeDoubtClient();
  doubtClient.seed({
    id: DOUBT_ID,
    authorUserId: POSTER,
    title: "why does this integral diverge",
    description: null,
    expertiseLevelIds: ["l"],
    status: "open",
    createdAt: new Date().toISOString(),
  });
  const paymentClient = new FakePaymentClient();
  const notificationClient = new FakeNotificationClient();
  const userClient = new FakeUserClient();
  userClient.usersById.set(POSTER, { id: POSTER, name: "Asha" });
  const app = buildApp(
    new InMemoryResolutionRepository(),
    doubtClient,
    paymentClient,
    new FakeStatsClient(),
    new FakeMeetingClient(),
    notificationClient,
    new FakeAiNotesClient(),
    TOKEN,
    userClient,
  );
  return { app, paymentClient, notificationClient, userClient };
}

async function offerAndAccept(app: ReturnType<typeof setup>["app"], body: Record<string, unknown>) {
  const slot = new Date(Date.now() + 3600_000).toISOString();
  const created = await app.inject({
    method: "POST",
    url: "/resolution-requests",
    headers: { "x-user-id": RESOLVER },
    payload: { doubtId: DOUBT_ID, durationMins: 20, proposedSlots: [slot], ...body },
  });
  const accepted = await app.inject({
    method: "POST",
    url: `/resolution-requests/${created.json().id}/accept`,
    headers: { "x-user-id": POSTER },
    payload: { chosenSlot: slot },
  });
  return { created, accepted };
}

describe("teach-to-learn offers", () => {
  it("prices a credits offer at one credit per minute and collects in credits", async () => {
    const { app, paymentClient } = setup();
    const { created, accepted } = await offerAndAccept(app, { paymentMethod: "credits", amountCents: 999999 });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ paymentMethod: "credits", amountCents: 20 });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().paymentMethod).toBe("credits");
    expect(paymentClient.collectCalls[0]).toMatchObject({ amountCents: 20, currency: "CREDITS" });
  });

  it("keeps rupee offers as they were", async () => {
    const { app, paymentClient } = setup();
    const { created } = await offerAndAccept(app, { amountCents: 5000 });
    expect(created.json().paymentMethod).toBe("money");
    expect(paymentClient.collectCalls[0]).toMatchObject({ amountCents: 5000, currency: "INR" });
  });

  it("rejects an unknown payment method", async () => {
    const { app } = setup();
    const { created } = await offerAndAccept(app, { paymentMethod: "gold", amountCents: 1 });
    expect(created.statusCode).toBe(400);
  });
});

describe("parent alerts", () => {
  it("tells linked parents when their child books a session", async () => {
    const { app, notificationClient, userClient } = setup();
    userClient.parentsByChild.set(POSTER, [PARENT]);
    await offerAndAccept(app, { amountCents: 5000 });
    const alert = notificationClient.calls.find((c) => c.userId === PARENT);
    expect(alert).toMatchObject({ type: "child_booking_confirmed", title: "Asha booked a session" });
    expect(alert?.body).toContain("₹50");
  });

  it("sends nothing extra when no parent is linked", async () => {
    const { app, notificationClient } = setup();
    await offerAndAccept(app, { amountCents: 5000 });
    expect(notificationClient.calls.some((c) => c.type === "child_booking_confirmed")).toBe(false);
  });

  it("still books the session when the parent lookup fails", async () => {
    const { app, userClient } = setup();
    userClient.parentIdsOf = async () => {
      throw new Error("user-service down");
    };
    const { accepted } = await offerAndAccept(app, { amountCents: 5000 });
    expect(accepted.statusCode).toBe(200);
  });
});

describe("GET /internal/users/:id/bookings", () => {
  it("lists a learner's recent sessions with doubt titles", async () => {
    const { app } = setup();
    await offerAndAccept(app, { paymentMethod: "credits" });
    const res = await app.inject({ method: "GET", url: `/internal/users/${POSTER}/bookings?limit=5`, headers: { "x-internal-service-token": TOKEN } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      expect.objectContaining({ durationMins: 20, amountCents: 20, paymentMethod: "credits", status: "scheduled", doubtTitle: "why does this integral diverge" }),
    ]);
  });

  it("needs the internal token", async () => {
    const { app } = setup();
    const res = await app.inject({ method: "GET", url: `/internal/users/${POSTER}/bookings` });
    expect(res.statusCode).toBe(401);
  });
});

describe("GET /internal/bookings/:id", () => {
  it("returns the booking's people, room and status to other services only", async () => {
    const { app } = setup();
    const { accepted } = await offerAndAccept(app, { amountCents: 5000 });
    const id = accepted.json().id;
    const res = await app.inject({ method: "GET", url: `/internal/bookings/${id}`, headers: { "x-internal-service-token": TOKEN } });
    expect(res.json()).toMatchObject({ id, posterUserId: POSTER, resolverUserId: RESOLVER, doubtId: DOUBT_ID, status: "scheduled", completedAt: null });
    expect((await app.inject({ method: "GET", url: `/internal/bookings/${id}` })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/internal/bookings/missing", headers: { "x-internal-service-token": TOKEN } })).statusCode).toBe(404);
  });
});
