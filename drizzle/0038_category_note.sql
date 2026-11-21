-- Nota libre de la categoría: la app ya la edita, pero solo vivía en el
-- dispositivo (se perdía al reinstalar y la pareja no la veía). Nula para todo
-- lo existente; ADD COLUMN sin default es solo de metadatos.
ALTER TABLE "categories" ADD COLUMN "note" text;
