/* E-mail du code de secours d'une boutique.

   Même chaîne de transports que les e-mails de commande (Gmail SMTP d'abord,
   puis Resend, puis Brevo), en version courte : seulement un code à six
   chiffres et sa durée de validité, sans la moindre donnée commerciale.

   Les clés restent côté serveur (secrets Supabase) ; aucun e-mail n'est
   envoyé si aucun transport n'est configuré — l'appelant le signale alors au
   boutiquier.
*/
import nodemailer from "npm:nodemailer@^9";

const SITE_PRIME_SERVICE = "https://roimtrmt-stack.github.io/prime-service";
const EMAIL_EXPEDITEUR = (Deno.env.get("EMAIL_FROM") || Deno.env.get("BREVO_SENDER_EMAIL") || "").trim();
const EMAIL_NOM_EXPEDITEUR = (Deno.env.get("EMAIL_FROM_NAME") || "Prime Service").trim();
const EMAIL_RESEND_EXPEDITEUR = (Deno.env.get("RESEND_FROM") || "Prime Service <onboarding@resend.dev>").trim();

export type ResultatCodeSecours = {
  envoye: boolean;
  raison: string;
};

type CodeSecours = {
  destinataire: string;
  boutique: string;
  code: string;
  minutes: number;
};

function sujet(option: CodeSecours): string {
  return `🔑 Code de secours — ${option.boutique}`;
}

function corpsTexte(option: CodeSecours): string {
  return [
    `Bonjour ${option.boutique},`,
    "",
    "Vous avez demandé un code de secours pour retrouver l'accès à votre boutique Prime Service.",
    "",
    `Code de secours : ${option.code}`,
    "",
    `Il est valable ${option.minutes} minutes et ne peut être utilisé qu'une fois.`,
    "Si vous n'êtes pas à l'origine de cette demande, ignorez ce message : votre code de boutique reste inchangé.",
    "",
    SITE_PRIME_SERVICE,
  ].join("\n");
}

function corpsHtml(option: CodeSecours): string {
  const boutique = option.boutique
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  return `<!DOCTYPE html>
<html lang="fr"><body style="margin:0;background:#f6f8fb;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#0f172a;">
  <div style="max-width:520px;margin:0 auto;padding:20px;">
    <div style="background:#c2410c;color:#fff;border-radius:14px 14px 0 0;padding:16px 20px;">
      <div style="font-size:13px;opacity:.9;">Prime Service</div>
      <div style="font-size:18px;font-weight:800;">🔑 Code de secours</div>
    </div>
    <div style="background:#fff;border:1px solid #e2e8f0;border-top:none;border-radius:0 0 14px 14px;padding:18px 20px;">
      <p style="margin:0 0 10px;">Bonjour <strong>${boutique}</strong>,</p>
      <p style="margin:0 0 14px;font-size:14px;">Vous avez demandé un code de secours pour retrouver l'accès à votre boutique.</p>
      <div style="text-align:center;background:#fff7ed;border:1px solid #fed7aa;border-radius:12px;padding:16px;margin:0 0 14px;">
        <div style="font-size:12px;color:#9a3412;font-weight:700;letter-spacing:.5px;">VOTRE CODE</div>
        <div style="font-family:ui-monospace,Menlo,monospace;font-size:30px;font-weight:800;letter-spacing:8px;color:#9a3412;margin-top:6px;">${option.code}</div>
        <div style="font-size:12px;color:#64748b;margin-top:6px;">valable ${option.minutes} minutes, une seule fois</div>
      </div>
      <p style="margin:0;font-size:12px;color:#64748b;">Si vous n'êtes pas à l'origine de cette demande, ignorez ce message : votre code de boutique reste inchangé.</p>
    </div>
  </div>
</body></html>`;
}

async function viaGmail(utilisateur: string, motDePasse: string, option: CodeSecours): Promise<ResultatCodeSecours> {
  try {
    const transport = nodemailer.createTransport({
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      auth: { user: utilisateur, pass: motDePasse },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 25_000,
    });
    await new Promise<void>((resolve, reject) => {
      transport.sendMail({
        from: `${EMAIL_NOM_EXPEDITEUR} <${utilisateur}>`,
        to: option.destinataire,
        subject: sujet(option),
        text: corpsTexte(option),
        html: corpsHtml(option),
      }, (error: unknown) => (error ? reject(error) : resolve()));
    });
    return { envoye: true, raison: "Gmail SMTP" };
  } catch (error) {
    return {
      envoye: false,
      raison: error instanceof Error ? error.message.slice(0, 160) : "erreur SMTP Gmail",
    };
  }
}

async function viaResend(apiKey: string, option: CodeSecours): Promise<ResultatCodeSecours> {
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: EMAIL_RESEND_EXPEDITEUR,
        to: [option.destinataire],
        subject: sujet(option),
        text: corpsTexte(option),
        html: corpsHtml(option),
      }),
    });
    return {
      envoye: response.ok,
      raison: response.ok ? "email accepté par Resend" : `Resend HTTP ${response.status}`,
    };
  } catch (error) {
    return { envoye: false, raison: error instanceof Error ? error.message.slice(0, 160) : "erreur Resend" };
  }
}

async function viaBrevo(apiKey: string, option: CodeSecours): Promise<ResultatCodeSecours> {
  try {
    const response = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": apiKey, "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({
        sender: { email: EMAIL_EXPEDITEUR, name: EMAIL_NOM_EXPEDITEUR },
        to: [{ email: option.destinataire }],
        subject: sujet(option),
        htmlContent: corpsHtml(option),
        textContent: corpsTexte(option),
      }),
    });
    return {
      envoye: response.ok,
      raison: response.ok ? "email accepté par Brevo" : `Brevo HTTP ${response.status}`,
    };
  } catch (error) {
    return { envoye: false, raison: error instanceof Error ? error.message.slice(0, 160) : "erreur Brevo" };
  }
}

/** Envoie le code de secours : Gmail d'abord, puis Resend, puis Brevo. */
export async function envoyerEmailCodeSecours(option: CodeSecours): Promise<ResultatCodeSecours> {
  const gmailUtilisateur = (Deno.env.get("GMAIL_USER") || "").trim();
  const gmailMotDePasse = (Deno.env.get("GMAIL_APP_PASSWORD") || "").trim();
  if (gmailUtilisateur && gmailMotDePasse) {
    return await viaGmail(gmailUtilisateur, gmailMotDePasse, option);
  }
  const resend = (Deno.env.get("RESEND_API_KEY") || "").trim();
  if (resend) return await viaResend(resend, option);
  const brevo = (Deno.env.get("BREVO_API_KEY") || "").trim();
  if (brevo) return await viaBrevo(brevo, option);
  return { envoye: false, raison: "aucun transport e-mail configuré" };
}
