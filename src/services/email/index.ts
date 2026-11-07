import { emailColors, escapeHtml, renderEmail } from "./layout";
import { sendEmail, type EmailConfig, type EmailResult, type EmailSender } from "./provider";

export { verifyEmailConfig } from "./provider";
export type { EmailConfig, EmailConfigCheck, EmailResult } from "./provider";

/** Deep link que abre la app directamente en la pantalla de la invitación. */
function invitationLink(config: EmailConfig, token: string) {
  const base = config.appUrl?.replace(/\/$/, "") ?? "juntoss://";
  return base.includes("://") && !base.startsWith("http")
    ? `${base.replace(/\/$/, "")}/invitation?token=${token}`
    : `${base}/invitation?token=${token}`;
}

export async function sendSpaceInvitation(
  config: EmailConfig,
  invitation: { to: string; token: string; spaceName?: string },
  send: EmailSender = sendEmail,
): Promise<EmailResult> {
  const link = invitationLink(config, invitation.token);
  const space = invitation.spaceName ?? "un espacio";

  const footer = "Si no esperabas esta invitación, puedes ignorar este mensaje.";
  const subject = "Te invitaron a un espacio de Juntos";
  // Gmail quita el href de los esquemas propios (`juntoss://`): solo se pinta
  // botón para enlaces web; si no, el enlace va como texto copiable.
  const linkHtml = link.startsWith("https://")
    ? `<a href="${escapeHtml(link)}" style="display:inline-block;padding:12px 24px;border-radius:12px;background-color:${emailColors.PURPLE};color:#ffffff;font-weight:600;text-decoration:none">Aceptar invitación</a>`
    : `<span style="word-break:break-all;color:${emailColors.PURPLE}">${escapeHtml(link)}</span>`;

  return send(config, {
    to: invitation.to,
    subject,
    text: [
      `Te invitaron a ${space} en Juntos.`,
      "",
      `Abre este enlace para aceptar la invitación: ${link}`,
      "",
      footer,
    ].join("\n"),
    html: renderEmail(config, {
      title: subject,
      preheader: `Te invitaron a ${space} en Juntos.`,
      body: [
        `<p style="margin:0 0 16px">Te invitaron a <strong>${escapeHtml(space)}</strong> en Juntos.</p>`,
        `<p style="margin:0 0 8px">Abre este enlace desde tu teléfono para aceptar la invitación:</p>`,
        `<p style="margin:0 0 16px">${linkHtml}</p>`,
      ].join(""),
      footer,
    }),
  });
}

/**
 * Correo de un código de un solo uso. El código abre el asunto porque es lo
 * que muestra la notificación del teléfono: el usuario lo lee (o iOS lo
 * ofrece como autocompletado «Desde Mail») sin salir de la app.
 */
function otpMessage(
  config: EmailConfig,
  to: string,
  otp: string,
  copy: { subject: string; intro: string; footer?: string },
) {
  const footer = copy.footer ?? "Si no lo pediste tú, ignora este mensaje.";
  const subject = `${otp} ${copy.subject}`;
  return {
    to,
    subject,
    text: [
      `${copy.intro}: ${otp}`,
      "",
      "Caduca en 10 minutos.",
      "",
      footer,
    ].join("\n"),
    html: renderEmail(config, {
      title: subject,
      preheader: `${copy.intro}: ${otp}. Caduca en 10 minutos.`,
      body: [
        `<p style="margin:0 0 16px">${escapeHtml(copy.intro)}:</p>`,
        `<p style="margin:0 0 16px;font-size:32px;line-height:40px;font-weight:700;letter-spacing:6px;color:${emailColors.PURPLE}">${escapeHtml(otp)}</p>`,
        `<p style="margin:0 0 8px;font-size:14px;color:#6b6980">Caduca en 10 minutos.</p>`,
      ].join(""),
      footer,
    }),
  };
}

export async function sendVerificationOtp(
  config: EmailConfig,
  input: { to: string; otp: string },
  send: EmailSender = sendEmail,
): Promise<EmailResult> {
  return send(
    config,
    otpMessage(config, input.to, input.otp, {
      subject: "es tu código para confirmar tu correo en Juntos",
      intro: "Tu código de verificación de Juntos es",
    }),
  );
}

export async function sendPasswordResetOtp(
  config: EmailConfig,
  input: { to: string; otp: string },
  send: EmailSender = sendEmail,
): Promise<EmailResult> {
  return send(
    config,
    otpMessage(config, input.to, input.otp, {
      subject: "es tu código para restablecer tu contraseña de Juntos",
      intro: "Tu código para restablecer la contraseña de Juntos es",
      footer: "Si no pediste este cambio, ignora este mensaje: tu contraseña sigue intacta.",
    }),
  );
}

export async function sendSignInOtp(
  config: EmailConfig,
  input: { to: string; otp: string },
  send: EmailSender = sendEmail,
): Promise<EmailResult> {
  return send(
    config,
    otpMessage(config, input.to, input.otp, {
      subject: "es tu código de acceso a Juntos",
      intro: "Tu código de acceso a Juntos es",
    }),
  );
}
