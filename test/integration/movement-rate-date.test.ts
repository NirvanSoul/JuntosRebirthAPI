import { afterAll, afterEach, describe, expect, it } from "vitest";
import { and, asc, eq, gte, inArray, lte } from "drizzle-orm";
import { bootstrapAccount, findCurrentUser, updateProfile } from "../../src/services/account";
import { createSpaceWithOwner } from "../../src/services/spaces";
import { syncSpaceData, type SpaceSyncPayload } from "../../src/services/space-sync";
import { previewConversion } from "../../src/services/exchange-rates";
import {
  exchangeRateSnapshots,
  transactionReferenceRates,
  transactions,
  venezuelaDailyRates,
} from "../../src/db/schema";
import { cleanupTestUsers, createTestUser, testDb } from "./harness";

/**
 * Un movimiento VE se congela con las tasas BCV/EURO de su fecha
 * (`occurredOn`), y editar solo título, nota o categoría no vuelve a
 * congelarlo aunque la app envíe `customRateId: null`.
 *
 * El historial diario sembrado vive en 1998, un rango que ningún dato real ni
 * otra prueba ocupa, y solo ese rango se borra.
 */
const db = testDb();
const FROM = "1998-01-01";
const TO = "1998-12-31";
const T0 = "2026-09-01T08:00:00.000Z";
const T1 = "2026-09-01T09:00:00.000Z";
const T2 = "2026-09-01T10:00:00.000Z";

const seededRateIds: string[] = [];
afterEach(async () => {
  await db.delete(venezuelaDailyRates).where(and(gte(venezuelaDailyRates.rateDate, FROM), lte(venezuelaDailyRates.rateDate, TO)));
});
afterAll(async () => {
  await cleanupTestUsers();
  if (seededRateIds.length) {
    await db.delete(transactionReferenceRates).where(inArray(transactionReferenceRates.rateSnapshotId, seededRateIds));
    await db.delete(exchangeRateSnapshots).where(inArray(exchangeRateSnapshots.id, seededRateIds));
  }
});

/** Tasas vigentes ficticias: las que se usarían si la fecha se ignorara. */
async function seedCurrentRates(usd: string, eur: string) {
  const observedAt = new Date(Date.now() - 60_000);
  const expiresAt = new Date(Date.now() + 24 * 3600_000);
  const rows = await db.insert(exchangeRateSnapshots).values([
    { countryCode: "VE", rateSource: "BCV", referenceAsset: "USD", quoteCurrency: "VES", rate: usd, observedAt, fetchedAt: observedAt, expiresAt },
    { countryCode: "VE", rateSource: "EURO", referenceAsset: "EUR", quoteCurrency: "VES", rate: eur, observedAt, fetchedAt: observedAt, expiresAt },
  ]).returning({ id: exchangeRateSnapshots.id });
  seededRateIds.push(...rows.map((row) => row.id));
}

async function seedDailyRate(rateDate: string, bcvUsd: string | null, bcvEur: string | null) {
  await db.insert(venezuelaDailyRates).values({
    rateDate,
    bcvUsd,
    bcvEur,
    sourceUpdatedAt: new Date(`${rateDate}T23:00:00Z`),
  });
}

async function veSpace(label: string) {
  const userId = await createTestUser(db, label);
  const currentUser = await findCurrentUser(db, userId);
  await bootstrapAccount(db, currentUser!, "America/Caracas");
  await updateProfile(db, userId, { countryCode: "VE" });
  const space = await createSpaceWithOwner(db, userId, { name: "Juntos", type: "other", currency: "USD", timezone: "America/Caracas" });
  // Cada espacio tiene su propia categoría: un id remoto no se comparte entre espacios.
  categorySeq += 1;
  CAT = `c1000000-0000-4000-8000-${String(categorySeq).padStart(12, "0")}`;
  category = categoryRow(CAT);
  return { userId, spaceId: space.id };
}

let CAT = "";
let categorySeq = 0;
const empty = { categories: [], moneyAccounts: [], recurringSeries: [], transactions: [] };

function push(spaceId: string, userId: string, body: Partial<SpaceSyncPayload>) {
  return syncSpaceData(db, spaceId, userId, { installationId: "install-rates", ...empty, ...body }, "VE");
}

let category: Record<string, unknown> = {};
function categoryRow(id: string) {
  return {
  id, remoteId: id, name: "Mercado", icon: null, colorToken: null, isDefault: false,
  templateKey: null, isArchived: false, createdAt: T0, updatedAt: T0,
  };
}

function movement(id: string, updatedAt: string, extra: Record<string, unknown> = {}) {
  return {
    id, remoteId: id, categoryId: CAT, moneyAccountId: null, type: "expense",
    amountMinor: 100000, currency: "VES", title: "Compra", occurredOn: "1998-06-15", note: null,
    recurrence: "once", recurrenceGroupId: null, recurrenceSeriesId: null, sourceTransactionId: null,
    isArchived: false, createdAt: T0, updatedAt,
    // La app lo envía en todos los movimientos, elija o no una tasa propia.
    customRateId: null,
    ...extra,
  };
}

