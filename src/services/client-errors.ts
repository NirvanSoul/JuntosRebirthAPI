import { sql } from "drizzle-orm";
import type { Database } from "../db/client";

/**
 * Informes de fallos de la app (`POST /v1/client-errors`). El contrato está en
 * `Bible/API.md` de la app. Solo llevan campos técnicos acotados; aun así la API
 * no confía en el cliente: lista blanca de claves, cada valor validado contra
 * su patrón (o se descarta ese campo) y un segundo saneado de `message` y
 * `stack`, los únicos textos libres.
 */
export const MAX_REPORTS_PER_REQUEST = 20;
/** Peticiones por usuario y hora. La app envía como mucho 50 informes por proceso (3 peticiones). */
export const CLIENT_ERROR_REQUEST_LIMIT = 30;

const COLLECTIONS = new Set(["categories", "moneyAccounts", "recurringSeries", "savingsGoals", "transactions"]);
const CODE = /^[A-Z0-9_]{1,64}$/;
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** Ruta técnica: segmentos sin espacios, consulta ni fragmento; identificadores ya como `:id`. */
const ENDPOINT = /^\/[A-Za-z0-9/_:.-]{0,159}$/;
/** `details.path` unido con puntos: nombres de campo e índices. */
const ISSUE_PATH = /^[A-Za-z0-9_.]{1,160}$/;
const PLATFORM = /^[A-Za-z0-9._ -]{1,32}$/;
const APP_VERSION = /^[A-Za-z0-9._+-]{1,32}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

export type ClientErrorReport = {
  area: string;
  kind: "api" | "js";
  errorName?: string;
  fatal?: boolean;
  code?: string;
  reason?: string;
  status?: number;
  endpoint?: string;
  path?: string;
  requestId?: string;
  collection?: string;
  message?: string;
  stack?: string;
  appVersion?: string | null;
  platform?: string;
  osVersion?: string;
  occurredAt?: string;
};

function matching(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

/** Texto fijado por el código («[sync] Subida… falló»): una línea, sin controles. */
function area(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return clean && clean.length <= 120 ? clean : undefined;
}

/**
 * Segunda barrera para el único texto libre: el cliente ya lo limita a errores
 * del motor, pero un correo o un número largo (importe, teléfono, tarjeta)
 * nunca debe llegar a los logs.
 */
export function redact(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/[^\s@]+@[^\s@]+/g, "[email]")
    .replace(/\d{4,}/g, "[n]");
}

function message(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return redact(value.replace(/\s+/g, " ").trim()).slice(0, 200);
}

function stack(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return redact(value).split("\n").slice(0, 15).join("\n").slice(0, 2000);
}

/**
 * Un informe válido con solo los campos permitidos y bien formados; `null` si
 * le falta lo mínimo (`area` y `kind`). Las claves desconocidas se descartan.
 */
export function sanitizeClientErrorReport(value: unknown): ClientErrorReport | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const reportArea = area(raw.area);
  const kind = raw.kind === "api" || raw.kind === "js" ? raw.kind : undefined;
  if (!reportArea || !kind) return null;

  const report: ClientErrorReport = { area: reportArea, kind };
  const set = <K extends keyof ClientErrorReport>(key: K, field: ClientErrorReport[K] | undefined) => {
    if (field !== undefined) report[key] = field;
  };
  set("errorName", matching(raw.errorName, ERROR_NAME));
  set("fatal", typeof raw.fatal === "boolean" ? raw.fatal : undefined);
  set("code", matching(raw.code, CODE));
  set("reason", matching(raw.reason, CODE));
  set("status", Number.isInteger(raw.status) && (raw.status as number) >= 0 && (raw.status as number) <= 999 ? raw.status as number : undefined);
  set("endpoint", matching(raw.endpoint, ENDPOINT));
  set("path", matching(raw.path, ISSUE_PATH));
  set("requestId", matching(raw.requestId, REQUEST_ID));
  set("collection", typeof raw.collection === "string" && COLLECTIONS.has(raw.collection) ? raw.collection : undefined);
  if (kind === "js") {
    set("message", message(raw.message));
    set("stack", stack(raw.stack));
  }
  set("appVersion", raw.appVersion === null ? null : matching(raw.appVersion, APP_VERSION));
  set("platform", matching(raw.platform, PLATFORM));
  set("osVersion", matching(raw.osVersion, PLATFORM));
  set(
    "occurredAt",
    typeof raw.occurredAt === "string" && ISO_INSTANT.test(raw.occurredAt) && !Number.isNaN(Date.parse(raw.occurredAt))
      ? raw.occurredAt
      : undefined,
  );
  return report;
}

/**
 * Consume una de las peticiones permitidas por usuario y hora, con la misma
 * técnica atómica que `consumeOtpRequestLimit` sobre `rate_limit` (cuya
 * limpieza hace Better Auth) y una clave que no colisiona con las suyas.
 */
export async function consumeClientErrorQuota(db: Database, userId: string): Promise<boolean> {
  const key = `client-errors:${userId}`;
  const result = await db.execute(sql`
    INSERT INTO rate_limit ("key", "count", last_request)
    VALUES (${key}, 1, floor(extract(epoch FROM now()) * 1000)::bigint)
    ON CONFLICT ("key") DO UPDATE SET
      "count" = CASE
        WHEN rate_limit.last_request <= floor(extract(epoch FROM now() - interval '1 hour')) * 1000
          THEN 1
        ELSE rate_limit."count" + 1
      END,
      last_request = CASE
        WHEN rate_limit.last_request <= floor(extract(epoch FROM now() - interval '1 hour')) * 1000
          THEN floor(extract(epoch FROM now()) * 1000)::bigint
        ELSE rate_limit.last_request
      END
    WHERE rate_limit.last_request <= floor(extract(epoch FROM now() - interval '1 hour')) * 1000
       OR rate_limit."count" < ${CLIENT_ERROR_REQUEST_LIMIT}
    RETURNING "count"
  `);
  return result.rows.length > 0;
}
