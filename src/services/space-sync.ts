import { and, eq, gt, inArray, notInArray, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { Database } from "../db/client";
import { insertWhen, spaceWriteLock, versionIsCurrent, type VersionedTable } from "../db/versioned-writes";
import {
  categories,
  categoryAliases,
  categoryBudgets,
  moneyAccountBalances,
  moneyAccounts,
  recurringTransactionSeries,
  savingsGoals,
  spaces,
  transactionReferenceRates,
  transactionAliases,
  transactions,
} from "../db/schema";
import {
  isCategoryBudgetScheduleIssue,
  parseCategoryBudgetSchedule,
} from "./category-budget-schedule";
import { buildMovementSnapshot, type MovementRateCache, type MovementSnapshot } from "./exchange-rates";
import { exchangeSnapshotFromRows, snapshotReferenceRateValues, type ExchangeSnapshotDTO } from "./transactions";
import { isUniqueViolation } from "../lib/pg";
import { databaseErrorCodes, isTransientConcurrencyFailure } from "../lib/database-errors";

type Row = Record<string, unknown>;

export type SpaceSyncPayload = {
  installationId: string;
  categories: Row[];
  moneyAccounts: Row[];
  recurringSeries: Row[];
  /** Opcional: una app anterior a las metas sincronizadas no lo envía. */
  savingsGoals?: Row[];
  transactions: Row[];
};

/** El lote ya normalizado: `savingsGoals` ausente equivale a `[]`. */
type NormalizedPayload = SpaceSyncPayload & { savingsGoals: Row[] };

type SyncCollection = "categories" | "moneyAccounts" | "recurringSeries" | "savingsGoals" | "transactions";

const SYNC_COLLECTIONS = ["categories", "moneyAccounts", "recurringSeries", "savingsGoals", "transactions"] as const;
const SAVINGS_GOAL_STATUSES = new Set(["active", "completed", "cancelled"]);

/**
 * Una versión enviada que el servidor no aplicó. `NEWER_VERSION`: el servidor
 * ya tenía un `updatedAt` posterior (`serverUpdatedAt`), que llega también por
 * `/v1/sync/changes`. `NOT_IN_SPACE`: el id remoto pertenece a otro espacio.
 */
export type SyncConflict = {
  collection: SyncCollection;
  localId: string;
  remoteId: string;
  reason: "NEWER_VERSION" | "NOT_IN_SPACE";
  serverUpdatedAt: string | null;
};

export type SyncedTransaction = {
  localId: string;
  remoteId: string;
  /**
   * `true`: se guardó esta versión y los demás campos son los suyos.
   * `false`: se descartó; `updatedAt`, `accountingAmountMinorUsd` y
   * `exchangeSnapshot` son los de la versión canónica del servidor (o `null`
   * si no pertenece al espacio), nunca los enviados.
   */
  applied: boolean;
  updatedAt: string | null;
  accountingAmountMinorUsd: string | null;
  exchangeSnapshot: ExchangeSnapshotDTO | null;
};

export type SpaceSyncResult = {
  categoryCount: number;
  moneyAccountCount: number;
  recurringSeriesCount: number;
  savingsGoalCount: number;
  transactionCount: number;
  /**
   * Id remoto de cada categoría enviada. Puede no ser el que propuso el
   * cliente: una categoría con `templateKey` se fusiona en la que ya tenía el
   * espacio, y el cliente debe enlazar su fila local a esa en vez de crear otra.
   */
  categories?: { localId: string; remoteId: string }[];
  transactions?: SyncedTransaction[];
  /** Solo presente si alguna versión enviada no se aplicó. */
  conflicts?: SyncConflict[];
};

export type SyncValidationCode =
  | "INVALID_SYNC_PAYLOAD"
  | "INVALID_MONEY_ACCOUNT_CURRENCY"
  | "INVALID_TRANSACTION_CURRENCY"
  | "INVALID_CATEGORY_REFERENCE"
  | "INVALID_MONEY_ACCOUNT_REFERENCE"
  | "INVALID_RECURRING_SERIES_REFERENCE"
  | "ENTITY_BELONGS_TO_ANOTHER_SPACE"
  | "VE_ACCOUNT_MULTI_CURRENCY_NOT_ALLOWED";

export class SyncValidationError extends Error {
  constructor(
    readonly apiCode: SyncValidationCode,
    readonly issue: {
      path: (string | number)[];
      reason: string;
      entityType?: string;
      localEntityId?: string;
      countryCode?: string | null;
      canonicalCurrency?: string;
    },
  ) {
    super(apiCode);
    this.name = "SyncValidationError";
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Existing = { id: string; sourceInstallationId: string | null; sourceLocalId: string | null };
type ExistingCategory = Existing & { templateKey?: string | null };
type ExistingTransaction = Existing & {
  categoryId: string;
  moneyAccountId: string | null;
  type: string;
  amountMinor: bigint;
  currency: string;
  title: string;
  occurredOn: string;
  note: string | null;
  recurrence: string;
  recurrenceGroupId: string | null;
  recurrenceSeriesId: string | null;
  isArchived: boolean;
  accountingAmountMinorUsd: bigint | null;
};

/** Otra petición cambió el importe de un movimiento mientras se procesaba este lote. */
export class SyncConcurrentUpdateError extends Error {
  constructor() {
    super("SYNC_CONCURRENT_UPDATE");
    this.name = "SyncConcurrentUpdateError";
  }
}

/**
 * Si se descarta una versión vieja, el remitente puede tener ya un cursor
 * posterior a la versión canónica. Tocar `server_updated_at` la vuelve a
 * publicar en `/v1/sync/changes` para que converja incluso un cliente que no
 * entienda `conflicts`.
 */
function republishNewerVersion(db: Database, table: VersionedTable, id: string, spaceId: string, updatedAt: Date) {
  return db
    .update(table)
    // `updatedAt` explícito: si no, el `$onUpdate` del esquema lo cambiaría y
    // la versión canónica dejaría de serlo.
    .set({ serverUpdatedAt: sql`now()`, updatedAt: sql`${table.updatedAt}` })
    .where(and(eq(table.id, id), eq(table.spaceId, spaceId), gt(table.updatedAt, updatedAt)));
}

export class RecurrenceOccurrenceConflictError extends Error {
  readonly details?: { recurrenceSeriesId: string; occurredOn: string };

  constructor(recurrenceSeriesId?: string, occurredOn?: string) {
    super("RECURRENCE_OCCURRENCE_CONFLICT");
    if (recurrenceSeriesId && occurredOn) {
      this.details = { recurrenceSeriesId, occurredOn };
    }
  }
}

/**
 * Traduce los identificadores locales del dispositivo a los remotos, en el
 * mismo orden de preferencia que asumía la base anterior:
 *
 *  1. una fila ya enlazada por `(space_id, source_installation_id, source_local_id)`;
 *  2. el `remoteId` que envía el cliente, si es un UUID;
 *  3. un UUID nuevo.
 *
 * El paso 1 va primero para que reenviar un lote sea idempotente aunque el
 * cliente todavía no conozca el id remoto.
 */
function resolveIds(existing: Existing[], rows: Row[], installationId: string) {
  const bySource = new Map<string, string>();
  for (const row of existing) {
    if (row.sourceInstallationId && row.sourceLocalId) {
      bySource.set(`${row.sourceInstallationId}:${row.sourceLocalId}`, row.id);
    }
  }

  const resolved = new Map<string, string>();
  for (const row of rows) {
    const localId = text(row.id);
    if (!localId) throw new Error("INVALID_PAYLOAD");

    const linked = bySource.get(`${installationId}:${localId}`);
    const remoteId = typeof row.remoteId === "string" ? row.remoteId : null;
    resolved.set(
      localId,
      linked ?? (remoteId && UUID.test(remoteId) ? remoteId : crypto.randomUUID()),
    );
  }
  return resolved;
}

function resolveCategoryIds(existing: ExistingCategory[], rows: Row[], installationId: string) {
  const bySource = new Map<string, string>();
  const byTemplateKey = new Map<string, string>();
  for (const row of existing) {
    if (row.sourceInstallationId && row.sourceLocalId) {
      bySource.set(`${row.sourceInstallationId}:${row.sourceLocalId}`, row.id);
    }
    if (row.templateKey) {
      byTemplateKey.set(row.templateKey, row.id);
    }
  }

  const resolved = new Map<string, string>();
  for (const row of rows) {
    const localId = text(row.id);
    if (!localId) throw new Error("INVALID_PAYLOAD");

    const linked = bySource.get(`${installationId}:${localId}`);
    const templateMatch = typeof row.templateKey === "string" && row.templateKey
      ? byTemplateKey.get(row.templateKey)
      : null;
    const remoteId = typeof row.remoteId === "string" ? row.remoteId : null;
    const resolvedId =
      linked ?? templateMatch ?? (remoteId && UUID.test(remoteId) ? remoteId : crypto.randomUUID());

    if (typeof row.templateKey === "string" && row.templateKey && !byTemplateKey.has(row.templateKey)) {
      byTemplateKey.set(row.templateKey, resolvedId);
    }

    resolved.set(localId, resolvedId);
  }
  return resolved;
}

/** Resuelve la identidad compartida de cada ocurrencia recurrente. */
function resolveTransactionIds(
  existing: ExistingTransaction[],
  aliases: { sourceInstallationId: string; sourceLocalId: string; transactionId: string }[],
  rows: Row[],
  installationId: string,
  knownSeries: Map<string, string>,
  fallbackDate: string,
) {
  const bySource = new Map<string, string>();
  for (const row of existing) {
    if (row.sourceInstallationId && row.sourceLocalId) {
      bySource.set(`${row.sourceInstallationId}:${row.sourceLocalId}`, row.id);
    }
  }
  for (const alias of aliases) {
    bySource.set(`${alias.sourceInstallationId}:${alias.sourceLocalId}`, alias.transactionId);
  }

  const byOccurrence = new Map<string, string>();
  for (const row of existing) {
    if (row.recurrenceSeriesId) byOccurrence.set(`${row.recurrenceSeriesId}:${row.occurredOn}`, row.id);
  }

  const resolved = new Map<string, string>();
  const payloadOccurrences = new Map<string, { id: string; signature: string }>();
  for (const row of rows) {
    const localId = text(row.id);
    if (!localId) throw new Error("INVALID_PAYLOAD");
    const seriesId = reference(knownSeries, row.recurrenceSeriesId);
    const occurredOn = dateOnly(row.occurredOn, fallbackDate);

    if (seriesId) {
      const occurrenceKey = `${seriesId}:${occurredOn}`;
      const signature = recurrenceOccurrenceSignature(row);
      const inPayload = payloadOccurrences.get(occurrenceKey);
      if (inPayload) {
        if (inPayload.signature !== signature) {
          throw new RecurrenceOccurrenceConflictError(seriesId, occurredOn);
        }
        resolved.set(localId, inPayload.id);
        continue;
      }

      // La pareja serie-fecha es más fuerte que el id de la instalación: dos
      // dispositivos que creen la misma ocurrencia deben converger aquí.
      const id = byOccurrence.get(occurrenceKey)
        ?? bySource.get(`${installationId}:${localId}`)
        ?? (typeof row.remoteId === "string" && UUID.test(row.remoteId) ? row.remoteId : crypto.randomUUID());
      payloadOccurrences.set(occurrenceKey, { id, signature });
      resolved.set(localId, id);
      continue;
    }

    const linked = bySource.get(`${installationId}:${localId}`);
    const remoteId = typeof row.remoteId === "string" ? row.remoteId : null;
    resolved.set(localId, linked ?? (remoteId && UUID.test(remoteId) ? remoteId : crypto.randomUUID()));
  }
  return resolved;
}

function recurrenceOccurrenceSignature(row: Row) {
  // Excluye identificadores de réplica y relojes: no describen la ocurrencia.
  const fields = [
    "categoryId", "moneyAccountId", "type", "amountMinor", "currency", "title",
    "note", "recurrence", "recurrenceGroupId", "isArchived", "customRateId",
  ];
  return JSON.stringify(fields.map((field) => row[field] ?? null));
}

/**
 * Sube un lote de cambios de un espacio compartido. Sustituye la RPC
 * `sync_couple_space_data`.
 *
 * Resolución en dos fases porque el driver Neon HTTP no ofrece transacciones
 * interactivas: primero se leen los enlaces existentes y se resuelven todos los
 * identificadores en memoria, y después se escribe todo en un único `db.batch`,
 * que sí es atómico.
 *
 * Los conflictos se resuelven por última escritura: una fila solo se sobrescribe
 * si el `updatedAt` entrante es igual o posterior al almacenado, de modo que un
 * dispositivo con datos viejos no pisa los del otro. La decisión la toma el
 * propio upsert dentro del batch, y todos los hijos de esa fila (presupuestos,
 * saldos, tasas congeladas) se escriben condicionados a ella con
 * `versionIsCurrent`: una versión descartada no borra ni sustituye nada. Las
 * versiones descartadas se devuelven en `conflicts` y, en `transactions`, con
 * `applied: false` y los valores canónicos.
 */
export async function syncSpaceData(
  db: Database,
  spaceId: string,
  userId: string,
  payload: SpaceSyncPayload,
  creatorCountryCode: string | null = null,
): Promise<SpaceSyncResult> {
  const installationId = text(payload.installationId);
  if (!installationId) throw syncIssue("INVALID_SYNC_PAYLOAD", ["installationId"], "REQUIRED_STRING");
  const normalized: NormalizedPayload = { ...payload, savingsGoals: payload.savingsGoals ?? [] };
  validatePayload(normalized);
  payload = normalized;

  let attempt = await syncOnceRetryingTransient(db, spaceId, userId, normalized, installationId, creatorCountryCode);
  const result = attempt.result;
  // Un movimiento que no cambiaba importe/moneda/fecha conserva sus tasas
  // congeladas; si otra petición cambió esos campos entre la lectura y el
  // batch, el upsert lo rechaza (ver `monetaryFieldsUnchanged`). Se reintenta
  // solo ese movimiento con una lectura nueva. El resto del lote ya está
  // confirmado y el reintento es idempotente.
  for (let retry = 0; attempt.raced.size > 0; retry += 1) {
    if (retry >= 2) throw new SyncConcurrentUpdateError();
    attempt = await syncOnceRetryingTransient(
      db,
      spaceId,
      userId,
      { ...normalized, categories: [], moneyAccounts: [], recurringSeries: [], savingsGoals: [], transactions: normalized.transactions.filter((row) => attempt.raced.has(text(row.id))) },
      installationId,
      creatorCountryCode,
    );
    const retried = new Map((attempt.result.transactions ?? []).map((row) => [row.localId, row]));
    result.transactions = result.transactions?.map((row) => retried.get(row.localId) ?? row);
    const conflicts = [
      ...(result.conflicts ?? []).filter((conflict) => conflict.collection !== "transactions" || !retried.has(conflict.localId)),
      ...(attempt.result.conflicts ?? []),
    ];
    if (conflicts.length) result.conflicts = conflicts; else delete result.conflicts;
  }
  return result;
}

/**
 * Un interbloqueo o fallo de serialización aborta el batch completo (no se
 * confirma nada), así que se repite una vez con una lectura nueva. Si vuelve a
 * ocurrir, el cliente recibe `409 SYNC_CONCURRENT_UPDATE` y reintenta.
 *
 * Una violación de unicidad (`23505`) en `templateKey` o en el par
 * instalación/id local es la misma carrera: dos peticiones leyeron el espacio
 * antes de que la otra insertara. La lectura nueva ya ve la fila ganadora y la
 * enlaza. Antes salía como 500.
 */
async function syncOnceRetryingTransient(...args: Parameters<typeof syncOnce>): ReturnType<typeof syncOnce> {
  try {
    return await syncOnce(...args);
  } catch (error) {
    if (!isRetryableSyncRace(error)) throw error;
  }
  try {
    return await syncOnce(...args);
  } catch (error) {
    if (isRetryableSyncRace(error)) throw new SyncConcurrentUpdateError();
    throw error;
  }
}

function isRetryableSyncRace(error: unknown): boolean {
  return isTransientConcurrencyFailure(error) || databaseErrorCodes(error).includes("23505");
}

/** Quita caracteres NUL: PostgreSQL los rechaza en `text` y el lote entero fallaba con 500. */
function withoutNul(value: string): string {
  return value.includes("\u0000") ? value.replaceAll("\u0000", "") : value;
}

/** Tope de valores por `IN (...)`: PostgreSQL admite 65 535 parámetros por sentencia. */
const QUERY_CHUNK = 1000;

function chunk<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) chunks.push(values.slice(index, index + size));
  return chunks;
}

const EXISTING_TRANSACTION_FIELDS = {
  id: transactions.id,
  sourceInstallationId: transactions.sourceInstallationId,
  sourceLocalId: transactions.sourceLocalId,
  categoryId: transactions.categoryId,
  moneyAccountId: transactions.moneyAccountId,
  type: transactions.type,
  amountMinor: transactions.amountMinor,
  currency: transactions.currency,
  title: transactions.title,
  occurredOn: transactions.occurredOn,
  note: transactions.note,
  recurrence: transactions.recurrence,
  recurrenceGroupId: transactions.recurrenceGroupId,
  recurrenceSeriesId: transactions.recurrenceSeriesId,
  isArchived: transactions.isArchived,
  accountingAmountMinorUsd: transactions.accountingAmountMinorUsd,
};

/**
 * Lee solo los movimientos del espacio que este lote puede tocar, en vez del
 * ledger completo: los enlazados por `(instalación, id local)` o por alias de
 * esta instalación, los que el cliente nombra por `remoteId`, y las
 * ocurrencias recurrentes con la misma serie y fecha. Es exactamente lo que
 * necesita `resolveTransactionIds`; con un ledger grande la lectura completa
 * (y el `IN` de sus tasas) superaba los límites del Worker y de parámetros.
 */
async function loadBatchTransactions(
  db: Database,
  spaceId: string,
  installationId: string,
  rows: Row[],
  knownSeries: Map<string, string>,
  fallbackDate: string,
): Promise<{
  existingTransactions: ExistingTransaction[];
  existingTransactionAliases: { sourceInstallationId: string; sourceLocalId: string; transactionId: string }[];
}> {
  if (!rows.length) return { existingTransactions: [], existingTransactionAliases: [] };

  const localIds = [...new Set(rows.map((row) => text(row.id)).filter(Boolean))];
  const remoteIds = [...new Set(rows.flatMap((row) => typeof row.remoteId === "string" && UUID.test(row.remoteId) ? [row.remoteId] : []))];
  const seriesIds = new Set<string>();
  const occurrenceDates = new Set<string>();
  for (const row of rows) {
    const seriesId = reference(knownSeries, row.recurrenceSeriesId);
    if (!seriesId) continue;
    seriesIds.add(seriesId);
    occurrenceDates.add(dateOnly(row.occurredOn, fallbackDate));
  }

  const aliases = (
    await Promise.all(
      chunk(localIds, QUERY_CHUNK).map((ids) =>
        db
          .select({
            sourceInstallationId: transactionAliases.sourceInstallationId,
            sourceLocalId: transactionAliases.sourceLocalId,
            transactionId: transactionAliases.transactionId,
          })
          .from(transactionAliases)
          .where(and(
            eq(transactionAliases.spaceId, spaceId),
            eq(transactionAliases.sourceInstallationId, installationId),
            inArray(transactionAliases.sourceLocalId, ids),
          ))),
    )
  ).flat();

  const byId = [...new Set([...remoteIds, ...aliases.map((alias) => alias.transactionId)])];
  const queries = [
    ...chunk(localIds, QUERY_CHUNK).map((ids) =>
      db.select(EXISTING_TRANSACTION_FIELDS).from(transactions).where(and(
        eq(transactions.spaceId, spaceId),
        eq(transactions.sourceInstallationId, installationId),
        inArray(transactions.sourceLocalId, ids),
      ))),
    ...chunk(byId, QUERY_CHUNK).map((ids) =>
      db.select(EXISTING_TRANSACTION_FIELDS).from(transactions).where(and(
        eq(transactions.spaceId, spaceId),
        inArray(transactions.id, ids),
      ))),
    ...(seriesIds.size
      ? chunk([...occurrenceDates], QUERY_CHUNK).map((dates) =>
          db.select(EXISTING_TRANSACTION_FIELDS).from(transactions).where(and(
            eq(transactions.spaceId, spaceId),
            inArray(transactions.recurrenceSeriesId, [...seriesIds]),
            inArray(transactions.occurredOn, dates),
          )))
      : []),
  ];
  const unique = new Map<string, ExistingTransaction>();
  for (const row of (await Promise.all(queries)).flat()) unique.set(row.id, row as ExistingTransaction);
  return { existingTransactions: [...unique.values()], existingTransactionAliases: aliases };
}

async function syncOnce(
  db: Database,
  spaceId: string,
  userId: string,
  payload: NormalizedPayload,
  installationId: string,
  creatorCountryCode: string | null,
): Promise<{ result: SpaceSyncResult; raced: Set<string> }> {

  const [space] = await db
    .select({ currency: spaces.currency, countryCode: spaces.countryCode })
    .from(spaces)
    .where(eq(spaces.id, spaceId))
    .limit(1);
  if (!space) throw new Error("SPACE_NOT_FOUND");
  await assertRemoteIdsBelongToSpace(db, spaceId, payload);
  if (space.countryCode === "VE") {
    for (const [index, account] of payload.moneyAccounts.entries()) {
      validateVeSyncedAccount(account, index);
    }
  }
  for (const [index, account] of payload.moneyAccounts.entries()) {
    validatePrimaryAccountBalance(account, index);
  }
  const moneyAccountRows = payload.moneyAccounts;

  const [
    existingCategories,
    existingAccounts,
    existingSeries,
    existingCategoryAliases,
    existingGoals,
  ] = await Promise.all([
      db
        .select({
          id: categories.id,
          sourceInstallationId: categories.sourceInstallationId,
          sourceLocalId: categories.sourceLocalId,
          templateKey: categories.templateKey,
        })
        .from(categories)
        .where(eq(categories.spaceId, spaceId)),
      db
        .select({
          id: moneyAccounts.id,
          sourceInstallationId: moneyAccounts.sourceInstallationId,
          sourceLocalId: moneyAccounts.sourceLocalId,
        })
        .from(moneyAccounts)
        .where(eq(moneyAccounts.spaceId, spaceId)),
      db
        .select({
          id: recurringTransactionSeries.id,
          sourceInstallationId: recurringTransactionSeries.sourceInstallationId,
          sourceLocalId: recurringTransactionSeries.sourceLocalId,
        })
        .from(recurringTransactionSeries)
        .where(eq(recurringTransactionSeries.spaceId, spaceId)),
      db
        .select({
          sourceInstallationId: categoryAliases.sourceInstallationId,
          sourceLocalId: categoryAliases.sourceLocalId,
          categoryId: categoryAliases.categoryId,
        })
        .from(categoryAliases)
        .where(eq(categoryAliases.spaceId, spaceId)),
      db
        .select({
          id: savingsGoals.id,
          sourceInstallationId: savingsGoals.sourceInstallationId,
          sourceLocalId: savingsGoals.sourceLocalId,
          currency: savingsGoals.currency,
        })
        .from(savingsGoals)
        .where(eq(savingsGoals.spaceId, spaceId)),
    ]);

  const categoryIds = resolveCategoryIds(existingCategories, payload.categories, installationId);
  const accountIds = resolveIds(existingAccounts, moneyAccountRows, installationId);
  const seriesIds = resolveIds(existingSeries, payload.recurringSeries, installationId);
  const goalIds = resolveIds(existingGoals, payload.savingsGoals, installationId);

  // Una referencia puede apuntar a una fila que ya vive en el servidor y que no
  // viaja en este lote: por eso el mapa se completa con lo ya existente.
  //
  // Las categorías, además, se completan con sus alias: cuando el sync fusiona
  // la categoría local de un dispositivo en la fila que ya tenía otro (por
  // `templateKey`), el id local del dispositivo fusionado deja de vivir en la
  // fila de `categories` (que solo guarda un par instalación/id-local). Sin el
  // alias, un movimiento de ese dispositivo que referencie esa categoría sin
  // volver a incluirla en el mismo lote no se podría resolver.
  const ownAliases = existingCategoryAliases.filter(
    (alias) => alias.sourceInstallationId === installationId,
  );
  const knownCategories = referenceMap(categoryIds, existingCategories, ownAliases);
  const knownAccounts = referenceMap(accountIds, existingAccounts);
  const knownSeries = referenceMap(seriesIds, existingSeries);
  const knownGoals = referenceMap(goalIds, existingGoals);

  const now = new Date();
  const { existingTransactions, existingTransactionAliases } = await loadBatchTransactions(
    db,
    spaceId,
    installationId,
    payload.transactions,
    knownSeries,
    now.toISOString().slice(0, 10),
  );
  const transactionIds = resolveTransactionIds(
    existingTransactions,
    existingTransactionAliases,
    payload.transactions,
    installationId,
    knownSeries,
    now.toISOString().slice(0, 10),
  );
  const existingTransactionById = new Map(
    existingTransactions.map((transaction) => [transaction.id, transaction]),
  );
  // La selección de CUSTOM no vive en `transactions`: solo existe en la fila
  // congelada. Se lee exclusivamente para conservarla cuando el cliente no
  // manda `customRateId`; nunca se devuelve a otro miembro del espacio.
  const existingReferenceRates = (
    await Promise.all(
      chunk([...existingTransactionById.keys()], QUERY_CHUNK).map((ids) =>
        db.select().from(transactionReferenceRates).where(inArray(transactionReferenceRates.transactionId, ids))),
    )
  ).flat();
  const referenceRatesByTransaction = new Map<string, typeof existingReferenceRates>();
  for (const rate of existingReferenceRates) {
    const list = referenceRatesByTransaction.get(rate.transactionId);
    if (list) list.push(rate); else referenceRatesByTransaction.set(rate.transactionId, [rate]);
  }
  if (space.countryCode === "VE") {
    for (const [index, transaction] of payload.transactions.entries()) {
      if (transaction.currency === "USD" || transaction.currency === "VES") continue;
      const id = transactionIds.get(text(transaction.id));
      const existing = id ? existingTransactionById.get(id) : undefined;
      // Un cambio de país puede dejar históricos EUR u otra moneda. Permitimos
      // reenviar exactamente esa fila para que el dispositivo la marque como
      // sincronizada, pero nunca crear ni mutar una nueva divisa fuera del
      // libro VE actual.
      if (!existing || !isUnchangedLegacyVeTransaction(
        existing,
        transaction,
        knownCategories,
        knownAccounts,
        knownSeries,
      )) {
        throw syncIssue(
          "INVALID_TRANSACTION_CURRENCY",
          ["transactions", index, "currency"],
          "VE_ALLOWS_USD_OR_VES",
          transaction,
          "transaction",
          "VE",
          "USD",
        );
      }
    }
  }
  if (space.countryCode === "VE") {
    const existingGoalCurrency = new Map(existingGoals.map((goal) => [goal.id, goal.currency]));
    for (const [index, goal] of payload.savingsGoals.entries()) {
      if (goal.currency === "USD" || goal.currency === "VES") continue;
      // Igual que un movimiento: una meta heredada de otro país puede volver a
      // subirse con su moneda (p.ej. para archivarla), pero no se crea ni se
      // cambia a una moneda fuera del libro VE.
      if (existingGoalCurrency.get(goalIds.get(text(goal.id))!) === goal.currency) continue;
      throw syncIssue(
        "INVALID_SYNC_PAYLOAD",
        ["savingsGoals", index, "currency"],
        "VE_ALLOWS_USD_OR_VES",
        goal,
        "savingsGoal",
        "VE",
        "USD",
      );
    }
  }
  const source = (localId: string) => ({
    sourceInstallationId: installationId,
    sourceLocalId: localId,
  });

  // Dos lotes del mismo espacio que traen las mismas filas en orden distinto
  // se bloqueaban en cruz (`40P01 deadlock detected`). Un bloqueo consultivo
  // de transacción por espacio, primera sentencia del batch, los serializa:
  // se libera solo al confirmar o abortar y no afecta a otros espacios.
  const writes: unknown[] = [spaceWriteLock(db, spaceId)];
  // Cada upsert de un padre devuelve su fila solo si aplicó esta versión.
  const parents = new Map<string, { collection: SyncCollection; table: VersionedTable; id: string; updatedAt: Date; writeIndex: number }>();
  const upsertParent = (collection: SyncCollection, table: VersionedTable, id: string, updatedAt: Date, upsert: { returning: (fields: { id: PgColumn }) => unknown }) => {
    parents.set(`${collection}:${id}`, { collection, table, id, updatedAt, writeIndex: writes.length });
    writes.push(upsert.returning({ id: table.id }));
    writes.push(republishNewerVersion(db, table, id, spaceId, updatedAt));
  };

  for (const [categoryIndex, row] of payload.categories.entries()) {
    const localId = text(row.id);
    const id = categoryIds.get(localId)!;
    const updatedAt = date(row.updatedAt, now);
    const isArchived = Boolean(row.isArchived);
    const current = versionIsCurrent(categories, id, spaceId, updatedAt);
    // Ausente ≠ `null`, como `occurredTime`: sin la clave (app anterior) se
    // conserva la nota guardada; `null` o "" la quitan.
    const hasNote = Object.prototype.hasOwnProperty.call(row, "note");

    upsertParent(
      "categories",
      categories,
      id,
      updatedAt,
      db
        .insert(categories)
        .values({
          id,
          spaceId,
          name: text(row.name),
          icon: stringOrNull(row.icon),
          colorToken: stringOrNull(row.colorToken),
          // `createdBy` es autoría, no una decisión del dispositivo. En una
          // inserción pertenece a la sesión autenticada; en updates el
          // COALESCE de abajo preserva la autoría ya guardada.
          createdBy: userId,
          isDefault: Boolean(row.isDefault),
          templateKey: stringOrNull(row.templateKey),
          note: hasNote ? stringOrNull(row.note) : null,
          ...source(localId),
          isArchived,
          archivedAt: isArchived ? updatedAt : null,
          createdAt: date(row.createdAt, now),
          updatedAt,
        })
        .onConflictDoUpdate({
          target: categories.id,
          set: {
            name: sql`excluded.name`,
            icon: sql`excluded.icon`,
            colorToken: sql`excluded.color_token`,
            createdBy: sql`COALESCE(${categories.createdBy}, excluded.created_by)`,
            isDefault: sql`excluded.is_default`,
            templateKey: sql`excluded.template_key`,
            ...(hasNote ? { note: sql`excluded.note` } : {}),
            sourceInstallationId: sql`excluded.source_installation_id`,
            sourceLocalId: sql`excluded.source_local_id`,
            isArchived: sql`excluded.is_archived`,
            archivedAt: sql`excluded.archived_at`,
            updatedAt: sql`excluded.updated_at`,
          },
          setWhere: sql`${categories.spaceId} = ${spaceId} AND excluded.updated_at >= ${categories.updatedAt}`,
        }),
    );

    const syncedBudgets = Array.isArray(row.budgets) ? row.budgets as Row[] : null;
    if (syncedBudgets) {
      // El array es el conjunto completo de monedas, pero solo si esta versión
      // de la categoría es la vigente: se retiran las monedas ausentes y se
      // hace upsert del resto. Una entrada sin campos de periodicidad (cliente
      // anterior a 0033) solo cambia el importe y conserva periodicidad,
      // excepciones e historial que fijó otro dispositivo.
      const withSchedule: (typeof categoryBudgets.$inferInsert)[] = [];
      const amountOnly: (typeof categoryBudgets.$inferInsert)[] = [];
      for (const [budgetIndex, budget] of syncedBudgets.entries()) {
        const currency = currencyCode(budget.currency, ["categories", categoryIndex, "budgets", budgetIndex, "currency"], row, "category");
        const amount = syncInteger(budget.budgetAmountMinor, ["categories", categoryIndex, "budgets", budgetIndex, "budgetAmountMinor"], row, "category");
        if (amount < 0) throw syncIssue("INVALID_SYNC_PAYLOAD", ["categories", categoryIndex, "budgets", budgetIndex, "budgetAmountMinor"], "MUST_BE_NON_NEGATIVE", row, "category");
        const base = { categoryId: id, currency, budgetAmountMinor: BigInt(amount), createdBy: userId };
        if (!hasBudgetSchedule(budget)) {
          amountOnly.push(base);
          continue;
        }
        // Ya validada en `validateSyncedCategory`.
        const schedule = parseCategoryBudgetSchedule(budget);
        if (isCategoryBudgetScheduleIssue(schedule)) throw new Error("INVALID_PAYLOAD");
        withSchedule.push({ ...base, ...schedule });
      }
      writes.push(db.delete(categoryBudgets).where(and(
        eq(categoryBudgets.categoryId, id),
        notInArray(categoryBudgets.currency, [...withSchedule, ...amountOnly].map((budget) => budget.currency)),
        current,
      )));
      if (withSchedule.length) {
        writes.push(insertWhen(db, categoryBudgets, withSchedule, current, sql` ON CONFLICT (category_id, currency) DO UPDATE SET budget_amount_minor = excluded.budget_amount_minor, period = excluded.period, interval_days = excluded.interval_days, anchor_on = excluded.anchor_on, overrides = excluded.overrides, history = excluded.history, updated_at = now()`));
      }
      if (amountOnly.length) {
        writes.push(insertWhen(db, categoryBudgets, amountOnly, current, sql` ON CONFLICT (category_id, currency) DO UPDATE SET budget_amount_minor = excluded.budget_amount_minor, updated_at = now()`));
      }
    } else if (row.budgetMinor !== null && row.budgetMinor !== undefined) {
      // Compatibilidad con clientes anteriores: un único presupuesto usa la
      // moneda canónica del espacio. Solo cambia el importe: la periodicidad,
      // excepciones e historial que fijó un cliente nuevo se conservan.
      const budget = syncInteger(row.budgetMinor, ["categories", categoryIndex, "budgetMinor"], row, "category");
      if (budget < 0) throw syncIssue("INVALID_SYNC_PAYLOAD", ["categories", categoryIndex, "budgetMinor"], "MUST_BE_NON_NEGATIVE", row, "category");
      writes.push(
        insertWhen(
          db,
          categoryBudgets,
          [{ categoryId: id, currency: space.currency, budgetAmountMinor: BigInt(budget), createdBy: userId }],
          current,
          sql` ON CONFLICT (category_id, currency) DO UPDATE SET budget_amount_minor = excluded.budget_amount_minor, updated_at = now()`,
        ),
      );
    }

    // Registra de forma duradera que este dispositivo llama `localId` a `id`,
    // aunque la fila de `categories` termine perteneciendo a otro dispositivo
    // (fusión por `templateKey`). Así, un futuro movimiento que solo
    // referencie esta categoría por su id local sigue resolviéndose aunque la
    // categoría no viaje de nuevo en ese lote.
    writes.push(
      db
        .insert(categoryAliases)
        .values({ spaceId, sourceInstallationId: installationId, sourceLocalId: localId, categoryId: id })
        .onConflictDoUpdate({
          target: [
            categoryAliases.spaceId,
            categoryAliases.sourceInstallationId,
            categoryAliases.sourceLocalId,
          ],
          set: { categoryId: sql`excluded.category_id`, updatedAt: sql`excluded.updated_at` },
        }),
    );
  }

  for (const [accountIndex, row] of moneyAccountRows.entries()) {
    const localId = text(row.id);
    const id = accountIds.get(localId)!;
    const updatedAt = date(row.updatedAt, now);
    const isArchived = Boolean(row.isArchived);
    const current = versionIsCurrent(moneyAccounts, id, spaceId, updatedAt);

    upsertParent(
      "moneyAccounts",
      moneyAccounts,
      id,
      updatedAt,
      db
        .insert(moneyAccounts)
        .values({
          id,
          spaceId,
          name: text(row.name),
          kind: accountKind(row.kind),
          icon: stringOrNull(row.icon),
          colorToken: stringOrNull(row.colorToken),
          primaryCurrency: text(row.currency),
          createdBy: userId,
          ...source(localId),
          isArchived,
          archivedAt: isArchived ? updatedAt : null,
          createdAt: date(row.createdAt, now),
          updatedAt,
        })
        .onConflictDoUpdate({
          target: moneyAccounts.id,
          set: {
            name: sql`excluded.name`,
            kind: sql`excluded.kind`,
            icon: sql`excluded.icon`,
            colorToken: sql`excluded.color_token`,
            primaryCurrency: sql`excluded.primary_currency`,
            createdBy: sql`COALESCE(${moneyAccounts.createdBy}, excluded.created_by)`,
            sourceInstallationId: sql`excluded.source_installation_id`,
            sourceLocalId: sql`excluded.source_local_id`,
            isArchived: sql`excluded.is_archived`,
            archivedAt: sql`excluded.archived_at`,
            updatedAt: sql`excluded.updated_at`,
          },
          setWhere: sql`${moneyAccounts.spaceId} = ${spaceId} AND excluded.updated_at >= ${moneyAccounts.updatedAt}`,
        }),
    );

    // Las monedas de una cuenta se reescriben enteras: retirar una divisa en un
    // dispositivo debe retirarla en todos. Solo si esta versión es la vigente.
    const balances = Array.isArray(row.balances) ? (row.balances as Row[]) : [];
    writes.push(
      db.delete(moneyAccountBalances).where(and(eq(moneyAccountBalances.moneyAccountId, id), current)),
    );
    const balanceRows = balances.map((balance, balanceIndex) => ({
      moneyAccountId: id,
      currency: currencyCode(balance.currency, ["moneyAccounts", accountIndex, "balances", balanceIndex, "currency"], row, "moneyAccount"),
      openingBalanceMinor: BigInt(syncInteger(balance.openingBalanceMinor, ["moneyAccounts", accountIndex, "balances", balanceIndex, "openingBalanceMinor"], row, "moneyAccount")),
      displayOrder: syncInteger(balance.position ?? balance.displayOrder, ["moneyAccounts", accountIndex, "balances", balanceIndex, "position"], row, "moneyAccount"),
    }));
    if (balanceRows.length) writes.push(insertWhen(db, moneyAccountBalances, balanceRows, current));
  }

  for (const [seriesIndex, row] of payload.recurringSeries.entries()) {
    const localId = text(row.id);
    const id = seriesIds.get(localId)!;
    const updatedAt = date(row.updatedAt, now);
    const isArchived = Boolean(row.isArchived);
    const categoryId = reference(knownCategories, row.categoryId);
    if (!categoryId) throw syncIssue("INVALID_CATEGORY_REFERENCE", ["recurringSeries", seriesIndex, "categoryId"], "REFERENCE_NOT_FOUND", row, "recurringSeries");
    const moneyAccountId = nullableReference(knownAccounts, row.moneyAccountId);
    if (moneyAccountId === undefined) throw syncIssue("INVALID_MONEY_ACCOUNT_REFERENCE", ["recurringSeries", seriesIndex, "moneyAccountId"], "REFERENCE_NOT_FOUND", row, "recurringSeries");

    const rawAmount = syncInteger(row.amountMinor, ["recurringSeries", seriesIndex, "amountMinor"], row, "recurringSeries");
    const amountMinor = BigInt(Math.max(1, rawAmount));
    const startsOn = dateOnly(row.startsOn, now.toISOString().slice(0, 10));
    const nextOccurrenceOn = isArchived
      ? null
      : stringOrNull(dateOnly(row.nextOccurrenceOn, startsOn));

    upsertParent(
      "recurringSeries",
      recurringTransactionSeries,
      id,
      updatedAt,
      db
        .insert(recurringTransactionSeries)
        .values({
          id,
          spaceId,
          categoryId,
          moneyAccountId,
          createdBy: userId,
          type: transactionType(row.type),
          amountMinor,
          currency: text(row.currency),
          title: text(row.title),
          frequency: frequency(row.frequency),
          startsOn,
          nextOccurrenceOn,
          generatedOccurrences: syncInteger(row.generatedOccurrences ?? 0, ["recurringSeries", seriesIndex, "generatedOccurrences"], row, "recurringSeries"),
          ...source(localId),
          isArchived,
          archivedAt: isArchived ? updatedAt : null,
          createdAt: date(row.createdAt, now),
          updatedAt,
        })
        .onConflictDoUpdate({
          target: recurringTransactionSeries.id,
          set: {
            categoryId: sql`excluded.category_id`,
            moneyAccountId: sql`excluded.money_account_id`,
            type: sql`excluded.type`,
            amountMinor: sql`excluded.amount_minor`,
            currency: sql`excluded.currency`,
            title: sql`excluded.title`,
            frequency: sql`excluded.frequency`,
            startsOn: sql`excluded.starts_on`,
            nextOccurrenceOn: sql`excluded.next_occurrence_on`,
            generatedOccurrences: sql`excluded.generated_occurrences`,
            createdBy: sql`COALESCE(${recurringTransactionSeries.createdBy}, excluded.created_by)`,
            sourceInstallationId: sql`excluded.source_installation_id`,
            sourceLocalId: sql`excluded.source_local_id`,
            isArchived: sql`excluded.is_archived`,
            archivedAt: sql`excluded.archived_at`,
            updatedAt: sql`excluded.updated_at`,
          },
          setWhere: sql`${recurringTransactionSeries.spaceId} = ${spaceId} AND excluded.updated_at >= ${recurringTransactionSeries.updatedAt}`,
        }),
    );
  }

  // Metas antes que movimientos: un movimiento del mismo lote puede apuntar a
  // una meta nueva, y su vínculo se resuelve en SQL contra la fila ya escrita.
  for (const row of payload.savingsGoals) {
    const localId = text(row.id);
    const id = goalIds.get(localId)!;
    const updatedAt = date(row.updatedAt, now);
    const isArchived = Boolean(row.isArchived);

    upsertParent(
      "savingsGoals",
      savingsGoals,
      id,
      updatedAt,
      db
        .insert(savingsGoals)
        .values({
          id,
          spaceId,
          name: text(row.name),
          icon: text(row.icon),
          colorToken: text(row.colorToken),
          targetAmountMinor: BigInt(integer(row.targetAmountMinor)),
          currency: text(row.currency),
          targetDate: row.targetDate == null ? null : dateOnly(row.targetDate, ""),
          status: savingsGoalStatus(row.status),
          createdBy: userId,
          ...source(localId),
          isArchived,
          archivedAt: isArchived ? updatedAt : null,
          createdAt: date(row.createdAt, now),
          updatedAt,
        })
        .onConflictDoUpdate({
          target: savingsGoals.id,
          set: {
            name: sql`excluded.name`,
            icon: sql`excluded.icon`,
            colorToken: sql`excluded.color_token`,
            targetAmountMinor: sql`excluded.target_amount_minor`,
            currency: sql`excluded.currency`,
            targetDate: sql`excluded.target_date`,
            status: sql`excluded.status`,
            createdBy: sql`COALESCE(${savingsGoals.createdBy}, excluded.created_by)`,
            sourceInstallationId: sql`excluded.source_installation_id`,
            sourceLocalId: sql`excluded.source_local_id`,
            isArchived: sql`excluded.is_archived`,
            archivedAt: sql`excluded.archived_at`,
            updatedAt: sql`excluded.updated_at`,
          },
          setWhere: sql`${savingsGoals.spaceId} = ${spaceId} AND excluded.updated_at >= ${savingsGoals.updatedAt}`,
        }),
    );
  }

  const writtenTransactionIds = new Set<string>();
  const syncedTransactionById = new Map<string, Omit<SyncedTransaction, "localId" | "applied">>();
  // Movimientos que conservan sus tasas porque su importe no cambió; ver
  // `monetaryFieldsUnchanged` más abajo.
  const preservedRateIds = new Set<string>();
  // Las filas del mismo día comparten la lectura de tasas.
  const rateCache: MovementRateCache = new Map();
  for (const [transactionIndex, row] of payload.transactions.entries()) {
    const localId = text(row.id);
    const id = transactionIds.get(localId)!;
    // Dos réplicas idénticas de la misma ocurrencia en este lote escriben una
    // sola fila canónica; sus alias se registran después del insert.
    if (writtenTransactionIds.has(id)) continue;
    writtenTransactionIds.add(id);
    const updatedAt = date(row.updatedAt, now);
    const isArchived = Boolean(row.isArchived);
    const categoryId = reference(knownCategories, row.categoryId);
    if (!categoryId) throw syncIssue("INVALID_CATEGORY_REFERENCE", ["transactions", transactionIndex, "categoryId"], "REFERENCE_NOT_FOUND", row, "transaction");
    const moneyAccountId = nullableReference(knownAccounts, row.moneyAccountId);
    if (moneyAccountId === undefined) throw syncIssue("INVALID_MONEY_ACCOUNT_REFERENCE", ["transactions", transactionIndex, "moneyAccountId"], "REFERENCE_NOT_FOUND", row, "transaction");
    const recurrenceSeriesId = nullableReference(knownSeries, row.recurrenceSeriesId);
    if (recurrenceSeriesId === undefined) throw syncIssue("INVALID_RECURRING_SERIES_REFERENCE", ["transactions", transactionIndex, "recurrenceSeriesId"], "REFERENCE_NOT_FOUND", row, "transaction");

    const rawAmount = syncInteger(row.amountMinor, ["transactions", transactionIndex, "amountMinor"], row, "transaction");
    const amountMinor = BigInt(Math.max(1, rawAmount));
    const occurredOn = dateOnly(row.occurredOn, now.toISOString().slice(0, 10));
    const currency = text(row.currency);
    const existing = existingTransactionById.get(id);
    const hasCustomRateId = Object.prototype.hasOwnProperty.call(row, "customRateId");
    const storedCustomRateId = existingCustomRateId(referenceRatesByTransaction.get(id)) ?? null;
    const customRateId = hasCustomRateId ? customRateIdValue(row.customRateId) : storedCustomRateId;
    if (hasCustomRateId && customRateId === undefined) {
      throw syncIssue("INVALID_SYNC_PAYLOAD", ["transactions", transactionIndex, "customRateId"], "INVALID_UUID", row, "transaction");
    }
    const veLedger = creatorCountryCode === "VE" && (currency === "USD" || currency === "VES");

    // Una creación siempre necesita cálculo. En updates solo cambia la
    // congelación ante campos monetarios o un cambio real de CUSTOM; título,
    // nota, categoría, cuenta y tipo preservan las filas existentes. La app
    // envía `customRateId: null` en todos los movimientos: eso no es un
    // cambio si el movimiento ya no tenía tasa personalizada. Un movimiento VES
    // sin equivalencia USD (anterior al libro contable) sí se completa.
    const regenerate = !existing ||
      existing.amountMinor !== amountMinor || existing.currency !== currency || existing.occurredOn !== occurredOn ||
      (hasCustomRateId && customRateId !== storedCustomRateId) ||
      (veLedger && currency === "VES" && existing.accountingAmountMinorUsd === null);
    let snapshot: MovementSnapshot | null = null;
    if (regenerate && veLedger) {
      const result = await buildMovementSnapshot(db, { userId, amountMinor, currency, customRateId, occurredOn, rateCache });
      if (result.error) throw new Error(result.error);
      snapshot = result.snapshot;
    }
    const accountingAmountMinorUsd = currency === "USD" ? amountMinor : snapshot?.rows.find((rate) => rate.rateSource === "BCV" && rate.displayCurrency === "USD")?.convertedAmountMinor ?? (regenerate ? null : existing?.accountingAmountMinorUsd ?? null);
    // Sin regenerar, las tasas (y `accountingAmountMinorUsd`) guardadas solo
    // son válidas para el importe/moneda/fecha leídos antes del batch. Si
    // otra petición los cambió mientras tanto, esta versión no se aplica aquí
    // y `syncSpaceData` la reintenta con una lectura nueva.
    if (!regenerate) preservedRateIds.add(id);
    const monetaryFieldsUnchanged = regenerate
      ? sql``
      : sql` AND ${transactions.amountMinor} = excluded.amount_minor AND ${transactions.currency} = excluded.currency AND ${transactions.occurredOn} = excluded.occurred_on`;
    const current = versionIsCurrent(transactions, id, spaceId, updatedAt);
    // Ausente ≠ `null`: sin la clave (app anterior, o su reintento sin ella)
    // se conserva la hora guardada; `null` la quita. No vuelve a congelar
    // tasas: es informativa.
    const hasOccurredTime = Object.prototype.hasOwnProperty.call(row, "occurredTime");
    const occurredTime = hasOccurredTime ? (row.occurredTime as string | null) : null;
    // Igual que la hora: ausente conserva el vínculo guardado y `null` lo
    // quita. Una meta desconocida, archivada o de otro espacio no rechaza el
    // movimiento: se guarda sin meta. La comprobación va en SQL, dentro del
    // batch y después de escribir las metas del lote.
    const hasSavingsGoalId = Object.prototype.hasOwnProperty.call(row, "savingsGoalId");
    const savingsGoalId = hasSavingsGoalId ? savingsGoalReference(knownGoals.get(text(row.savingsGoalId)), spaceId) : null;

    upsertParent(
      "transactions",
      transactions,
      id,
      updatedAt,
      db
        .insert(transactions)
        .values({
          id,
          spaceId,
          categoryId,
          moneyAccountId,
          createdBy: userId,
          type: transactionType(row.type),
          amountMinor,
          accountingAmountMinorUsd,
          currency,
          title: text(row.title),
          occurredOn,
          occurredTime,
          savingsGoalId,
          note: stringOrNull(row.note),
          recurrence: recurrenceKind(row.recurrence),
          recurrenceGroupId: stringOrNull(row.recurrenceGroupId),
          recurrenceSeriesId,
          sourceLocalTransactionId: stringOrNull(row.sourceTransactionId),
          ...source(localId),
          isArchived,
          archivedAt: isArchived ? updatedAt : null,
          createdAt: date(row.createdAt, now),
          updatedAt,
        })
        .onConflictDoUpdate({
          target: transactions.id,
          set: {
            categoryId: sql`excluded.category_id`,
            moneyAccountId: sql`excluded.money_account_id`,
            type: sql`excluded.type`,
            amountMinor: sql`excluded.amount_minor`,
            accountingAmountMinorUsd: sql`excluded.accounting_amount_minor_usd`,
            currency: sql`excluded.currency`,
            title: sql`excluded.title`,
            occurredOn: sql`excluded.occurred_on`,
            ...(hasOccurredTime ? { occurredTime: sql`excluded.occurred_time` } : {}),
            ...(hasSavingsGoalId ? { savingsGoalId: sql`excluded.savings_goal_id` } : {}),
            note: sql`excluded.note`,
            recurrence: sql`excluded.recurrence`,
            recurrenceGroupId: sql`excluded.recurrence_group_id`,
            recurrenceSeriesId: sql`excluded.recurrence_series_id`,
            sourceLocalTransactionId: sql`excluded.source_local_transaction_id`,
            createdBy: sql`COALESCE(${transactions.createdBy}, excluded.created_by)`,
            isArchived: sql`excluded.is_archived`,
            archivedAt: sql`excluded.archived_at`,
            updatedAt: sql`excluded.updated_at`,
          },
          setWhere: sql`${transactions.spaceId} = ${spaceId} AND excluded.updated_at >= ${transactions.updatedAt}${monetaryFieldsUnchanged}`,
        }),
    );

    if (regenerate) {
      writes.push(db.delete(transactionReferenceRates).where(and(eq(transactionReferenceRates.transactionId, id), current)));
      if (snapshot?.rows.length) writes.push(insertWhen(db, transactionReferenceRates, snapshotReferenceRateValues(id, snapshot), current));
    }

    const priorRates = referenceRatesByTransaction.get(id);
    syncedTransactionById.set(id, {
      remoteId: id,
      updatedAt: updatedAt.toISOString(),
      accountingAmountMinorUsd: accountingAmountMinorUsd === null ? null : accountingAmountMinorUsd.toString(),
      exchangeSnapshot: regenerate
        ? exchangeSnapshotFromRows(snapshot?.rows, currency)
        : exchangeSnapshotFromRows(priorRates, existing?.currency ?? currency),
    });
  }

  // Siempre se conserva el id local que cada instalación usa para la fila
  // canónica. Esto evita que un reintento o un segundo dispositivo vuelva a
  // proponer un UUID distinto para la misma ocurrencia funcional.
  for (const row of payload.transactions) {
    const localId = text(row.id);
    const id = transactionIds.get(localId)!;
    writes.push(
      db
        .insert(transactionAliases)
        .values({ spaceId, sourceInstallationId: installationId, sourceLocalId: localId, transactionId: id })
        .onConflictDoUpdate({
          target: [
            transactionAliases.spaceId,
            transactionAliases.sourceInstallationId,
            transactionAliases.sourceLocalId,
          ],
          set: { transactionId: sql`excluded.transaction_id`, updatedAt: sql`excluded.updated_at` },
        }),
    );
  }

  let results: unknown[] = [];
  // `writes[0]` es el bloqueo del espacio: sin nada más que escribir sobra.
  if (writes.length > 1) {
    try {
      results = await db.batch(writes as [never, ...never[]]) as unknown[];
    } catch (error) {
      // La resolución previa cubre reintentos y lotes ya existentes. Esta es
      // la última barrera para dos peticiones simultáneas que leyeron el
      // espacio antes de que cualquiera escribiera.
      if (isUniqueViolation(error, "transactions_series_occurred_on_idx")) {
        throw new RecurrenceOccurrenceConflictError();
      }
      throw error;
    }
  }

  // El `RETURNING` de cada upsert dice, dentro de la misma transacción, si se
  // aplicó la versión. Lo que se lee a continuación es solo para describir la
  // versión canónica a quien envió la descartada.
  const rejected = [...parents.values()].filter((parent) => {
    const returned = results[parent.writeIndex];
    return !(Array.isArray(returned) && returned.length > 0);
  });
  const canonical = await readCanonicalVersions(db, spaceId, rejected);
  const rejectedKeys = new Set(rejected.map((parent) => `${parent.collection}:${parent.id}`));
  const isRejected = (collection: SyncCollection, id: string) => rejectedKeys.has(`${collection}:${id}`);

  const raced = new Set<string>();
  const conflicts: SyncConflict[] = [];
  const syncedTransactions: SyncedTransaction[] = [];
  const idsByCollection: Record<SyncCollection, Map<string, string>> = {
    categories: categoryIds,
    moneyAccounts: accountIds,
    recurringSeries: seriesIds,
    savingsGoals: goalIds,
    transactions: transactionIds,
  };
  for (const collection of SYNC_COLLECTIONS) {
    for (const row of payload[collection]) {
      const localId = text(row.id);
      const id = idsByCollection[collection].get(localId)!;
      if (!isRejected(collection, id)) continue;
      const stored = canonical.get(`${collection}:${id}`);
      const incoming = parents.get(`${collection}:${id}`)!.updatedAt;
      if (collection === "transactions" && stored?.inSpace && stored.updatedAt <= incoming && preservedRateIds.has(id)) {
        raced.add(localId);
        continue;
      }
      conflicts.push({
        collection,
        localId,
        remoteId: id,
        reason: stored?.inSpace ? "NEWER_VERSION" : "NOT_IN_SPACE",
        serverUpdatedAt: stored?.inSpace ? stored.updatedAt.toISOString() : null,
      });
    }
  }

  for (const row of payload.transactions) {
    const localId = text(row.id);
    const id = transactionIds.get(localId)!;
    if (!isRejected("transactions", id)) {
      syncedTransactions.push({ localId, applied: true, ...syncedTransactionById.get(id)! });
      continue;
    }
    const stored = canonical.get(`transactions:${id}`);
    syncedTransactions.push(
      stored?.inSpace
        ? {
            localId,
            applied: false,
            remoteId: id,
            updatedAt: stored.updatedAt.toISOString(),
            accountingAmountMinorUsd: stored.accountingAmountMinorUsd?.toString() ?? null,
            exchangeSnapshot: exchangeSnapshotFromRows(stored.rates, stored.currency ?? ""),
          }
        : { localId, applied: false, remoteId: id, updatedAt: null, accountingAmountMinorUsd: null, exchangeSnapshot: null },
    );
  }

  return {
    raced,
    result: {
      categoryCount: payload.categories.length,
      moneyAccountCount: moneyAccountRows.length,
      recurringSeriesCount: payload.recurringSeries.length,
      savingsGoalCount: payload.savingsGoals.length,
      transactionCount: payload.transactions.length,
      ...(payload.categories.length
        ? { categories: payload.categories.map((row) => ({ localId: text(row.id), remoteId: categoryIds.get(text(row.id))! })) }
        : {}),
      ...(syncedTransactions.length ? { transactions: syncedTransactions } : {}),
      ...(conflicts.length ? { conflicts } : {}),
    },
  };
}

type CanonicalVersion = {
  updatedAt: Date;
  inSpace: boolean;
  accountingAmountMinorUsd?: bigint | null;
  currency?: string;
  rates?: (typeof transactionReferenceRates.$inferSelect)[];
};

/** Estado actual de las filas cuya versión enviada no se aplicó. */
async function readCanonicalVersions(
  db: Database,
  spaceId: string,
  rejected: { collection: SyncCollection; table: VersionedTable; id: string }[],
): Promise<Map<string, CanonicalVersion>> {
  const canonical = new Map<string, CanonicalVersion>();
  if (!rejected.length) return canonical;

  for (const collection of ["categories", "moneyAccounts", "recurringSeries", "savingsGoals"] as const) {
    const group = rejected.filter((parent) => parent.collection === collection);
    if (!group.length) continue;
    const table = group[0]!.table;
    const rows = await db
      .select({ id: table.id, spaceId: table.spaceId, updatedAt: table.updatedAt })
      .from(table)
      .where(inArray(table.id, group.map((parent) => parent.id)));
    for (const row of rows) {
      canonical.set(`${collection}:${row.id}`, { updatedAt: row.updatedAt, inSpace: row.spaceId === spaceId });
    }
  }

  const transactionIds = rejected.filter((parent) => parent.collection === "transactions").map((parent) => parent.id);
  if (transactionIds.length) {
    const [rows, rates] = await Promise.all([
      db
        .select({
          id: transactions.id,
          spaceId: transactions.spaceId,
          updatedAt: transactions.updatedAt,
          accountingAmountMinorUsd: transactions.accountingAmountMinorUsd,
          currency: transactions.currency,
        })
        .from(transactions)
        .where(inArray(transactions.id, transactionIds)),
      db.select().from(transactionReferenceRates).where(inArray(transactionReferenceRates.transactionId, transactionIds)),
    ]);
    for (const row of rows) {
      // Nunca se describe una fila de otro espacio: solo se marca como ajena.
      canonical.set(
        `transactions:${row.id}`,
        row.spaceId === spaceId
          ? {
              updatedAt: row.updatedAt,
              inSpace: true,
              accountingAmountMinorUsd: row.accountingAmountMinorUsd,
              currency: row.currency,
              rates: rates.filter((rate) => rate.transactionId === row.id),
            }
          : { updatedAt: row.updatedAt, inSpace: false },
      );
    }
  }
  return canonical;
}

const BUDGET_SCHEDULE_FIELDS = ["period", "intervalDays", "anchorOn", "overrides", "history"] as const;

/** Los clientes anteriores a la migración 0033 no envían ninguno de estos campos. */
function hasBudgetSchedule(budget: Row): boolean {
  return BUDGET_SCHEDULE_FIELDS.some((field) => budget[field] !== undefined);
}

function customRateIdValue(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" && UUID.test(value) ? value : undefined;
}

async function assertRemoteIdsBelongToSpace(
  db: Database,
  spaceId: string,
  payload: NormalizedPayload,
): Promise<void> {
  const categoryIds = remoteUuidIds(payload.categories);
  const accountIds = remoteUuidIds(payload.moneyAccounts);
  const seriesIds = remoteUuidIds(payload.recurringSeries);
  const transactionIds = remoteUuidIds(payload.transactions);
  const goalIds = remoteUuidIds(payload.savingsGoals);
  const [categoryOwners, accountOwners, seriesOwners, transactionOwners, goalOwners] = await Promise.all([
    categoryIds.length
      ? db.select({ id: categories.id, spaceId: categories.spaceId }).from(categories).where(inArray(categories.id, categoryIds))
      : Promise.resolve([]),
    accountIds.length
      ? db.select({ id: moneyAccounts.id, spaceId: moneyAccounts.spaceId }).from(moneyAccounts).where(inArray(moneyAccounts.id, accountIds))
      : Promise.resolve([]),
    seriesIds.length
      ? db.select({ id: recurringTransactionSeries.id, spaceId: recurringTransactionSeries.spaceId }).from(recurringTransactionSeries).where(inArray(recurringTransactionSeries.id, seriesIds))
      : Promise.resolve([]),
    transactionIds.length
      ? db.select({ id: transactions.id, spaceId: transactions.spaceId }).from(transactions).where(inArray(transactions.id, transactionIds))
      : Promise.resolve([]),
    goalIds.length
      ? db.select({ id: savingsGoals.id, spaceId: savingsGoals.spaceId }).from(savingsGoals).where(inArray(savingsGoals.id, goalIds))
      : Promise.resolve([]),
  ]);

  assertCollectionOwners("categories", payload.categories, categoryOwners, spaceId);
  assertCollectionOwners("moneyAccounts", payload.moneyAccounts, accountOwners, spaceId);
  assertCollectionOwners("recurringSeries", payload.recurringSeries, seriesOwners, spaceId);
  assertCollectionOwners("transactions", payload.transactions, transactionOwners, spaceId);
  assertCollectionOwners("savingsGoals", payload.savingsGoals, goalOwners, spaceId);
}

function remoteUuidIds(rows: Row[]): string[] {
  return [...new Set(rows.flatMap((row) =>
    typeof row.remoteId === "string" && UUID.test(row.remoteId) ? [row.remoteId] : []
  ))];
}

function assertCollectionOwners(
  collection: SyncCollection,
  rows: Row[],
  owners: { id: string; spaceId: string }[],
  spaceId: string,
): void {
  const foreignIds = new Set(owners.filter((owner) => owner.spaceId !== spaceId).map((owner) => owner.id));
  const index = rows.findIndex((row) => typeof row.remoteId === "string" && foreignIds.has(row.remoteId));
  if (index < 0) return;
  throw syncIssue(
    "ENTITY_BELONGS_TO_ANOTHER_SPACE",
    [collection, index, "remoteId"],
    "REMOTE_ID_NOT_AVAILABLE_IN_SPACE",
    rows[index],
    collection,
  );
}

function validatePayload(payload: NormalizedPayload): void {
  if (!Array.isArray(payload.savingsGoals)) throw syncIssue("INVALID_SYNC_PAYLOAD", ["savingsGoals"], "EXPECTED_ARRAY");
  validateUniqueLocalIds(payload);
  for (const [index, row] of payload.categories.entries()) validateSyncedCategory(row, index);
  for (const [index, row] of payload.moneyAccounts.entries()) validateSyncedAccount(row, index);
  for (const [index, row] of payload.recurringSeries.entries()) validateSyncedSeries(row, index);
  for (const [index, row] of payload.savingsGoals.entries()) validateSyncedSavingsGoal(row, index);
  for (const [index, row] of payload.transactions.entries()) validateSyncedTransaction(row, index);
}

/**
 * La moneda se valida aquí con `currencyCode`; la regla de VE (solo USD/VES)
 * se aplica en `syncOnce`, cuando ya se conoce el país del espacio, igual que
 * con los movimientos.
 */
function validateSyncedSavingsGoal(row: Row, index: number): void {
  assertAllowedFields(row, index, "savingsGoals", "savingsGoal", [
    "id", "remoteId", "name", "icon", "colorToken", "targetAmountMinor", "currency",
    "targetDate", "status", "createdBy", "isArchived", "createdAt", "updatedAt",
  ]);
  requiredText(row.name, ["savingsGoals", index, "name"], row, "savingsGoal");
  requiredText(row.icon, ["savingsGoals", index, "icon"], row, "savingsGoal");
  requiredText(row.colorToken, ["savingsGoals", index, "colorToken"], row, "savingsGoal");
  positiveInteger(row.targetAmountMinor, ["savingsGoals", index, "targetAmountMinor"], row, "savingsGoal");
  currencyCode(row.currency, ["savingsGoals", index, "currency"], row, "savingsGoal");
  if (row.targetDate !== null && row.targetDate !== undefined) {
    requiredDateOnly(row.targetDate, ["savingsGoals", index, "targetDate"], row, "savingsGoal");
  }
  if (typeof row.status !== "string" || !SAVINGS_GOAL_STATUSES.has(row.status)) {
    throw syncIssue("INVALID_SYNC_PAYLOAD", ["savingsGoals", index, "status"], "INVALID_SAVINGS_GOAL_STATUS", row, "savingsGoal");
  }
  requiredBoolean(row.isArchived, ["savingsGoals", index, "isArchived"], row, "savingsGoal");
  requiredTimestamp(row.createdAt, ["savingsGoals", index, "createdAt"], row, "savingsGoal");
  requiredTimestamp(row.updatedAt, ["savingsGoals", index, "updatedAt"], row, "savingsGoal");
}

function validateSyncedCategory(row: Row, index: number): void {
  assertAllowedFields(row, index, "categories", "category", [
    "id", "remoteId", "name", "icon", "colorToken", "budgetMinor", "budgets",
    "isDefault", "templateKey", "isArchived", "createdAt", "updatedAt", "createdBy", "note",
  ]);
  // Opcional: una app anterior no la envía. Mal formada no es "campo
  // desconocido" (`FIELD_NOT_ALLOWED`), que la app usa para dejar de enviarla.
  if (Object.prototype.hasOwnProperty.call(row, "note") && row.note !== null && typeof row.note !== "string") {
    throw syncIssue("INVALID_SYNC_PAYLOAD", ["categories", index, "note"], "EXPECTED_STRING_OR_NULL", row, "category");
  }
  requiredText(row.name, ["categories", index, "name"], row, "category");
  requiredBoolean(row.isDefault, ["categories", index, "isDefault"], row, "category");
  requiredBoolean(row.isArchived, ["categories", index, "isArchived"], row, "category");
  requiredTimestamp(row.createdAt, ["categories", index, "createdAt"], row, "category");
  requiredTimestamp(row.updatedAt, ["categories", index, "updatedAt"], row, "category");
  if (row.budgetMinor !== null && row.budgetMinor !== undefined) {
    nonNegativeInteger(row.budgetMinor, ["categories", index, "budgetMinor"], row, "category");
  }
  if (row.budgets !== undefined) {
    if (!Array.isArray(row.budgets)) throw syncIssue("INVALID_SYNC_PAYLOAD", ["categories", index, "budgets"], "EXPECTED_ARRAY", row, "category");
    const currencies = new Set<string>();
    for (const [budgetIndex, value] of row.budgets.entries()) {
      if (!isRow(value)) throw syncIssue("INVALID_SYNC_PAYLOAD", ["categories", index, "budgets", budgetIndex], "EXPECTED_OBJECT", row, "category");
      const currency = currencyCode(value.currency, ["categories", index, "budgets", budgetIndex, "currency"], row, "category");
      if (currencies.has(currency)) throw syncIssue("INVALID_SYNC_PAYLOAD", ["categories", index, "budgets", budgetIndex, "currency"], "DUPLICATE_CURRENCY", row, "category");
      currencies.add(currency);
      nonNegativeInteger(value.budgetAmountMinor, ["categories", index, "budgets", budgetIndex, "budgetAmountMinor"], row, "category");
      const schedule = parseCategoryBudgetSchedule(value);
      if (isCategoryBudgetScheduleIssue(schedule)) {
        throw syncIssue("INVALID_SYNC_PAYLOAD", ["categories", index, "budgets", budgetIndex, ...schedule.path], schedule.reason, row, "category");
      }
    }
  }
}

function validateSyncedAccount(row: Row, index: number): void {
  assertAllowedFields(row, index, "moneyAccounts", "moneyAccount", [
    "id", "remoteId", "name", "kind", "icon", "colorToken", "currency", "balances",
    "isArchived", "createdAt", "updatedAt", "createdBy",
  ]);
  requiredText(row.name, ["moneyAccounts", index, "name"], row, "moneyAccount");
  if (row.kind !== "cash" && row.kind !== "bank" && row.kind !== "card") {
    throw syncIssue("INVALID_SYNC_PAYLOAD", ["moneyAccounts", index, "kind"], "INVALID_ACCOUNT_KIND", row, "moneyAccount");
  }
  currencyCode(row.currency, ["moneyAccounts", index, "currency"], row, "moneyAccount");
  requiredBoolean(row.isArchived, ["moneyAccounts", index, "isArchived"], row, "moneyAccount");
  requiredTimestamp(row.createdAt, ["moneyAccounts", index, "createdAt"], row, "moneyAccount");
  requiredTimestamp(row.updatedAt, ["moneyAccounts", index, "updatedAt"], row, "moneyAccount");
  if (!Array.isArray(row.balances) || row.balances.length === 0) {
    throw syncIssue("INVALID_SYNC_PAYLOAD", ["moneyAccounts", index, "balances"], "REQUIRES_AT_LEAST_ONE_BALANCE", row, "moneyAccount");
  }
  const currencies = new Set<string>();
  for (const [balanceIndex, value] of row.balances.entries()) {
    if (!isRow(value)) throw syncIssue("INVALID_SYNC_PAYLOAD", ["moneyAccounts", index, "balances", balanceIndex], "EXPECTED_OBJECT", row, "moneyAccount");
    const currency = currencyCode(value.currency, ["moneyAccounts", index, "balances", balanceIndex, "currency"], row, "moneyAccount");
    if (currencies.has(currency)) throw syncIssue("INVALID_SYNC_PAYLOAD", ["moneyAccounts", index, "balances", balanceIndex, "currency"], "DUPLICATE_CURRENCY", row, "moneyAccount");
    currencies.add(currency);
    syncInteger(value.openingBalanceMinor, ["moneyAccounts", index, "balances", balanceIndex, "openingBalanceMinor"], row, "moneyAccount");
    nonNegativeInteger(value.position ?? value.displayOrder, ["moneyAccounts", index, "balances", balanceIndex, "position"], row, "moneyAccount");
  }
  // La regla de pertenencia de la moneda primaria se comprueba después de
  // conocer el país, para que VE pueda devolver su código específico.
}

function validateSyncedSeries(row: Row, index: number): void {
  assertAllowedFields(row, index, "recurringSeries", "recurringSeries", [
    "id", "remoteId", "categoryId", "moneyAccountId", "createdBy", "type", "amountMinor",
    "currency", "title", "frequency", "startsOn", "generatedOccurrences", "nextOccurrenceOn",
    "isArchived", "createdAt", "updatedAt",
  ]);
  requiredText(row.categoryId, ["recurringSeries", index, "categoryId"], row, "recurringSeries");
  requiredTransactionType(row.type, ["recurringSeries", index, "type"], row, "recurringSeries");
  positiveInteger(row.amountMinor, ["recurringSeries", index, "amountMinor"], row, "recurringSeries");
  currencyCode(row.currency, ["recurringSeries", index, "currency"], row, "recurringSeries");
  requiredText(row.title, ["recurringSeries", index, "title"], row, "recurringSeries");
  if (!new Set(["weekly", "biweekly", "monthly", "custom"]).has(String(row.frequency))) {
    throw syncIssue("INVALID_SYNC_PAYLOAD", ["recurringSeries", index, "frequency"], "INVALID_FREQUENCY", row, "recurringSeries");
  }
  requiredDateOnly(row.startsOn, ["recurringSeries", index, "startsOn"], row, "recurringSeries");
  if (row.generatedOccurrences !== undefined) {
    nonNegativeInteger(row.generatedOccurrences, ["recurringSeries", index, "generatedOccurrences"], row, "recurringSeries");
  }
  if (row.nextOccurrenceOn !== null && row.nextOccurrenceOn !== undefined) requiredDateOnly(row.nextOccurrenceOn, ["recurringSeries", index, "nextOccurrenceOn"], row, "recurringSeries");
  requiredBoolean(row.isArchived, ["recurringSeries", index, "isArchived"], row, "recurringSeries");
  requiredTimestamp(row.createdAt, ["recurringSeries", index, "createdAt"], row, "recurringSeries");
  requiredTimestamp(row.updatedAt, ["recurringSeries", index, "updatedAt"], row, "recurringSeries");
}

function validateSyncedTransaction(row: Row, index: number) {
  // Las equivalencias congeladas solo se originan en el servidor. Este filtro
  // explícito evita que un cliente offline (o una versión antigua modificada)
  // pueda inyectar una tasa que luego parezca histórica.
  const allowedFields = new Set([
    "id", "remoteId", "categoryId", "moneyAccountId", "createdBy", "type",
    "amountMinor", "currency", "title", "occurredOn", "note", "recurrence",
    "recurrenceGroupId", "recurrenceSeriesId", "sourceTransactionId", "isArchived",
    "createdAt", "updatedAt", "customRateId", "occurredTime", "savingsGoalId",
  ]);
  const unexpected = Object.keys(row).find((field) => !allowedFields.has(field));
  if (unexpected) throw syncIssue("INVALID_SYNC_PAYLOAD", ["transactions", index, unexpected], "FIELD_NOT_ALLOWED", row, "transaction");
  if (Object.prototype.hasOwnProperty.call(row, "customRateId") && customRateIdValue(row.customRateId) === undefined) {
    throw syncIssue("INVALID_SYNC_PAYLOAD", ["transactions", index, "customRateId"], "INVALID_UUID", row, "transaction");
  }
  requiredText(row.categoryId, ["transactions", index, "categoryId"], row, "transaction");
  requiredTransactionType(row.type, ["transactions", index, "type"], row, "transaction");
  positiveInteger(row.amountMinor, ["transactions", index, "amountMinor"], row, "transaction");
  currencyCode(row.currency, ["transactions", index, "currency"], row, "transaction");
  requiredText(row.title, ["transactions", index, "title"], row, "transaction");
  requiredDateOnly(row.occurredOn, ["transactions", index, "occurredOn"], row, "transaction");
  // Opcional: una app anterior no la envía. Mal formada no es "campo
  // desconocido" (`FIELD_NOT_ALLOWED`), que la app usa para dejar de enviarla.
  if (Object.prototype.hasOwnProperty.call(row, "occurredTime") && row.occurredTime !== null && !isTimeOfDay(row.occurredTime)) {
    throw syncIssue("INVALID_SYNC_PAYLOAD", ["transactions", index, "occurredTime"], "INVALID_TIME_OF_DAY", row, "transaction");
  }
  // Una referencia desconocida se guarda como `null`; solo un tipo erróneo
  // invalida el lote.
  if (Object.prototype.hasOwnProperty.call(row, "savingsGoalId") && row.savingsGoalId !== null && typeof row.savingsGoalId !== "string") {
    throw syncIssue("INVALID_SYNC_PAYLOAD", ["transactions", index, "savingsGoalId"], "EXPECTED_STRING_OR_NULL", row, "transaction");
  }
  requiredBoolean(row.isArchived, ["transactions", index, "isArchived"], row, "transaction");
  requiredTimestamp(row.createdAt, ["transactions", index, "createdAt"], row, "transaction");
  requiredTimestamp(row.updatedAt, ["transactions", index, "updatedAt"], row, "transaction");
}

/** Las cuentas de sync son otra puerta de escritura, no un bypass de VE. */
function validateVeSyncedAccount(row: Row, index: number): void {
  if (Boolean(row.isArchived)) return;
  const balances = Array.isArray(row.balances) ? (row.balances as Row[]) : [];
  if (balances.length !== 1 || balances[0]?.currency !== "USD") {
    throw syncIssue("VE_ACCOUNT_MULTI_CURRENCY_NOT_ALLOWED", ["moneyAccounts", index, "balances"], "VE_REQUIRES_SINGLE_USD_BALANCE", row, "moneyAccount", "VE", "USD");
  }
  if (row.currency !== "USD") {
    throw syncIssue("INVALID_MONEY_ACCOUNT_CURRENCY", ["moneyAccounts", index, "currency"], "VE_REQUIRES_USD_ACCOUNT", row, "moneyAccount", "VE", "USD");
  }
}

function validatePrimaryAccountBalance(row: Row, index: number): void {
  const balances = row.balances as Row[];
  if (!balances.some((balance) => balance.currency === row.currency)) {
    throw syncIssue("INVALID_SYNC_PAYLOAD", ["moneyAccounts", index, "balances"], "PRIMARY_CURRENCY_BALANCE_REQUIRED", row, "moneyAccount");
  }
}

function validateUniqueLocalIds(payload: NormalizedPayload): void {
  for (const collection of SYNC_COLLECTIONS) {
    const seen = new Set<string>();
    for (const [index, row] of payload[collection].entries()) {
      const id = text(row.id);
      if (!id) throw syncIssue("INVALID_SYNC_PAYLOAD", [collection, index, "id"], "REQUIRED_STRING", row, collection);
      if (seen.has(id)) throw syncIssue("INVALID_SYNC_PAYLOAD", [collection, index, "id"], "DUPLICATE_LOCAL_ID", row, collection);
      seen.add(id);
    }
  }
}

function syncIssue(
  code: SyncValidationCode,
  path: (string | number)[],
  reason: string,
  row?: Row,
  entityType?: string,
  countryCode?: string | null,
  canonicalCurrency?: string,
) {
  return new SyncValidationError(code, {
    path,
    reason,
    entityType,
    localEntityId: row ? text(row.id) || undefined : undefined,
    countryCode,
    canonicalCurrency,
  });
}

function syncInteger(value: unknown, path: (string | number)[], row: Row, entityType: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw syncIssue("INVALID_SYNC_PAYLOAD", path, "EXPECTED_SAFE_INTEGER_NUMBER", row, entityType);
  }
  return value;
}

