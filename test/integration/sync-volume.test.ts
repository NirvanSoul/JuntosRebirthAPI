import { afterAll, describe, expect, it } from "vitest";
import { and, count, eq, gte, inArray, lte } from "drizzle-orm";
import { bootstrapAccount, findCurrentUser, updateProfile } from "../../src/services/account";
import { createSpaceWithOwner } from "../../src/services/spaces";
import { syncSpaceData } from "../../src/services/space-sync";
import { exchangeRateSnapshots, transactionReferenceRates, transactions, venezuelaDailyRates } from "../../src/db/schema";
import { cleanupTestUsers, createTestUser, testDb } from "./harness";

/**
 * Un lote grande (importación, o mucho tiempo sin conexión) en Venezuela: las
 * tasas se leen una vez por día distinto, no por movimiento, y el sync lee solo
 * los movimientos del lote, no el ledger completo.
 */
const db = testDb();
const T0 = "2026-09-01T08:00:00.000Z";
const seededRateIds: string[] = [];

afterAll(async () => {
  await cleanupTestUsers();
  await db.delete(venezuelaDailyRates).where(and(gte(venezuelaDailyRates.rateDate, "1997-01-01"), lte(venezuelaDailyRates.rateDate, "1997-12-31")));
  if (seededRateIds.length) {
    await db.delete(transactionReferenceRates).where(inArray(transactionReferenceRates.rateSnapshotId, seededRateIds));
    await db.delete(exchangeRateSnapshots).where(inArray(exchangeRateSnapshots.id, seededRateIds));
  }
});

function uuid(prefix: string, n: number) {
  return `${prefix}-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

describe("sync volume in Venezuela", () => {
  it("syncs 2,000 movements in one batch and then a small batch over that ledger", async () => {
    const observedAt = new Date(Date.now() - 60_000);
    const rows = await db.insert(exchangeRateSnapshots).values([
      { countryCode: "VE", rateSource: "BCV", referenceAsset: "USD", quoteCurrency: "VES", rate: "40", observedAt, fetchedAt: observedAt, expiresAt: new Date(Date.now() + 86_400_000) },
      { countryCode: "VE", rateSource: "EURO", referenceAsset: "EUR", quoteCurrency: "VES", rate: "44", observedAt, fetchedAt: observedAt, expiresAt: new Date(Date.now() + 86_400_000) },
    ]).returning({ id: exchangeRateSnapshots.id });
    seededRateIds.push(...rows.map((row) => row.id));
    await db.insert(venezuelaDailyRates).values([
      { rateDate: "1997-03-01", bcvUsd: "10", bcvEur: "11", sourceUpdatedAt: new Date("1997-03-01T23:00:00Z") },
      { rateDate: "1997-03-02", bcvUsd: "20", bcvEur: "22", sourceUpdatedAt: new Date("1997-03-02T23:00:00Z") },
    ]);

    const userId = await createTestUser(db, "sync-volume");
    await bootstrapAccount(db, (await findCurrentUser(db, userId))!, "America/Caracas");
    await updateProfile(db, userId, { countryCode: "VE" });
    const { id: spaceId } = await createSpaceWithOwner(db, userId, { name: "Juntos", type: "other", currency: "USD", timezone: "America/Caracas" });
    const categoryId = uuid("c2000000", 1);
    const category = {
      id: categoryId, remoteId: categoryId, name: "Importados", icon: null, colorToken: null, isDefault: false,
      templateKey: null, isArchived: false, createdAt: T0, updatedAt: T0,
    };
    const movement = (n: number) => ({
      id: `local-${n}`, remoteId: null, categoryId, moneyAccountId: null, type: "expense",
      amountMinor: 100_000, currency: "VES", title: `Movimiento ${n}`, occurredOn: n % 2 ? "1997-03-01" : "1997-03-02",
      note: null, recurrence: "once", recurrenceGroupId: null, recurrenceSeriesId: null, sourceTransactionId: null,
      isArchived: false, createdAt: T0, updatedAt: T0, customRateId: null,
    });

    const historyReads = { count: 0 };
    const countingDb = new Proxy(db, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (property !== "select") return value;
        return (...args: unknown[]) => {
          const builder = (value as (...a: unknown[]) => { from: (table: unknown) => unknown }).apply(target, args);
          const from = builder.from.bind(builder);
          builder.from = (table: unknown) => {
            if (table === venezuelaDailyRates) historyReads.count += 1;
            return from(table);
          };
          return builder;
        };
      },
    });

    const big = await syncSpaceData(countingDb, spaceId, userId, {
      installationId: "install-volume",
      categories: [category],
      moneyAccounts: [],
      recurringSeries: [],
      transactions: Array.from({ length: 2000 }, (_, n) => movement(n)),
    }, "VE");

    expect(big.transactions).toHaveLength(2000);
    expect(big.transactions?.every((row) => row.applied)).toBe(true);
    // Dos días distintos → dos lecturas del historial, no 2 000.
    expect(historyReads.count).toBe(2);
    expect(big.transactions?.find((row) => row.localId === "local-1")?.accountingAmountMinorUsd).toBe("10000");
    expect(big.transactions?.find((row) => row.localId === "local-2")?.accountingAmountMinorUsd).toBe("5000");

    // Un lote pequeño sobre ese ledger: edita una fila y crea otra.
    const small = await syncSpaceData(db, spaceId, userId, {
      installationId: "install-volume",
      categories: [],
      moneyAccounts: [],
      recurringSeries: [],
      transactions: [
        { ...movement(7), title: "Editado", updatedAt: "2026-09-02T08:00:00.000Z" },
        movement(5000),
      ],
    }, "VE");
    expect(small.transactions?.map((row) => row.applied)).toEqual([true, true]);
    expect(small.transactions?.[0]?.remoteId).toBe(big.transactions?.find((row) => row.localId === "local-7")?.remoteId);
    const [{ total }] = await db.select({ total: count() }).from(transactions).where(eq(transactions.spaceId, spaceId));
    expect(total).toBe(2001);
  }, 120_000);
});
