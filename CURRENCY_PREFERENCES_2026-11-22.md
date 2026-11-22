# Preferencias de moneda del perfil (2026-11-22)

Contrato entre Juntos API y la app (`Juntos Rebirth`) para que la lista de
monedas activas pertenezca a la cuenta y no al dispositivo.

**Bug que corrige:** la app guardaba la lista completa (p. ej. `EUR, USD, GBP`)
solo en local y publicaba únicamente la primera como `defaultCurrency`. Si la
persona reducía la lista a `EUR`, al iniciar sesión de nuevo o en otro teléfono
reaparecían las monedas anteriores. Ahora la lista ordenada vive en
`user_profiles.currency_preferences` y es la fuente canónica.

## Qué NO cambia

- Movimientos, cuentas, saldos, espacios y `financial_contexts`. Guardar
  preferencias no convierte ni reescribe ningún dato financiero.
- `defaultCurrency` sigue existiendo y se sigue devolviendo; ahora es siempre
  igual a `currencyPreferences.currencies[0]` cuando hay preferencias.
- Movimientos y cuentas siguen aceptando cualquier ISO 4217; el catálogo de
  abajo solo acota las preferencias.

## Migración 0039 (`drizzle/0039_profile_currency_preferences.sql`)

- `user_profiles.currency_preferences text[]`, **nula** para todos los perfiles
  existentes. No se deduce de movimientos ni de cuentas.
- CHECK `user_profiles_currency_preferences_check` (última defensa; el servidor
  valida antes): NULL, o entre 1 y 3 elementos no nulos y distintos,
  `default_currency = currency_preferences[1]` y, si `country_code = 'VE'`,
  exactamente `{USD,VES}`.
- `/health/db` responde `schema_outdated` si falta la columna.
- Despliegue: migrar → Worker (`npm run deploy` ya lo hace en ese orden). Un
  Worker nuevo contra la base sin migrar falla en `GET /v1/me`. Haz antes la
  rama/backup de Neon desde la consola.

## Catálogo admitido

`src/lib/currency-catalog.ts`, copia de `src/lib/currency/currencyCatalog.ts`
de la app (31 códigos):

```
EUR USD GBP JPY CHF CAD AUD MXN ARS CLP COP PEN UYU BRL BOB PYG VES CRC GTQ
HNL NIO PAB DOP CNY INR SEK NOK DKK PLN TRY NZD
```

Si la app añade una moneda al catálogo, hay que añadirla aquí **antes** de
publicar esa versión de la app; si no, el servidor rechaza la preferencia con
`UNSUPPORTED_CURRENCY`.

## `GET /v1/me`

`data.profile.currencyPreferences` es `{ "currencies": string[] }` o `null`.

```json
{
  "data": {
    "user": { "id": "u_123", "name": "Ada", "email": "ada@example.com", "image": null },
    "profile": {
      "displayName": "Ada",
      "locale": "es",
      "defaultCurrency": "EUR",
      "countryCode": "ES",
      "currencyPreferences": { "currencies": ["EUR", "USD"] },
      "avatarPath": null,
      "avatarUpdatedAt": null
    },
    "personalSpaceId": "8c1e…",
    "activeFinancialContext": { "id": "1f0a…", "countryCode": "ES", "canonicalCurrency": "EUR", "personalSpaceId": "8c1e…" },
    "bootstrapRequired": false
  }
}
```

`null` significa que la persona aún no guardó preferencias desde una versión de
la app con este contrato. La app aplica la moneda inicial del país
(`currencyPreferencesForCountry`) y la publica cuando la persona guarde. **No
debe** subir su lista local automáticamente al ver `null` en un dispositivo que
no la editó: podría resucitar una lista antigua.

`POST /v1/bootstrap` y `GET /v1/me/export` (`profile.currencyPreferences`, aquí
como array plano) incluyen el mismo dato.

## `PATCH /v1/me/profile`

Cuerpo (todas las claves opcionales, al menos una; cualquier otra clave →
`400 INVALID_REQUEST`):

```jsonc
{
  "displayName": "Ada",
  "locale": "es-ES",
  "defaultCurrency": "EUR",       // compatibilidad con apps anteriores
  "countryCode": "ES",
  "currencyPreferences": { "currencies": ["EUR", "USD", "GBP"] }
}
```

