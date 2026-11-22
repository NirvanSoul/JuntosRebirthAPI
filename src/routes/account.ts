import { Hono } from "hono";
import { logFailure } from "../lib/log";
import { errorResponse } from "../lib/http";
import { databaseErrorResponse, logDatabaseFailure } from "../lib/database-errors";
import { boundedString, nullableString, parseBody } from "../lib/validation";
import { normalizeCurrency } from "../lib/currency";
import { VENEZUELA_PREFERENCE_CURRENCIES, parseCurrencyPreferences } from "../lib/currency-catalog";
import { normalizeCountryCode } from "../lib/country";
import { normalizeTimeZone } from "../lib/timezone";
import { createDb } from "../db/client";
import type { AuthVariables } from "../middleware/auth";
import type { Bindings } from "../types/env";
import * as service from "../services/account";
import {
  deleteAccount,
  deleteAccountData,
  exportAccount,
  recordLegalAcceptance,
} from "../services/account-lifecycle";
import { deleteAvatar } from "../services/avatars";
import { deriveCapabilities } from "../services/country-capabilities";

type Env = { Bindings: Bindings; Variables: AuthVariables };
type Dependencies = typeof service & {
  createDb: typeof createDb;
  recordLegalAcceptance: typeof recordLegalAcceptance;
  exportAccount: typeof exportAccount;
  deleteAccount: typeof deleteAccount;
  deleteAccountData: typeof deleteAccountData;
  deleteAvatar: typeof deleteAvatar;
};
const defaults: Dependencies = {
  createDb,
  ...service,
  recordLegalAcceptance,
  exportAccount,
  deleteAccount,
  deleteAccountData,
  deleteAvatar,
};

const LEGAL_DOCUMENTS = ["privacy-policy", "terms-of-service"] as const;

export function createAccountRoute(deps: Dependencies = defaults) {
  const route = new Hono<Env>();

  route.post("/bootstrap", async (c) => {
    const input = await parseBootstrap(c.req.raw);
    if (!input) return errorResponse(c, "INVALID_REQUEST");
    try {
      const db = deps.createDb(c.env.DATABASE_URL);
      const currentUser = await deps.findCurrentUser(db, c.get("currentUserId"));
      if (!currentUser) return errorResponse(c, "UNAUTHORIZED");
      const result = await deps.bootstrapAccount(db, currentUser, input.timezone);
      return c.json({ data: { user: currentUser, ...result } });
    } catch (error) {
      logDatabaseFailure("account.bootstrap", error);
      if (error instanceof Error && error.message === "COUNTRY_CHANGE_BLOCKED_BY_SHARED_SPACE") return errorResponse(c, "COUNTRY_CHANGE_BLOCKED_BY_SHARED_SPACE");
      if (error instanceof Error && error.message === "VE_ACCOUNT_MULTI_CURRENCY_NOT_ALLOWED") return errorResponse(c, "VE_ACCOUNT_MULTI_CURRENCY_NOT_ALLOWED");
      return databaseErrorResponse(c, error);
    }
  });

  route.get("/me", async (c) => {
    try {
      const db = deps.createDb(c.env.DATABASE_URL);
      const account = await deps.findCurrentAccount(db, c.get("currentUserId"));
      if (!account) return errorResponse(c, "UNAUTHORIZED");
      return c.json({
        data: {
          user: account.user,
          profile: account.profile,
          personalSpaceId: account.personalSpaceId,
          activeFinancialContext: account.activeFinancialContext,
          bootstrapRequired: !account.profile || !account.personalSpaceId,
        },
      });
    } catch (error) {
      logDatabaseFailure("account.me", error);
      return databaseErrorResponse(c, error);
    }
  });

  route.get("/me/capabilities", async (c) => {
    try {
      const db = deps.createDb(c.env.DATABASE_URL);
      const state = await deps.getAccountState(db, c.get("currentUserId"));
      const countryCode = state.profile?.countryCode ?? null;
      return c.json({ data: { countryCode, features: deriveCapabilities(countryCode) } });
    } catch (error) {
      logDatabaseFailure("account.capabilities", error);
      return databaseErrorResponse(c, error);
    }
  });

  route.patch("/me/profile", async (c) => {
    const parsed = await parseProfile(c.req.raw);
    if (!parsed) return errorResponse(c, "INVALID_REQUEST");
    if ("currencyPreferencesError" in parsed) {
      return errorResponse(c, "INVALID_CURRENCY_PREFERENCES", undefined, { reason: parsed.currencyPreferencesError });
    }
    const input = parsed;
    try {
      const db = deps.createDb(c.env.DATABASE_URL);
      const updated = await deps.updateProfile(
        db,
        c.get("currentUserId"),
        input,
      );
      if (!updated) return errorResponse(c, "PROFILE_NOT_FOUND");
      const { leftSharedSpaceIds = [], ...profile } = updated;
      return c.json({
        data: {
          profile,
          activeFinancialContext: input.countryCode !== undefined
            ? (await deps.getAccountState(db, c.get("currentUserId"))).activeFinancialContext
            : null,
          leftSharedSpaceIds,
        },
      });
    } catch (error) {
      if (error instanceof service.CurrencyPreferencesError) {
        return error.code === "VE_CURRENCY_PREFERENCES_REQUIRED"
          ? errorResponse(c, error.code, undefined, { required: [...VENEZUELA_PREFERENCE_CURRENCIES] })
          : errorResponse(c, error.code);
      }
      logDatabaseFailure("account.profile", error);
      return databaseErrorResponse(c, error);
    }
  });

  route.post("/me/legal-acceptances", async (c) => {
    const input = await parseLegalAcceptance(c.req.raw);
    if (!input) return errorResponse(c, "INVALID_REQUEST");

    try {
      const acceptance = await deps.recordLegalAcceptance(
        deps.createDb(c.env.DATABASE_URL),
        c.get("currentUserId"),
        input,
      );
      return c.json({ data: { acceptance } }, 201);
    } catch {
      return errorResponse(c, "INTERNAL_SERVER_ERROR");
    }
  });

  route.get("/me/export", async (c) => {
    try {
      const data = await deps.exportAccount(
        deps.createDb(c.env.DATABASE_URL),
        c.get("currentUserId"),
      );
      return c.json({ data });
    } catch (error) {
      logFailure("account_export", error);
      return errorResponse(c, "INTERNAL_SERVER_ERROR");
    }
  });

  route.delete("/me", async (c) => {
    const confirmed = await parseDeleteConfirmation(c.req.raw);
    if (!confirmed) return errorResponse(c, "DELETE_CONFIRMATION_REQUIRED");

    const userId = c.get("currentUserId");
    try {
      // El avatar vive fuera de PostgreSQL, así que no lo alcanza el cascade.
      if (c.env.AVATARS) {
        await deps.deleteAvatar(deps.createDb(c.env.DATABASE_URL), c.env.AVATARS, userId);
      }
      await deps.deleteAccount(deps.createDb(c.env.DATABASE_URL), userId);
      return c.body(null, 204);
    } catch (error) {
      logFailure("account_deletion", error);
      return errorResponse(c, "INTERNAL_SERVER_ERROR");
    }
  });

  route.delete("/me/data", async (c) => {
    const confirmed = await parseDataDeleteConfirmation(c.req.raw);
    if (!confirmed) return errorResponse(c, "DELETE_DATA_CONFIRMATION_REQUIRED");

    const userId = c.get("currentUserId");
    try {
      if (c.env.AVATARS) {
        await deps.deleteAvatar(deps.createDb(c.env.DATABASE_URL), c.env.AVATARS, userId);
      }
      await deps.deleteAccountData(deps.createDb(c.env.DATABASE_URL), userId, {
        keepSessionId: c.get("currentSessionId") ?? null,
      });
      return c.body(null, 204);
    } catch (error) {
      logFailure("account_data_deletion", error);
      return errorResponse(c, "INTERNAL_SERVER_ERROR");
    }
  });

  return route;
}

