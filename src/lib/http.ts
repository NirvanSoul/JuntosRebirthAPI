import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

/**
 * Registro único de códigos de error de la API. El status HTTP se deriva del
 * código, de modo que un mismo código nunca puede viajar con dos status
 * distintos según el router que lo emita.
 *
 * Los códigos son parte del contrato con la app: el cliente los lee en
 * `error.code` para decidir qué copia mostrar. Añadir uno es aditivo;
 * renombrar uno es un cambio incompatible.
 */
const ERROR_STATUS = {
  INVALID_REQUEST: 400,
  INVALID_SYNC_PAYLOAD: 400,
  INVALID_MONEY_ACCOUNT_CURRENCY: 400,
  INVALID_TRANSACTION_CURRENCY: 400,
  INVALID_CATEGORY_REFERENCE: 400,
  INVALID_MONEY_ACCOUNT_REFERENCE: 400,
  INVALID_RECURRING_SERIES_REFERENCE: 400,
  ENTITY_BELONGS_TO_ANOTHER_SPACE: 400,
  // El cliente necesita distinguirlos para decir qué corregir: recomprimir no
  // es lo mismo que elegir otra foto.
  AVATAR_INVALID_FORMAT: 400,
  AVATAR_TOO_LARGE: 400,
  AVATAR_TOO_SMALL: 400,
  BOOTSTRAP_REQUIRED: 400,
  // Preferencias de moneda del perfil (`PATCH /v1/me/profile`). El detalle
  // de INVALID_CURRENCY_PREFERENCES viaja en `error.reason`.
  INVALID_CURRENCY_PREFERENCES: 400,
  VE_CURRENCY_PREFERENCES_REQUIRED: 400,
  CURRENCY_PREFERENCES_MISMATCH: 400,
  DELETE_CONFIRMATION_REQUIRED: 400,
  DELETE_DATA_CONFIRMATION_REQUIRED: 400,
  UNAUTHORIZED: 401,
  INVALID_EMAIL_OR_PASSWORD: 401,
  EMAIL_NOT_VERIFIED: 403,
  INVALID_OTP: 400,
  OTP_EXPIRED: 400,
  TOO_MANY_ATTEMPTS: 429,
  USER_ALREADY_EXISTS: 409,
  FAILED_TO_CREATE_USER: 500,
  // Inicio de sesión con Google: sin ellos, un token rechazado, un correo ya
  // registrado sin verificar y un fallo interno llegaban como `UNAUTHORIZED`,
  // igual que una sesión ausente.
  INVALID_SOCIAL_TOKEN: 401,
  SOCIAL_PROFILE_UNAVAILABLE: 401,
  SOCIAL_ACCOUNT_NOT_LINKED: 409,
  SOCIAL_SIGN_IN_FAILED: 500,
  FORBIDDEN: 403,
  MEMBER_ROLE_CHANGE_REJECTED: 403,
  MEMBER_REMOVAL_REJECTED: 403,
  SPACE_NOT_FOUND: 404,
  CATEGORY_NOT_FOUND: 404,
  MONEY_ACCOUNT_NOT_FOUND: 404,
  TRANSACTION_NOT_FOUND: 404,
  RECURRING_SERIES_NOT_FOUND: 404,
  RECURRING_OCCURRENCE_NOT_FOUND: 404,
  CUSTOM_RATE_NOT_FOUND: 404,
  INVITATION_NOT_FOUND: 404,
  NOT_FOUND: 404,
  PROFILE_NOT_FOUND: 409,
  CATEGORY_IN_USE: 409,
  MONEY_ACCOUNT_IN_USE: 409,
  BALANCE_IN_USE: 409,
  OWNER_MUST_TRANSFER: 409,
  COUPLE_SPACE_LIMIT: 409,
  INVITATION_ALREADY_PENDING: 409,
  SPACE_COUNTRY_MISMATCH: 409,
  COUNTRY_CHANGE_BLOCKED_BY_SHARED_SPACE: 409,
  VE_ACCOUNT_MULTI_CURRENCY_NOT_ALLOWED: 409,
  RECURRENCE_OCCURRENCE_CONFLICT: 409,
  SYNC_CONCURRENT_UPDATE: 409,
  CURRENCY_PREFERENCES_CONFLICT: 409,
  PROFILE_CONCURRENT_UPDATE: 409,
  DATABASE_SCHEMA_OUTDATED: 503,
  INTERNAL_SERVER_ERROR: 500,
  VENEZUELA_RATES_UNAVAILABLE: 502,
} as const satisfies Record<string, ContentfulStatusCode>;

export type ErrorCode = keyof typeof ERROR_STATUS;