### Reglas de `currencyPreferences`

- Objeto con **una sola** clave `currencies`, array de strings.
- Entre 1 y 3 códigos del catálogo, sin repetidos. Se normalizan espacios y
  mayúsculas (`" usd"` → `"USD"`); los repetidos se comparan ya normalizados.
- Se guarda **la lista completa** en el orden recibido; sustituye a la anterior
  (no se fusiona). La primera es la moneda predeterminada.
- `defaultCurrency` se deriva de `currencies[0]` en la misma sentencia SQL. Si
  el PATCH trae ambos y no coinciden → `400 CURRENCY_PREFERENCES_MISMATCH`.
- Venezuela (país actual, o `countryCode: "VE"` en el mismo PATCH): solo
  `["USD", "VES"]`, en ese orden. Cualquier otra →
  `400 VE_CURRENCY_PREFERENCES_REQUIRED`; si venía con `countryCode`, el país
  tampoco cambia.
- Enviar `null` no borra las preferencias: es `400 INVALID_CURRENCY_PREFERENCES`
  (`reason: INVALID_SHAPE`).

### Campos que no tocan las preferencias

`displayName`, `locale` y el avatar (`PUT`/`DELETE /v1/me/avatar`) nunca
modifican `currencyPreferences` ni `defaultCurrency`.

### `defaultCurrency` sin `currencyPreferences` (apps anteriores)

- Sin preferencias guardadas (`null`): igual que antes, se guarda tal cual
  (cualquier ISO 4217).
- Con preferencias y la moneda ya está en la lista: pasa al primer puesto; el
  resto conserva su orden (`["EUR","USD","GBP"]` + `GBP` →
  `["GBP","EUR","USD"]`).
- Con preferencias y la moneda no está en la lista →
  `409 CURRENCY_PREFERENCES_CONFLICT`. No se inventa una preferencia ni se deja
  la lista en desacuerdo con `defaultCurrency`.
- En Venezuela solo `USD` es válido (no-op); `VES` →
  `400 VE_CURRENCY_PREFERENCES_REQUIRED`, otra moneda → `409 CONFLICT`.

### Cambio de país (`countryCode`)

Todo ocurre en la misma sentencia SQL que activa el contexto del país:

| Situación | `currencyPreferences` resultante | `defaultCurrency` |
|---|---|---|
| Cambio a `VE` | `["USD","VES"]` (forzado) | `USD` |
| Cambio a otro país con `currencyPreferences` en el PATCH | la lista enviada | `currencies[0]` |
| Salir de `VE` a otro país sin `currencyPreferences` | `null` (USD, VES era impuesto, no elegido) | canónica del contexto, como antes |
| Cambio entre países no-VE sin `currencyPreferences` | se conservan las existentes | su primera, o la canónica si eran `null` |

La moneda canónica de un contexto **nuevo** se toma de `currencies[0]` si el
PATCH trae preferencias, si no de `defaultCurrency`, igual que antes (ES →
EUR y VE → USD siguen fijos). Los contextos existentes no cambian.

### Respuesta `200`

```json
{
  "data": {
    "profile": {
      "displayName": "Ada",
      "locale": "es",
      "defaultCurrency": "EUR",
      "countryCode": "ES",
      "currencyPreferences": { "currencies": ["EUR"] },
      "avatarPath": null,
      "avatarUpdatedAt": null
    },
    "activeFinancialContext": null,
    "leftSharedSpaceIds": []
  }
}
```

`activeFinancialContext` solo viene relleno cuando el PATCH incluye
`countryCode` (sin cambios respecto al contrato anterior).

### Errores

Cuerpo siempre `{ "error": { "code", "message", ...detalles } }`.

