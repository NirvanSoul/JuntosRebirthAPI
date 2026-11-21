import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { Database } from "../src/db/client";
import { createRequireAuth, type AuthVariables } from "../src/middleware/auth";
import { createClientErrorsRoute } from "../src/routes/client-errors";
import { redact, sanitizeClientErrorReport } from "../src/services/client-errors";
import type { Bindings } from "../src/types/env";

function appWith(overrides: Record<string, unknown> = {}) {
  const lines: string[] = [];
  const deps = {
    createDb: vi.fn(() => ({}) as Database),
    consumeClientErrorQuota: vi.fn().mockResolvedValue(true),
    log: (line: string) => lines.push(line),
    ...overrides,
  };
  const app = new Hono<{ Bindings: Bindings; Variables: AuthVariables }>();
  app.use("*", createRequireAuth(async () => ({ userId: "user-1", emailVerified: true })));
  app.route("/v1/client-errors", createClientErrorsRoute(deps as never));
  const send = (body: unknown) =>
    app.request("/v1/client-errors", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }, { DATABASE_URL: "postgres://x" } as Bindings);
  return { send, deps, events: () => lines.map((line) => JSON.parse(line)) };
}

const apiReport = {
  area: "[sync] Subida de espacio compartido falló",
  kind: "api",
  errorName: "ApiError",
  fatal: false,
  code: "INVALID_TRANSACTION_CURRENCY",
  reason: "VE_ALLOWS_USD_OR_VES",
  status: 400,
  endpoint: "/v1/spaces/:id/sync",
  path: "transactions.1.currency",
  requestId: "req-123",
  collection: "transactions",
  appVersion: "0.0.4",
  platform: "ios",
  osVersion: "18.1",
  occurredAt: "2026-11-21T10:00:00.000Z",
};

describe("POST /v1/client-errors", () => {
  it("logs each report as a client_error event and answers 204", async () => {
    const { send, events } = appWith();
    const response = await send({ reports: [apiReport, { ...apiReport, kind: "js", errorName: "TypeError", message: "undefined is not a function" }] });

    expect(response.status).toBe(204);
    expect(events()).toEqual([
      { event: "client_error", userId: "user-1", ...apiReport },
      expect.objectContaining({ event: "client_error", kind: "js", message: "undefined is not a function" }),
    ]);
  });

  it("rejects an empty, oversized or malformed batch", async () => {
    const { send, deps } = appWith();
    expect((await send({ reports: [] })).status).toBe(400);
    expect((await send({ reports: Array.from({ length: 21 }, () => apiReport) })).status).toBe(400);
    expect((await send({ report: apiReport })).status).toBe(400);
    expect((await send("not json")).status).toBe(400);
    expect((await send({ reports: [{ ...apiReport, stack: "x".repeat(70_000) }] })).status).toBe(400);
    expect(deps.consumeClientErrorQuota).not.toHaveBeenCalled();
  });

  it("answers 429 once the user is over the hourly limit, without logging", async () => {
    const { send, events } = appWith({ consumeClientErrorQuota: vi.fn().mockResolvedValue(false) });
    const response = await send({ reports: [apiReport] });
    expect(response.status).toBe(429);
    expect(events()).toEqual([]);
  });

  it("still logs when the limit cannot be checked", async () => {
    const { send, events } = appWith({ consumeClientErrorQuota: vi.fn().mockRejectedValue(new Error("db down")) });
    expect((await send({ reports: [apiReport] })).status).toBe(204);
    expect(events()).toHaveLength(1);
  });

  it("skips reports without area or kind", async () => {
    const { send, events } = appWith();
    expect((await send({ reports: [{ kind: "api" }, { area: "[x]", kind: "other" }, apiReport] })).status).toBe(204);
    expect(events()).toHaveLength(1);
  });
});

describe("client error report whitelist", () => {
  it("drops unknown keys and malformed values, never the whole report", () => {
    const report = sanitizeClientErrorReport({
      ...apiReport,
      email: "persona@example.com",
      title: "Compra 1500",
      code: "lowercase not allowed",
      endpoint: "/v1/spaces/123?token=abc",
      path: "transactions.1.currency; DROP",
      requestId: "a b",
      collection: "users",
      status: "400",
      // Solo en informes `js`.
      message: "persona@example.com",
    });
    expect(report).toEqual({
      area: apiReport.area,
      kind: "api",
      errorName: "ApiError",
      fatal: false,
      reason: "VE_ALLOWS_USD_OR_VES",
      appVersion: "0.0.4",
      platform: "ios",
      osVersion: "18.1",
      occurredAt: apiReport.occurredAt,
    });
  });

  it("redacts emails and long numbers from message and stack, and bounds them", () => {
    const report = sanitizeClientErrorReport({
      area: "[js] Error no capturado",
      kind: "js",
      errorName: "TypeError",
      message: `Cannot read 1234567 of ana@correo.com ${"x".repeat(400)}`,
      stack: Array.from({ length: 40 }, (_, n) => `at fn${n} (app.js:10000:2)`).join("\n"),
    });
    expect(report?.message).toMatch(/^Cannot read \[n\] of \[email\] x+$/);
    expect(report?.message?.length).toBe(200);
    expect(report?.stack?.split("\n")).toHaveLength(15);
    expect(report?.stack).not.toMatch(/\d{4,}/);
    expect(redact("4111 1111 1111 1111")).toBe("[n] [n] [n] [n]");
  });

  it("accepts a null app version and rejects a non-object report", () => {
    expect(sanitizeClientErrorReport({ area: "[x] y", kind: "api", appVersion: null })).toEqual({ area: "[x] y", kind: "api", appVersion: null });
    expect(sanitizeClientErrorReport("boom")).toBeNull();
    expect(sanitizeClientErrorReport([apiReport])).toBeNull();
  });
});
