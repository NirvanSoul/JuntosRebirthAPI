/**
 * Catálogo de monedas que la app permite activar como preferencia del perfil.
 * Es la misma lista curada de `src/lib/currency/currencyCatalog.ts` en la app
 * (Juntos Rebirth): si la app añade una moneda, hay que añadirla aquí antes de
 * publicar esa versión, o el servidor rechazará la preferencia.
 *
 * No sustituye a `normalizeCurrency`: movimientos, cuentas y `defaultCurrency`
 * siguen admitiendo cualquier ISO 4217. Este catálogo solo acota
 * `currencyPreferences`.
 */
export const PREFERENCE_CURRENCIES = [
  "EUR", "USD", "GBP", "JPY", "CHF", "CAD", "AUD", "MXN", "ARS", "CLP", "COP",
  "PEN", "UYU", "BRL", "BOB", "PYG", "VES", "CRC", "GTQ", "HNL", "NIO", "PAB",
  "DOP", "CNY", "INR", "SEK", "NOK", "DKK", "PLN", "TRY", "NZD",
] as const;

export const MAX_PREFERENCE_CURRENCIES = 3;

/** Venezuela opera siempre con dólar (moneda contable) y bolívar, en ese orden. */
export const VENEZUELA_PREFERENCE_CURRENCIES = ["USD", "VES"] as const;

const catalog = new Set<string>(PREFERENCE_CURRENCIES);

export function isPreferenceCurrency(code: string): boolean {
  return catalog.has(code);
}

export function isVenezuelaPreference(currencies: readonly string[]): boolean {
  return currencies.length === VENEZUELA_PREFERENCE_CURRENCIES.length
    && VENEZUELA_PREFERENCE_CURRENCIES.every((code, index) => currencies[index] === code);
}

export type CurrencyPreferencesError =
  | "INVALID_SHAPE"
  | "EMPTY"
  | "TOO_MANY"
  | "UNSUPPORTED_CURRENCY"
  | "DUPLICATE_CURRENCY";

/**
 * Valida `{ currencies: string[] }` tal como llega en el PATCH. Conserva el
 * orden recibido (la primera es la moneda predeterminada); solo normaliza
 * espacios y mayúsculas, igual que `normalizeCurrency`.
 */
export function parseCurrencyPreferences(
  value: unknown,
): { ok: true; currencies: string[] } | { ok: false; reason: CurrencyPreferencesError } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, reason: "INVALID_SHAPE" };
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "currencies")) return { ok: false, reason: "INVALID_SHAPE" };
  const raw = record.currencies;
  if (!Array.isArray(raw)) return { ok: false, reason: "INVALID_SHAPE" };
  if (raw.length === 0) return { ok: false, reason: "EMPTY" };
  if (raw.length > MAX_PREFERENCE_CURRENCIES) return { ok: false, reason: "TOO_MANY" };
  const currencies: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return { ok: false, reason: "INVALID_SHAPE" };
    const code = item.trim().toUpperCase();
    if (!isPreferenceCurrency(code)) return { ok: false, reason: "UNSUPPORTED_CURRENCY" };
    if (currencies.includes(code)) return { ok: false, reason: "DUPLICATE_CURRENCY" };
    currencies.push(code);
  }
  return { ok: true, currencies };
}
