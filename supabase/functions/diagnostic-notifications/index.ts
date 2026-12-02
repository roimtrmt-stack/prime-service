/* Diagnostic des notifications, boutique par boutique.
   Réservé à l'administrateur (jeton Google vérifié) : la table
   abonnements_push et les notifications ne sont pas lisibles avec la clé
   publique, tout passe donc par le rôle service côté serveur.

   Retourne, pour chaque numéro de boutique : le nombre d'appareils abonnés,
   la date du dernier appareil enregistré, le dernier envoi de notification
   (et son accusé de réception), le mode choisi, l'e-mail de secours et le
   dernier lien d'activation encore valable. */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const ADMIN_EMAIL = "roimtrmt@gmail.com";
const SITE_ORIGIN = "https://roimtrmt-stack.github.io/prime-service";

const ALLOWED_ORIGINS = new Set([
  "https://roimtrmt-stack.github.io",
  "https://primeservice.netlify.app",
  "http://localhost:4173",
  "http://localhost:5173",
]);

function corsHeaders(req: Request): Headers {
  const origin = req.headers.get("origin") || "";
  return new Headers({
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.has(origin) ? origin : "https://roimtrmt-stack.github.io",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Vary": "Origin",
  });
}

function jsonResponse(req: Request, body: unknown, status = 200): Response {
  const headers = corsHeaders(req);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(body), { status, headers });
}

async function requireAdmin(req: Request): Promise<Response | null> {
  const authorization = req.headers.get("authorization") || "";
  const token = authorization.replace(/^Bearer\s+/i, "").trim();
  if (!token) return jsonResponse(req, { error: "Authentification administrateur requise" }, 401);
  const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  const { data, error } = await supabase.auth.getUser(token);
  if (error || data.user?.email?.toLowerCase() !== ADMIN_EMAIL) {
    return jsonResponse(req, { error: "Accès administrateur refusé" }, 403);
  }
  return null;
}

/* Numéro de boutique normalisé comme partout ailleurs : chiffres seuls, sans
   l'indicatif 223, sur 8 caractères. */
function digitsBoutique(value: unknown): string {
  return String(value ?? "").replace(/\D/g, "").replace(/^223/, "").slice(-8);
}

function horodatage(value: unknown): number {
  const t = Date.parse(String(value ?? ""));
  return Number.isFinite(t) ? t : 0;
}

function isoTardif(actuel: string | null, candidat: unknown): string | null {
  const brut = typeof candidat === "string" ? candidat : "";
  if (!brut) return actuel;
  if (!actuel) return brut;
  return horodatage(brut) > horodatage(actuel) ? brut : actuel;
}

type Fiche = {
  telephone: string;
  nom_boutique: string | null;
  mode_notification: string | null;
  email_secours: string | null;
  appareils: number;
  dernier_appareil_le: string | null;
  dernier_envoi_le: string | null;
  dernier_envoi_statut: string | null;
  dernier_accuse_le: string | null;
  lien_activation: string | null;
  maj_le: string | null;
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  if (req.method !== "POST") return jsonResponse(req, { error: "Méthode non autorisée" }, 405);
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return jsonResponse(req, { error: "Configuration serveur incomplète" }, 500);
  }
  const denied = await requireAdmin(req);
  if (denied) return denied;

  try {
    const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const [preferences, abonnements, notifications] = await Promise.all([
      admin
        .from("preferences_notification")
        .select("telephone_boutique, nom_boutique, mode_notification, email_notification, maj_le")
        .limit(2_000),
      admin
        .from("abonnements_push")
        .select("telephone_boutique, created_at")
        .not("telephone_boutique", "is", null)
        .limit(5_000),
      admin
        .from("notifications_boutiquiers")
        .select("telephone_boutique, created_at, acknowledged_at, statut, ack_token")
        .not("telephone_boutique", "is", null)
        .order("created_at", { ascending: false })
        .limit(5_000),
    ]);

    // Une table momentanément illisible ne doit pas vider le diagnostic : on
    // continue avec les autres sources et on le dit dans la réponse.
    const avertissements: string[] = [];
    if (preferences.error) avertissements.push("préférences de notification illisibles");
    if (abonnements.error) avertissements.push("appareils abonnés illisibles");
    if (notifications.error) avertissements.push("historique des envois illisible");

    const fiches = new Map<string, Fiche>();
    const ficheDe = (numero: string): Fiche => {
      const existante = fiches.get(numero);
      if (existante) return existante;
      const nouvelle: Fiche = {
        telephone: numero,
        nom_boutique: null,
        mode_notification: null,
        email_secours: null,
        appareils: 0,
        dernier_appareil_le: null,
        dernier_envoi_le: null,
        dernier_envoi_statut: null,
        dernier_accuse_le: null,
        lien_activation: null,
        maj_le: null,
      };
      fiches.set(numero, nouvelle);
      return nouvelle;
    };

    (preferences.data || []).forEach((ligne) => {
      const numero = digitsBoutique(ligne.telephone_boutique);
      if (numero.length !== 8) return;
      const fiche = ficheDe(numero);
      const nom = String(ligne.nom_boutique || "").trim();
      if (nom) fiche.nom_boutique = nom;
      fiche.mode_notification = ligne.mode_notification ? String(ligne.mode_notification) : fiche.mode_notification;
      const email = String(ligne.email_notification || "").trim().toLowerCase();
      if (email) fiche.email_secours = email;
      fiche.maj_le = isoTardif(fiche.maj_le, ligne.maj_le);
    });

    (abonnements.data || []).forEach((ligne) => {
      const numero = digitsBoutique(ligne.telephone_boutique);
      if (numero.length !== 8) return;
      const fiche = ficheDe(numero);
      fiche.appareils += 1;
      fiche.dernier_appareil_le = isoTardif(fiche.dernier_appareil_le, ligne.created_at);
    });

    // Liste triée du plus récent au plus ancien : la première ligne vue pour un
    // numéro est donc son dernier envoi.
    (notifications.data || []).forEach((ligne) => {
      const numero = digitsBoutique(ligne.telephone_boutique);
      if (numero.length !== 8) return;
      const fiche = ficheDe(numero);
      const created = typeof ligne.created_at === "string" ? ligne.created_at : null;
      if (!fiche.dernier_envoi_le && created) {
        fiche.dernier_envoi_le = created;
        fiche.dernier_envoi_statut = ligne.statut ? String(ligne.statut) : null;
      }
      fiche.dernier_accuse_le = isoTardif(fiche.dernier_accuse_le, ligne.acknowledged_at);
      const token = String(ligne.ack_token || "").trim();
      if (!fiche.lien_activation && token.length >= 32 && !ligne.acknowledged_at) {
        fiche.lien_activation = `${SITE_ORIGIN}/?boutique_token=${encodeURIComponent(token)}`;
      }
    });

    const boutiques = Array.from(fiches.values()).sort((a, b) => {
      if (a.appareils !== b.appareils) return a.appareils - b.appareils;
      return String(a.nom_boutique || a.telephone).localeCompare(String(b.nom_boutique || b.telephone), "fr");
    });

    return jsonResponse(req, {
      success: true,
      genere_le: new Date().toISOString(),
      avertissements,
      boutiques,
    });
  } catch (error) {
    console.error("[diagnostic-notifications]", error instanceof Error ? error.message : error);
    return jsonResponse(req, { error: "Diagnostic indisponible" }, 500);
  }
});
