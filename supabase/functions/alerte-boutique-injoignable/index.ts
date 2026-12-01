import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

/* ---------------------------------------------------------------------------
   CONTRÔLE QUOTIDIEN : BOUTIQUES INJOIGNABLES

   Une boutique sans appareil push et sans adresse e-mail ne reçoit AUCUN avis
   de commande : le client commande, paie, et le boutiquier ne le sait jamais.
   Cette fonction tourne une fois par jour (cron) et prévient le propriétaire
   sur Discord, avec le nombre de commandes non délivrées de la semaine
   (depuis lundi). Silence total quand tout le monde est joignable.

   Protection : la passerelle Supabase exige un JWT valide (clé publishable
   comme les autres tâches planifiées). L'envoi est limité à UNE alerte par
   jour via la table alertes_quotidiennes : un appel répété ne peut donc pas
   inonder le canal Discord.
   --------------------------------------------------------------------------- */

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const DISCORD_WEBHOOK_ADMIN = Deno.env.get("DISCORD_WEBHOOK_ADMIN") || Deno.env.get("DISCORD_WEBHOOK_URL") || "";
const SITE_ORIGIN = "https://roimtrmt-stack.github.io/prime-service";
const CLE_ALERTE = "boutiques-injoignables";
const TAILLE_LOT = 1_000;
const MAX_BOUTIQUES_AFFICHEES = 20;
const ALLOWED_ORIGINS = new Set([
  "https://roimtrmt-stack.github.io",
  "https://primeservice.netlify.app",
  "http://localhost:4173",
  "http://localhost:5173",
]);

type Boutique = {
  numero: string;
  nom: string;
  push: boolean;
  email: boolean;
  commandes: number;
  nonDelivrees: number;
};

function corsHeaders(req: Request): Headers {
  const origin = req.headers.get("origin") || "";
  return new Headers({
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.has(origin) ? origin : "https://roimtrmt-stack.github.io",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey, x-client-info",
    "Vary": "Origin",
  });
}

function jsonResponse(req: Request, body: unknown, status = 200): Response {
  const headers = corsHeaders(req);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(body), { status, headers });
}

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

/* Numéro canonique : 8 chiffres, sans l'indicatif 223, quel que soit le format
   stocké ( « +223 94 13 44 08 », « 0022394134408 », « 94134408 » ). */
function numeroCanonique(value: unknown): string {
  const chiffres = text(value, 40).replace(/\D/g, "");
  return chiffres.replace(/^00223/, "").replace(/^223/, "").slice(-8);
}

function emailValide(value: unknown): boolean {
  const adresse = text(value, 160);
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(adresse);
}

function formaterNumero(numero: string): string {
  return numero.replace(/(\d{2})(?=\d)/g, "$1 ").trim();
}

/* Lundi 00:00 UTC de la semaine en cours : Bamako est à UTC+0, donc la journée
   affichée correspond au calendrier local. */
function debutSemaine(maintenant: Date): Date {
  const jour = maintenant.getUTCDay(); // 0 = dimanche
  const depuisLundi = (jour + 6) % 7;
  return new Date(Date.UTC(
    maintenant.getUTCFullYear(),
    maintenant.getUTCMonth(),
    maintenant.getUTCDate() - depuisLundi,
    0,
    0,
    0,
    0,
  ));
}

async function lireBoutiquesDuCatalogue(
  supabase: ReturnType<typeof createClient>,
  boutiques: Map<string, Boutique>,
): Promise<void> {
  for (let depart = 0; ; depart += TAILLE_LOT) {
    const { data, error } = await supabase
      .from("produits")
      .select("nom_boutique, telephone_boutique, telephone")
      .range(depart, depart + TAILLE_LOT - 1);
    if (error) throw new Error(`catalogue illisible : ${error.message}`);
    if (!data || data.length === 0) break;
    for (const ligne of data as Record<string, unknown>[]) {
      const numero = numeroCanonique(ligne.telephone_boutique || ligne.telephone);
      const nom = text(ligne.nom_boutique, 120);
      if (numero.length !== 8) continue;
      const existante = boutiques.get(numero);
      if (!existante) {
        boutiques.set(numero, {
          numero,
          nom: nom || `Boutique ${formaterNumero(numero)}`,
          push: false,
          email: false,
          commandes: 0,
          nonDelivrees: 0,
        });
      } else if (!existante.nom && nom) {
        existante.nom = nom;
      }
    }
    if (data.length < TAILLE_LOT) break;
  }
}

