import { Hono } from "hono";
import { LOGO_PNG_BASE64 } from "../services/email/logo";
import type { Bindings } from "../types/env";

/**
 * Imágenes que muestran los correos. Públicas y sin sesión: las pide el
 * cliente de correo (o el proxy de imágenes de Gmail), no la app.
 */
export const emailAssetsRoute = new Hono<{ Bindings: Bindings }>();

const logoBytes = Uint8Array.from(atob(LOGO_PNG_BASE64), (char) => char.charCodeAt(0));

emailAssetsRoute.get("/email/logo.png", () =>
  new Response(logoBytes, {
    headers: {
      "Content-Type": "image/png",
      "Cache-Control": "public, max-age=604800, immutable",
    },
  }),
);
