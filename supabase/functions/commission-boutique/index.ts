import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

/* =====================================================================
   COMMISSIONS DE LA SEMAINE — page ouverte par la notification du samedi.

   Le lien contient un jeton signé (HMAC) : il ne fonctionne que pour la
   boutique concernée et ne révèle ni numéro ni identifiant technique.
   Le calcul part des VRAIES commandes de la semaine (lundi → aujourd'hui),
   et UNIQUEMENT des commandes livrées : une vente non livrée ou annulée ne
   doit pas être facturée.
   - quantités vendues : somme des quantités des articles de la boutique ;
   - commission : somme des commissions réellement dues, par jour.
   ===================================================================== */

/* Le site est publié sous /prime-service, mais une ORIGINE ne contient jamais
   de chemin : l'en-tête CORS doit valoir exactement
   « https://roimtrmt-stack.github.io ». Avec le chemin, aucune origine ne
   correspondait, le navigateur bloquait la réponse et la page affichait
   « Page indisponible » alors que le lien était parfaitement valide. */
const ORIGINE_SITE = "https://roimtrmt-stack.github.io";
const ORIGINES_AUTORISEES = new Set([ORIGINE_SITE, "https://primeservice.netlify.app"]);
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
// Numéro Orange Money du propriétaire, fixé côté serveur (jamais modifiable
// depuis le navigateur).
const NUMERO_ORANGE = "94134408";
const LIBELLES_JOURS = ["Lundi", "Mardi", "Mercredi", "Jeudi", "Vendredi", "Samedi", "Dimanche"];
const MOIS = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];

function corsHeaders(req: Request): Headers {
  const origin = req.headers.get("origin") || "";
  return new Headers({
    "Access-Control-Allow-Origin": ORIGINES_AUTORISEES.has(origin) ? origin : ORIGINE_SITE,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Vary": "Origin",
  });
}

function jsonResponse(req: Request, body: unknown, status = 200): Response {
  const headers = corsHeaders(req);
  headers.set("Content-Type", "application/json");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(body), { status, headers });
}

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function canonBoutique(value: unknown): string {
  return text(value, 160).toLocaleLowerCase("fr-FR").replace(/\s+/g, " ");
}

function normaliserTelephone(value: unknown): string {
  const chiffres = text(value, 40).replace(/\D/g, "");
  return chiffres.replace(/^00223/, "").replace(/^223/, "").slice(-8);
}

function nombre(value: unknown): number {
  const nombreValue = Number(value);
  return Number.isFinite(nombreValue) ? nombreValue : 0;
}

/* ---------- Jeton : base64url(payload) + "." + base64url(HMAC) ---------- */

function base64url(octets: Uint8Array): string {
  let binaire = "";
  for (const octet of octets) binaire += String.fromCharCode(octet);
  return btoa(binaire).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/* atob() renvoie une chaîne « latin1 » : un nom accentué (Élégance, Création…)
   y devient illisible et ne correspondrait plus au catalogue. On récupère donc
   les OCTETS puis on les décode en UTF-8, exactement comme à l'encodage. */
function base64urlVersOctets(valeur: string): Uint8Array | null {
  try {
    const normalise = valeur.replace(/-/g, "+").replace(/_/g, "/");
    const complete = normalise + "=".repeat((4 - (normalise.length % 4)) % 4);
    const binaire = atob(complete);
    const octets = new Uint8Array(binaire.length);
    for (let index = 0; index < binaire.length; index++) {
      octets[index] = binaire.charCodeAt(index);
    }
    return octets;
  } catch {
    return null;
  }
}

function base64urlVersTexte(valeur: string): string | null {
  const octets = base64urlVersOctets(valeur);
  if (!octets) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(octets);
  } catch {
    return null;
  }
}