function nonNegativeInteger(value: unknown, path: (string | number)[], row: Row, entityType: string) {
  const parsed = syncInteger(value, path, row, entityType);
  if (parsed < 0) throw syncIssue("INVALID_SYNC_PAYLOAD", path, "MUST_BE_NON_NEGATIVE", row, entityType);
  return parsed;
}

function positiveInteger(value: unknown, path: (string | number)[], row: Row, entityType: string) {
  const parsed = syncInteger(value, path, row, entityType);
  if (parsed <= 0) throw syncIssue("INVALID_SYNC_PAYLOAD", path, "MUST_BE_POSITIVE", row, entityType);
  return parsed;
}

function currencyCode(value: unknown, path: (string | number)[], row: Row, entityType: string) {
  if (typeof value !== "string" || !/^[A-Z]{3}$/.test(value)) {
    throw syncIssue("INVALID_SYNC_PAYLOAD", path, "EXPECTED_ISO_4217_CODE", row, entityType);
  }
  return value;
}

function requiredText(value: unknown, path: (string | number)[], row: Row, entityType: string): string {
  const parsed = text(value);
  if (!parsed) throw syncIssue("INVALID_SYNC_PAYLOAD", path, "REQUIRED_STRING", row, entityType);
  return parsed;
}

function requiredBoolean(value: unknown, path: (string | number)[], row: Row, entityType: string): void {
  if (typeof value !== "boolean") throw syncIssue("INVALID_SYNC_PAYLOAD", path, "EXPECTED_BOOLEAN", row, entityType);
}