export const accountRoute = createAccountRoute();

/**
 * Borrar una cuenta es irreversible. La app debe enviar esta frase exacta;
 * una llamada DELETE accidental nunca elimina datos solo por tener sesión.
 */
async function parseDeleteConfirmation(request: Request): Promise<boolean> {
  const body = await parseBody(request, ["confirmation"]);
  return body?.confirmation === "DELETE_MY_ACCOUNT";
}

async function parseDataDeleteConfirmation(request: Request): Promise<boolean> {
  const body = await parseBody(request, ["confirmation"]);
  return body?.confirmation === "DELETE_MY_DATA";
}

async function parseLegalAcceptance(request: Request) {
  const body = await parseBody(request, [
    "documentType",
    "documentVersion",
    "appVersion",
    "locale",
    "source",
  ]);
  if (!body) return null;

  const documentType = body.documentType;
  const documentVersion = boundedString(body.documentVersion, 40);
  if (!LEGAL_DOCUMENTS.includes(documentType as (typeof LEGAL_DOCUMENTS)[number])) return null;
  if (!documentVersion) return null;

  // Los campos opcionales se leen con la guardia `in`, igual que en el resto
  // de routers: ausente significa null, pero un tipo inválido invalida la
  // petición. Antes se colaba como null, y un registro de consentimiento que
  // pierde en silencio la versión de la app o el locale no prueba gran cosa.
  const optional = (key: "appVersion" | "locale" | "source", max: number) => {
    if (!(key in body)) return null;
    return nullableString(body[key], max);
  };
  const appVersion = optional("appVersion", 40);
  const locale = optional("locale", 16);
  const source = optional("source", 40);
  if (appVersion === undefined || locale === undefined || source === undefined) return null;

  return {
    documentType: documentType as (typeof LEGAL_DOCUMENTS)[number],
    documentVersion,
    appVersion,
    locale,
    source,
  };
}


async function parseBootstrap(request: Request) {
  const body = await parseBody(request, ["timezone"]);
  if (!body) return null;
  if (body.timezone === undefined) return { timezone: "UTC" };
  const timezone = normalizeTimeZone(body.timezone);
  return timezone ? { timezone } : null;
}

async function parseProfile(request: Request) {
  const body = await parseBody(request, ["displayName", "locale", "defaultCurrency", "countryCode", "currencyPreferences"]);
  if (!body) return null;
  const input: service.ProfileUpdate = {};
  if (body.displayName !== undefined) {
    if (typeof body.displayName !== "string") return null;
    const displayName = body.displayName.trim();
    if (!displayName || displayName.length > 60) return null;
    input.displayName = displayName;
  }
  if (body.locale !== undefined) {
    if (typeof body.locale !== "string" || !/^[a-z]{2,3}(?:-[A-Z]{2})?$/.test(body.locale)) return null;
    input.locale = body.locale;
  }
  if (body.defaultCurrency !== undefined) {
    const currency = normalizeCurrency(body.defaultCurrency);
    if (!currency) return null;
    input.defaultCurrency = currency;
  }
  if (body.countryCode !== undefined) {
    const countryCode = normalizeCountryCode(body.countryCode);
    if (!countryCode) return null;
    input.countryCode = countryCode;
  }
  if (body.currencyPreferences !== undefined) {
    const preferences = parseCurrencyPreferences(body.currencyPreferences);
    if (!preferences.ok) return { currencyPreferencesError: preferences.reason };
    input.currencyPreferences = { currencies: preferences.currencies };
  }
  return Object.keys(input).length ? input : null;
}
