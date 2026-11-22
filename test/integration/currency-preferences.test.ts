import { Hono } from "hono";
import { afterAll, describe, expect, it } from "vitest";
import { and, eq, gt } from "drizzle-orm";
import * as account from "../../src/services/account";
import { createAccountRoute } from "../../src/routes/account";
import { createRequireAuth, type AuthVariables } from "../../src/middleware/auth";
import { deleteAvatar, saveAvatar } from "../../src/services/avatars";
import type { Bindings } from "../../src/types/env";
import { financialContexts, session, spaces, transactions, user, userProfiles } from "../../src/db/schema";
import { cleanupTestUsers, createTestUser, rawSql, testDb } from "./harness";

const db = testDb();
afterAll(cleanupTestUsers);

/**
 * La API completa de cuenta detrás de un resolvedor de sesiones real: cada
 * "dispositivo" presenta su propio token de la tabla `session`, igual que con
 * Better Auth. Así el usuario sale de la sesión, nunca del cuerpo o la URL.
 */
const app = new Hono<{ Bindings: Bindings; Variables: AuthVariables }>();
app.use("/v1/*", createRequireAuth(async (headers) => {
  const token = headers.get("authorization")?.replace(/^Bearer /, "");
  if (!token) return null;
  const [row] = await db
    .select({ userId: session.userId, sessionId: session.id, emailVerified: user.emailVerified })
    .from(session)
    .innerJoin(user, eq(user.id, session.userId))
    .where(and(eq(session.token, token), gt(session.expiresAt, new Date())));
  return row ?? null;
}));
app.route("/v1", createAccountRoute({ ...account, createDb: () => db } as never));

type Device = {
  me: () => Response | Promise<Response>;
  patch: (body: unknown) => Response | Promise<Response>;
};

async function signIn(userId: string): Promise<Device> {
  const token = crypto.randomUUID();
  await db.insert(session).values({
    id: crypto.randomUUID(),
    token,
    userId,
    expiresAt: new Date(Date.now() + 3_600_000),
    updatedAt: new Date(),
  });
  const headers = { authorization: `Bearer ${token}` };
  return {
    me: () => app.request("/v1/me", { headers }, {} as Bindings),
    patch: (body) => app.request("/v1/me/profile", {
      method: "PATCH", headers, body: JSON.stringify(body),
    }, {} as Bindings),
  };
}

async function signOutEverywhere(userId: string) {
  await db.delete(session).where(eq(session.userId, userId));
}

async function newAccount(label: string, countryCode = "ES") {
  const id = await createTestUser(db, label);
  await account.bootstrapAccount(db, (await account.findCurrentUser(db, id))!, "Europe/Madrid");
  const device = await signIn(id);
  expect((await device.patch({ countryCode })).status).toBe(200);
  return { id, device };
}

async function preferencesOf(device: Device) {
  const body = await (await device.me()).json() as {
    data: { profile: { currencyPreferences: { currencies: string[] } | null; defaultCurrency: string } };
  };
  return body.data.profile;
}

async function storedRow(userId: string) {
  const [row] = await db.select().from(userProfiles).where(eq(userProfiles.userId, userId));
  return row;
}

