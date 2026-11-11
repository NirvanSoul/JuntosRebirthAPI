# Metas de ahorro sincronizadas (2026-11-11)

Contrato entre Juntos API y la app (`Juntos Rebirth`) para que las metas de
ahorro viajen entre dispositivos y entre los miembros de un espacio. Sigue el
mismo patrón que `occurredTime` (`USDT_Y_HORA_MOVIMIENTOS_2026-11-04.md`): un
campo nuevo, opcional en la subida, y "clave ausente ≠ `null`" en la bajada.

## Qué NO cambia

- Una aportación es un movimiento `expense` y un retiro un `income`, los dos de
  la categoría con `templateKey: 'savings-goal'` (ya sincroniza; el índice único
  `(space_id, template_key)` hace converger a dos dispositivos).
- **El progreso nunca se guarda en el servidor.** La app lo calcula desde los
  movimientos vivos con `savingsGoalId`. No hay columna de "monto ahorrado".
- La moneda de una meta queda fija después de crearla (regla de la app).

## Migración 0037 (`drizzle/0037_savings_goals.sql`)

- Tabla `savings_goals`: `id`, `space_id` (→ `spaces`, cascade), `name`, `icon`,
  `color_token`, `target_amount_minor` (bigint, CHECK > 0), `currency`,
  `target_date` (date, nula), `status` (CHECK `active|completed|cancelled`),
  `created_by` (→ `user`, set null), `source_installation_id`,
  `source_local_id`, `is_archived`, `archived_at`, `created_at`, `updated_at`
  (reloj del cliente, LWW) y `server_updated_at` (trigger de la 0027).
  Índices `(space_id, server_updated_at)`, `(space_id, created_at)` y el único
  parcial `(space_id, source_installation_id, source_local_id)`.
- `transactions.savings_goal_id` uuid nulo → `savings_goals(id)` `ON DELETE SET
  NULL`, con índice. FK añadida `NOT VALID` + `VALIDATE`.
- `/health/db` responde `schema_outdated` si falta la tabla o la columna.

## Subida: `POST /v1/spaces/:spaceId/sync`

Nueva colección **opcional** `savingsGoals` en el cuerpo. Si no viene (app
anterior) equivale a `[]`. Si viene, debe ser un array.

```jsonc
{
  "installationId": "…",
  "categories": [], "moneyAccounts": [], "recurringSeries": [],
  "savingsGoals": [
    {
      "id": "local-goal-1",          // id local, obligatorio, único en el lote
      "remoteId": "uuid" | null,
      "name": "Viaje",               // obligatorio
      "icon": "airplane",            // obligatorio (CategoryIconName)
      "colorToken": "sky",           // obligatorio (CategoryColorToken)
      "targetAmountMinor": 150000,   // entero seguro > 0, unidades menores
      "currency": "EUR",             // ISO 4217; en VE solo USD o VES
      "targetDate": "2027-06-01",    // YYYY-MM-DD o null
      "status": "active",            // active | completed | cancelled
      "createdBy": "…",              // se ignora: el autor es la sesión
      "isArchived": false,           // true = eliminar (tombstone)
      "createdAt": "ISO", "updatedAt": "ISO"
    }
  ],
  "transactions": [
    { "...": "...", "savingsGoalId": "local-goal-1" | "uuid" | null }
  ]
}
```

Reglas:

1. **Campos permitidos**: exactamente los de arriba. Cualquier otro →
   `400 INVALID_SYNC_PAYLOAD` con `reason: "FIELD_NOT_ALLOWED"`.
2. **Identidad**: igual que cuentas y series (`resolveIds`): fila ya enlazada
   por instalación + id local, luego `remoteId` UUID, luego uno nuevo. Reenviar
   el mismo lote es idempotente.
3. **LWW** por `updatedAt`. Una versión vieja vuelve en `conflicts` con
   `collection: "savingsGoals"`, `reason: "NEWER_VERSION"` y el
   `serverUpdatedAt` canónico, y se republica por `/v1/sync/changes`.
   Un `remoteId` de otro espacio → `ENTITY_BELONGS_TO_ANOTHER_SPACE`
   (como el resto de colecciones); `NOT_IN_SPACE` en `conflicts` si aparece
   durante el batch.
