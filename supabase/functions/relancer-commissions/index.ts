import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import webpush from "https://esm.sh/web-push@3.6.7";

/* ---------------------------------------------------------------------------
   RELANCES AUTOMATIQUES DE COMMISSION + SUSPENSION PROGRESSIVE

   Appelée par deux tâches planifiées (voir la migration
   202612020001_relances_et_suspension_commissions.sql) :

   - « relances » le vendredi et le samedi à 13h, 16h et 18h (UTC = Bamako) :
     chaque boutique qui doit encore sa commission de la semaine reçoit une
     notification, une seule fois par créneau. Le verrou est la table
     relances_commission : un second appel dans le même créneau n'envoie rien.

   - « suspension » chaque jour à 09h : une commission restée impayée plus
     d'une semaine après la collecte (la semaine de grâce sert à confirmer le
     paiement à la main, faute d'API Orange Money) suspend la publication de la
     boutique : elle est inscrite dans boutiques_bloquees (automatique = true)
     et ses articles sont masqués. Le paiement enregistré depuis l'espace
     vendeur réactive la boutique (voir libererBoutiqueSiPlusRien).

   Les montants ne sont jamais stockés : ils sont recalculés depuis les vraies
   commandes, exactement comme dans le panneau « Commissions de la semaine ».
   --------------------------------------------------------------------------- */

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const VAPID_PUBLIC_KEY = Deno.env.get("VAPID_PUBLIC_KEY") || "";
const VAPID_PRIVATE_KEY = Deno.env.get("VAPID_PRIVATE_KEY") || "";
const NUMERO_PAIEMENT = Deno.env.get("NUMERO_PAIEMENT") || "94134408";
const SITE_ORIGIN = "https://roimtrmt-stack.github.io/prime-service";
const NOTIFICATION_LOGO_URL = `${SITE_ORIGIN}/logo-prime-service.png`;

const TAILLE_LOT = 1_000;
const SEMAINES_HISTORIQUE = 8;
const GRACE_JOURS = 14; // semaine de collecte + une semaine pour confirmer
const HEURES_RELANCE = [13, 16, 18];
const JOURS_RELANCE = [5, 6]; // vendredi, samedi
const VALIDITE_LIEN_JOURS = 7;

const ALLOWED_ORIGINS = new Set([
  "https://roimtrmt-stack.github.io",
  "https://primeservice.netlify.app",
  "http://localhost:4173",
  "http://localhost:5173",
]);

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails("mailto:roimtrmt@gmail.com", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}

type BoutiqueCommission = {
  cle: string;
  affiche: string;
  variantes: Set<string>;
  numeros: Set<string>;
  parSemaine: Map<string, number>;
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

function numeroCanonique(value: unknown): string {
  return text(value, 40).replace(/\D/g, "").replace(/^00223/, "").replace(/^223/, "").slice(-8);
}

/* Même clé canonique que l'espace vendeur (cleBoutiqueCanonique) : c'est elle
   qui relie une commande, un paiement et un blocage. */
function cleBoutique(nom: unknown): string {
  return text(nom, 160).toLocaleLowerCase("fr-FR").replace(/\s+/g, " ");
}

function debutSemaineCommission(date: Date): Date {
  const jour = date.getUTCDay(); // 0 = dimanche : ouverture du cycle
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - jour, 0, 0, 0, 0));
}