let cleCache: CryptoKey | null = null;
async function cle(): Promise<CryptoKey> {
  if (cleCache) return cleCache;
  cleCache = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`commission-boutique:${SERVICE_KEY}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return cleCache;
}

async function verifierJeton(jeton: string): Promise<Record<string, unknown> | null> {
  const morceaux = jeton.split(".");
  if (morceaux.length !== 2) return null;
  const [charge, signature] = morceaux;
  const signatureCalculee = base64url(
    new Uint8Array(await crypto.subtle.sign("HMAC", await cle(), new TextEncoder().encode(charge))),
  );
  if (signatureCalculee.length !== signature.length) return null;
  let difference = 0;
  for (let index = 0; index < signature.length; index++) {
    difference |= signatureCalculee.charCodeAt(index) ^ signature.charCodeAt(index);
  }
  if (difference !== 0) return null;
  const clair = base64urlVersTexte(charge);
  if (!clair) return null;
  try {
    return JSON.parse(clair) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/* ---------- Semaine en cours (lundi → aujourd'hui, UTC = heure du Mali) ---------- */

function debutSemaine(maintenant = new Date()): Date {
  const debut = new Date(Date.UTC(maintenant.getUTCFullYear(), maintenant.getUTCMonth(), maintenant.getUTCDate()));
  const decalage = (debut.getUTCDay() + 6) % 7; // lundi = 0
  debut.setUTCDate(debut.getUTCDate() - decalage);
  return debut;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  if (req.method !== "POST") return jsonResponse(req, { error: "Méthode non autorisée" }, 405);
  if (!SUPABASE_URL || !SERVICE_KEY) {
    return jsonResponse(req, { error: "Configuration serveur incomplète" }, 500);
  }

  try {
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const jeton = text(body.token, 2000);
    if (!jeton) return jsonResponse(req, { error: "Lien incomplet" }, 400);

    const charge = await verifierJeton(jeton);
    if (!charge) return jsonResponse(req, { error: "Lien invalide" }, 403);

    // Le lien porte une date d'expiration (7 jours après l'envoi de la
    // notification). Elle est vérifiée ici : un ancien lien ne montre plus
    // de montants périmés.
    const expiration = Number(charge.e);
    if (Number.isFinite(expiration) && expiration > 0 && Date.now() / 1000 > expiration) {
      return jsonResponse(req, {
        error: "Ce lien a expiré — ouvrez la notification la plus récente.",
        expire: true,
      }, 410);
    }

    const nomCle = canonBoutique(charge.n);
    const telephone = normaliserTelephone(charge.p);
    if (!nomCle) return jsonResponse(req, { error: "Lien incomplet" }, 400);

    const supabaseAdmin = createClient(SUPABASE_URL, SERVICE_KEY);
    const debut = debutSemaine();
    const maintenant = new Date();

    const { data, error } = await supabaseAdmin
      .from("commandes")
      .select("created_at, articles")
      .eq("statut", "livree")
      .gte("created_at", debut.toISOString())
      .order("created_at", { ascending: true })
      .limit(5_000);
    if (error) {
      console.error("[commission-boutique] lecture impossible", error.message);
      return jsonResponse(req, { error: "Commandes indisponibles" }, 500);
    }

    const quantites = new Array(7).fill(0);
    const commissions = new Array(7).fill(0);
    let nomAffiche = text(charge.a, 160);

    for (const commande of data || []) {
      const date = new Date(String((commande as Record<string, unknown>).created_at));
      if (Number.isNaN(date.getTime())) continue;
      const index = (date.getUTCDay() + 6) % 7;
      const articles = (commande as { articles?: unknown }).articles;
      if (!Array.isArray(articles)) continue;
      for (const brut of articles) {
        if (!brut || typeof brut !== "object") continue;
        const article = brut as Record<string, unknown>;
        const memeNom = canonBoutique(article.nom_boutique) === nomCle;
        const memeNumero = telephone && normaliserTelephone(article.telephone_boutique) === telephone;
        if (!memeNom && !memeNumero) continue;
        if (!nomAffiche) nomAffiche = text(article.nom_boutique, 160);
        const quantite = Math.max(0, Math.round(nombre(article.quantite)));
        const commissionUnitaire = Math.max(0, Math.round(nombre(article.commission)));
        quantites[index] += quantite;
        commissions[index] += commissionUnitaire * quantite;
      }
    }

    // Jours affichés : du lundi jusqu'au jour d'envoi (aujourd'hui).
    const dernierIndex = (maintenant.getUTCDay() + 6) % 7;
    const jours = [];
    for (let index = 0; index <= dernierIndex; index++) {
      const jour = new Date(debut.getTime());
      jour.setUTCDate(debut.getUTCDate() + index);
      jours.push({
        libelle: LIBELLES_JOURS[index],
        date: `${jour.getUTCDate()} ${MOIS[jour.getUTCMonth()]}`,
        quantite: quantites[index],
        commission: commissions[index],
        aujourdhui: index === dernierIndex,
      });
    }

    return jsonResponse(req, {
      success: true,
      boutique: nomAffiche || "Votre boutique",
      semaine: {
        debut: `${debut.getUTCDate()} ${MOIS[debut.getUTCMonth()]}`,
        fin: `${maintenant.getUTCDate()} ${MOIS[maintenant.getUTCMonth()]}`,
      },
      jours,
      total_quantite: quantites.slice(0, dernierIndex + 1).reduce((somme, valeur) => somme + valeur, 0),
      total_commission: commissions.slice(0, dernierIndex + 1).reduce((somme, valeur) => somme + valeur, 0),
      numero_orange: NUMERO_ORANGE,
    });
  } catch (erreur) {
    console.error("[commission-boutique]", erreur instanceof Error ? erreur.message : erreur);
    return jsonResponse(req, { error: "Erreur serveur" }, 500);
  }
});