4. **Venezuela**: moneda distinta de USD/VES → `400 INVALID_SYNC_PAYLOAD`,
   `path: ["savingsGoals", i, "currency"]`, `reason: "VE_ALLOWS_USD_OR_VES"`.
   Excepción: una meta ya guardada con esa misma moneda (heredada de otro país)
   puede volver a subirse, por ejemplo para archivarla.
5. **Otros errores de validación** (`reason`): `MUST_BE_POSITIVE`,
   `EXPECTED_SAFE_INTEGER_NUMBER`, `EXPECTED_ISO_4217_CODE`,
   `EXPECTED_ISO_DATE`, `INVALID_SAVINGS_GOAL_STATUS`, `REQUIRED_STRING`,
   `EXPECTED_BOOLEAN`, `EXPECTED_ISO_TIMESTAMP`, `DUPLICATE_LOCAL_ID`.
6. Las metas se escriben **antes** que los movimientos del mismo lote.
7. La respuesta incluye `savingsGoalCount`.

### `savingsGoalId` en cada movimiento

- Se resuelve como `moneyAccountId`: id local de una meta del mismo lote, id
  local ya enlazado en el servidor o id remoto.
- **Clave ausente** → se conserva el vínculo guardado (app anterior o su
  reintento sin el campo). **`null`** → se quita.
- Una meta **inexistente, archivada o de otro espacio** se guarda como `null`.
  No rechaza el movimiento. La comprobación se hace en SQL dentro del batch.
- Un tipo que no sea string ni `null` → `INVALID_SYNC_PAYLOAD`,
  `reason: "EXPECTED_STRING_OR_NULL"`.
- Una versión vieja del movimiento (LWW) no cambia su vínculo.
- No vuelve a congelar tasas.

### Compatibilidad con una API sin desplegar

Una API anterior a la 0037 responde:

- `savingsGoals` en el cuerpo → `400 INVALID_SYNC_PAYLOAD` con
  `details.reason: "MALFORMED_SYNC_BODY"` y `path: []` (la clave se rechaza a
  nivel de cuerpo, **no** con `FIELD_NOT_ALLOWED`).
- `savingsGoalId` en un movimiento → `400 INVALID_SYNC_PAYLOAD` con
  `reason: "FIELD_NOT_ALLOWED"` y `path: ["transactions", i, "savingsGoalId"]`.

La app debe reintentar sin los dos, dejando las metas y vínculos pendientes.

## Bajada: `GET /v1/sync/snapshot` y `GET /v1/sync/changes?since=`

- Nueva colección `savingsGoals` con los campos de la tabla en camelCase:
  `id, spaceId, name, icon, colorToken, targetAmountMinor (string), currency,
  targetDate (YYYY-MM-DD | null), status, createdBy, isArchived, createdAt,
  updatedAt, archivedAt`.
- **Incluye las archivadas** en snapshot y en delta: `isArchived: true` es el
  borrado y así también lo recibe un dispositivo que restaura.
- Cada movimiento trae `savingsGoalId` (uuid remoto o `null`).
- Una API anterior no trae ni la colección ni la clave: **ausente = conservar
  lo local**.

## Borrado de cuenta y de datos

- Los espacios sin otro miembro activo se borran con todas sus metas
  (`ON DELETE CASCADE`).
- En espacios compartidos la meta se conserva para la otra persona y su
  `created_by` pasa a `NULL` (`deleteAccountData`); al borrar la cuenta lo
  hace la FK `ON DELETE SET NULL`.

## Pruebas

- `test/integration/savings-goals.test.ts`: crear/editar/archivar, LWW,
  otro espacio, vínculo a meta del mismo lote y existente, referencia
  inexistente/archivada/ajena → `null`, clave ausente vs `null`, versión vieja
  del movimiento, lote sin `savingsGoals`, dos dispositivos convergen,
  idempotencia, VE, validación y borrado de datos.
- Unitarias: `sync-snapshot.test.ts`, `sync-changes.test.ts`, `space-sync.test.ts`.