function cleJour(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function joursEntre(depuis: Date, jusqu: Date): number {
  return Math.floor((jusqu.getTime() - depuis.getTime()) / 86_400_000);
}

function base64url(octets: Uint8Array): string {
  let binaire = "";
  for (const octet of octets) binaire += String.fromCharCode(octet);
  return btoa(binaire).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/* Lien personnel de la page « commission de la semaine ». Même signature HMAC
   que les fonctions commission-boutique et avertir-commission-samedi. */
async function lienCommission(nomCle: string, nomAffiche: string, telephone: string): Promise<string> {
  const expiration = Math.floor(Date.now() / 1000) + VALIDITE_LIEN_JOURS * 24 * 60 * 60;
  const charge = JSON.stringify({ n: nomCle, a: nomAffiche, p: numeroCanonique(telephone), e: expiration });
  const chargeB64 = base64url(new TextEncoder().encode(charge));
  const cle = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`commission-boutique:${SUPABASE_SERVICE_ROLE_KEY}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = base64url(new Uint8Array(await crypto.subtle.sign("HMAC", cle, new TextEncoder().encode(chargeB64))));
  return `${chargeB64}.${signature}`;
}

function messageRelance(affiche: string, montant: number): string {
  return `Bonjour ${affiche},\n\n` +
    `Votre commission Prime Service pour la semaine en cours est de ${montant.toLocaleString("fr-FR")} FCFA.\n\n` +
    `La collecte se fait le samedi, par Orange Money au ${NUMERO_PAIEMENT}.\n\n` +
    `Merci de votre collaboration.`;
}

function messageSuspension(affiche: string, montant: number, semaine: string): string {
  return `Bonjour ${affiche},\n\n` +
    `La commission de ${montant.toLocaleString("fr-FR")} FCFA de la semaine du ${semaine} n'a pas été confirmée.\n\n` +
    `Votre boutique est suspendue : ses articles ne sont plus visibles ni commandables jusqu'au paiement (Orange Money au ${NUMERO_PAIEMENT}).\n\n` +
    `Dès que le paiement est enregistré, la boutique est réactivée automatiquement.`;
}

type Envoi = { envoyes: number; appareils: number; raison: string | null };

async function envoyerAuxBoutiques(
  supabase: ReturnType<typeof createClient>,
  abonnements: Record<string, unknown>[],
  numeros: Set<string>,
  payload: (urlBoutique: string) => string,
  lien: string,
): Promise<Envoi> {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return { envoyes: 0, appareils: 0, raison: "VAPID absent" };
  const cibles = abonnements.filter((ligne) => numeros.has(numeroCanonique(ligne.telephone_boutique)));
  if (cibles.length === 0) return { envoyes: 0, appareils: 0, raison: "aucun navigateur abonné" };

  const urlBoutique = lien ? `${SITE_ORIGIN}/commission-boutique.html?t=${encodeURIComponent(lien)}` : SITE_ORIGIN;
  const charge = payload(urlBoutique);
  let envoyes = 0;
  const morts: unknown[] = [];

  await Promise.all(cibles.map(async (ligne) => {
    try {
      await webpush.sendNotification(ligne.subscription as never, charge);
      envoyes += 1;
    } catch (erreur) {
      const statut = (erreur as { statusCode?: number } | null)?.statusCode ?? null;
      if (statut === 410 || statut === 404) morts.push(ligne.id);
    }
  }));

  if (morts.length > 0) {
    const { error } = await supabase.from("abonnements_push").delete().in("id", morts as string[]);
    if (error) console.error("[relancer-commissions] purge abonnements morts impossible", error.message);
  }
  return { envoyes, appareils: cibles.length, raison: envoyes > 0 ? null : "push refusé par tous les appareils" };
}

async function lireCommandes(
  supabase: ReturnType<typeof createClient>,
  depuis: Date,
  boutiques: Map<string, BoutiqueCommission>,
): Promise<void> {
  for (let depart = 0; depart < TAILLE_LOT * 8; depart += TAILLE_LOT) {
    const { data, error } = await supabase
      .from("commandes")
      .select("created_at, articles, statut")
      .eq("statut", "livree")
      .gte("created_at", depuis.toISOString())
      .order("created_at", { ascending: false })
      .range(depart, depart + TAILLE_LOT - 1);
    if (error) throw new Error(`commandes illisibles : ${error.message}`);
    const lignes = (data || []) as Record<string, unknown>[];
    for (const commande of lignes) {
      const quand = new Date(String(commande.created_at));
      if (isNaN(quand.getTime())) continue;
      const semaine = cleJour(debutSemaineCommission(quand));
      const articles = Array.isArray(commande.articles) ? commande.articles as Record<string, unknown>[] : [];
      for (const article of articles) {
        const nom = text(article?.nom_boutique, 160);
        if (!nom) continue;
        const quantite = Math.max(1, Math.min(99, Number(article?.quantite) || 1));
        const commission = Math.max(0, Math.round(Number(article?.commission) || 0));
        if (commission <= 0) continue;
        const cle = cleBoutique(nom);
        const boutique = boutiques.get(cle) ?? {
          cle,
          affiche: nom,
          variantes: new Set<string>(),
          numeros: new Set<string>(),
          parSemaine: new Map<string, number>(),
        };
        boutique.variantes.add(nom);
        const numero = numeroCanonique(article?.telephone_boutique || article?.telephone);
        if (numero.length === 8) boutique.numeros.add(numero);
        boutique.parSemaine.set(semaine, (boutique.parSemaine.get(semaine) || 0) + commission * quantite);
        boutiques.set(cle, boutique);
      }
    }
    if (lignes.length < TAILLE_LOT) break;
  }
}

async function lirePaiements(supabase: ReturnType<typeof createClient>): Promise<Set<string>> {
  const payees = new Set<string>();
  for (let depart = 0; depart < TAILLE_LOT * 8; depart += TAILLE_LOT) {
    const { data, error } = await supabase
      .from("commissions_semaine_payees")
      .select("nom_cle, semaine")
      .range(depart, depart + TAILLE_LOT - 1);
    if (error) throw new Error(`paiements illisibles : ${error.message}`);
    const lignes = (data || []) as Record<string, unknown>[];
    for (const ligne of lignes) payees.add(`${cleBoutique(ligne.nom_cle)}|${String(ligne.semaine).slice(0, 10)}`);
    if (lignes.length < TAILLE_LOT) break;
  }
  return payees;
}

async function lireAbonnements(supabase: ReturnType<typeof createClient>): Promise<Record<string, unknown>[]> {
  const { data, error } = await supabase
    .from("abonnements_push")
    .select("id,subscription,telephone_boutique")
    .not("telephone_boutique", "is", null)
    .limit(TAILLE_LOT);
  if (error) throw new Error(`abonnements push illisibles : ${error.message}`);
  return (data || []) as Record<string, unknown>[];
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  if (req.method !== "POST") return jsonResponse(req, { error: "Méthode non autorisée" }, 405);
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return jsonResponse(req, { error: "Configuration serveur incomplète" }, 500);
  }

  const corps = await req.json().catch(() => ({}));
  const action = text(corps?.action, 20) || "auto";
  const forcer = corps?.force === true;
  const maintenant = new Date();
  const heure = maintenant.getUTCHours();
  const jourSemaine = maintenant.getUTCDay();
  const dansCreneau = JOURS_RELANCE.includes(jourSemaine) && HEURES_RELANCE.includes(heure);

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

  try {
    // Les abonnements push ne sont lus que si un envoi est réellement tenté.
    let abonnementsCache: Record<string, unknown>[] | null = null;
    const abonnementsPush = async () => {
      if (abonnementsCache === null) abonnementsCache = await lireAbonnements(supabase);
      return abonnementsCache;
    };

    const depuis = new Date(maintenant.getTime() - SEMAINES_HISTORIQUE * 7 * 86_400_000);
    const boutiques = new Map<string, BoutiqueCommission>();
    await lireCommandes(supabase, depuis, boutiques);
    const payees = await lirePaiements(supabase);

    const resultat: Record<string, unknown> = {
      success: true,
      semaine: cleJour(debutSemaineCommission(maintenant)),
      creneau: `${cleJour(maintenant)}T${String(heure).padStart(2, "0")}`,
      boutiques_controlees: boutiques.size,
      relances_envoyees: 0,
      relances_ignorees: 0,
      suspensions: 0,
      details: [] as Record<string, unknown>[],
    };

    /* ---------------------------- Relances ---------------------------- */
    if (action === "relances" || action === "auto") {
      if (!forcer && !dansCreneau) {
        resultat.raison_relances = "hors créneau (vendredi/samedi 13h, 16h, 18h UTC)";
      } else {
        const abonnements = await abonnementsPush();
        const semaine = cleJour(debutSemaineCommission(maintenant));
        const creneau = `${cleJour(maintenant)}T${String(heure).padStart(2, "0")}`;

        for (const boutique of boutiques.values()) {
          const montant = boutique.parSemaine.get(semaine) || 0;
          if (montant <= 0 || payees.has(`${boutique.cle}|${semaine}`)) continue;

          // Verrou anti-doublon : l'insertion échoue si une relance existe déjà
          // pour ce créneau, et la notification n'est alors pas renvoyée.
          const { error: erreurVerrou } = await supabase.from("relances_commission").insert({
            nom_cle: boutique.cle,
            semaine,
            creneau,
            nom_affiche: boutique.affiche,
            montant,
            canal: "en-cours",
          });
          if (erreurVerrou) {
            if ((erreurVerrou as { code?: string }).code === "23505") {
              resultat.relances_ignorees = Number(resultat.relances_ignorees) + 1;
              continue;
            }
            throw new Error(`verrou de relance impossible : ${erreurVerrou.message}`);
          }

          const telephone = [...boutique.numeros][0] || "";
          const lien = telephone ? await lienCommission(boutique.cle, boutique.affiche, telephone) : "";
          const envoi = await envoyerAuxBoutiques(
            supabase,
            abonnements,
            boutique.numeros,
            (urlBoutique) => JSON.stringify({
              title: "💰 Commission de la semaine — collecte du samedi",
              body: messageRelance(boutique.affiche, montant),
              icon: NOTIFICATION_LOGO_URL,
              badge: NOTIFICATION_LOGO_URL,
              image: NOTIFICATION_LOGO_URL,
              tag: `prime-service-relance-${semaine}-${creneau}`,
              renotify: false,
              data: { url: urlBoutique, image: NOTIFICATION_LOGO_URL },
            }),
            lien,
          );

          await supabase
            .from("relances_commission")
            .update({ canal: envoi.envoyes > 0 ? "push" : (envoi.raison || "echec") })
            .eq("nom_cle", boutique.cle)
            .eq("semaine", semaine)
            .eq("creneau", creneau);

          resultat.relances_envoyees = Number(resultat.relances_envoyees) + envoi.envoyes;
          (resultat.details as Record<string, unknown>[]).push({
            boutique: boutique.affiche,
            montant,
            appareils: envoi.appareils,
            envoyes: envoi.envoyes,
            raison: envoi.raison,
          });
        }
      }
    }

    /* --------------------------- Suspension --------------------------- */
    if (action === "suspension" || action === "auto") {
      for (const boutique of boutiques.values()) {
        const semainesDues = [...boutique.parSemaine.entries()]
          .filter(([semaine, montant]) => {
            if (montant <= 0) return false;
            if (payees.has(`${boutique.cle}|${semaine}`)) return false;
            const limite = new Date(new Date(`${semaine}T00:00:00.000Z`).getTime() + GRACE_JOURS * 86_400_000);
            return limite.getTime() <= maintenant.getTime();
          })
          .sort((a, b) => a[0].localeCompare(b[0]));

        if (semainesDues.length === 0) continue;

        const montantDu = semainesDues.reduce((somme, [, montant]) => somme + montant, 0);
        const plusAncienne = semainesDues[0][0];

        const { error: erreurBlocage } = await supabase.from("boutiques_bloquees").insert({
          nom_boutique: boutique.cle,
          nom_affiche: boutique.affiche,
          telephone_boutique: [...boutique.numeros][0] || "",
          motif: `Commission impayée depuis la semaine du ${plusAncienne}`,
          automatique: true,
        });
        if (erreurBlocage && (erreurBlocage as { code?: string }).code !== "23505") {
          throw new Error(`suspension impossible : ${erreurBlocage.message}`);
        }
        if (erreurBlocage) continue; // déjà bloquée : rien de plus à faire

        const { error: erreurMasque } = await supabase
          .from("produits")
          .update({ masque: true })
          .in("nom_boutique", [...boutique.variantes]);
        if (erreurMasque) console.error("[relancer-commissions] masquage articles impossible", erreurMasque.message);

        resultat.suspensions = Number(resultat.suspensions) + 1;
        (resultat.details as Record<string, unknown>[]).push({
          boutique: boutique.affiche,
          suspension: true,
          montant_du: montantDu,
          semaine: plusAncienne,
          jours: joursEntre(new Date(`${plusAncienne}T00:00:00.000Z`), maintenant),
        });

        // Dernier avis, une seule fois : la ligne de blocage sert de verrou.
        const telephone = [...boutique.numeros][0] || "";
        if (telephone) {
          const lien = await lienCommission(boutique.cle, boutique.affiche, telephone);
          await envoyerAuxBoutiques(
            supabase,
            await abonnementsPush(),
            boutique.numeros,
            (urlBoutique) => JSON.stringify({
              title: "🔒 Boutique suspendue — commission impayée",
              body: messageSuspension(boutique.affiche, montantDu, plusAncienne),
              icon: NOTIFICATION_LOGO_URL,
              badge: NOTIFICATION_LOGO_URL,
              image: NOTIFICATION_LOGO_URL,
              tag: `prime-service-suspension-${plusAncienne}`,
              renotify: false,
              data: { url: urlBoutique, image: NOTIFICATION_LOGO_URL },
            }),
            lien,
          );
        }
      }
    }

    return jsonResponse(req, resultat);
  } catch (error) {
    console.error("Erreur dans relancer-commissions:", error);
    return jsonResponse(req, { error: error instanceof Error ? error.message : "Traitement impossible" }, 500);
  }
});