async function lirePreferences(
  supabase: ReturnType<typeof createClient>,
  boutiques: Map<string, Boutique>,
): Promise<void> {
  const { data, error } = await supabase
    .from("preferences_notification")
    .select("telephone_boutique, nom_boutique, email_notification")
    .limit(TAILLE_LOT);
  if (error) throw new Error(`préférences illisibles : ${error.message}`);
  for (const ligne of (data || []) as Record<string, unknown>[]) {
    const numero = numeroCanonique(ligne.telephone_boutique);
    if (numero.length !== 8) continue;
    const existante = boutiques.get(numero) ?? {
      numero,
      nom: text(ligne.nom_boutique, 120) || `Boutique ${formaterNumero(numero)}`,
      push: false,
      email: false,
      commandes: 0,
      nonDelivrees: 0,
    };
    if (!boutiques.has(numero)) boutiques.set(numero, existante);
    if (!existante.nom && text(ligne.nom_boutique, 120)) existante.nom = text(ligne.nom_boutique, 120);
    if (emailValide(ligne.email_notification)) existante.email = true;
  }
}

async function lireAppareilsPush(
  supabase: ReturnType<typeof createClient>,
  boutiques: Map<string, Boutique>,
): Promise<void> {
  for (let depart = 0; ; depart += TAILLE_LOT) {
    const { data, error } = await supabase
      .from("abonnements_push")
      .select("telephone_boutique")
      .not("telephone_boutique", "is", null)
      .range(depart, depart + TAILLE_LOT - 1);
    if (error) throw new Error(`abonnements push illisibles : ${error.message}`);
    if (!data || data.length === 0) break;
    for (const ligne of data as Record<string, unknown>[]) {
      const numero = numeroCanonique(ligne.telephone_boutique);
      if (numero.length !== 8) continue;
      const existante = boutiques.get(numero);
      // Un appareil abonné pour ce numéro suffit : la boutique est joignable,
      // même si aucun article n'est publié sous ce numéro pour l'instant.
      if (existante) existante.push = true;
      else {
        boutiques.set(numero, {
          numero,
          nom: `Boutique ${formaterNumero(numero)}`,
          push: true,
          email: false,
          commandes: 0,
          nonDelivrees: 0,
        });
      }
    }
    if (data.length < TAILLE_LOT) break;
  }
}

async function lireCommandesDeLaSemaine(
  supabase: ReturnType<typeof createClient>,
  boutiques: Map<string, Boutique>,
  depuis: Date,
): Promise<void> {
  for (let depart = 0; ; depart += TAILLE_LOT) {
    const { data, error } = await supabase
      .from("notifications_boutiquiers")
      .select("telephone_boutique, acknowledged_at, email_envoye_le")
      .gte("created_at", depuis.toISOString())
      .range(depart, depart + TAILLE_LOT - 1);
    if (error) throw new Error(`notifications illisibles : ${error.message}`);
    if (!data || data.length === 0) break;
    for (const ligne of data as Record<string, unknown>[]) {
      const numero = numeroCanonique(ligne.telephone_boutique);
      if (numero.length !== 8) continue;
      const existante = boutiques.get(numero);
      if (!existante) continue;
      existante.commandes += 1;
      // Non délivrée = le boutiquier n'a jamais été prévenu (ni accusé de
      // réception, ni repli e-mail réussi).
      if (!ligne.acknowledged_at && !ligne.email_envoye_le) existante.nonDelivrees += 1;
    }
    if (data.length < TAILLE_LOT) break;
  }
}

async function dejaAlerteAujourdhui(
  supabase: ReturnType<typeof createClient>,
  jour: string,
): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from("alertes_quotidiennes")
      .select("derniere_envoi")
      .eq("cle", CLE_ALERTE)
      .maybeSingle();
    if (error) return false; // table absente : on alerte quand même, sans doublon garanti
    return String(data?.derniere_envoi || "") === jour;
  } catch {
    return false;
  }
}

async function marquerAlerteEnvoyee(
  supabase: ReturnType<typeof createClient>,
  jour: string,
): Promise<void> {
  try {
    await supabase
      .from("alertes_quotidiennes")
      .upsert({ cle: CLE_ALERTE, derniere_envoi: jour, maj_le: new Date().toISOString() }, {
        onConflict: "cle",
      });
  } catch (error) {
    console.error(
      "[alerte-boutique] marqueur du jour non enregistré",
      error instanceof Error ? error.message : error,
    );
  }
}

function champBoutique(boutique: Boutique): { name: string; value: string; inline: boolean } {
  const lignes = [
    boutique.commandes > 0
      ? `📦 **${boutique.commandes}** commande(s) depuis lundi — **${boutique.nonDelivrees}** non délivrée(s)`
      : "📦 Aucune commande depuis lundi",
    "🔕 Aucun appareil push · ✉️ Aucune adresse e-mail",
    "✅ À faire : ouvrir Prime Service sur le téléphone de la boutique et autoriser les notifications, ou enregistrer un e-mail de secours dans « Mes articles ».",
  ];
  return {
    name: clip(`🏪 ${boutique.nom} — ${formaterNumero(boutique.numero)}`, 250),
    value: clip(lignes.join("\n"), 1_000),
    inline: false,
  };
}

