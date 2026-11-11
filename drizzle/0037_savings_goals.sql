-- Metas de ahorro sincronizadas. El progreso NO se guarda: la app lo calcula
-- desde los movimientos vivos vinculados (`transactions.savings_goal_id`).
-- `updated_at` es el reloj del cliente (LWW en /v1/spaces/:id/sync) y
-- `server_updated_at` el cursor de /v1/sync/changes, igual que en la 0027.
CREATE TABLE "savings_goals" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "space_id" uuid NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "icon" text NOT NULL,
  "color_token" text NOT NULL,
  "target_amount_minor" bigint NOT NULL,
  "currency" varchar(3) NOT NULL,
  "target_date" date,
  "status" text DEFAULT 'active' NOT NULL,
  "created_by" text REFERENCES "user"("id") ON DELETE SET NULL,
  "source_installation_id" text,
  "source_local_id" text,
  "is_archived" boolean DEFAULT false NOT NULL,
  "archived_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "server_updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "savings_goals_target_amount_minor_positive" CHECK ("target_amount_minor" > 0),
  CONSTRAINT "savings_goals_status_valid" CHECK ("status" IN ('active', 'completed', 'cancelled'))
);--> statement-breakpoint
CREATE TRIGGER savings_goals_touch_server_updated_at
BEFORE INSERT OR UPDATE ON public.savings_goals
FOR EACH ROW EXECUTE FUNCTION public.touch_server_updated_at();--> statement-breakpoint
CREATE INDEX "savings_goals_space_server_updated_idx" ON "savings_goals" USING btree ("space_id","server_updated_at");--> statement-breakpoint
CREATE INDEX "savings_goals_space_created_idx" ON "savings_goals" USING btree ("space_id","created_at");--> statement-breakpoint
-- Idempotencia del sync: la misma meta local de una instalación siempre
-- resuelve a la misma fila, igual que categorías, cuentas y movimientos.
CREATE UNIQUE INDEX "savings_goals_source_local_idx" ON "savings_goals" USING btree ("space_id","source_installation_id","source_local_id") WHERE "source_local_id" IS NOT NULL;--> statement-breakpoint
-- Vínculo movimiento → meta. Nulo para todo lo existente; ADD COLUMN sin
-- default es solo de metadatos. La FK se valida aparte (NOT VALID +
-- VALIDATE) para no bloquear escrituras mientras recorre la tabla.
ALTER TABLE "transactions" ADD COLUMN "savings_goal_id" uuid;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_savings_goal_id_savings_goals_id_fk"
  FOREIGN KEY ("savings_goal_id") REFERENCES "savings_goals"("id") ON DELETE SET NULL NOT VALID;--> statement-breakpoint
ALTER TABLE "transactions" VALIDATE CONSTRAINT "transactions_savings_goal_id_savings_goals_id_fk";--> statement-breakpoint
CREATE INDEX "transactions_savings_goal_idx" ON "transactions" USING btree ("savings_goal_id");
