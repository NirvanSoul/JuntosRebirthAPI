import { Hono } from "hono";
import { handleUnhandledError } from "./lib/error-handler";
import { logFailure } from "./lib/log";
import { cors } from "hono/cors";
import { errorResponse } from "./lib/http";
import { normalizeAuthErrorResponse } from "./lib/auth-errors";
import { reportConfigOnce } from "./lib/config";
import { healthRoute } from "./routes/health";
import { emailAssetsRoute } from "./routes/email-assets";
import { ratesRoute } from "./routes/rates";
import { exchangeRoute } from "./routes/exchange";
import { exchangeRatesRoute } from "./routes/exchange-rates";
import { createCustomExchangeRatesRoute } from "./routes/custom-exchange-rates";
import { spacesRoute } from "./routes/spaces";
import { categoriesRoute } from "./routes/categories";
import { moneyAccountsRoute } from "./routes/money-accounts";
import { transactionsRoute } from "./routes/transactions";
import { recurringTransactionsRoute } from "./routes/recurring-transactions";
import { requireAuth } from "./middleware/auth";
import { createAuth } from "./lib/auth";
import type { Bindings } from "./types/env";
import { runRecurrences } from "./services/recurrence-engine";
import { createDb } from "./db/client";
import { expireStaleInvitations } from "./services/invitations";
import { captureNextDayRate } from "./services/exchange-rates";
import { HOURLY_CRON, RATES_CRON, runVenezuelaRateSync } from "./services/venezuela-rate-sync-job";
import { accountRoute } from "./routes/account";
import { createInvitationAcceptanceRoute, createInvitationPreviewRoute, createInvitationsRoute } from "./routes/invitations";
import { createMembersRoute } from "./routes/members";
import { createChangesRoute, createSnapshotRoute, createSpaceSyncRoute } from "./routes/sync";
import { createAvatarsRoute } from "./routes/avatars";
import { createPushTokensRoute } from "./routes/push-tokens";
import { createImportsRoute } from "./routes/imports";
import { createClientErrorsRoute } from "./routes/client-errors";
import { observeSyncPolling } from "./middleware/sync-observability";

const app = new Hono<{ Bindings: Bindings }>();

// La app nativa no envía `Origin`, así que CORS solo afecta a los flujos web
// de OAuth y a Expo Web. La lista se mantiene alineada con `trustedOrigins`
// de Better Auth en `src/lib/auth.ts`.
// Un despliegue al que le falte un secreto debe verse en los logs desde la
// primera petición, no cuando alguien intente invitar a su pareja.
app.use("*", async (c, next) => {
  if (c.env) reportConfigOnce(c.env);
  await next();
});