async function storedRates(id: string) {
  return db.select().from(transactionReferenceRates).where(eq(transactionReferenceRates.transactionId, id)).orderBy(asc(transactionReferenceRates.rateSource));
}

describe("frozen rates follow the movement date", () => {
  it("freezes a past movement with that day's BCV rate, not today's", async () => {
    await seedCurrentRates("40.0000000000", "44.0000000000");
    await seedDailyRate("1998-06-15", "20.0000000000", "25.0000000000");
    const { userId, spaceId } = await veSpace("rate-date-past");
    const id = "e1000000-0000-4000-8000-000000000001";

    const result = await push(spaceId, userId, { categories: [category], transactions: [movement(id, T1)] });

    expect(result.transactions?.[0]).toMatchObject({ applied: true, accountingAmountMinorUsd: "5000" });
    const rates = await storedRates(id);
    expect(rates.map((rate) => `${rate.rateSource}:${rate.rate}:${rate.convertedAmountMinor}`)).toEqual([
      "BCV:20.0000000000:5000",
      "EURO:25.0000000000:4000",
    ]);
    expect(rates[0]?.observedAt?.toISOString()).toBe("1998-06-15T04:00:00.000Z");
  });

  it("uses the last published BCV rate on a weekend or holiday", async () => {
    await seedCurrentRates("40.0000000000", "44.0000000000");
    await seedDailyRate("1998-06-12", "20.0000000000", "25.0000000000");
    await seedDailyRate("1998-06-13", null, null);
    await seedDailyRate("1998-06-15", "30.0000000000", "33.0000000000");
    const { userId, spaceId } = await veSpace("rate-date-weekend");
    const id = "e1000000-0000-4000-8000-000000000002";

    const result = await push(spaceId, userId, { categories: [category], transactions: [movement(id, T1, { occurredOn: "1998-06-14" })] });

    expect(result.transactions?.[0]).toMatchObject({ accountingAmountMinorUsd: "5000" });
    expect((await storedRates(id))[0]?.rate).toBe("20.0000000000");
  });

  it("keeps rates and the USD amount when only the title changes, even with customRateId: null", async () => {
    await seedCurrentRates("40.0000000000", "44.0000000000");
    await seedDailyRate("1998-06-15", "20.0000000000", "25.0000000000");
    const { userId, spaceId } = await veSpace("rate-date-title");
    const id = "e1000000-0000-4000-8000-000000000003";
    await push(spaceId, userId, { categories: [category], transactions: [movement(id, T1)] });
    const before = await storedRates(id);

    // El historial cambia (corrección del BCV): una regeneración se notaría.
    await db.update(venezuelaDailyRates).set({ bcvUsd: "50.0000000000" }).where(eq(venezuelaDailyRates.rateDate, "1998-06-15"));
    const result = await push(spaceId, userId, { transactions: [movement(id, T2, { title: "Compra del mes", note: "Nota" })] });

    expect(result.transactions?.[0]).toMatchObject({ applied: true, accountingAmountMinorUsd: "5000" });
    const [stored] = await db.select().from(transactions).where(eq(transactions.id, id));
    expect(stored).toMatchObject({ title: "Compra del mes", accountingAmountMinorUsd: 5000n });
    expect((await storedRates(id)).map((rate) => rate.id)).toEqual(before.map((rate) => rate.id));
  });

  it("refreezes with the new day's rate when the date changes", async () => {
    await seedCurrentRates("40.0000000000", "44.0000000000");
    await seedDailyRate("1998-06-15", "20.0000000000", "25.0000000000");
    await seedDailyRate("1998-07-01", "25.0000000000", "30.0000000000");
    const { userId, spaceId } = await veSpace("rate-date-change");
    const id = "e1000000-0000-4000-8000-000000000004";
    await push(spaceId, userId, { categories: [category], transactions: [movement(id, T1)] });

    const result = await push(spaceId, userId, { transactions: [movement(id, T2, { occurredOn: "1998-07-01" })] });

    expect(result.transactions?.[0]).toMatchObject({ accountingAmountMinorUsd: "4000" });
    expect((await storedRates(id))[0]?.rate).toBe("25.0000000000");
  });

  it("previews a past date with the same rate that is frozen on save", async () => {
    await seedCurrentRates("40.0000000000", "44.0000000000");
    await seedDailyRate("1998-06-15", "20.0000000000", "25.0000000000");

    const preview = await previewConversion(db, { amount: "1000.00", currency: "VES", occurredOn: "1998-06-15" });

    expect(preview.conversions.BCV).toEqual({ amount: "50.00", currency: "USD", rate: "20.0000000000" });
    expect(preview.effectiveDate).toBe("1998-06-15");
  });
});
