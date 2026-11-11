import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { bootstrapAccount, findCurrentUser, updateProfile } from "../../src/services/account";
import { deleteAccountData } from "../../src/services/account-lifecycle";
import { createSpaceWithOwner } from "../../src/services/spaces";
import { syncSpaceData, type SpaceSyncPayload } from "../../src/services/space-sync";
import { buildChanges, buildSnapshot } from "../../src/services/sync-snapshot";
import { savingsGoals, spaceMembers, transactions } from "../../src/db/schema";
import { cleanupTestUsers, createTestUser, testDb } from "./harness";

/**
 * Metas de ahorro sincronizadas (`savingsGoals` en el lote y `savingsGoalId`
 * en cada movimiento). Contrato: `SAVINGS_GOALS_SYNC_2026-11-11.md`.
 * T0 < T1 < T2 < T3. Todo con datos ficticios.
 */
const db = testDb();
afterAll(cleanupTestUsers);

const T0 = "2026-11-01T08:00:00.000Z";
const T1 = "2026-11-01T09:00:00.000Z";
const T2 = "2026-11-01T10:00:00.000Z";
const T3 = "2026-11-01T11:00:00.000Z";
const GOAL = (n: number) => `f1000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const TX = (n: number) => `f2000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function space(label: string, countryCode?: "VE") {
  const userId = await createTestUser(db, label);
  const currentUser = await findCurrentUser(db, userId);
  await bootstrapAccount(db, currentUser!, "Europe/Madrid");
  if (countryCode) await updateProfile(db, userId, { countryCode });
  const created = await createSpaceWithOwner(db, userId, {
    name: "Juntos",
    type: "other",
    currency: countryCode === "VE" ? "USD" : "EUR",
    timezone: "Europe/Madrid",
  });
  const categoryId = crypto.randomUUID();
  const category = {
    id: categoryId, remoteId: categoryId, name: "Ahorro", icon: null, colorToken: null, budgetMinor: null,
    isDefault: true, templateKey: "savings-goal", isArchived: false, createdAt: T0, updatedAt: T0,
  };
  return { userId, spaceId: created.id, category };
}

function goal(id: string, updatedAt: string, extra: Record<string, unknown> = {}) {
  return {
    id, remoteId: id, name: "Viaje a Lisboa", icon: "airplane", colorToken: "sky", targetAmountMinor: 150000,
    currency: "EUR", targetDate: "2027-06-01", status: "active", createdBy: "ignorado", isArchived: false,
    createdAt: T0, updatedAt, ...extra,
  };
}

function movement(id: string, updatedAt: string, extra: Record<string, unknown> = {}) {
  return {
    id, remoteId: id, categoryId: "", moneyAccountId: null, type: "expense", amountMinor: 5000, currency: "EUR",
    title: "Aportación", occurredOn: "2026-11-01", note: null, recurrence: "once", recurrenceGroupId: null,
    recurrenceSeriesId: null, sourceTransactionId: null, isArchived: false, createdAt: T0, updatedAt, ...extra,
  };
}

type Ctx = Awaited<ReturnType<typeof space>>;

function push(ctx: Ctx, body: { savingsGoals?: Record<string, unknown>[]; transactions?: Record<string, unknown>[] }, installationId = "install-A", country: string | null = null) {
  const payload = {
    installationId,
    categories: [ctx.category],
    moneyAccounts: [],
    recurringSeries: [],
    transactions: (body.transactions ?? []).map((row) => ({ ...row, categoryId: ctx.category.id })),
    ...(body.savingsGoals ? { savingsGoals: body.savingsGoals } : {}),
  } as SpaceSyncPayload;
  return syncSpaceData(db, ctx.spaceId, ctx.userId, payload, country);
}

async function storedGoal(id: string) {
  const [row] = await db.select().from(savingsGoals).where(eq(savingsGoals.id, id));
  return row;
}

async function storedLink(id: string) {
  const [row] = await db.select({ savingsGoalId: transactions.savingsGoalId }).from(transactions).where(eq(transactions.id, id));
  return row?.savingsGoalId;
}

