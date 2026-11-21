import { Hono } from "hono";
import { createDb } from "../db/client";
import { errorResponse } from "../lib/http";
import { logFailure } from "../lib/log";
import type { AuthVariables } from "../middleware/auth";
import {
  consumeClientErrorQuota,
  MAX_REPORTS_PER_REQUEST,
  sanitizeClientErrorReport,
} from "../services/client-errors";
import type { Bindings } from "../types/env";

type Env = { Bindings: Bindings; Variables: AuthVariables };
type Deps = {
  createDb: typeof createDb;
  consumeClientErrorQuota: typeof consumeClientErrorQuota;
  log: (line: string) => void;
};

const defaults: Deps = { createDb, consumeClientErrorQuota, log: (line) => console.error(line) };

/** 20 informes con `stack` de 2 000 caracteres caben de sobra. */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * `POST /v1/client-errors`: la app informa de sus fallos para que aparezcan en
 * los logs del Worker como eventos `client_error`, junto a
 * `sync_validation_failure`. No se guarda nada en la base.
 */
export function createClientErrorsRoute(deps: Partial<Deps> = {}) {
  const d: Deps = { ...defaults, ...deps };
  const route = new Hono<Env>();

  route.post("/", async (c) => {
    const text = await c.req.raw.text();
    if (text.length > MAX_BODY_BYTES) return errorResponse(c, "INVALID_REQUEST");
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return errorResponse(c, "INVALID_REQUEST");
    }
    const reports = body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).reports
      : undefined;
    if (!Array.isArray(reports) || reports.length < 1 || reports.length > MAX_REPORTS_PER_REQUEST) {
      return errorResponse(c, "INVALID_REQUEST");
    }

    const userId = c.get("currentUserId");
    try {
      if (!(await d.consumeClientErrorQuota(d.createDb(c.env.DATABASE_URL), userId))) {
        return errorResponse(c, "TOO_MANY_ATTEMPTS");
      }
    } catch (error) {
      // El límite protege los logs, no datos: si la base falla, se registra
      // igual antes que perder el informe de un fallo que quizá es ese mismo.
      logFailure("client_errors.quota", error);
    }

    for (const raw of reports) {
      const report = sanitizeClientErrorReport(raw);
      if (!report) continue;
      d.log(JSON.stringify({ event: "client_error", userId, ...report }));
    }
    return c.body(null, 204);
  });

  return route;
}
