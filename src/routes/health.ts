import { Hono } from "hono";
import { logFailure } from "../lib/log";
import { sql } from "drizzle-orm";
import { createDb } from "../db/client";
import { inspectConfig } from "../lib/config";
import { verifyEmailConfig } from "../services/email";
import type { Bindings } from "../types/env";

export const healthRoute = new Hono<{ Bindings: Bindings }>();

healthRoute.get("/health", (c) => {
  return c.json({
    status: "ok",
    service: "juntoss-api",
  });
});

healthRoute.get("/health/db", async (c) => {
  try {
    const databaseUrl = c.env?.DATABASE_URL;
    if (!databaseUrl) {
      console.error("DATABASE_URL is not defined in environment");
      return c.json(
        {
          status: "error",
          database: "unavailable",
        },
        500
      );
    }

    const db = createDb(databaseUrl);
    const result = await db.execute(sql`
      SELECT
        to_regclass('public.financial_contexts') IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'user_profiles'
            AND column_name = 'active_financial_context_id'
        )
        AND EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'user_profiles'
            AND column_name = 'country_code'
        )
        AND EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'spaces'
            AND column_name = 'country_code'
        )
        AND EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'transactions'
            AND column_name = 'accounting_amount_minor_usd'
        )
        -- Migraciones 0033 y 0034: periodicidad e historial de presupuestos.
        AND EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'category_budgets'
            AND column_name = 'history'
        )
        -- Migración 0036: hora del movimiento. Sin ella cada sync con
        -- movimientos falla (el upsert escribe la columna).
        AND EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'transactions'
            AND column_name = 'occurred_time'
        )
        -- Migración 0037: metas de ahorro. Sin ella cada sync con movimientos
        -- falla (el upsert escribe savings_goal_id).
        AND to_regclass('public.savings_goals') IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'transactions'
            AND column_name = 'savings_goal_id'
        )
        -- Migración 0038: nota de la categoría. Sin ella cada sync con
        -- categorías falla (el upsert escribe la columna).
        AND EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'categories'
            AND column_name = 'note'
        )
        -- Migración 0039: preferencias de moneda. Sin ella GET /v1/me falla
        -- (la lectura del perfil selecciona la columna).
        AND EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'user_profiles'
            AND column_name = 'currency_preferences'
        ) AS schema_current
    `);
    const rows = Array.isArray(result) ? result : result.rows;
    if (!rows[0]?.schema_current) {
      console.error("Database schema is behind the deployed Worker");
      return c.json({ status: "error", database: "schema_outdated" }, 503);
    }

    return c.json(
      {
        status: "ok",
        database: "connected",
      },
      200
    );
  } catch (error) {
    logFailure("health.db", error);
    return c.json(
      {
        status: "error",
        database: "unavailable",
      },
      500
    );
  }
});

/**
 * Estado de la configuración del despliegue. Solo devuelve presencia, nunca
 * valores, pero aun así va detrás de sesión: saber qué le falta a un
 * despliegue es información útil para quien lo ataque.
 */
healthRoute.get("/health/config", async (c) => {
  const report = inspectConfig(c.env);

  // La comprobación de correo sale de la red, así que solo se hace a petición:
  // /health/config?email=1
  const email =
    c.req.query("email") === "1"
      ? await verifyEmailConfig({
          apiKey: c.env.RESEND_API_KEY,
          from: c.env.RESEND_FROM,
          appUrl: c.env.APP_URL,
        })
      : undefined;
  return c.json(
    {
      status: report.ok ? "ok" : "incomplete",
      present: report.present,
      missingRequired: report.missingRequired,
      missingOptional: report.missingOptional,
      degraded: report.degraded,
      ...(email ? { email } : {}),
    },
    report.ok ? 200 : 503,
  );
});
