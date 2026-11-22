import { and, eq, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { financialContexts, spaceMembers, spaces, user, userProfiles } from "../db/schema";
import { normalizeCountryCode } from "../lib/country";
import { VENEZUELA_PREFERENCE_CURRENCIES, isVenezuelaPreference } from "../lib/currency-catalog";
import { claimEmailInvitations } from "./invitations";

export type CurrentUser = {
  id: string;
  name: string;
  email: string;
  image: string | null;
};

export type CurrencyPreferences = { currencies: string[] };

export type Profile = {
  displayName: string;
  locale: string;
  defaultCurrency: string;
  countryCode: string | null;
  /** `null` hasta que la persona guarde sus monedas desde la app. */
  currencyPreferences: CurrencyPreferences | null;
  avatarPath: string | null;
  avatarUpdatedAt: Date | null;
};

export type ProfileUpdate = Partial<
  Pick<Profile, "displayName" | "locale" | "defaultCurrency" | "countryCode">
> & { currencyPreferences?: CurrencyPreferences };

/**
 * Reglas de negocio de las preferencias de moneda. El router las traduce al
 * código de error homónimo; los llamadores del servicio reciben la misma
 * validación que la API.
 */
export type CurrencyPreferencesErrorCode =
  | "VE_CURRENCY_PREFERENCES_REQUIRED"
  | "CURRENCY_PREFERENCES_MISMATCH"
  | "CURRENCY_PREFERENCES_CONFLICT"
  | "PROFILE_CONCURRENT_UPDATE";

export class CurrencyPreferencesError extends Error {
  constructor(readonly code: CurrencyPreferencesErrorCode) {
    super(code);
    this.name = "CurrencyPreferencesError";
  }
}

function toCurrencyPreferences(value: unknown): CurrencyPreferences | null {
  return Array.isArray(value) ? { currencies: value as string[] } : null;
}

/** Literal `text[]` parametrizado; drizzle expandiría un array JS como lista. */
function textArray(values: readonly string[] | null) {
  if (!values) return sql`NULL::text[]`;
  return sql`ARRAY[${sql.join(values.map((value) => sql`${value}`), sql`, `)}]::text[]`;
}

export type PersonalSpace = {
  id: string;
  name: string;
  type: "personal";
  currency: string;
  timezone: string;
  role: "owner";
};

export type FinancialContext = {
  id: string;
  countryCode: string;
  canonicalCurrency: string;
  personalSpaceId: string;
};

export type CurrentAccount = {
  user: CurrentUser;
  profile: Profile | null;
  personalSpaceId: string | null;
  activeFinancialContext: FinancialContext | null;
};

export async function findCurrentUser(
  db: Database,
  userId: string,
): Promise<CurrentUser | null> {
  const [row] = await db
    .select({ id: user.id, name: user.name, email: user.email, image: user.image })
    .from(user)
    .where(eq(user.id, userId));
  return row ?? null;
}

/**
 * Lectura compacta para `GET /me`. El polling antes requería una consulta de
 * usuario, otra de perfil y una tercera para el contexto financiero; este
 * join por claves primarias conserva la respuesta y usa una sola lectura.
 */
export async function findCurrentAccount(
  db: Database,
  userId: string,
): Promise<CurrentAccount | null> {
  const [row] = await db
    .select({
      id: user.id,
      name: user.name,
      email: user.email,
      image: user.image,
      displayName: userProfiles.displayName,
      locale: userProfiles.locale,
      defaultCurrency: userProfiles.defaultCurrency,
      countryCode: userProfiles.countryCode,
      currencyPreferences: userProfiles.currencyPreferences,
      avatarPath: userProfiles.avatarPath,
      avatarUpdatedAt: userProfiles.avatarUpdatedAt,
      personalSpaceId: userProfiles.personalSpaceId,
      contextId: financialContexts.id,
      contextCountryCode: financialContexts.countryCode,
      canonicalCurrency: financialContexts.canonicalCurrency,
      contextPersonalSpaceId: financialContexts.personalSpaceId,
    })
    .from(user)
    .leftJoin(userProfiles, eq(userProfiles.userId, user.id))
    .leftJoin(financialContexts, eq(userProfiles.activeFinancialContextId, financialContexts.id))
    .where(eq(user.id, userId));

  if (!row) return null;
  return {
    user: { id: row.id, name: row.name, email: row.email, image: row.image },
    profile: row.displayName === null
      ? null
      : {
          displayName: row.displayName,
          locale: row.locale!,
          defaultCurrency: row.defaultCurrency!,
          countryCode: row.countryCode,
          currencyPreferences: toCurrencyPreferences(row.currencyPreferences),
          avatarPath: row.avatarPath,
          avatarUpdatedAt: row.avatarUpdatedAt,
        },
    personalSpaceId: row.personalSpaceId,
    activeFinancialContext: row.contextId
      ? {
          id: row.contextId,
          countryCode: row.contextCountryCode!,
          canonicalCurrency: row.canonicalCurrency!,
          personalSpaceId: row.contextPersonalSpaceId!,
        }
      : null,
  };
}

export async function bootstrapAccount(
  db: Database,
  currentUser: CurrentUser,
  timezone: string,
) {
  const displayName = normalizeDisplayName(currentUser.name);
  const [createdProfile] = await db
    .insert(userProfiles)
    .values({ userId: currentUser.id, displayName })
    .onConflictDoNothing()
    .returning({ userId: userProfiles.userId });

  await claimEmailInvitations(db, currentUser.id, currentUser.email);

  const spaceId = crypto.randomUUID();
  const contextId = crypto.randomUUID();

  const result = await db.execute(sql`
    WITH claimed_profile AS (
      UPDATE user_profiles
      SET personal_space_id = ${spaceId}, active_financial_context_id = ${contextId}, updated_at = now()
      WHERE user_id = ${currentUser.id} AND personal_space_id IS NULL
      RETURNING personal_space_id
    ), new_space AS (
      INSERT INTO spaces (id, name, type, currency, country_code, timezone, created_by, activated_at, created_at, updated_at)
      SELECT ${spaceId}, 'Personal', 'personal', default_currency, country_code, ${timezone}, ${currentUser.id}, now(), now(), now()
      FROM user_profiles
      WHERE user_id = ${currentUser.id} AND EXISTS (SELECT 1 FROM claimed_profile)
      RETURNING id, country_code, currency
    ), owner_membership AS (
      INSERT INTO space_members (space_id, user_id, role, status, joined_at, created_at, updated_at)
      SELECT id, ${currentUser.id}, 'owner', 'active', now(), now(), now()
      FROM new_space
      ON CONFLICT (space_id, user_id) DO UPDATE
        SET role = 'owner', status = 'active', left_at = NULL, updated_at = now()
      RETURNING space_id
    ), new_context AS (
      INSERT INTO financial_contexts (id, user_id, country_code, canonical_currency, personal_space_id, created_at, updated_at)
      SELECT ${contextId}, ${currentUser.id}, COALESCE(country_code, 'ZZ'), currency, id, now(), now()
      FROM new_space
      ON CONFLICT (user_id, country_code) DO NOTHING
      RETURNING id, personal_space_id
    ), active_context AS (
      UPDATE user_profiles
      SET active_financial_context_id = COALESCE(
        (SELECT id FROM new_context),
        (SELECT id FROM financial_contexts WHERE user_id=${currentUser.id}
          AND personal_space_id=(SELECT personal_space_id FROM user_profiles WHERE user_id=${currentUser.id}) LIMIT 1)
      ), updated_at=now()
      -- Los perfiles nuevos ya se actualizan en claimed_profile. PostgreSQL
      -- no permite actualizar de forma fiable la misma fila en dos CTE.
      WHERE user_id=${currentUser.id} AND personal_space_id IS NOT NULL
        AND active_financial_context_id IS NULL
      RETURNING active_financial_context_id
    )
    SELECT EXISTS (SELECT 1 FROM new_space) AS personal_space_created
  `);

  const personalSpace = await findPersonalSpace(db, currentUser.id);
  if (!personalSpace) throw new Error("Bootstrap did not produce a personal space");

  const profile = await findProfile(db, currentUser.id);
  if (!profile) throw new Error("Bootstrap did not produce a profile");

  return {
    profile,
    personalSpace,
    activeFinancialContext: await findActiveFinancialContext(db, currentUser.id),
    created: {
      profile: Boolean(createdProfile),
      personalSpace: Boolean(result.rows[0]?.personal_space_created),
    },
  };
}

export async function getAccountState(db: Database, userId: string) {
  const [profile] = await db
    .select({
      displayName: userProfiles.displayName,
      locale: userProfiles.locale,
      defaultCurrency: userProfiles.defaultCurrency,
      countryCode: userProfiles.countryCode,
      currencyPreferences: userProfiles.currencyPreferences,
      avatarPath: userProfiles.avatarPath,
      avatarUpdatedAt: userProfiles.avatarUpdatedAt,
      personalSpaceId: userProfiles.personalSpaceId,
      activeFinancialContextId: userProfiles.activeFinancialContextId,
    })
    .from(userProfiles)
    .where(eq(userProfiles.userId, userId));

  return {
    profile: profile
      ? {
          displayName: profile.displayName,
          locale: profile.locale,
          defaultCurrency: profile.defaultCurrency,
          countryCode: profile.countryCode,
          currencyPreferences: toCurrencyPreferences(profile.currencyPreferences),
          avatarPath: profile.avatarPath,
          avatarUpdatedAt: profile.avatarUpdatedAt,
        }
      : null,
    personalSpaceId: profile?.personalSpaceId ?? null,
    activeFinancialContext: profile?.activeFinancialContextId
      ? await findActiveFinancialContext(db, userId)
      : null,
  };
}

export async function findUserCountryCode(db: Database, userId: string): Promise<string | null> {
  const [row] = await db
    .select({ countryCode: userProfiles.countryCode })
    .from(userProfiles)
    .where(eq(userProfiles.userId, userId));
  return row?.countryCode ?? null;
}

const PROFILE_UPDATE_ATTEMPTS = 3;

const profileColumns = {
  displayName: userProfiles.displayName,
  locale: userProfiles.locale,
  defaultCurrency: userProfiles.defaultCurrency,
  countryCode: userProfiles.countryCode,
  currencyPreferences: userProfiles.currencyPreferences,
  avatarPath: userProfiles.avatarPath,
  avatarUpdatedAt: userProfiles.avatarUpdatedAt,
};

export async function updateProfile(
  db: Database,
  userId: string,
  input: ProfileUpdate,
): Promise<(Profile & { leftSharedSpaceIds?: string[] }) | null> {
  const requested = input.currencyPreferences?.currencies ?? null;
  if (requested && input.defaultCurrency !== undefined && input.defaultCurrency !== requested[0]) {
    throw new CurrencyPreferencesError("CURRENCY_PREFERENCES_MISMATCH");
  }

  // El país activa un libro personal independiente. Los libros anteriores no
  // se modifican: al volver al país se recupera el mismo espacio personal.
  // La consulta y el UPDATE viven en una única sentencia: si la condición deja
  // de cumplirse entre ambas fases, no queda un perfil a medio cambiar.
  if (input.countryCode !== undefined) {
    const countryCode = normalizeCountryCode(input.countryCode);
    if (!countryCode) throw new Error("INVALID_REQUEST");
    if (countryCode === "VE" && requested && !isVenezuelaPreference(requested)) {
      throw new CurrencyPreferencesError("VE_CURRENCY_PREFERENCES_REQUIRED");
    }
    const canonicalCurrency = canonicalCurrencyForCountry(
      countryCode,
      requested?.[0] ?? input.defaultCurrency,
    );
    // Preferencias resultantes, evaluadas sobre la fila anterior dentro del
    // mismo UPDATE:
    // - Venezuela fija USD, VES.
    // - Si el PATCH trae preferencias, se guardan tal cual.
    // - Al salir de Venezuela se descartan USD, VES: eran impuestas por el
    //   país, no elegidas, y la app aplicará la moneda inicial del nuevo país.
    // - En cualquier otro cambio de país se conservan las existentes.
    const preferences = countryCode === "VE"
      ? textArray(VENEZUELA_PREFERENCE_CURRENCIES)
      : requested
        ? textArray(requested)
        : sql`(CASE WHEN country_code = 'VE' THEN NULL::text[] ELSE currency_preferences END)`;
    const spaceId = crypto.randomUUID();
    const contextId = crypto.randomUUID();
    const result = await db.execute(sql`
      WITH existing_context AS (
        SELECT id, personal_space_id, canonical_currency
        FROM financial_contexts WHERE user_id=${userId} AND country_code=${countryCode}
      ), new_space AS (
        INSERT INTO spaces (id, name, type, currency, country_code, timezone, created_by, activated_at, created_at, updated_at)
        SELECT ${spaceId}, 'Personal', 'personal', ${canonicalCurrency}, ${countryCode},
          COALESCE((SELECT timezone FROM spaces WHERE id=(SELECT personal_space_id FROM user_profiles WHERE user_id=${userId})), 'UTC'),
          ${userId}, now(), now(), now()
        WHERE EXISTS (SELECT 1 FROM user_profiles WHERE user_id=${userId})
          AND NOT EXISTS (SELECT 1 FROM existing_context)
        RETURNING id
      ), new_membership AS (
        INSERT INTO space_members (space_id, user_id, role, status, joined_at, created_at, updated_at)
        SELECT id, ${userId}, 'owner', 'active', now(), now(), now() FROM new_space
        ON CONFLICT (space_id, user_id) DO UPDATE SET status='active', left_at=NULL, updated_at=now()
      ), new_context AS (
        INSERT INTO financial_contexts (id, user_id, country_code, canonical_currency, personal_space_id, created_at, updated_at)
        SELECT ${contextId}, ${userId}, ${countryCode}, ${canonicalCurrency}, id, now(), now() FROM new_space
        RETURNING id, personal_space_id, canonical_currency
      ), activated_context AS (
        SELECT id, personal_space_id, canonical_currency FROM existing_context
        UNION ALL
        SELECT id, personal_space_id, canonical_currency FROM new_context
      ), changed AS (
        UPDATE user_profiles SET
          display_name=COALESCE(${input.displayName ?? null}, display_name),
          locale=COALESCE(${input.locale ?? null}, locale),
          -- Con preferencias, la moneda predeterminada es siempre la primera;
          -- sin ellas, la canónica del contexto, como hasta ahora.
          default_currency=COALESCE((${preferences})[1], (SELECT canonical_currency FROM activated_context)),
          currency_preferences=${preferences},
          country_code=${countryCode},
          personal_space_id=(SELECT personal_space_id FROM activated_context),
          active_financial_context_id=(SELECT id FROM activated_context), updated_at=now()
        WHERE user_id=${userId}
        RETURNING display_name, locale, default_currency, country_code, currency_preferences, avatar_path, avatar_updated_at
      )
      -- El snapshot de esta sentencia conserva las membresías anteriores.
      -- El trigger user_profiles_country_memberships materializa la salida
      -- de forma atómica con changed antes de devolver la respuesta.
      SELECT changed.*, ARRAY(
        SELECT m.space_id FROM space_members m
        JOIN spaces s ON s.id=m.space_id
        WHERE m.user_id=${userId} AND m.status='active' AND s.type<>'personal'
          AND s.country_code IS DISTINCT FROM ${countryCode}
        ORDER BY m.space_id
      ) AS left_shared_space_ids FROM changed
    `);
    const row = result.rows[0];
    if (row && input.displayName) {
      await db
        .update(user)
        .set({ name: input.displayName, updatedAt: new Date() })
        .where(eq(user.id, userId));
    }
    return row ? {
      displayName: row.display_name as string,
      locale: row.locale as string,
      defaultCurrency: row.default_currency as string,
      countryCode: row.country_code as string | null,
      currencyPreferences: toCurrencyPreferences(row.currency_preferences),
      avatarPath: row.avatar_path as string | null,
      avatarUpdatedAt: row.avatar_updated_at as Date | null,
      leftSharedSpaceIds: row.left_shared_space_ids as string[],
    } : null;
  }

  const { currencyPreferences: _requested, defaultCurrency, ...plain } = input;
  let profile: StoredProfile | null = null;

  if (requested || defaultCurrency !== undefined) {
    // Las reglas dependen del país y de la lista guardadas. Sin transacciones
    // interactivas (Neon HTTP), se lee la fila y el UPDATE exige que siga
    // igual; si otro dispositivo la cambió entre medias, se recalcula.
    for (let attempt = 0; attempt < PROFILE_UPDATE_ATTEMPTS && !profile; attempt += 1) {
      const current = await selectProfile(db, userId);
      if (!current) return null;
      const stored = current.currencyPreferences;
      const next = planCurrencyUpdate(current.countryCode, stored, requested, defaultCurrency);
      const [updated] = await db
        .update(userProfiles)
        .set({ ...plain, ...next, updatedAt: new Date() })
        .where(and(
          eq(userProfiles.userId, userId),
          sql`${userProfiles.countryCode} IS NOT DISTINCT FROM ${current.countryCode}::text`,
          sql`${userProfiles.currencyPreferences} IS NOT DISTINCT FROM ${textArray(stored)}`,
        ))
        .returning(profileColumns);
      profile = updated ?? null;
    }
    if (!profile) throw new CurrencyPreferencesError("PROFILE_CONCURRENT_UPDATE");
  } else {
    // Nombre o idioma: la sentencia no toca ninguna columna de moneda.
    const [updated] = await db
      .update(userProfiles)
      .set({ ...plain, updatedAt: new Date() })
      .where(eq(userProfiles.userId, userId))
      .returning(profileColumns);
    profile = updated ?? null;
  }

  if (profile && input.displayName) {
    await db
      .update(user)
      .set({ name: input.displayName, updatedAt: new Date() })
      .where(eq(user.id, userId));
  }
  return profile
    ? { ...profile, currencyPreferences: toCurrencyPreferences(profile.currencyPreferences) }
    : null;
}

type StoredProfile = Omit<Profile, "currencyPreferences"> & { currencyPreferences: string[] | null };

async function selectProfile(db: Database, userId: string): Promise<StoredProfile | null> {
  const [row] = await db
    .select(profileColumns)
    .from(userProfiles)
    .where(eq(userProfiles.userId, userId));
  return row ?? null;
}

/**
 * Columnas de moneda a escribir, sin país en el PATCH.
 *
 * - `currencyPreferences` sustituye la lista completa y fija
 *   `defaultCurrency = currencies[0]`.
 * - `defaultCurrency` sola (clientes anteriores): sin lista guardada se
 *   comporta como siempre; con lista, solo puede elegir una moneda ya activa,
 *   que pasa al primer puesto. Una moneda fuera de la lista se rechaza en vez
 *   de inventar una preferencia o dejar ambos campos en desacuerdo.
 */
function planCurrencyUpdate(
  countryCode: string | null,
  stored: string[] | null,
  requested: string[] | null,
  defaultCurrency: string | undefined,
): { defaultCurrency?: string; currencyPreferences?: string[] } {
  if (requested) {
    if (countryCode === "VE" && !isVenezuelaPreference(requested)) {
      throw new CurrencyPreferencesError("VE_CURRENCY_PREFERENCES_REQUIRED");
    }
    return { currencyPreferences: requested, defaultCurrency: requested[0] };
  }
  if (defaultCurrency === undefined) return {};
  if (!stored || stored[0] === defaultCurrency) return { defaultCurrency };
  if (!stored.includes(defaultCurrency)) {
    throw new CurrencyPreferencesError("CURRENCY_PREFERENCES_CONFLICT");
  }
  if (countryCode === "VE") throw new CurrencyPreferencesError("VE_CURRENCY_PREFERENCES_REQUIRED");
  return {
    defaultCurrency,
    currencyPreferences: [defaultCurrency, ...stored.filter((code) => code !== defaultCurrency)],
  };
}

export async function findActiveFinancialContext(
  db: Database,
  userId: string,
): Promise<FinancialContext | null> {
  const [row] = await db
    .select({
      id: financialContexts.id,
      countryCode: financialContexts.countryCode,
      canonicalCurrency: financialContexts.canonicalCurrency,
      personalSpaceId: financialContexts.personalSpaceId,
    })
    .from(userProfiles)
    .innerJoin(financialContexts, eq(userProfiles.activeFinancialContextId, financialContexts.id))
    .where(eq(userProfiles.userId, userId));
  return row ?? null;
}

function canonicalCurrencyForCountry(countryCode: string, requestedCurrency?: string) {
  if (countryCode === "VE") return "USD";
  if (countryCode === "ES") return "EUR";
  return requestedCurrency ?? "EUR";
}

async function findProfile(db: Database, userId: string): Promise<Profile | null> {
  const [profile] = await db
    .select({
      displayName: userProfiles.displayName,
      locale: userProfiles.locale,
      defaultCurrency: userProfiles.defaultCurrency,
      countryCode: userProfiles.countryCode,
      currencyPreferences: userProfiles.currencyPreferences,
      avatarPath: userProfiles.avatarPath,
      avatarUpdatedAt: userProfiles.avatarUpdatedAt,
    })
    .from(userProfiles)
    .where(eq(userProfiles.userId, userId));
  return profile ? { ...profile, currencyPreferences: toCurrencyPreferences(profile.currencyPreferences) } : null;
}

async function findPersonalSpace(
  db: Database,
  userId: string,
): Promise<PersonalSpace | null> {
  const [row] = await db
    .select({
      id: spaces.id,
      name: spaces.name,
      type: spaces.type,
      currency: spaces.currency,
      timezone: spaces.timezone,
      role: spaceMembers.role,
    })
    .from(userProfiles)
    .innerJoin(spaces, eq(userProfiles.personalSpaceId, spaces.id))
    .innerJoin(
      spaceMembers,
      and(eq(spaceMembers.spaceId, spaces.id), eq(spaceMembers.userId, userId)),
    )
    .where(eq(userProfiles.userId, userId));

  if (!row || row.type !== "personal" || row.role !== "owner") return null;
  return { ...row, type: "personal", role: "owner" };
}

function normalizeDisplayName(value: string) {
  return value.trim().slice(0, 60) || "Usuario";
}
