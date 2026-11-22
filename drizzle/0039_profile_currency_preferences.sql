-- Monedas activas del perfil, en el orden que eligió la persona; la primera
-- es la predeterminada. Antes solo vivían en el dispositivo y reaparecían las
-- anteriores al iniciar sesión en otro teléfono.
--
-- NULL para todos los perfiles existentes: no se deducen de movimientos ni de
-- cuentas. La app aplica la moneda inicial del país y la publica al guardar.
-- ADD COLUMN sin default es solo de metadatos; el CHECK recorre la tabla una
-- vez, con todas las filas a NULL.
ALTER TABLE "user_profiles" ADD COLUMN "currency_preferences" text[];--> statement-breakpoint
-- Última línea de defensa: el servidor valida antes de escribir, pero ningún
-- camino puede dejar `default_currency` distinto de la primera preferencia ni
-- un perfil venezolano con otra combinación que USD, VES. La lista del
-- catálogo se valida en el servidor (cambia con la app, no con migraciones).
ALTER TABLE "user_profiles" ADD CONSTRAINT "user_profiles_currency_preferences_check" CHECK (
  "currency_preferences" IS NULL OR (
    array_ndims("currency_preferences") = 1
    AND cardinality("currency_preferences") BETWEEN 1 AND 3
    AND array_position("currency_preferences", NULL) IS NULL
    AND "currency_preferences"[1] IS DISTINCT FROM "currency_preferences"[2]
    AND ("currency_preferences"[3] IS NULL OR (
      "currency_preferences"[3] <> "currency_preferences"[1]
      AND "currency_preferences"[3] <> "currency_preferences"[2]
    ))
    AND "default_currency" = "currency_preferences"[1]
    AND ("country_code" IS DISTINCT FROM 'VE' OR "currency_preferences" = ARRAY['USD', 'VES']::text[])
  )
);