| Status | `code` | Cuándo | Detalle |
|---|---|---|---|
| 400 | `INVALID_REQUEST` | JSON inválido, clave desconocida (p. ej. `userId`), cuerpo vacío, otro campo inválido | — |
| 400 | `INVALID_CURRENCY_PREFERENCES` | Forma o contenido de la lista inválidos | `reason`: `INVALID_SHAPE` · `EMPTY` · `TOO_MANY` · `UNSUPPORTED_CURRENCY` · `DUPLICATE_CURRENCY` |
| 400 | `VE_CURRENCY_PREFERENCES_REQUIRED` | Perfil venezolano (o PATCH a VE) con otra combinación | `required: ["USD","VES"]` |
| 400 | `CURRENCY_PREFERENCES_MISMATCH` | `defaultCurrency` ≠ `currencies[0]` en el mismo PATCH | — |
| 401 | `UNAUTHORIZED` | Sin sesión válida | — |
| 409 | `CURRENCY_PREFERENCES_CONFLICT` | `defaultCurrency` sola, fuera de la lista guardada | — |
| 409 | `PROFILE_CONCURRENT_UPDATE` | Otro dispositivo cambió país o lista tres veces seguidas mientras se guardaba; reintentar | — |
| 409 | `PROFILE_NOT_FOUND` | Falta bootstrap | — |

Ejemplos:

```json
{ "error": { "code": "INVALID_CURRENCY_PREFERENCES", "message": "Currency preferences must list 1 to 3 different supported currencies.", "reason": "TOO_MANY" } }
```

```json
{ "error": { "code": "VE_CURRENCY_PREFERENCES_REQUIRED", "message": "Venezuela profiles must use exactly USD, VES.", "required": ["USD", "VES"] } }
```

Un PATCH rechazado no escribe nada: ni las preferencias ni los demás campos
del mismo cuerpo.

## Atomicidad y concurrencia

- Con `countryCode`: una única sentencia (CTE) escribe país, contexto,
  preferencias y `defaultCurrency`.
- Sin `countryCode`: las reglas dependen del país y la lista guardados. Neon
  HTTP no tiene transacciones interactivas, así que se lee la fila y el
  `UPDATE` exige que país y lista sigan iguales (`IS NOT DISTINCT FROM`); si
  otro dispositivo los cambió, se recalcula (hasta 3 intentos, luego
  `PROFILE_CONCURRENT_UPDATE`). Gana el último guardado completo; nunca queda
  una mezcla de dos listas.

## Seguridad

- El perfil se identifica solo por la sesión (`currentUserId`). `userId` en el
  cuerpo invalida la petición; en la URL se ignora.
- Toda la validación se hace en servidor y el CHECK de la base la respalda.

## Pruebas

`test/integration/currency-preferences.test.ts` (PostgreSQL real, sesiones
reales de la tabla `session`):

- `["EUR","USD","GBP"]` → `["EUR"]`: GET posterior, nueva sesión tras cerrar
  todas y un segundo dispositivo devuelven solo `["EUR"]`.
- Orden respetado y `defaultCurrency = currencies[0]`.
- Rechazo de lista vacía, más de tres, código inválido, código fuera del
  catálogo, duplicados y formas inválidas, sin modificar lo guardado.
- VE: cambio de país guarda `["USD","VES"]`; cualquier otra combinación se
  rechaza, también junto a `countryCode: "VE"` (sin cambiar país ni contextos).
- `displayName`, `locale` y avatar no tocan las preferencias.
- Compatibilidad de `defaultCurrency` sola (reordenar / conflicto).
- Cambio de país: conservar, sustituir explícitamente y descartar al salir
  de VE.
- Espacios, contextos y movimientos no cambian.
- Autorización: una sesión no puede modificar otra cuenta; sin sesión o con
  token falso → 401.
- CHECK de la base y guardados concurrentes desde dos dispositivos.

## Pendiente en la app

1. Al recibir `/v1/me`, si `currencyPreferences` no es `null`, sustituir la
   lista local por la remota (es la canónica).
2. Al guardar en `CurrencyPreferencesModal`, enviar
   `PATCH /v1/me/profile { currencyPreferences: { currencies } }` en lugar de
   (o además de, con el mismo primer valor) `defaultCurrency`.
3. Tratar `CURRENCY_PREFERENCES_CONFLICT` en `syncOwnDefaultCurrency` como
   "la lista remota manda": volver a leer `/v1/me` en vez de reintentar.
4. Añadir este contrato a `Bible/API.md`.