describe("savings goals through sync", () => {
  it("creates, edits and archives a goal, and both snapshot and changes deliver it", async () => {
    const ctx = await space("goal-lifecycle");
    const cursor = new Date(Date.now() - 1000);
    const created = await push(ctx, { savingsGoals: [goal(GOAL(1), T1)] });
    expect(created.savingsGoalCount).toBe(1);
    expect(await storedGoal(GOAL(1))).toMatchObject({
      spaceId: ctx.spaceId, name: "Viaje a Lisboa", targetAmountMinor: 150000n, currency: "EUR",
      targetDate: "2027-06-01", status: "active", isArchived: false, createdBy: ctx.userId,
      sourceInstallationId: "install-A", sourceLocalId: GOAL(1),
    });

    await push(ctx, { savingsGoals: [goal(GOAL(1), T2, { name: "Lisboa", status: "completed", targetDate: null })] });
    expect(await storedGoal(GOAL(1))).toMatchObject({ name: "Lisboa", status: "completed", targetDate: null, archivedAt: null });

    await push(ctx, { savingsGoals: [goal(GOAL(1), T3, { name: "Lisboa", status: "completed", targetDate: null, isArchived: true })] });
    expect(await storedGoal(GOAL(1))).toMatchObject({ isArchived: true, archivedAt: new Date(T3) });

    const fromSnapshot = (await buildSnapshot(db, ctx.userId)).savingsGoals.find((row) => row.id === GOAL(1));
    const fromChanges = (await buildChanges(db, ctx.userId, cursor)).savingsGoals.find((row) => row.id === GOAL(1));
    for (const row of [fromSnapshot, fromChanges]) {
      expect(row).toMatchObject({ targetAmountMinor: "150000", isArchived: true, status: "completed", spaceId: ctx.spaceId });
    }
  });

  it("last write wins: a stale version is reported and does not overwrite", async () => {
    const ctx = await space("goal-lww");
    await push(ctx, { savingsGoals: [goal(GOAL(2), T2, { name: "Nueva" })] });
    const result = await push(ctx, { savingsGoals: [goal(GOAL(2), T1, { name: "Vieja" })] });
    expect(result.conflicts).toEqual([
      { collection: "savingsGoals", localId: GOAL(2), remoteId: GOAL(2), reason: "NEWER_VERSION", serverUpdatedAt: T2 },
    ]);
    expect((await storedGoal(GOAL(2)))?.name).toBe("Nueva");
  });

  it("rejects a goal whose remote id belongs to another space", async () => {
    const owner = await space("goal-owner");
    const intruder = await space("goal-intruder");
    await push(owner, { savingsGoals: [goal(GOAL(3), T1)] });
    await expect(push(intruder, { savingsGoals: [goal(GOAL(3), T3, { name: "Robada" })] }))
      .rejects.toMatchObject({ apiCode: "ENTITY_BELONGS_TO_ANOTHER_SPACE", issue: { path: ["savingsGoals", 0, "remoteId"] } });
    expect(await storedGoal(GOAL(3))).toMatchObject({ spaceId: owner.spaceId, name: "Viaje a Lisboa" });
  });

  it("links a movement to a goal created in the same batch, by local id", async () => {
    const ctx = await space("goal-same-batch");
    const localGoalId = "local-goal-7";
    await push(ctx, {
      savingsGoals: [{ ...goal(localGoalId, T1), remoteId: null }],
      transactions: [movement(TX(1), T1, { savingsGoalId: localGoalId })],
    });
    const [stored] = await db.select().from(savingsGoals).where(eq(savingsGoals.sourceLocalId, localGoalId));
    expect(stored).toBeDefined();
    expect(await storedLink(TX(1))).toBe(stored!.id);
    const fromSnapshot = (await buildSnapshot(db, ctx.userId)).transactions.find((row) => row.id === TX(1));
    expect(fromSnapshot?.savingsGoalId).toBe(stored!.id);
  });

  it("links by remote id to a goal already on the server, without resending it", async () => {
    const ctx = await space("goal-existing");
    await push(ctx, { savingsGoals: [goal(GOAL(4), T1)] });
    await push(ctx, { transactions: [movement(TX(2), T1, { savingsGoalId: GOAL(4) })] });
    expect(await storedLink(TX(2))).toBe(GOAL(4));
  });

  it("stores an unknown, archived or foreign goal reference as null instead of rejecting the movement", async () => {
    const ctx = await space("goal-bad-ref");
    const other = await space("goal-bad-ref-other");
    await push(other, { savingsGoals: [goal(GOAL(5), T1)] });
    await push(ctx, { savingsGoals: [goal(GOAL(6), T1, { isArchived: true })] });

    const result = await push(ctx, {
      transactions: [
        movement(TX(3), T1, { savingsGoalId: "no-existe" }),
        movement(TX(4), T1, { savingsGoalId: GOAL(6) }),
        movement(TX(5), T1, { savingsGoalId: GOAL(5) }),
      ],
    });
    expect(result.transactions?.every((row) => row.applied)).toBe(true);
    expect(await storedLink(TX(3))).toBeNull();
    expect(await storedLink(TX(4))).toBeNull();
    expect(await storedLink(TX(5))).toBeNull();
  });

  it("keeps the link when the key is absent (older app) and clears it with null", async () => {
    const ctx = await space("goal-absent");
    await push(ctx, { savingsGoals: [goal(GOAL(7), T1)], transactions: [movement(TX(6), T1, { savingsGoalId: GOAL(7) })] });

    await push(ctx, { transactions: [movement(TX(6), T2, { title: "Renombrada" })] });
    expect(await storedLink(TX(6))).toBe(GOAL(7));

    await push(ctx, { transactions: [movement(TX(6), T3, { savingsGoalId: null })] });
    expect(await storedLink(TX(6))).toBeNull();
  });

  it("a stale movement version does not change its link", async () => {
    const ctx = await space("goal-stale-link");
    await push(ctx, { savingsGoals: [goal(GOAL(8), T1)], transactions: [movement(TX(7), T2, { savingsGoalId: GOAL(8) })] });
    await push(ctx, { transactions: [movement(TX(7), T1, { savingsGoalId: null })] });
    expect(await storedLink(TX(7))).toBe(GOAL(8));
  });

  it("an older app that sends no savingsGoals key keeps syncing movements", async () => {
    const ctx = await space("goal-old-app");
    const result = await push(ctx, { transactions: [movement(TX(8), T1)] });
    expect(result).toMatchObject({ savingsGoalCount: 0, transactionCount: 1 });
    expect(await storedLink(TX(8))).toBeNull();
  });

  it("two devices converge on the same goal", async () => {
    const ctx = await space("goal-two-devices");
    await push(ctx, { savingsGoals: [{ ...goal("device-a-goal", T1), remoteId: null }] }, "install-A");
    const [created] = await db.select().from(savingsGoals).where(eq(savingsGoals.sourceLocalId, "device-a-goal"));

    // B la recibió por snapshot y la guarda con otro id local y el remoto.
    await push(ctx, { savingsGoals: [{ ...goal("device-b-goal", T2, { name: "Editada en B" }), remoteId: created!.id }] }, "install-B");
    // A reenvía su versión vieja (aún no vio el delta): pierde.
    const stale = await push(ctx, { savingsGoals: [{ ...goal("device-a-goal", T1), remoteId: created!.id }] }, "install-A");
    expect(stale.conflicts?.[0]).toMatchObject({ collection: "savingsGoals", reason: "NEWER_VERSION" });

    const rows = await db.select().from(savingsGoals).where(eq(savingsGoals.spaceId, ctx.spaceId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: created!.id, name: "Editada en B" });
  });

  it("is idempotent when the same batch is retried without the remote id", async () => {
    const ctx = await space("goal-retry");
    const batch = { savingsGoals: [{ ...goal("retry-goal", T1), remoteId: null }] };
    await push(ctx, batch);
    await push(ctx, batch);
    const rows = await db.select().from(savingsGoals).where(eq(savingsGoals.spaceId, ctx.spaceId));
    expect(rows).toHaveLength(1);
  });

  it("in Venezuela only accepts USD or VES goals", async () => {
    const ctx = await space("goal-ve", "VE");
    await expect(push(ctx, { savingsGoals: [goal(GOAL(9), T1, { currency: "EUR" })] }, "install-A", "VE"))
      .rejects.toMatchObject({ apiCode: "INVALID_SYNC_PAYLOAD", issue: { path: ["savingsGoals", 0, "currency"], reason: "VE_ALLOWS_USD_OR_VES" } });
    await push(ctx, { savingsGoals: [goal(GOAL(10), T1, { currency: "VES" })] }, "install-A", "VE");
    expect((await storedGoal(GOAL(10)))?.currency).toBe("VES");
  });

  it("validates the goal fields", async () => {
    const ctx = await space("goal-invalid");
    const cases: [Record<string, unknown>, string, string][] = [
      [{ targetAmountMinor: 0 }, "targetAmountMinor", "MUST_BE_POSITIVE"],
      [{ targetAmountMinor: 10.5 }, "targetAmountMinor", "EXPECTED_SAFE_INTEGER_NUMBER"],
      [{ status: "paused" }, "status", "INVALID_SAVINGS_GOAL_STATUS"],
      [{ targetDate: "junio" }, "targetDate", "EXPECTED_ISO_DATE"],
      [{ currency: "eur" }, "currency", "EXPECTED_ISO_4217_CODE"],
      [{ progressMinor: 10 }, "progressMinor", "FIELD_NOT_ALLOWED"],
    ];
    for (const [extra, field, reason] of cases) {
      await expect(push(ctx, { savingsGoals: [goal(GOAL(11), T1, extra)] }))
        .rejects.toMatchObject({ apiCode: "INVALID_SYNC_PAYLOAD", issue: { path: ["savingsGoals", 0, field], reason } });
    }
  });

  it("deleting account data keeps the goal for the other member and drops its author", async () => {
    const ctx = await space("goal-delete-shared");
    const partnerId = await createTestUser(db, "goal-delete-partner");
    await db.insert(spaceMembers).values({ spaceId: ctx.spaceId, userId: partnerId, role: "member", status: "active" });
    await push(ctx, { savingsGoals: [goal(GOAL(12), T1)] });

    await deleteAccountData(db, ctx.userId);
    expect(await storedGoal(GOAL(12))).toMatchObject({ spaceId: ctx.spaceId, createdBy: null });
    const partnerSnapshot = await buildSnapshot(db, partnerId);
    expect(partnerSnapshot.savingsGoals.map((row) => row.id)).toContain(GOAL(12));
  });

  it("deleting account data drops the goals of a space with no other member", async () => {
    const ctx = await space("goal-delete-alone");
    await push(ctx, { savingsGoals: [goal(GOAL(13), T1)] });
    await deleteAccountData(db, ctx.userId);
    expect(await storedGoal(GOAL(13))).toBeUndefined();
  });
});
