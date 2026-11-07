import type { EmailConfig } from "./provider";

/**
 * Plantilla HTML común de los correos de Juntos.
 *
 * Todo va en tablas y con estilos en línea: es lo único que respetan a la vez
 * Gmail, Outlook (motor de Word) y Apple Mail. Un HTML completo (doctype,
 * `lang`, `<title>`) y un texto de vista previa también restan puntos en los
 * filtros de spam frente a un `<div>` suelto.
 */

const PURPLE = "#9933FF";
const INK = "#363454";

export function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function logoUrl(config: EmailConfig): string | null {
  const base = config.assetBaseUrl?.trim().replace(/\/$/, "");
  // Solo https: un logo servido por http aparece roto o con aviso de
  // contenido inseguro en la mayoría de clientes.
  return base?.startsWith("https://") ? `${base}/email/logo.png` : null;
}

export function renderEmail(
  config: EmailConfig,
  input: {
    /** Asunto del correo, repetido como `<title>`. */
    title: string;
    /** Texto que la bandeja muestra junto al asunto. Escapado aquí. */
    preheader: string;
    /** Cuerpo ya en HTML: quien llama escapa lo que venga del usuario. */
    body: string;
    /** Nota final en gris. Escapada aquí. */
    footer: string;
  },
) {
  const logo = logoUrl(config);
  const header = logo
    ? `<img src="${logo}" width="120" height="48" alt="Juntos" style="display:block;border:0;outline:none;text-decoration:none;width:120px;height:48px">`
    : `<span style="font-size:24px;font-weight:700;color:${INK}">Juntos</span>`;

  return [
    `<!DOCTYPE html>`,
    `<html lang="es">`,
    `<head>`,
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<meta name="color-scheme" content="light">`,
    `<meta name="supported-color-schemes" content="light">`,
    `<title>${escapeHtml(input.title)}</title>`,
    `</head>`,
    `<body style="margin:0;padding:0;background-color:#f4f2f8">`,
    // Texto de vista previa: oculto en el cuerpo, visible en la bandeja.
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${escapeHtml(input.preheader)}</div>`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f2f8">`,
    `<tr><td align="center" style="padding:32px 16px">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:440px;background-color:#ffffff;border-radius:16px">`,
    `<tr><td style="padding:32px 32px 8px">${header}</td></tr>`,
    `<tr><td style="padding:16px 32px 8px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:${INK};font-size:16px;line-height:24px">${input.body}</td></tr>`,
    `<tr><td style="padding:8px 32px 32px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#8a889c;font-size:12px;line-height:18px">${escapeHtml(input.footer)}</td></tr>`,
    `</table>`,
    `</td></tr>`,
    `</table>`,
    `</body>`,
    `</html>`,
  ].join("");
}

export const emailColors = { PURPLE, INK };