const DEFAULT_MESSAGES: Record<ErrorCode, string> = {
  INVALID_REQUEST: "Invalid request.",
  INVALID_SYNC_PAYLOAD: "The sync payload is invalid.",
  INVALID_MONEY_ACCOUNT_CURRENCY: "The money account currency is invalid.",
  INVALID_TRANSACTION_CURRENCY: "The transaction currency is invalid.",
  INVALID_CATEGORY_REFERENCE: "The category reference is invalid.",
  INVALID_MONEY_ACCOUNT_REFERENCE: "The money account reference is invalid.",
  INVALID_RECURRING_SERIES_REFERENCE: "The recurring series reference is invalid.",
  ENTITY_BELONGS_TO_ANOTHER_SPACE: "The sync entity cannot be used in this space.",
  AVATAR_INVALID_FORMAT: "Avatar must be a real JPEG file.",
  AVATAR_TOO_LARGE: "Avatar is too large.",
  AVATAR_TOO_SMALL: "Avatar is too small.",
  BOOTSTRAP_REQUIRED: "Run bootstrap first.",
  INVALID_CURRENCY_PREFERENCES: "Currency preferences must list 1 to 3 different supported currencies.",
  VE_CURRENCY_PREFERENCES_REQUIRED: "Venezuela profiles must use exactly USD, VES.",
  CURRENCY_PREFERENCES_MISMATCH: "defaultCurrency must match the first currency in currencyPreferences.",
  DELETE_CONFIRMATION_REQUIRED: "Confirm account deletion to continue.",
  DELETE_DATA_CONFIRMATION_REQUIRED: "Confirm data deletion to continue.",
  UNAUTHORIZED: "Unauthorized.",
  INVALID_EMAIL_OR_PASSWORD: "Incorrect email or password.",
  EMAIL_NOT_VERIFIED: "Verify your email address to continue.",
  INVALID_OTP: "Invalid verification code.",
  OTP_EXPIRED: "Verification code has expired.",
  TOO_MANY_ATTEMPTS: "Too many attempts. Try again later.",
  USER_ALREADY_EXISTS: "A user with this email already exists.",
  FAILED_TO_CREATE_USER: "Failed to create user.",
  INVALID_SOCIAL_TOKEN: "The sign-in token was rejected.",
  SOCIAL_PROFILE_UNAVAILABLE: "The provider did not share a usable profile.",
  SOCIAL_ACCOUNT_NOT_LINKED: "Sign in with your email to continue.",
  SOCIAL_SIGN_IN_FAILED: "Sign-in could not be completed.",
  FORBIDDEN: "Forbidden.",
  MEMBER_ROLE_CHANGE_REJECTED: "Request cannot be completed.",
  MEMBER_REMOVAL_REJECTED: "Request cannot be completed.",
  SPACE_NOT_FOUND: "Space not found.",
  CATEGORY_NOT_FOUND: "Category not found.",
  MONEY_ACCOUNT_NOT_FOUND: "Money account not found.",
  TRANSACTION_NOT_FOUND: "Transaction not found.",
  RECURRING_SERIES_NOT_FOUND: "Recurring series not found.",
  RECURRING_OCCURRENCE_NOT_FOUND: "Recurring occurrence not found.",
  CUSTOM_RATE_NOT_FOUND: "Custom exchange rate not found.",
  INVITATION_NOT_FOUND: "Invitation not found.",
  NOT_FOUND: "Not found.",
  PROFILE_NOT_FOUND: "Run bootstrap first.",
  CATEGORY_IN_USE: "Category is in use.",
  MONEY_ACCOUNT_IN_USE: "Money account is in use.",
  BALANCE_IN_USE: "Balance is in use.",
  OWNER_MUST_TRANSFER: "Transfer ownership before leaving.",
  COUPLE_SPACE_LIMIT: "You already have an active shared space.",
  INVITATION_ALREADY_PENDING: "There is already a pending invitation for this space.",
  SPACE_COUNTRY_MISMATCH: "This member's country does not match the space.",
  COUNTRY_CHANGE_BLOCKED_BY_SHARED_SPACE: "Your country cannot change while you belong to a shared space with another country.",
  VE_ACCOUNT_MULTI_CURRENCY_NOT_ALLOWED: "Venezuela accounts must contain a single USD balance.",
  RECURRENCE_OCCURRENCE_CONFLICT: "Conflicting changes for the same recurring occurrence.",
  SYNC_CONCURRENT_UPDATE: "Another device changed the same rows while syncing. Retry the sync.",
  CURRENCY_PREFERENCES_CONFLICT: "defaultCurrency must be one of the saved currency preferences.",
  PROFILE_CONCURRENT_UPDATE: "Another device changed your profile at the same time. Retry.",
  DATABASE_SCHEMA_OUTDATED: "Service is updating. Try again shortly.",
  INTERNAL_SERVER_ERROR: "Internal server error.",
  VENEZUELA_RATES_UNAVAILABLE: "Venezuela rates are unavailable",
};

export function errorBody(
  code: ErrorCode,
  message?: string,
  details?: Record<string, unknown>,
) {
  return {
    error: {
      code,
      message: message ?? DEFAULT_MESSAGES[code],
      ...details,
    },
  };
}

export function statusForErrorCode(code: ErrorCode): ContentfulStatusCode {
  return ERROR_STATUS[code];
}

export function errorResponse(
  c: Context,
  code: ErrorCode,
  message?: string,
  details?: Record<string, unknown>,
) {
  return c.json(
    errorBody(code, message, details),
    ERROR_STATUS[code],
  );
}