describe("profile currency preferences against PostgreSQL", () => {
  it("returns null for a profile that never saved preferences", async () => {
    const { device } = await newAccount("currency-null");
    expect(await preferencesOf(device)).toMatchObject({ currencyPreferences: null, defaultCurrency: "EUR" });
  });

  it("shrinking EUR, USD, GBP to EUR is canonical: later reads, new sessions and other devices see only EUR", async () => {
    const { id, device: phoneA } = await newAccount("currency-shrink");

    const saved = await phoneA.patch({ currencyPreferences: { currencies: ["EUR", "USD", "GBP"] } });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ data: { profile: {
      currencyPreferences: { currencies: ["EUR", "USD", "GBP"] }, defaultCurrency: "EUR",
    } } });

    const shrunk = await phoneA.patch({ currencyPreferences: { currencies: ["EUR"] } });
    expect(shrunk.status).toBe(200);
    expect(await shrunk.json()).toMatchObject({ data: { profile: { currencyPreferences: { currencies: ["EUR"] } } } });
    expect((await preferencesOf(phoneA)).currencyPreferences).toEqual({ currencies: ["EUR"] });

    // Cerrar sesión e iniciar otra en el mismo teléfono.
    await signOutEverywhere(id);
    expect((await phoneA.me()).status).toBe(401);
    const phoneAAgain = await signIn(id);
    expect((await preferencesOf(phoneAAgain)).currencyPreferences).toEqual({ currencies: ["EUR"] });

    // Un segundo teléfono con su propia sesión recibe exactamente lo mismo.
    const phoneB = await signIn(id);
    const [fromA, fromB] = await Promise.all([preferencesOf(phoneAAgain), preferencesOf(phoneB)]);
    expect(fromB).toEqual(fromA);
    expect(fromB).toMatchObject({ currencyPreferences: { currencies: ["EUR"] }, defaultCurrency: "EUR" });
  });

  it("keeps the order sent and derives defaultCurrency from the first currency", async () => {
    const { id, device } = await newAccount("currency-order");
    const response = await device.patch({ currencyPreferences: { currencies: [" gbp", "EUR", "usd "] } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { profile: {
      currencyPreferences: { currencies: ["GBP", "EUR", "USD"] }, defaultCurrency: "GBP",
    } } });
    expect(await storedRow(id)).toMatchObject({ currencyPreferences: ["GBP", "EUR", "USD"], defaultCurrency: "GBP" });

    await device.patch({ currencyPreferences: { currencies: ["USD", "GBP"] } });
    expect(await preferencesOf(device)).toMatchObject({
      currencyPreferences: { currencies: ["USD", "GBP"] }, defaultCurrency: "USD",
    });
  });

  it.each([
    ["empty list", { currencies: [] }, "EMPTY"],
    ["more than three", { currencies: ["EUR", "USD", "GBP", "JPY"] }, "TOO_MANY"],
    ["unknown ISO code", { currencies: ["EUR", "XYZ"] }, "UNSUPPORTED_CURRENCY"],
    ["ISO code outside the app catalog", { currencies: ["THB"] }, "UNSUPPORTED_CURRENCY"],
    ["duplicates", { currencies: ["EUR", "usd", "USD"] }, "DUPLICATE_CURRENCY"],
    ["null", null, "INVALID_SHAPE"],
    ["array instead of object", ["EUR"], "INVALID_SHAPE"],
    ["non-string code", { currencies: ["EUR", 978] }, "INVALID_SHAPE"],
    ["extra keys", { currencies: ["EUR"], primary: "EUR" }, "INVALID_SHAPE"],
  ])("rejects %s without touching the stored preferences", async (_label, currencyPreferences, reason) => {
    const { id, device } = await newAccount("currency-invalid");
    await device.patch({ currencyPreferences: { currencies: ["EUR", "USD"] } });
    const before = await storedRow(id);

    const response = await device.patch({ displayName: "Cambiado", currencyPreferences });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "INVALID_CURRENCY_PREFERENCES", reason } });
    expect(await storedRow(id)).toEqual(before);
  });

  it("rejects a defaultCurrency that disagrees with the first preference in the same PATCH", async () => {
    const { id, device } = await newAccount("currency-mismatch");
    const response = await device.patch({ defaultCurrency: "USD", currencyPreferences: { currencies: ["EUR", "USD"] } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "CURRENCY_PREFERENCES_MISMATCH" } });
    expect((await storedRow(id)).currencyPreferences).toBeNull();

    const agreeing = await device.patch({ defaultCurrency: "eur", currencyPreferences: { currencies: ["EUR", "USD"] } });
    expect(agreeing.status).toBe(200);
  });

  it("displayName, locale and avatar updates leave preferences untouched", async () => {
    const { id, device } = await newAccount("currency-untouched");
    await device.patch({ currencyPreferences: { currencies: ["GBP", "EUR"] } });

    expect((await device.patch({ displayName: "Nuevo nombre" })).status).toBe(200);
    expect((await device.patch({ locale: "en-GB" })).status).toBe(200);
    const bucket = { put: async () => null, delete: async () => undefined } as unknown as R2Bucket;
    await saveAvatar(db, bucket, id, new ArrayBuffer(8));
    await deleteAvatar(db, bucket, id);

    expect(await preferencesOf(device)).toMatchObject({
      currencyPreferences: { currencies: ["GBP", "EUR"] }, defaultCurrency: "GBP",
    });
    expect(await storedRow(id)).toMatchObject({ displayName: "Nuevo nombre", locale: "en-GB" });
  });

  it("legacy defaultCurrency-only PATCH reorders within saved preferences and refuses currencies outside them", async () => {
    const { id, device } = await newAccount("currency-legacy");
    // Sin preferencias guardadas, el contrato anterior no cambia.
    expect((await device.patch({ defaultCurrency: "CHF" })).status).toBe(200);
    expect(await storedRow(id)).toMatchObject({ defaultCurrency: "CHF", currencyPreferences: null });

    await device.patch({ currencyPreferences: { currencies: ["EUR", "USD", "GBP"] } });
    const reordered = await device.patch({ defaultCurrency: "GBP" });
    expect(reordered.status).toBe(200);
    expect(await reordered.json()).toMatchObject({ data: { profile: {
      defaultCurrency: "GBP", currencyPreferences: { currencies: ["GBP", "EUR", "USD"] },
    } } });

    const outside = await device.patch({ defaultCurrency: "JPY" });
    expect(outside.status).toBe(409);
    expect(await outside.json()).toMatchObject({ error: { code: "CURRENCY_PREFERENCES_CONFLICT" } });
    expect(await storedRow(id)).toMatchObject({ defaultCurrency: "GBP", currencyPreferences: ["GBP", "EUR", "USD"] });
  });

  it("Venezuela: switching country stores USD, VES atomically and only that combination is accepted", async () => {
    const { id, device } = await newAccount("currency-ve");
    await device.patch({ currencyPreferences: { currencies: ["EUR", "GBP"] } });

    const switched = await device.patch({ countryCode: "VE" });
    expect(switched.status).toBe(200);
    expect(await switched.json()).toMatchObject({ data: { profile: {
      countryCode: "VE", defaultCurrency: "USD", currencyPreferences: { currencies: ["USD", "VES"] },
    } } });

    for (const currencies of [["VES", "USD"], ["USD"], ["VES"], ["USD", "VES", "EUR"], ["EUR"]]) {
      const response = await device.patch({ currencyPreferences: { currencies } });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { code: "VE_CURRENCY_PREFERENCES_REQUIRED", required: ["USD", "VES"] },
      });
    }
    // Ni siquiera por la vía antigua de defaultCurrency.
    expect((await device.patch({ defaultCurrency: "VES" })).status).toBe(400);
    expect((await device.patch({ defaultCurrency: "EUR" })).status).toBe(409);
    expect((await device.patch({ currencyPreferences: { currencies: ["USD", "VES"] } })).status).toBe(200);
    expect(await storedRow(id)).toMatchObject({ countryCode: "VE", defaultCurrency: "USD", currencyPreferences: ["USD", "VES"] });
  });

  it("Venezuela: a PATCH that moves to VE with other preferences is rejected whole, country included", async () => {
    const { id, device } = await newAccount("currency-ve-reject");
    const contextsBefore = await db.select().from(financialContexts).where(eq(financialContexts.userId, id));
    const response = await device.patch({ countryCode: "VE", currencyPreferences: { currencies: ["USD"] } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "VE_CURRENCY_PREFERENCES_REQUIRED" } });
    expect((await storedRow(id)).countryCode).toBe("ES");
    expect(await db.select().from(financialContexts).where(eq(financialContexts.userId, id))).toEqual(contextsBefore);

    const accepted = await device.patch({ countryCode: "VE", currencyPreferences: { currencies: ["USD", "VES"] } });
    expect(accepted.status).toBe(200);
  });

  it("other country changes keep existing preferences; leaving Venezuela drops the imposed USD, VES", async () => {
    const { id, device } = await newAccount("currency-country");
    await device.patch({ currencyPreferences: { currencies: ["GBP", "EUR"] } });

    const toFrance = await device.patch({ countryCode: "FR" });
    expect(toFrance.status).toBe(200);
    expect(await toFrance.json()).toMatchObject({ data: { profile: {
      countryCode: "FR", defaultCurrency: "GBP", currencyPreferences: { currencies: ["GBP", "EUR"] },
    } } });

    // El producto puede pedir explícitamente otras monedas junto al país.
    const toMexico = await device.patch({ countryCode: "MX", currencyPreferences: { currencies: ["MXN", "USD"] } });
    expect(await toMexico.json()).toMatchObject({ data: { profile: {
      countryCode: "MX", defaultCurrency: "MXN", currencyPreferences: { currencies: ["MXN", "USD"] },
    } } });

    await device.patch({ countryCode: "VE" });
    const leaving = await device.patch({ countryCode: "ES" });
    expect(await leaving.json()).toMatchObject({ data: { profile: {
      countryCode: "ES", defaultCurrency: "EUR", currencyPreferences: null,
    } } });
    expect(await storedRow(id)).toMatchObject({ countryCode: "ES", currencyPreferences: null });
  });

  it("does not touch the financial model: spaces, contexts and movements are unchanged by preference updates", async () => {
    const { id, device } = await newAccount("currency-financial");
    const state = await account.getAccountState(db, id);
    const spacesBefore = await db.select().from(spaces).where(eq(spaces.createdBy, id));
    const contextsBefore = await db.select().from(financialContexts).where(eq(financialContexts.userId, id));

    await device.patch({ currencyPreferences: { currencies: ["USD", "GBP", "EUR"] } });
    await device.patch({ currencyPreferences: { currencies: ["EUR"] } });

    expect(await db.select().from(spaces).where(eq(spaces.createdBy, id))).toEqual(spacesBefore);
    expect(await db.select().from(financialContexts).where(eq(financialContexts.userId, id))).toEqual(contextsBefore);
    expect(await db.select().from(transactions).where(eq(transactions.spaceId, state.personalSpaceId!))).toEqual([]);
  });

  it("a session only ever changes its own account, whatever IDs the request carries", async () => {
    const first = await newAccount("currency-owner-a");
    const second = await newAccount("currency-owner-b");
    await second.device.patch({ currencyPreferences: { currencies: ["GBP", "USD"] } });
    const before = await storedRow(second.id);

    // Un campo de identidad en el cuerpo invalida la petición entera.
    expect((await first.device.patch({ userId: second.id, currencyPreferences: { currencies: ["EUR"] } })).status).toBe(400);
    // Un id en la URL se ignora: se actualiza el perfil de la sesión.
    const viaQuery = await app.request(`/v1/me/profile?userId=${second.id}`, {
      method: "PATCH",
      headers: { authorization: (await signInHeader(first.id)) },
      body: JSON.stringify({ currencyPreferences: { currencies: ["CHF"] } }),
    }, {} as Bindings);
    expect(viaQuery.status).toBe(200);

    expect(await storedRow(second.id)).toEqual(before);
    expect((await storedRow(first.id)).currencyPreferences).toEqual(["CHF"]);

    // Sin sesión válida no hay escritura.
    const anonymous = await app.request("/v1/me/profile", {
      method: "PATCH", body: JSON.stringify({ currencyPreferences: { currencies: ["EUR"] } }),
    }, {} as Bindings);
    expect(anonymous.status).toBe(401);
    const forged = await app.request("/v1/me/profile", {
      method: "PATCH",
      headers: { authorization: "Bearer not-a-session" },
      body: JSON.stringify({ currencyPreferences: { currencies: ["EUR"] } }),
    }, {} as Bindings);
    expect(forged.status).toBe(401);
    expect(await storedRow(second.id)).toEqual(before);
  });

  it("the database CHECK refuses writes that would let defaultCurrency and the list disagree", async () => {
    const { id, device } = await newAccount("currency-check");
    await device.patch({ currencyPreferences: { currencies: ["EUR", "USD"] } });
    const sql = rawSql();
    await expect(sql`UPDATE user_profiles SET default_currency = 'USD' WHERE user_id = ${id}`).rejects.toMatchObject({ code: "23514" });
    await expect(sql`UPDATE user_profiles SET currency_preferences = ARRAY['EUR','EUR'] WHERE user_id = ${id}`).rejects.toMatchObject({ code: "23514" });
    await expect(sql`UPDATE user_profiles SET currency_preferences = ARRAY[]::text[] WHERE user_id = ${id}`).rejects.toMatchObject({ code: "23514" });
    await expect(sql`UPDATE user_profiles SET country_code = 'VE' WHERE user_id = ${id}`).rejects.toMatchObject({ code: "23514" });
    expect(await storedRow(id)).toMatchObject({ defaultCurrency: "EUR", currencyPreferences: ["EUR", "USD"] });
  });

  it("concurrent saves from two devices end in one of the submitted lists, never a mix", async () => {
    const { id, device: phoneA } = await newAccount("currency-race");
    const phoneB = await signIn(id);
    const results = await Promise.all([
      phoneA.patch({ currencyPreferences: { currencies: ["EUR", "USD", "GBP"] } }),
      phoneB.patch({ defaultCurrency: "EUR" }),
      phoneB.patch({ currencyPreferences: { currencies: ["GBP"] } }),
    ]);
    for (const response of results) expect([200, 409]).toContain(response.status);
    const row = await storedRow(id);
    expect([["EUR", "USD", "GBP"], ["GBP"]]).toContainEqual(row.currencyPreferences);
    expect(row.defaultCurrency).toBe(row.currencyPreferences![0]);
  });
});

async function signInHeader(userId: string) {
  const token = crypto.randomUUID();
  await db.insert(session).values({
    id: crypto.randomUUID(), token, userId,
    expiresAt: new Date(Date.now() + 3_600_000), updatedAt: new Date(),
  });
  return `Bearer ${token}`;
}