async function envoyerDiscord(
  boutiques: Boutique[],
  maintenant: Date,
): Promise<{ envoye: boolean; raison: string }> {
  const affichees = boutiques.slice(0, MAX_BOUTIQUES_AFFICHEES);
  const fields = affichees.map(champBoutique);
  if (boutiques.length > affichees.length) {
    fields.push({
      name: "➕ Autres boutiques",
      value: clip(
        boutiques
          .slice(affichees.length)
          .map((boutique) => `• ${boutique.nom} — ${formaterNumero(boutique.numero)}`)
          .join("\n"),
        1_000,
      ),
      inline: false,
    });
  }

  const dateAffichee = maintenant.toLocaleDateString("fr-FR", {
    weekday: "long",
    day: "2-digit",
    month: "long",
    year: "numeric",
  });

  try {
    const response = await fetch(DISCORD_WEBHOOK_ADMIN, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "Prime Service",
        allowed_mentions: { parse: [] },
        embeds: [{
          title: "🚨 Boutiques injoignables — commandes non délivrées",
          url: SITE_ORIGIN,
          description: boutiques.length === 1
            ? "**1 boutique** ne peut recevoir aucune alerte : ni appareil push, ni adresse e-mail. Ses clients commandent sans que personne soit prévenu."
            : `**${boutiques.length} boutiques** ne peuvent recevoir aucune alerte : ni appareil push, ni adresse e-mail. Leurs clients commandent sans que personne soit prévenu.`,
          color: 0xea580c,
          fields,
          footer: { text: `Contrôle quotidien Prime Service • ${dateAffichee}` },
          timestamp: maintenant.toISOString(),
        }],
      }),
    });
    return { envoye: response.ok, raison: response.ok ? "discord-accepte" : `Discord HTTP ${response.status}` };
  } catch (error) {
    return {
      envoye: false,
      raison: error instanceof Error ? error.message.slice(0, 180) : "exception Discord",
    };
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  if (req.method !== "POST") return jsonResponse(req, { error: "Méthode non autorisée" }, 405);
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return jsonResponse(req, { error: "Configuration serveur incomplète" }, 500);
  }

  const corps = await req.json().catch(() => ({}));
  const forcer = corps?.force === true;
  const maintenant = new Date();
  const jour = maintenant.toISOString().slice(0, 10);
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

  if (!forcer && await dejaAlerteAujourdhui(supabase, jour)) {
    return jsonResponse(req, { success: true, envoyes: 0, raison: "alerte déjà envoyée aujourd'hui" });
  }

  try {
    const boutiques = new Map<string, Boutique>();
    await lireBoutiquesDuCatalogue(supabase, boutiques);
    await lirePreferences(supabase, boutiques);
    await lireAppareilsPush(supabase, boutiques);
    const lundi = debutSemaine(maintenant);
    await lireCommandesDeLaSemaine(supabase, boutiques, lundi);

    const injoignables = [...boutiques.values()]
      .filter((boutique) => !boutique.push && !boutique.email)
      .sort((a, b) =>
        b.nonDelivrees - a.nonDelivrees ||
        b.commandes - a.commandes ||
        a.nom.localeCompare(b.nom, "fr")
      );

    if (injoignables.length === 0) {
      return jsonResponse(req, {
        success: true,
        boutiques_controlees: boutiques.size,
        boutiques_injoignables: 0,
        envoyes: 0,
        depuis: lundi.toISOString(),
      });
    }

    if (!DISCORD_WEBHOOK_ADMIN) {
      return jsonResponse(req, { error: "DISCORD_WEBHOOK_ADMIN absent" }, 500);
    }

    const envoi = await envoyerDiscord(injoignables, maintenant);
    if (envoi.envoye) await marquerAlerteEnvoyee(supabase, jour);

    return jsonResponse(req, {
      success: envoi.envoye,
      boutiques_controlees: boutiques.size,
      boutiques_injoignables: injoignables.length,
      commandes_semaine: injoignables.reduce((somme, boutique) => somme + boutique.commandes, 0),
      commandes_non_delivrees: injoignables.reduce((somme, boutique) => somme + boutique.nonDelivrees, 0),
      envoyes: envoi.envoye ? 1 : 0,
      raison: envoi.raison,
      depuis: lundi.toISOString(),
      boutiques: injoignables.map((boutique) => ({
        nom: boutique.nom,
        telephone: formaterNumero(boutique.numero),
        commandes: boutique.commandes,
        non_delivrees: boutique.nonDelivrees,
      })),
    });
  } catch (error) {
    console.error(
      "Erreur dans alerte-boutique-injoignable:",
      error instanceof Error ? error.message : error,
    );
    return jsonResponse(req, { error: "Contrôle impossible à terminer" }, 500);
  }
});