app.use("*", (c, next) =>
  cors({
    origin: (origin) => {
      if (/^juntoss:\/\//.test(origin)) return origin;
      if (/^https:\/\/api\.aoraestudio\.com$/.test(origin)) return origin;
      if (/^https:\/\/juntosapi\.aora-estudio-o\.workers\.dev$/.test(origin)) return origin;
      if (c.env?.BETTER_AUTH_URL && origin === c.env.BETTER_AUTH_URL) return origin;
      if (c.env?.ENVIRONMENT === "development" && /^(exp|http):\/\//.test(origin)) {
        return origin;
      }
      return null;
    },
    credentials: true,
  })(c, next),
);

app.onError(handleUnhandledError);

app.notFound((c) => errorResponse(c, "NOT_FOUND"));

// Antes de montar la ruta: en Hono el middleware registrado después de un
// handler ya no lo alcanza.
app.use("/health/config", requireAuth);
app.route("/", healthRoute);
app.route("/", emailAssetsRoute);
// El orden importa: la vista previa de una invitación es pública (se abre
// desde el enlace del correo, sin sesión) y solo se libra de `requireAuth`
// porque se registra antes. Mover esta línea por debajo la rompe en silencio.
app.route("/v1/invitations", createInvitationPreviewRoute());
app.route("/v1/rates", ratesRoute);
// Igual que `ratesRoute`: son datos de mercado públicos y el payload de
// `/preview` lleva su propio `countryCode`, sin depender de sesión.
app.route("/v1/exchange", exchangeRoute);
// Contrato acotado de Fase 2 para el selector USD/Bolívares. Como las tasas
// son datos de mercado, conserva el mismo acceso público de `/v1/exchange`.
app.route("/v1/exchange-rates", exchangeRatesRoute);
// Toda ruta v1 restante es privada. Esta única barrera evita que un endpoint
// nuevo quede expuesto por omitir un `app.use` específico.
app.use("/v1/*", requireAuth);
// El cliente consulta estos recursos cada dos segundos cuando está activo. Las
// métricas estructuradas permiten vigilar p95/p99, 429 y solapamientos sin
// registrar identificadores ni payloads de personas o espacios.
app.use("/v1/sync/changes", observeSyncPolling("sync_changes"));
app.use("/v1/me", observeSyncPolling("account_me"));
app.use("/v1/spaces/:spaceId/members", observeSyncPolling("space_members"));
app.use("/v1/spaces/:spaceId/sync", observeSyncPolling("space_sync"));
app.route("/v1", accountRoute);
app.route("/v1/exchange/custom-rates", createCustomExchangeRatesRoute());
app.route("/v1", createAvatarsRoute());
app.route("/v1/me/push-tokens", createPushTokensRoute());
app.route("/v1/client-errors", createClientErrorsRoute());
app.route("/v1", createImportsRoute());
app.route("/v1/sync", createSnapshotRoute());
app.route("/v1/sync", createChangesRoute());
app.route("/v1/invitations", createInvitationAcceptanceRoute());
app.route("/v1/spaces/:spaceId/invitations", createInvitationsRoute());
app.route("/v1/spaces/:spaceId/members", createMembersRoute());
app.route("/v1/spaces", spacesRoute);
app.route("/v1/spaces/:spaceId/sync", createSpaceSyncRoute());
app.route("/v1/spaces/:spaceId/categories", categoriesRoute);
app.route("/v1/spaces/:spaceId/money-accounts", moneyAccountsRoute);
app.route("/v1/spaces/:spaceId/transactions", transactionsRoute);
app.route(
  "/v1/spaces/:spaceId/recurring-transactions",
  recurringTransactionsRoute,
);

app.all("/api/auth/*", async (c) => {
  const auth = createAuth(c.env);
  return normalizeAuthErrorResponse(c, await auth.handler(c.req.raw));
});

async function runHourlyTasks(env: Bindings) {
  const [recurrences, expiredInvitations, venezuelaNextDayRate] = await Promise.all([
    runRecurrences(env.DATABASE_URL),
    expireStaleInvitations(createDb(env.DATABASE_URL)),
    // Corre cada hora pero solo actúa dentro de la ventana de
    // publicación del BCV (~3:00pm–8:30pm VE); fuera de ella es un
    // no-op inmediato. Nunca debe tumbar el resto del cron.
    captureNextDayRate(createDb(env.DATABASE_URL), "VE").catch((error: unknown) => {
      logFailure("cron.capture_next_day_rate", error);
      return { captured: false };
    }),
  ]);
  // `invalidSeries` y `truncatedSeries` son la señal de que algo dejó de
  // generarse: sin ellas una serie rota se reintentaba en silencio.
  return { ...recurrences, expiredInvitations, venezuelaNextDayRate };
}

const worker = Object.assign(app, {
  scheduled(event: ScheduledEvent, env: Bindings, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        // Un disparo desconocido (p. ej. `wrangler dev --test-scheduled`) corre todo.
        const known = event.cron === HOURLY_CRON || event.cron === RATES_CRON;
        const [hourly, venezuelaRateSync] = await Promise.all([
          event.cron === HOURLY_CRON || !known ? runHourlyTasks(env) : Promise.resolve(null),
          event.cron === RATES_CRON || !known ? runVenezuelaRateSync(env) : Promise.resolve(null),
        ]);
        console.log(JSON.stringify({ cron: event.cron, ...hourly, venezuelaRateSync }));
      })(),
    );
  },
});

export default worker;
