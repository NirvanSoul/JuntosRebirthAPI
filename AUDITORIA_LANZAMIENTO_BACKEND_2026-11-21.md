# Auditoría previa al lanzamiento: cambios del backend (2026-11-21)

Correcciones de la API para los hallazgos de la auditoría de persistencia. La
parte de la app (B1, B2, B3, A1, troceo del lote) va por separado.

Requiere la migración **0038** (`categories.note`). `/health/db` responde
`schema_outdated` hasta que esté aplicada.

## B4: tasas congeladas de movimientos VE

- **La fecha manda.** Un movimiento con `occurredOn` anterior a hoy (día de
  Venezuela) se congela con la publicación BCV/EURO más reciente con
  `rate_date <= occurredOn` de `venezuela_daily_rates`. Los fines de semana y
  feriados usan la del último día hábil, igual que `/v1/exchange/rates/at`. Hoy,
  una fecha futura o un día sin historial siguen usando la tasa vigente, y el
  caso sin historial se registra como `venezuela.movement_rate_history_missing`.
  Las filas congeladas desde el historial tienen `rateSnapshotId: null`.
- **Editar no recongela.** `customRateId: null` ya no fuerza una regeneración si
  el movimiento no tenía tasa personalizada. Solo recongelan: importe, moneda,
  fecha, un cambio real de `customRateId` o un movimiento VES sin
  `accountingAmountMinorUsd`.
- **El preview coincide con lo guardado.** `POST /v1/exchange/preview` usa
  `occurredOn` con la misma regla y devuelve `effectiveDate`: el día BCV usado,
  o `null` si es la tasa vigente. Con fecha pasada, USDT es el de ese día
  (promedio diario) o `null` si no hay dato.
- Las rutas REST y el cron de recurrencias también pasan la fecha.

## A2: volumen del sync

- El sync ya no lee el ledger completo del espacio. Solo lee los movimientos que
  el lote puede tocar: los de esta instalación con su id local, los que tienen
  alias, los nombrados por `remoteId` y las ocurrencias de la misma serie y fecha.
  Las tasas existentes se leen solo para esos movimientos.
- Cada `IN (...)` se trocea en grupos de 1 000 valores.
- Las tasas se cachean por lote, así que hay una lectura por día distinto. Una
  prueba de integración sube 2 000 movimientos VE en un lote con 2 lecturas del
  historial.
- Trocear en la app (~200 filas) sigue siendo recomendable.

## A3: nota de categoría

- `categories[].note` se acepta en el sync (`string | null`) y se devuelve en el
  snapshot y en `/v1/sync/changes`.
- Si falta la clave, se conserva la nota guardada (apps anteriores). `null` o
  `""` la borran.

## A7: «Eliminar mis datos» (`DELETE /v1/me/data`)

Ahora también borra:
- las tasas personalizadas (las ya congeladas en movimientos se conservan sin
  `custom_rate_id`);
- las importaciones y reglas aprendidas, incluidas las de espacios compartidos;
- los votos de comercio, descontados de los agregados.

Además revoca **las demás sesiones** de la persona: otro dispositivo recibe 401.
La sesión que pidió el borrado sigue válida para volver a hacer bootstrap.

## A5: informe de errores del cliente (`POST /v1/client-errors`)

Implementa el contrato de `Bible/API.md` de la app:

- Requiere sesión. El cuerpo es `{ reports: [...] }`, con 1 a 20 informes y como
  mucho 64 KB. Responde `204`. Un cuerpo mal formado, vacío o con más de 20
  informes recibe `400 INVALID_REQUEST`.
- Lista blanca: las claves desconocidas se descartan y cada campo que no cumple
  su patrón se omite, sin perder el informe. Un informe sin `area` o `kind`
  válidos se ignora.
- `message` y `stack` solo se aceptan en informes `kind: "js"`. Se vuelven a
  sanear: correos → `[email]`, números de 4 o más cifras → `[n]`, `message` ≤ 200
  caracteres y `stack` ≤ 15 líneas y 2 000 caracteres.
- Límite: 30 peticiones por usuario y hora (tabla `rate_limit`). Por encima se
  responde `429 TOO_MANY_ATTEMPTS` sin registrar nada. Si la base falla, el
  informe se registra igual.
- Cada informe se registra como `{"event":"client_error","userId":…}` en los
  logs del Worker, junto a `sync_validation_failure`. No se guarda nada en la
  base.

## Mejoras no bloqueantes

- **`categories[]` en la respuesta del sync:** `{ localId, remoteId }` por
  categoría enviada. Si una categoría con `templateKey` (Ahorro, Cambio de
  divisa) se fusionó con la de otro dispositivo, `remoteId` es el de la fila
  existente. La app debe enlazar su fila local a ese id para no duplicarla. El
  campo es aditivo.
- **Carrera de unicidad (`23505`):** se reintenta una vez con una lectura nueva.
  Si se repite, la respuesta es `409 SYNC_CONCURRENT_UPDATE` en vez de 500.
- **Caracteres NUL (`\u0000`)** en textos del sync: se eliminan en vez de hacer
  fallar todo el lote con 500.

## Sin cambios en la API (ya correctos o propios de la app)

- **B1 / B2:** la API ya rechaza con `VE_ACCOUNT_MULTI_CURRENCY_NOT_ALLOWED` e
  `INVALID_TRANSACTION_CURRENCY`. La corrección va en la app.
- **B3:** la API exige `{ "confirmation": "DELETE_MY_DATA" }`. La app debe
  enviarlo.
- **A1:** los 400 de validación ya incluyen `details.path` y `details.reason`
  para poner la fila en cuarentena.

## Pruebas

- `test/integration/movement-rate-date.test.ts`
- `test/integration/sync-volume.test.ts`
- `test/client-errors.test.ts` y `test/integration/client-errors.test.ts`
- casos nuevos en `sync-conflicts.test.ts` (nota, `remoteId` fusionado, NUL) y
  en `members-invitations.test.ts` (borrado de datos y sesiones)