function requiredTimestamp(value: unknown, path: (string | number)[], row: Row, entityType: string): void {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw syncIssue("INVALID_SYNC_PAYLOAD", path, "EXPECTED_ISO_TIMESTAMP", row, entityType);
  }
}

function requiredDateOnly(value: unknown, path: (string | number)[], row: Row, entityType: string): void {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00.000Z`))) {
    throw syncIssue("INVALID_SYNC_PAYLOAD", path, "EXPECTED_ISO_DATE", row, entityType);
  }
}

function requiredTransactionType(value: unknown, path: (string | number)[], row: Row, entityType: string): void {
  if (value !== "income" && value !== "expense") {
    throw syncIssue("INVALID_SYNC_PAYLOAD", path, "INVALID_TRANSACTION_TYPE", row, entityType);
  }
}

function assertAllowedFields(
  row: Row,
  index: number,
  collection: string,
  entityType: string,
  fields: string[],
): void {
  const allowed = new Set(fields);
  const unexpected = Object.keys(row).find((field) => !allowed.has(field));
  if (unexpected) throw syncIssue("INVALID_SYNC_PAYLOAD", [collection, index, unexpected], "FIELD_NOT_ALLOWED", row, entityType);
}

function isRow(value: unknown): value is Row {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function existingCustomRateId(rows: { rateSource: string; customRateId: string | null }[] | undefined): string | null | undefined {
  const custom = rows?.find((row) => row.rateSource === "CUSTOM");
  return custom?.customRateId;
}

function isUnchangedLegacyVeTransaction(
  existing: ExistingTransaction,
  row: Row,
  knownCategories: Map<string, string>,
  knownAccounts: Map<string, string>,
  knownSeries: Map<string, string>,
) {
  return existing.categoryId === reference(knownCategories, row.categoryId)
    && existing.moneyAccountId === reference(knownAccounts, row.moneyAccountId)
    && existing.type === transactionType(row.type)
    && existing.amountMinor === BigInt(Math.max(1, integer(row.amountMinor)))
    && existing.currency === text(row.currency)
    && existing.title === text(row.title)
    && existing.occurredOn === dateOnly(row.occurredOn, "")
    && existing.note === stringOrNull(row.note)
    && existing.recurrence === recurrenceKind(row.recurrence)
    && existing.recurrenceGroupId === stringOrNull(row.recurrenceGroupId)
    && existing.recurrenceSeriesId === reference(knownSeries, row.recurrenceSeriesId)
    && existing.isArchived === Boolean(row.isArchived);
}

function referenceMap(
  resolved: Map<string, string>,
  existing: ExistingCategory[],
  aliases: { sourceLocalId: string; categoryId: string }[] = [],
) {
  const map = new Map(resolved);
  for (const row of existing) {
    if (row.sourceLocalId && !map.has(row.sourceLocalId)) map.set(row.sourceLocalId, row.id);
    if (row.templateKey && !map.has(row.templateKey)) map.set(row.templateKey, row.id);
    if (!map.has(row.id)) map.set(row.id, row.id);
  }
  for (const alias of aliases) {
    if (!map.has(alias.sourceLocalId)) map.set(alias.sourceLocalId, alias.categoryId);
  }
  return map;
}

function reference(map: Map<string, string>, value: unknown): string | null {
  const localId = text(value);
  if (!localId) return null;
  return map.get(localId) ?? null;
}

/** `undefined` distingue una referencia enviada pero desconocida de `null`. */
function nullableReference(map: Map<string, string>, value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  const localId = text(value);
  if (!localId) return undefined;
  return map.get(localId);
}

/**
 * Vínculo a una meta resuelto dentro del batch: solo si existe en este espacio
 * y no está archivada. Si no, `NULL` (y la FK nunca falla).
 */
function savingsGoalReference(goalId: string | undefined, spaceId: string) {
  if (!goalId) return null;
  return sql`(SELECT ${savingsGoals.id} FROM ${savingsGoals} WHERE ${savingsGoals.id} = ${goalId}::uuid AND ${savingsGoals.spaceId} = ${spaceId}::uuid AND ${savingsGoals.isArchived} = false)`;
}

function savingsGoalStatus(value: unknown) {
  if (value === "active" || value === "completed" || value === "cancelled") return value;
  throw new Error("INVALID_PAYLOAD");
}

const TIME_OF_DAY = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

/** Hora de reloj local `HH:mm` (24 h, sin segundos ni zona). */
function isTimeOfDay(value: unknown): value is string {
  return typeof value === "string" && TIME_OF_DAY.test(value);
}

function text(value: unknown) {
  if (typeof value !== "string") return "";
  const clean = withoutNul(value).trim();
  return clean ? clean : "";
}

function stringOrNull(value: unknown) {
  if (typeof value !== "string") return null;
  const clean = withoutNul(value);
  return clean.length > 0 ? clean : null;
}

function integer(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error("INVALID_PAYLOAD");
  }
  return value;
}

function date(value: unknown, fallback: Date) {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) return fallback;
  return new Date(value);
}

function dateOnly(value: unknown, fallback: string): string {
  if (typeof value === "string") {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
    if (match) return match[1];
  }
  return fallback;
}

function accountKind(value: unknown) {
  if (value === "cash" || value === "bank" || value === "card") return value;
  throw new Error("INVALID_PAYLOAD");
}

function transactionType(value: unknown) {
  if (value === "income" || value === "expense") return value;
  throw new Error("INVALID_PAYLOAD");
}

function frequency(value: unknown) {
  if (value === "weekly" || value === "biweekly" || value === "monthly" || value === "custom") {
    return value;
  }
  throw new Error("INVALID_PAYLOAD");
}

function recurrenceKind(value: unknown) {
  if (value === undefined || value === null) return "once" as const;
  if (
    value === "once" ||
    value === "weekly" ||
    value === "biweekly" ||
    value === "monthly" ||
    value === "custom"
  ) {
    return value;
  }
  throw new Error("INVALID_PAYLOAD");
}
