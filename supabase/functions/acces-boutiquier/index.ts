import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import webpush from "https://esm.sh/web-push@3.6.7";
import { normalizeMaliPhone } from "./orange-sms.ts";
import { envoyerEmailCodeSecours } from "./email-code-secours.ts";

/* =====================================================================
   ACCÈS « MODE BOUTIQUIER » — espace privé du boutiquier concerné.

   Les règles demandées par l'exploitant :
   1. Le numéro du boutiquier n'est ENREGISTRÉ en base qu'une seule fois :
      au moment où sa boutique publie PLUS de 5 articles (activer-si-eligible).
      Rien n'est enregistré pour les boutiques en dessous du seuil.
   2. Les boutiques qui dépassent le seuil « sont déjà dans le mode » : dès
      leur activation, mes-produits / modifier-produit fonctionnent sans
      nouvelle vérification (leur numéro enregistré doit correspondre au
      numéro réel du catalogue).
   3. Si TOUS les articles d'une boutique sont supprimés, son enregistrement
      est aussi effacé côté serveur (trigger SQL purge-boutique-vide + garde
      défensive ici) et l'accès est refusé.
   4. supprimer-produit permet au boutiquier d'effacer SON article (la table
      produits reste fermée en écriture publique).
   5. Les actions admin-* sont réservées au compte administrateur. Elles
      permettent à l'admin d'ouvrir et de gérer l'espace boutique de
      n'importe quelle boutique depuis l'espace vendeur.

   AUCUN jeton de session n'existe : la session réside sur l'appareil du
   boutiquier avec son numéro ; chaque action ré-authentifie nom + numéro.
   Le numéro de la boutique reste verrouillé : toute demande qui CONTIENT un
   numéro de boutique est refusée (403), côté code et côté serveur.
   ===================================================================== */

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ADMIN_EMAIL = (Deno.env.get("ADMIN_EMAIL") || "roimtrmt@gmail.com").toLowerCase();

const SEUIL_ARTICLES = 5;      // « plus de 5 articles » → 6 articles minimum
const REVELATIONS_PAR_JOUR = 3;      // « Donne mon code » : 3 affichages par jour
const DUREE_AFFICHAGE_CODE_MIN = 30; // le code affiché disparaît après 30 minutes
const RECUPERATION_ATTENTE_MIN = 60; // code de secours : une seule demande par heure
const RECUPERATION_EXPIRE_MIN = 10;  // le code de secours vit 10 minutes
const RECUPERATION_TENTATIVES_MAX = 5;
const CODE_TENTATIVES_MAX = 5;       // 5 codes incorrects → verrou temporaire
const VERROU_CODE_MIN = 15;          // durée du verrou (connexion possible après)
const IP_FENETRE_MS = 10 * 60 * 1000;
const IP_MAX_REQUETES = 120;         // requêtes par IP et par fenêtre
const IP_MAX_ECHECS_CODE = 20;       // codes incorrects par IP et par fenêtre
const VAPID_PUBLIC_KEY = Deno.env.get("VAPID_PUBLIC_KEY") || "";
const VAPID_PRIVATE_KEY = Deno.env.get("VAPID_PRIVATE_KEY") || "";

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails("mailto:roimtrmt@gmail.com", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}
const PRIX_MINIMUM = 1000;
// Commission Prime Service (même règle que index.html / inscription.html /
// envoyer-commande) : 5 % du prix affiché, arrondie au multiple de 100
// supérieur, minimum 100 FCFA. Elle n'est jamais ajoutée au prix.
const COMMISSION_MIN_FCFA = 100;
const TAUX_COMMISSION_PCT = 5;
const COMMISSION_PLAFOND_FCFA = 5000;
function calculerCommissionPrimeService(prixBase: number): number {
  const base = Math.max(0, Math.round(Number(prixBase) || 0));
  if (base <= 0) return 0;
  if (base < COMMISSION_MIN_FCFA) return COMMISSION_MIN_FCFA;
  const multipleDe100 = Math.ceil((base * TAUX_COMMISSION_PCT) / 10000) * 100;
  // Plafond par article : jamais plus de 5 000 FCFA de commission.
  const plafonnee = Math.min(multipleDe100, COMMISSION_PLAFOND_FCFA);
  return Math.round(Math.min(Math.max(COMMISSION_MIN_FCFA, plafonnee), base) / 100) * 100;
}
// Courbe de commission par boutique (même règle que envoyer-commande) :
// lancement −30 % les 3 premiers mois, fidélité −10 % après 2 mois à
// 300 articles commandés ou plus. Sert à stocker et afficher la commission
// réellement appliquée (remise comprise).
const COMMISSION_REMISE_LANCEMENT = 0.7;
const COMMISSION_LANCEMENT_MOIS = 3;
const COMMISSION_REMISE_FIDELITE = 0.9;
const COMMISSION_SEUIL_FIDELITE_ARTICLES = 300;

function appliquerRemiseCommission(commissionBase: number, coefficient: number): number {
  if (!(coefficient > 0) || coefficient >= 1) return commissionBase;
  const remisee = Math.ceil((commissionBase * coefficient) / 100) * 100;
  return Math.max(COMMISSION_MIN_FCFA, Math.min(commissionBase, remisee));
}

type RemiseBoutique = { coefficient: number; remise_pct: number };

async function remiseBoutique(
  supabaseAdmin: ReturnType<typeof createClient>,
  nomBoutique: unknown,
): Promise<RemiseBoutique> {
  const sansRemise: RemiseBoutique = { coefficient: 1, remise_pct: 0 };
  const nomCle = canonBoutique(nomBoutique);
  if (!nomCle) return sansRemise;
  try {
    const dateDuJour = new Date();
    const debutLancement = dateDuJour.getTime() - COMMISSION_LANCEMENT_MOIS * 30 * 24 * 60 * 60 * 1000;
    const debutFidelite = Date.UTC(dateDuJour.getUTCFullYear(), dateDuJour.getUTCMonth() - 2, 1);
    const debutMoisCourant = Date.UTC(dateDuJour.getUTCFullYear(), dateDuJour.getUTCMonth(), 1);

    // 1. Premier article de la boutique (date de lancement).
    let premier = 0;
    const TAILLE_LOT = 1_000;
    for (let depart = 0; ; depart += TAILLE_LOT) {
      const { data, error } = await supabaseAdmin
        .from("produits")
        .select("created_at, nom_boutique")
        .order("created_at", { ascending: true })
        .range(depart, depart + TAILLE_LOT - 1);
      if (error) throw new Error(`lecture produits impossible : ${error.message}`);
      if (!data || data.length === 0) break;
      for (const ligne of data) {
        const enregistrement = ligne as Record<string, unknown>;
        if (canonBoutique(enregistrement.nom_boutique) !== nomCle) continue;
        const date = Date.parse(String(enregistrement.created_at || ""));
        if (Number.isFinite(date)) { premier = date; break; }
      }
      if (premier || data.length < TAILLE_LOT) break;
    }
    if (premier && premier > debutLancement) {
      return { coefficient: COMMISSION_REMISE_LANCEMENT, remise_pct: 30 };
    }
    if (!premier) return sansRemise;

    // 2. Articles commandés sur les 2 mois précédents (phase fidélité).
    let quantite = 0;
    for (let depart = 0; ; depart += TAILLE_LOT) {
      const { data, error } = await supabaseAdmin
        .from("commandes")
        .select("articles")
        .gte("created_at", new Date(debutFidelite).toISOString())
        .lt("created_at", new Date(debutMoisCourant).toISOString())
        .range(depart, depart + TAILLE_LOT - 1);
      if (error) throw new Error(`lecture commandes impossible : ${error.message}`);
      if (!data || data.length === 0) break;
      for (const ligne of data) {
        const articles = Array.isArray(ligne?.articles) ? ligne.articles : [];
        for (const article of articles) {
          if (!article || typeof article !== "object") continue;
          const item = article as Record<string, unknown>;
          if (canonBoutique(item.nom_boutique) !== nomCle) continue;
          quantite += Math.max(0, Math.round(Number(item.quantite) || 0));
        }
      }
      if (data.length < TAILLE_LOT) break;
    }
    if (quantite >= COMMISSION_SEUIL_FIDELITE_ARTICLES) {
      return { coefficient: COMMISSION_REMISE_FIDELITE, remise_pct: 10 };
    }
    return sansRemise;
  } catch (erreur) {
    console.error("[commission] remise boutique indisponible", erreur instanceof Error ? erreur.message : erreur);
    return sansRemise;
  }
}

async function commissionEffectivePourBoutique(
  supabaseAdmin: ReturnType<typeof createClient>,
  nomBoutique: unknown,
  prix: number,
): Promise<number> {
  const remise = await remiseBoutique(supabaseAdmin, nomBoutique);
  return appliquerRemiseCommission(calculerCommissionPrimeService(prix), remise.coefficient);
}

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

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/* =====================================================================
   LIMITATION PAR IP

   Même modèle que les autres Edge Functions : compteur en mémoire, par
   isolate. Il freine les rafales et les essais de codes répétés depuis une
   même adresse, sans jamais bloquer une boutique qui utilise normalement
   son espace. L'IP réelle arrive par x-forwarded-for (Supabase).
   ===================================================================== */
const ipRequetes = new Map<string, { debut: number; nombre: number }>();
const ipEchecsCode = new Map<string, { debut: number; nombre: number }>();

function ipClient(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for") || "";
  const premiere = forwarded.split(",")[0].trim();
  return premiere
    || (req.headers.get("cf-connecting-ip") || "").trim()
    || (req.headers.get("x-real-ip") || "").trim()
    || "inconnue";
}

function compterDansFenetre(
  memoire: Map<string, { debut: number; nombre: number }>,
  cle: string,
  maintenant: number,
): number {
  const courant = memoire.get(cle);
  if (!courant || maintenant - courant.debut >= IP_FENETRE_MS) {
    memoire.set(cle, { debut: maintenant, nombre: 1 });
    // Nettoyage opportuniste : la mémoire ne grossit pas indéfiniment.
    if (memoire.size > 5_000) {
      for (const [ancienneCle, etat] of memoire) {
        if (maintenant - etat.debut >= IP_FENETRE_MS) memoire.delete(ancienneCle);
      }
    }
    return 1;
  }
  courant.nombre += 1;
  return courant.nombre;
}

function ipTropDeRequetes(ip: string): boolean {
  return compterDansFenetre(ipRequetes, ip, Date.now()) > IP_MAX_REQUETES;
}

function ipTropDEchecsCode(ip: string): boolean {
  const etat = ipEchecsCode.get(ip);
  return !!etat && Date.now() - etat.debut < IP_FENETRE_MS && etat.nombre >= IP_MAX_ECHECS_CODE;
}

function noterEchecCodeIp(ip: string): void {
  compterDansFenetre(ipEchecsCode, ip, Date.now());
}

/* Même canonisation que le navigateur (cleBoutiqueCanonique) : minuscules
   locales + espaces multiples réduits. Les noms avec ou sans accents
   majuscules pointent toujours vers la même boutique. */
function canonBoutique(value: unknown): string {
  return text(value, 160).toLocaleLowerCase("fr-FR").replace(/\s+/g, " ");
}

/* Code de secours : 6 chiffres, jamais stocké en clair (empreinte SHA-256 liée
   à la boutique). L'e-mail de secours est masqué dans les réponses. */
function codeSecoursAleatoire(): string {
  const tirage = crypto.getRandomValues(new Uint32Array(1));
  return String(tirage[0] % 1_000_000).padStart(6, "0");
}

async function empreinteCodeSecours(nomCle: string, code: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`code-secours:${nomCle}:${code}`),
  );
  return [...new Uint8Array(digest)].map((octet) => octet.toString(16).padStart(2, "0")).join("");
}

function masquerEmail(email: string): string {
  const [utilisateur, domaine] = email.split("@");
  if (!utilisateur || !domaine) return "";
  const debut = utilisateur.slice(0, 2);
  return `${debut}${"•".repeat(Math.max(2, utilisateur.length - debut.length))}@${domaine}`;
}

function masquerTelephone(phone: string): string {
  const chiffres = phone.replace(/\D/g, ""); // ex 22394134408
  const national = chiffres.slice(-8);
  return `+223 ${national.slice(0, 2)} ${national.slice(2, 5)} ${national.slice(5)}`;
}

/* Semaine des commandes : lundi 00:00 → lundi suivant 00:00 (UTC, soit
   l'heure du Mali). La commission reste, elle, calée sur la semaine du
   samedi : ce découpage ne sert qu'à la liste des commandes à traiter. */
function semaineDesCommandes(maintenant: Date): { debut: Date; fin: Date } {
  const jour = new Date(Date.UTC(
    maintenant.getUTCFullYear(),
    maintenant.getUTCMonth(),
    maintenant.getUTCDate(),
  ));
  const decalage = (jour.getUTCDay() + 6) % 7; // lundi = 0, dimanche = 6
  const debut = new Date(jour.getTime() - decalage * 86_400_000);
  return { debut, fin: new Date(debut.getTime() + 7 * 86_400_000) };
}

async function requireAdmin(req: Request): Promise<Response | null> {
  const authorization = req.headers.get("authorization") || "";
  const token = authorization.replace(/^Bearer\s+/i, "").trim();
  if (!token || !SUPABASE_URL || !SUPABASE_ANON_KEY) {
    return jsonResponse(req, { error: "Authentification administrateur requise" }, 401);
  }
  const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  const { data, error } = await supabase.auth.getUser(token);
  if (error || data.user?.email?.toLowerCase() !== ADMIN_EMAIL) {
    return jsonResponse(req, { error: "Accès administrateur refusé" }, 403);
  }
  return null;
}

type EtatBoutique = { nomAffiche: string; telephone: string; count: number };

/* Lecture du catalogue réel pour une boutique canonique : nom affiché,
   numéro d'enregistrement (source de vérité — AUCUN numéro du navigateur
   n'est jamais utilisé pour autre chose que la comparaison) + nombre
   d'articles actuellement publiés. */
async function etatBoutique(
  supabaseAdmin: ReturnType<typeof createClient>,
  nomCle: string,
): Promise<EtatBoutique | null> {
  const { data, error } = await supabaseAdmin
    .from("produits")
    .select("nom_boutique, telephone_boutique, telephone")
    .order("created_at", { ascending: false })
    .limit(1_000);
  if (error) throw new Error("Catalogue indisponible");
  let nomAffiche = "", numero = "", count = 0;
  for (const ligne of (data || []) as Record<string, unknown>[]) {
    if (canonBoutique(ligne.nom_boutique) !== nomCle) continue;
    count++;
    if (!nomAffiche) nomAffiche = text(ligne.nom_boutique, 160);
    if (!numero) {
      const candidat = normalizeMaliPhone((ligne.telephone_boutique as string) || (ligne.telephone as string) || "");
      if (candidat) numero = candidat;
    }
  }
  if (!nomAffiche) return null;
  return { nomAffiche, telephone: numero, count };
}

/* Purge défensive : une boutique sans articles côté serveur est effacée
   DEMANDÉ PAR L'EXPLOITANT. (Sa mutation SQL purge-boutique-vide fait la
   même chose de façon systématique ; ceci couvre les cas résiduels.) */
async function effacerEnregistrement(
  supabaseAdmin: ReturnType<typeof createClient>,
  nomCle: string,
): Promise<void> {
  try {
    await supabaseAdmin.from("acces_boutiquiers").delete().eq("nom_cle", nomCle);
  } catch (erreur) {
    console.error("[acces-boutiquier] purge impossible", erreur instanceof Error ? erreur.message : erreur);
  }
}

async function ligneAcces(
  supabaseAdmin: ReturnType<typeof createClient>,
  nomCle: string,
): Promise<Record<string, unknown> | null> {
  const { data } = await supabaseAdmin
    .from("acces_boutiquiers")
    .select("*")
    .eq("nom_cle", nomCle)
    .maybeSingle();
  return (data as unknown as Record<string, unknown>) || null;
}

type AuthBoutique =
  | { erreur: [number, string] }
  | { nomCle: string; etat: EtatBoutique; ligne: Record<string, unknown> };

/* Authentifie une boutique : nom canonique + numéro correspondant au
   catalogue + seuil d'articles toujours respecté + enregistrement existant. */
async function authentifierBoutique(
  supabaseAdmin: ReturnType<typeof createClient>,
  body: Record<string, unknown>,
): Promise<AuthBoutique> {
  const nomCle = canonBoutique(body.nom_boutique);
  if (!nomCle) return { erreur: [400, "Nom de boutique manquant"] };
  const etat = await etatBoutique(supabaseAdmin, nomCle);
  if (!etat) return { erreur: [404, "Aucune boutique ne porte ce nom."] };
  if (etat.count === 0) {
    await effacerEnregistrement(supabaseAdmin, nomCle);
    return { erreur: [403, "Votre boutique n'a plus d'articles publiés : l'accès est désactivé."] };
  }
  if (etat.count <= SEUIL_ARTICLES) {
    const manquants = SEUIL_ARTICLES + 1 - etat.count;
    return { erreur: [403, `Publiez encore ${manquants} article(s) (plus de ${SEUIL_ARTICLES} au total) pour activer votre espace boutique.`] };
  }
  const ligne = await ligneAcces(supabaseAdmin, nomCle);
  if (!ligne) {
    return { erreur: [403, "Votre espace boutique n'est pas encore actif. Vérifiez le nom et le numéro utilisés à la publication."] };
  }
  const numeroDemande = normalizeMaliPhone(body.telephone);
  if (!numeroDemande || numeroDemande !== etat.telephone) {
    return { erreur: [403, "Numéro non reconnu. Réessayez avec le numéro utilisé lors de la publication."] };
  }
  return { nomCle, etat, ligne };
}

/* Le serveur refuse toute demande qui contient un numéro de boutique
   (champ « telephone_boutique ») : le numéro reste verrouillé. */
function numeroBoutiqueVerrouille(body: Record<string, unknown>): boolean {
  return body.telephone_boutique !== undefined;
}

/* Code de partage : 6 caractères, sans I/L/O/0/1 pour éviter les confusions
   quand le titulaire le dicte à un autre gérant. */
const ALPHABET_CODE = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const EMAIL_VALIDE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;

function genererCodePartage(): string {
  const octets = new Uint8Array(6);
  crypto.getRandomValues(octets);
  let code = "";
  for (const octet of octets) code += ALPHABET_CODE[octet % ALPHABET_CODE.length];
  return code;
}

function jourUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

/* Journal des modifications (prix et stock) : une ligne par champ changé,
   horodatée côté serveur. Jamais bloquant — un journal indisponible ne doit
   pas empêcher l'enregistrement d'un article. */
type LigneJournal = {
  type: "prix" | "stock";
  ancienne: string | null;
  nouvelle: string | null;
};

async function journaliser(
  supabaseAdmin: ReturnType<typeof createClient>,
  entree: {
    nomCle: string;
    nomBoutique: string;
    produitId: number;
    nomArticle: string;
    lignes: LigneJournal[];
  },
): Promise<void> {
  if (entree.lignes.length === 0) return;
  try {
    const maintenant = new Date().toISOString();
    const { error } = await supabaseAdmin.from("journal_articles").insert(
      entree.lignes.map((ligne) => ({
        nom_cle: entree.nomCle,
        nom_boutique: entree.nomBoutique,
        produit_id: entree.produitId,
        nom_article: entree.nomArticle,
        type: ligne.type,
        ancienne_valeur: ligne.ancienne,
        nouvelle_valeur: ligne.nouvelle,
        created_at: maintenant,
      })),
    );
    if (error) console.error("[journal] enregistrement impossible", error.message);
  } catch (erreur) {
    console.error("[journal] enregistrement impossible", erreur instanceof Error ? erreur.message : erreur);
  }
}

/* Comparaison à temps constant : le code est le vrai secret d'écriture de la
   boutique (le numéro, lui, est public dans le catalogue). */
function codeFourniValide(ligne: Record<string, unknown>, code: unknown): boolean {
  const attendu = text(ligne.code_partage, 12).toUpperCase();
  const fourni = text(code, 12).toUpperCase();
  if (!attendu || !fourni || attendu.length !== fourni.length) return false;
  let difference = 0;
  for (let index = 0; index < attendu.length; index++) {
    difference |= attendu.charCodeAt(index) ^ fourni.charCodeAt(index);
  }
  return difference === 0;
}

/* =====================================================================
   VERROU TEMPORAIRE APRÈS CODES INCORRECTS

   Le compteur reste la colonne code_tentatives (déjà présente) : au 5e code
   faux, l'accès est verrouillé pendant VERROU_CODE_MIN minutes. La fin du
   verrou est datée pour qu'une connexion légitime redevienne possible après
   le délai, sans réinitialisation manuelle. Un code correct remet le
   compteur à zéro.
   ===================================================================== */
function verrouCodeActif(ligne: Record<string, unknown>): number {
  const tentatives = Number(ligne.code_tentatives) || 0;
  if (tentatives < CODE_TENTATIVES_MAX) return 0;
  const fin = Date.parse(text(ligne.code_verrou_jusqua, 40));
  if (!Number.isFinite(fin)) return 0;
  const restant = fin - Date.now();
  return restant > 0 ? Math.max(1, Math.ceil(restant / 60_000)) : 0;
}

async function enregistrerEchecCode(
  supabaseAdmin: ReturnType<typeof createClient>,
  nomCle: string,
  ligne: Record<string, unknown>,
): Promise<{ tentatives: number; restants: number; verrouille: boolean }> {
  let ligneCourante = ligne;
  let tentativesLues = Number(ligneCourante.code_tentatives) || 0;

  /* Incrément atomique : la mise à jour n'est acceptée que si le compteur
     n'a pas bougé depuis la lecture. Des essais simultanés ne peuvent donc
     pas écrire la même valeur et rester sous 5 : celui qui perd la course
     relit le compteur réel puis retente. */
  for (let essai = 0; essai < 3; essai++) {
    const tentatives = tentativesLues + 1;
    const maintenant = new Date();
    const verrouille = tentatives >= CODE_TENTATIVES_MAX;
    const champs: Record<string, unknown> = {
      code_tentatives: tentatives,
      maj_le: maintenant.toISOString(),
    };
    if (verrouille) {
      champs.code_verrou_jusqua = new Date(
        maintenant.getTime() + VERROU_CODE_MIN * 60_000,
      ).toISOString();
    }

    const { data, error } = await supabaseAdmin
      .from("acces_boutiquiers")
      .update(champs)
      .eq("nom_cle", nomCle)
      .eq("code_tentatives", tentativesLues)
      .select("code_tentatives");

    if (error) {
      console.error("[code] enregistrement des essais impossible", error.message);
      break;
    }
    if (data && data.length > 0) {
      return {
        tentatives,
        restants: Math.max(0, CODE_TENTATIVES_MAX - tentatives),
        verrouille,
      };
    }

    // Un autre essai a déjà modifié le compteur : on relit la valeur réelle
    // avant de retenter, pour ne perdre aucun échec.
    const fraiche = await ligneAcces(supabaseAdmin, nomCle);
    if (!fraiche) break;
    ligneCourante = fraiche;
    tentativesLues = Number(fraiche.code_tentatives) || 0;
  }

  const tentativesFinales = Number(ligneCourante.code_tentatives) || 0;
  return {
    tentatives: tentativesFinales,
    restants: Math.max(0, CODE_TENTATIVES_MAX - tentativesFinales),
    verrouille: tentativesFinales >= CODE_TENTATIVES_MAX,
  };
}

/* Pour les gestes courants (consulter et modifier ses articles, son
   pilotage, son journal), un appareil déjà enrôlé suffit : le titulaire n'a
   plus à ressaisir le code à chaque visite. Si l'appareil n'est pas reconnu,
   le code est exigé (et les essais faux comptent). Les gestes sensibles
   (rotation du code, retrait d'appareil, e-mail de secours) restent sur
   verifierCodeBoutique. */
async function verifierAppareilOuCode(
  req: Request,
  supabaseAdmin: ReturnType<typeof createClient>,
  auth: { nomCle: string; ligne: Record<string, unknown> },
  body: Record<string, unknown>,
  options: { message?: string } = {},
): Promise<Response | null> {
  const appareil = await appareilReconnu(supabaseAdmin, auth.nomCle, body.appareil);
  if (appareil) return null;

  // Jeton présent mais révoqué/expiré et aucun code saisi : on redemande le
  // code sans compter d'essai raté. Sinon, le simple fait d'ouvrir la page
  // depuis un ancien téléphone verrouillerait la boutique pour 15 minutes.
  if (text(body.appareil, 200) && !text(body.code, 40)) {
    return jsonResponse(req, {
      error: "Appareil non reconnu — saisissez le code de la boutique.",
      code_requis: true,
      essais_restants: Math.max(0, CODE_TENTATIVES_MAX - (Number(auth.ligne.code_tentatives) || 0)),
      verrou_actif: false,
      minutes_restantes: 0,
    }, 403);
  }

  return verifierCodeBoutique(req, supabaseAdmin, auth, body, options);
}

/* Vérifie le code d'une action protégée : renvoie null si le code est bon,
   sinon la réponse d'erreur (verrou actif ou nouvel essai raté). */
async function verifierCodeBoutique(
  req: Request,
  supabaseAdmin: ReturnType<typeof createClient>,
  auth: { nomCle: string; ligne: Record<string, unknown> },
  body: Record<string, unknown>,
  options: { message?: string } = {},
): Promise<Response | null> {
  const minutesVerrou = verrouCodeActif(auth.ligne);
  if (minutesVerrou > 0) {
    return jsonResponse(req, {
      error: `Trop d'essais incorrects — réessayez dans ${minutesVerrou} minute(s), ou demandez un nouveau code au titulaire.`,
      verrou_actif: true,
      minutes_restantes: minutesVerrou,
    }, 429);
  }

  if (codeFourniValide(auth.ligne, body.code)) {
    if ((Number(auth.ligne.code_tentatives) || 0) > 0) {
      await supabaseAdmin
        .from("acces_boutiquiers")
        .update({ code_tentatives: 0, code_verrou_jusqua: null })
        .eq("nom_cle", auth.nomCle);
      auth.ligne.code_tentatives = 0;
      auth.ligne.code_verrou_jusqua = null;
    }
    return null;
  }

  const echec = await enregistrerEchecCode(supabaseAdmin, auth.nomCle, auth.ligne);
  auth.ligne.code_tentatives = echec.tentatives;
  noterEchecCodeIp(ipClient(req));
  return jsonResponse(req, {
    error: echec.verrouille
      ? `Trop d'essais incorrects — code verrouillé pendant ${VERROU_CODE_MIN} minutes.`
      : options.message || "Code de la boutique incorrect.",
    code_requis: true,
    essais_restants: echec.restants,
    verrou_actif: echec.verrouille,
    minutes_restantes: echec.verrouille ? VERROU_CODE_MIN : 0,
  }, 403);
}

/* =====================================================================
   PREUVE D'APPAREIL

   Le numéro de la boutique est PUBLIC (catalogue) : il ne peut donc pas
   autoriser la lecture du code de partage. Chaque appareil légitime reçoit
   un jeton de 32 octets gardé sur le téléphone ; la base ne connaît que son
   empreinte SHA-256. Une révélation exige soit un appareil enrôlé, soit le
   code actuel (qui enrôle alors l'appareil pour la prochaine fois).
   ===================================================================== */

function nouveauJetonAppareil(): string {
  const octets = crypto.getRandomValues(new Uint8Array(32));
  return [...octets].map((octet) => octet.toString(16).padStart(2, "0")).join("");
}

async function empreinteJeton(jeton: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(jeton));
  return [...new Uint8Array(digest)].map((octet) => octet.toString(16).padStart(2, "0")).join("");
}

async function appareilReconnu(
  supabaseAdmin: ReturnType<typeof createClient>,
  nomCle: string,
  jeton: unknown,
): Promise<{ id: number } | null> {
  const propre = text(jeton, 200);
  if (propre.length < 32) return null;
  try {
    const empreinte = await empreinteJeton(propre);
    const { data, error } = await supabaseAdmin
      .from("appareils_boutique")
      .select("id, revoque_le")
      .eq("nom_cle", nomCle)
      .eq("empreinte", empreinte)
      .maybeSingle();
    if (error || !data || data.revoque_le) return null;
    await supabaseAdmin
      .from("appareils_boutique")
      .update({ dernier_usage: new Date().toISOString() })
      .eq("id", data.id);
    return { id: Number(data.id) };
  } catch {
    return null;
  }
}

async function enrolerAppareil(
  supabaseAdmin: ReturnType<typeof createClient>,
  nomCle: string,
  libelle: unknown,
): Promise<string> {
  const jeton = nouveauJetonAppareil();
  const empreinte = await empreinteJeton(jeton);
  const { error } = await supabaseAdmin.from("appareils_boutique").insert({
    nom_cle: nomCle,
    empreinte,
    libelle: text(libelle, 80) || "Téléphone",
    dernier_usage: new Date().toISOString(),
  });
  if (error) throw new Error(error.message);
  return jeton;
}

async function revoquerAppareils(
  supabaseAdmin: ReturnType<typeof createClient>,
  nomCle: string,
  saufId: number | null,
): Promise<number> {
  try {
    const maintenant = new Date().toISOString();
    const requete = supabaseAdmin
      .from("appareils_boutique")
      .update({ revoque_le: maintenant })
      .eq("nom_cle", nomCle)
      .is("revoque_le", null);
    const { data, error } = saufId
      ? await requete.neq("id", saufId).select("id")
      : await requete.select("id");
    if (error) {
      console.error("[appareils] révocation impossible", error.message);
      return 0;
    }
    return (data || []).length;
  } catch (erreur) {
    console.error("[appareils] révocation impossible", erreur instanceof Error ? erreur.message : erreur);
    return 0;
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  if (req.method !== "POST") return jsonResponse(req, { error: "Méthode non autorisée" }, 405);
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return jsonResponse(req, { error: "Configuration serveur incomplète" }, 500);
  }

  // Limitation par IP, avant même de lire le corps de la requête.
  const ip = ipClient(req);
  if (ipTropDeRequetes(ip)) {
    return jsonResponse(req, {
      error: "Trop de demandes depuis cette adresse — réessayez dans quelques minutes.",
      limite_atteinte: true,
    }, 429);
  }
  if (ipTropDEchecsCode(ip)) {
    return jsonResponse(req, {
      error: "Trop de codes incorrects depuis cette adresse — réessayez dans quelques minutes.",
      limite_atteinte: true,
    }, 429);
  }

  try {
    const body = await req.json() as Record<string, unknown>;
    const action = text(body.action, 40);
    if (!action) return jsonResponse(req, { error: "Action manquante" }, 400);

    const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

    /* -------------------- 1. ACTIVATION (seuil > 5 articles) -------------------- */
    if (action === "activer-si-eligible") {
      const nomCle = canonBoutique(body.nom_boutique);
      if (!nomCle) return jsonResponse(req, { eligible: false, message: "Nom de boutique manquant" });
      const etat = await etatBoutique(supabaseAdmin, nomCle);
      if (!etat) {
        return jsonResponse(req, { eligible: false, message: "Aucune boutique ne porte ce nom. Vérifiez l'orthographe exacte affichée sur le site." });
      }
      if (etat.count === 0) {
        await effacerEnregistrement(supabaseAdmin, nomCle);
        return jsonResponse(req, { eligible: false, message: "Votre boutique n'a plus d'articles publiés : l'accès est désactivé." });
      }
      if (etat.count <= SEUIL_ARTICLES) {
        const manquants = SEUIL_ARTICLES + 1 - etat.count;
        return jsonResponse(req, { eligible: false, message: `Publiez encore ${manquants} article(s) (plus de ${SEUIL_ARTICLES} au total) pour activer votre espace boutique.` });
      }
      /* Le seuil est franchi : l'appareil doit présenter le numéro réellement
         utilisé lors de la publication. À ce moment-là — et SEULEMENT là — le
         numéro du boutiquier est ENREGISTRÉ en base. */
      const numeroDemande = normalizeMaliPhone(body.telephone);
      if (!numeroDemande || numeroDemande !== etat.telephone) {
        return jsonResponse(req, { eligible: false, message: "Nom ou numéro non reconnu. Saisissez le numéro utilisé lors de la publication des articles." });
      }
      const ligne = {
        nom_cle: nomCle,
        nom_affiche: etat.nomAffiche,
        telephone_boutique: etat.telephone,
        maj_le: new Date().toISOString(),
      };
      const { error } = await supabaseAdmin
        .from("acces_boutiquiers")
        .upsert(ligne, { onConflict: "nom_cle" });
      if (error) throw new Error("Enregistrement impossible");
      return jsonResponse(req, {
        eligible: true,
        nom_affiche: etat.nomAffiche,
        telephone_masque: masquerTelephone(etat.telephone),
      });
    }

    /* -------------------- 1ter. « DONNE MON CODE » (appareil enregistré) -------------------- */
    // Le titulaire seul (nom + numéro de l'appareil de publication) peut
    // révéler le code : 3 fois par jour, affichage limité à 30 minutes.
    if (action === "code-boutique") {
      const auth = await authentifierBoutique(supabaseAdmin, body);
      if ("erreur" in auth) return jsonResponse(req, { error: auth.erreur[1] }, auth.erreur[0]);
      const ligne = auth.ligne as Record<string, unknown>;

      // Autorisation réelle : un appareil enrôlé, OU le code actuel (qui
      // enrôle cet appareil pour la suite). Le seul numéro public ne suffit
      // plus — c'était la faille : n'importe qui lisait le code 3 fois/jour.
      const appareil = await appareilReconnu(supabaseAdmin, auth.nomCle, body.appareil);
      const premierCode = !text(ligne.code_partage, 12);
      if (!appareil && !premierCode) {
        if (!text(body.code, 12)) {
          // Aucun code saisi : simple invitation, sans consommer d'essai.
          return jsonResponse(req, {
            error: "Cet appareil n'est pas autorisé : saisissez votre code actuel dans le champ, puis appuyez de nouveau sur « Donne mon code ».",
            code_requis: true,
            appareil_requis: true,
          }, 403);
        }
        // Un code a été fourni : il passe par le même compteur que la
        // connexion, sinon la limite de 5 essais serait contournable ici.
        const refusCode = await verifierCodeBoutique(req, supabaseAdmin, auth, body, {
          message: "Code de la boutique incorrect.",
        });
        if (refusCode) return refusCode;
      }

      const jour = jourUtc();
      const dejaAujourdhui = text(ligne.code_revele_jour, 12) === jour;
      const revelations = dejaAujourdhui ? Number(ligne.code_revele_fois) || 0 : 0;
      if (revelations >= REVELATIONS_PAR_JOUR) {
        return jsonResponse(req, {
          error: `Code déjà affiché ${REVELATIONS_PAR_JOUR} fois aujourd'hui — réessayez demain.`,
          limite_atteinte: true,
        }, 429);
      }
      const code = text(ligne.code_partage, 12).toUpperCase() || genererCodePartage();
      const maintenant = new Date();
      const visibleJusqua = new Date(maintenant.getTime() + DUREE_AFFICHAGE_CODE_MIN * 60 * 1000).toISOString();
      // Mise à jour conditionnelle : deux clics simultanés ne peuvent pas
      // consommer qu'une seule révélation (protection de la limite de 3/jour).
      const { data: maj, error: erreurMaj } = await supabaseAdmin
        .from("acces_boutiquiers")
        .update({
          code_partage: code,
          code_revele_le: maintenant.toISOString(),
          code_visible_jusqua: visibleJusqua,
          code_revele_jour: jour,
          code_revele_fois: revelations + 1,
          maj_le: maintenant.toISOString(),
        })
        .eq("nom_cle", auth.nomCle)
        .eq("code_revele_fois", Number(ligne.code_revele_fois) || 0)
        .select("code_revele_fois");
      if (erreurMaj) {
        console.error("[code] enregistrement impossible", erreurMaj.message);
        return jsonResponse(req, { error: "Code indisponible pour le moment" }, 500);
      }
      if (!maj || maj.length === 0) {
        return jsonResponse(req, { error: "Demande déjà en cours — réessayez dans un instant." }, 409);
      }
      // Premier accès depuis cet appareil (code saisi) : on l'enrôle pour
      // qu'il puisse ensuite réafficher le code sans le ressaisir.
      let jetonCree: string | null = null;
      if (!appareil) {
        try {
          jetonCree = await enrolerAppareil(supabaseAdmin, auth.nomCle, body.appareil_nom);
        } catch (erreurEnrolement) {
          console.error(
            "[appareils] enrôlement impossible",
            erreurEnrolement instanceof Error ? erreurEnrolement.message : erreurEnrolement,
          );
        }
      }
      return jsonResponse(req, {
        success: true,
        code,
        visible_jusqua: visibleJusqua,
        reste_aujourdhui: REVELATIONS_PAR_JOUR - (revelations + 1),
        nom_affiche: auth.etat.nomAffiche,
        telephone_masque: masquerTelephone(auth.etat.telephone),
        appareil: jetonCree,
      });
    }

    /* -------------------- 1ter-ter. APPAREILS AUTORISÉS -------------------- */
    // Liste des téléphones qui peuvent réafficher le code. Accessible depuis un
    // appareil déjà enrôlé ou avec le code actuel ; aucune empreinte ni aucun
    // jeton n'est renvoyé.
    if (action === "appareils-boutique") {
      const auth = await authentifierBoutique(supabaseAdmin, body);
      if ("erreur" in auth) return jsonResponse(req, { error: auth.erreur[1] }, auth.erreur[0]);
      const appareil = await appareilReconnu(supabaseAdmin, auth.nomCle, body.appareil);
      if (!appareil) {
        // Sans appareil reconnu, le code est obligatoire : les essais faux
        // comptent dans code_tentatives, comme pour la connexion.
        const refusCode = await verifierCodeBoutique(req, supabaseAdmin, auth, body);
        if (refusCode) return refusCode;
      }
      const { data, error } = await supabaseAdmin
        .from("appareils_boutique")
        .select("id, libelle, cree_le, dernier_usage")
        .eq("nom_cle", auth.nomCle)
        .is("revoque_le", null)
        .order("dernier_usage", { ascending: false, nullsFirst: false })
        .limit(20);
      if (error) return jsonResponse(req, { success: true, appareils: [], actuel_id: appareil?.id ?? null });
      return jsonResponse(req, {
        success: true,
        actuel_id: appareil?.id ?? null,
        appareils: (data || []).map((ligne) => {
          const entree = ligne as unknown as Record<string, unknown>;
          return {
            id: Number(entree.id),
            libelle: text(entree.libelle, 80) || "Téléphone",
            cree_le: text(entree.cree_le, 40),
            dernier_usage: text(entree.dernier_usage, 40) || null,
          };
        }),
      });
    }

    /* -------------------- 1ter-quater. RETIRER UN APPAREIL -------------------- */
    // Le code est exigé : un appareil volé ne doit pas pouvoir couper l'accès
    // des autres appareils de la boutique.
    if (action === "revoquer-appareil") {
      const auth = await authentifierBoutique(supabaseAdmin, body);
      if ("erreur" in auth) return jsonResponse(req, { error: auth.erreur[1] }, auth.erreur[0]);
      const refusCode = await verifierCodeBoutique(req, supabaseAdmin, auth, body);
      if (refusCode) return refusCode;
      const idAppareil = Number(body.id);
      if (!Number.isFinite(idAppareil) || idAppareil <= 0) {
        return jsonResponse(req, { error: "Appareil introuvable" }, 400);
      }
      const { error } = await supabaseAdmin
        .from("appareils_boutique")
        .update({ revoque_le: new Date().toISOString() })
        .eq("id", idAppareil)
        .eq("nom_cle", auth.nomCle)
        .is("revoque_le", null);
      if (error) return jsonResponse(req, { error: "Retrait impossible : " + error.message }, 500);
      return jsonResponse(req, { success: true, id: idAppareil });
    }

    /* -------------------- 1ter-quinquies. CODE DE SECOURS — DEMANDE -------------------- */
    // Boutiquier qui a tout perdu (code oublié, téléphone changé) : le serveur
    // envoie un code à 6 chiffres par notification push aux appareils de la
    // boutique, ou à défaut par e-mail de secours. La requête elle-même ne
    // prouve rien (le numéro est public), c'est la LECTURE du code qui prouve
    // la possession : un attaquant peut déclencher l'envoi, jamais le lire.
    if (action === "demander-recuperation") {
      const auth = await authentifierBoutique(supabaseAdmin, body);
      if ("erreur" in auth) return jsonResponse(req, { error: auth.erreur[1] }, auth.erreur[0]);
      const ligne = auth.ligne as Record<string, unknown>;
      const maintenant = new Date();
      const jour = jourUtc();
      // Une seule demande par heure et par boutique : un inconnu qui connaît le
      // nom et le numéro (publics) ne peut donc pas épuiser le droit du
      // titulaire — au pire il décale sa demande d'une heure, pas d'un jour.
      const derniereDemande = Date.parse(text(ligne.recuperation_derniere_demande, 40));
      const attenteMs = RECUPERATION_ATTENTE_MIN * 60 * 1000;
      if (Number.isFinite(derniereDemande) && maintenant.getTime() - derniereDemande < attenteMs) {
        const minutesRestantes = Math.max(
          1,
          Math.ceil((attenteMs - (maintenant.getTime() - derniereDemande)) / 60_000),
        );
        return jsonResponse(req, {
          error: `Un code de secours a déjà été demandé il y a moins d'une heure — réessayez dans ${minutesRestantes} minute(s), ou demandez à l'administrateur de réinitialiser votre code.`,
          limite_atteinte: true,
          minutes_restantes: minutesRestantes,
        }, 429);
      }
      // Compteur du jour conservé pour le suivi (aucune limite quotidienne :
      // c'est bien l'attente d'une heure qui s'applique).
      const memesJour = text(ligne.recuperation_jour, 12) === jour;
      const demandesJour = memesJour ? Number(ligne.recuperation_demandes_jour) || 0 : 0;

      // Canaux disponibles : appareils push de la boutique, e-mail de secours.
      const digits = normalizeMaliPhone(auth.etat.telephone).replace(/\D/g, "").slice(-8);
      const abonnements: Array<{ id: unknown; subscription: Record<string, unknown> }> = [];
      if (digits) {
        const { data } = await supabaseAdmin
          .from("abonnements_push")
          .select("id, subscription, telephone_boutique")
          .not("telephone_boutique", "is", null)
          .limit(1_000);
        for (const abonne of (data || []) as Record<string, unknown>[]) {
          const numero = normalizeMaliPhone(abonne.telephone_boutique).replace(/\D/g, "").slice(-8);
          if (numero !== digits || !abonne.subscription) continue;
          abonnements.push({ id: abonne.id, subscription: abonne.subscription as Record<string, unknown> });
        }
      }
      let emailSecours = "";
      if (digits) {
        const { data: preference } = await supabaseAdmin
          .from("preferences_notification")
          .select("email_notification")
          .eq("telephone_boutique", digits)
          .maybeSingle();
        const brut = text(preference?.email_notification, 160).toLowerCase();
        if (EMAIL_VALIDE.test(brut)) emailSecours = brut;
      }

      if (abonnements.length === 0 && !emailSecours) {
        return jsonResponse(req, {
          error: "Aucun appareil ni e-mail de secours n'est enregistré pour cette boutique : demandez à l'administrateur de réinitialiser votre code.",
          aucun_canal: true,
        }, 409);
      }

      const code = codeSecoursAleatoire();
      const empreinte = await empreinteCodeSecours(auth.nomCle, code);
      const expiration = new Date(maintenant.getTime() + RECUPERATION_EXPIRE_MIN * 60 * 1000);
      const { error: erreurDemande } = await supabaseAdmin
        .from("acces_boutiquiers")
        .update({
          recuperation_hash: empreinte,
          recuperation_expire_le: expiration.toISOString(),
          recuperation_tentatives: 0,
          recuperation_derniere_demande: maintenant.toISOString(),
          recuperation_jour: jour,
          recuperation_demandes_jour: demandesJour + 1,
          maj_le: maintenant.toISOString(),
        })
        .eq("nom_cle", auth.nomCle);
      if (erreurDemande) {
        console.error("[recuperation] enregistrement impossible", erreurDemande.message);
        return jsonResponse(req, { error: "Demande de code impossible pour le moment" }, 500);
      }

      let pushEnvoyes = 0;
      if (abonnements.length > 0 && VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
        const charge = JSON.stringify({
          title: "🔑 Code de secours — Prime Service",
          body: `Votre code de secours : ${code} — valable ${RECUPERATION_EXPIRE_MIN} minutes.`,
          icon: `${SITE_ORIGIN}/icon-192.png`,
          badge: `${SITE_ORIGIN}/icon-192.png`,
          tag: "prime-service-code-secours",
          renotify: true,
          requireInteraction: true,
          data: { url: `${SITE_ORIGIN}/mes-articles.html` },
        });
        for (const abonnement of abonnements) {
          try {
            await webpush.sendNotification(abonnement.subscription, charge);
            pushEnvoyes += 1;
          } catch (erreurPush) {
            const statut = (erreurPush as { statusCode?: number } | null)?.statusCode;
            // Appareil définitivement mort : on le retire pour les envois suivants.
            if (statut === 404 || statut === 410) {
              await supabaseAdmin.from("abonnements_push").delete().eq("id", abonnement.id);
            }
          }
        }
      }

      let emailEnvoye = false;
      let raisonEmail = "";
      if (emailSecours) {
        const resultat = await envoyerEmailCodeSecours({
          destinataire: emailSecours,
          boutique: auth.etat.nomAffiche,
          code,
          minutes: RECUPERATION_EXPIRE_MIN,
        });
        emailEnvoye = resultat.envoye;
        raisonEmail = resultat.raison;
      }

      if (pushEnvoyes === 0 && !emailEnvoye) {
        return jsonResponse(req, {
          error: "Le code de secours n'a pas pu être envoyé. Réessayez dans un instant, ou demandez à l'administrateur de réinitialiser votre code.",
          detail: raisonEmail || "notification non délivrée",
        }, 502);
      }

      return jsonResponse(req, {
        success: true,
        envoye_push: pushEnvoyes,
        envoye_email: emailEnvoye,
        email_masque: emailSecours ? masquerEmail(emailSecours) : null,
        expire_minutes: RECUPERATION_EXPIRE_MIN,
      });
    }

    /* -------------------- 1ter-sexies. CODE DE SECOURS — VALIDATION -------------------- */
    if (action === "valider-recuperation") {
      const auth = await authentifierBoutique(supabaseAdmin, body);
      if ("erreur" in auth) return jsonResponse(req, { error: auth.erreur[1] }, auth.erreur[0]);
      const ligne = auth.ligne as Record<string, unknown>;
      const empreinteAttendue = text(ligne.recuperation_hash, 80);
      const expiration = Date.parse(text(ligne.recuperation_expire_le, 40));
      if (!empreinteAttendue || !Number.isFinite(expiration) || Date.now() > expiration) {
        return jsonResponse(req, { error: "Code de secours expiré ou inexistant — demandez-en un nouveau." }, 410);
      }
      const tentatives = Number(ligne.recuperation_tentatives) || 0;
      if (tentatives >= RECUPERATION_TENTATIVES_MAX) {
        return jsonResponse(req, { error: "Trop d'essais : demandez un nouveau code de secours." }, 429);
      }
      const saisi = text(body.code_secours, 10).replace(/\D/g, "");
      const empreinteSaisie = await empreinteCodeSecours(auth.nomCle, saisi);
      if (saisi.length !== 6 || empreinteSaisie !== empreinteAttendue) {
        await supabaseAdmin
          .from("acces_boutiquiers")
          .update({ recuperation_tentatives: tentatives + 1 })
          .eq("nom_cle", auth.nomCle);
        return jsonResponse(req, {
          error: "Code de secours incorrect.",
          essais_restants: Math.max(0, RECUPERATION_TENTATIVES_MAX - tentatives - 1),
        }, 403);
      }

      const code = text(ligne.code_partage, 12).toUpperCase() || genererCodePartage();
      const maintenant = new Date();
      const visibleJusqua = new Date(maintenant.getTime() + DUREE_AFFICHAGE_CODE_MIN * 60 * 1000).toISOString();
      const { error: erreurValidation } = await supabaseAdmin
        .from("acces_boutiquiers")
        .update({
          code_partage: code,
          code_tentatives: 0,
          code_verrou_jusqua: null,
          code_revele_le: maintenant.toISOString(),
          code_visible_jusqua: visibleJusqua,
          code_revele_jour: jourUtc(),
          code_revele_fois: 1,
          // Le code de secours est à usage unique.
          recuperation_hash: null,
          recuperation_expire_le: null,
          recuperation_tentatives: 0,
          maj_le: maintenant.toISOString(),
        })
        .eq("nom_cle", auth.nomCle);
      if (erreurValidation) {
        console.error("[recuperation] validation impossible", erreurValidation.message);
        return jsonResponse(req, { error: "Réouverture impossible pour le moment" }, 500);
      }

      let jetonCree: string | null = null;
      try {
        jetonCree = await enrolerAppareil(supabaseAdmin, auth.nomCle, body.appareil_nom);
      } catch (erreurEnrolement) {
        console.error(
          "[appareils] enrôlement impossible",
          erreurEnrolement instanceof Error ? erreurEnrolement.message : erreurEnrolement,
        );
      }
      return jsonResponse(req, {
        success: true,
        code,
        visible_jusqua: visibleJusqua,
        reste_aujourdhui: REVELATIONS_PAR_JOUR - 1,
        nom_affiche: auth.etat.nomAffiche,
        telephone_masque: masquerTelephone(auth.etat.telephone),
        appareil: jetonCree,
      });
    }

    /* -------------------- 1ter-bis. RÉGÉNÉRER LE CODE (l'ancien cesse aussitôt) -------------------- */
    // Rotation du code : le titulaire (ou un gérant déjà déverrouillé) remplace
    // le code partagé. La vérification compare toujours la valeur en base :
    // l'ancien code cesse donc de fonctionner à la seconde de l'enregistrement.
    // Le code actuel est exigé (le numéro de la boutique est public, il ne peut
    // pas servir d'autorisation pour invalider le code d'autrui).
    if (action === "regenerer-code") {
      const auth = await authentifierBoutique(supabaseAdmin, body);
      if ("erreur" in auth) return jsonResponse(req, { error: auth.erreur[1] }, auth.erreur[0]);
      const refusCode = await verifierCodeBoutique(req, supabaseAdmin, auth, body, {
        message: "Code actuel incorrect — impossible de le régénérer depuis cet appareil.",
      });
      if (refusCode) return refusCode;
      const code = genererCodePartage();
      const maintenant = new Date();
      const visibleJusqua = new Date(maintenant.getTime() + DUREE_AFFICHAGE_CODE_MIN * 60 * 1000).toISOString();
      const { data: maj, error: erreurMaj } = await supabaseAdmin
        .from("acces_boutiquiers")
        .update({
          code_partage: code,
          code_tentatives: 0,
          code_verrou_jusqua: null,
          // Le nouveau code est affiché aussitôt (30 min) : ce premier affichage
          // compte dans la limite de 3 par jour, et le compteur repart de 1.
          code_revele_le: maintenant.toISOString(),
          code_visible_jusqua: visibleJusqua,
          code_revele_jour: jourUtc(),
          code_revele_fois: 1,
          maj_le: maintenant.toISOString(),
        })
        .eq("nom_cle", auth.nomCle)
        .select("code_partage");
      if (erreurMaj) {
        console.error("[code] rotation impossible", erreurMaj.message);
        return jsonResponse(req, { error: "Nouveau code impossible à générer pour le moment" }, 500);
      }
      if (!maj || maj.length === 0) {
        return jsonResponse(req, { error: "Boutique introuvable" }, 404);
      }
      // Rotation = le code a circulé : on révoque tous les appareils autorisés
      // sauf celui qui fait la demande (celui du titulaire qui agit).
      const appareilCourant = await appareilReconnu(supabaseAdmin, auth.nomCle, body.appareil);
      const appareilsRevoques = await revoquerAppareils(
        supabaseAdmin,
        auth.nomCle,
        appareilCourant?.id ?? null,
      );
      return jsonResponse(req, {
        success: true,
        code,
        visible_jusqua: visibleJusqua,
        reste_aujourdhui: REVELATIONS_PAR_JOUR - 1,
        appareils_revoques: appareilsRevoques,
        nom_affiche: auth.etat.nomAffiche,
        telephone_masque: masquerTelephone(auth.etat.telephone),
      });
    }

    /* -------------------- 1quater. CONNEXION D'UN GÉRANT (nom + numéro + code) -------------------- */
    if (action === "connexion-boutique") {
      const auth = await authentifierBoutique(supabaseAdmin, body);
      if ("erreur" in auth) return jsonResponse(req, { error: auth.erreur[1] }, auth.erreur[0]);
      const refusCode = await verifierCodeBoutique(req, supabaseAdmin, auth, body, {
        message: "Code de la boutique incorrect.",
      });
      if (refusCode) return refusCode;
      // Un gérant qui se connecte avec le code voit son appareil autorisé : il
      // pourra réafficher le code plus tard sans le ressaisir.
      const appareil = await appareilReconnu(supabaseAdmin, auth.nomCle, body.appareil);
      let jetonCree: string | null = null;
      if (!appareil) {
        try {
          jetonCree = await enrolerAppareil(supabaseAdmin, auth.nomCle, body.appareil_nom);
        } catch (erreurEnrolement) {
          console.error(
            "[appareils] enrôlement impossible",
            erreurEnrolement instanceof Error ? erreurEnrolement.message : erreurEnrolement,
          );
        }
      }
      return jsonResponse(req, {
        success: true,
        nom_affiche: auth.etat.nomAffiche,
        telephone_masque: masquerTelephone(auth.etat.telephone),
        appareil: jetonCree,
      });
    }

    /* -------------------- 1quinquies. E-MAIL DE SECOURS DE LA BOUTIQUE -------------------- */
    // Sert de repli quand aucun appareil de la boutique ne peut recevoir les
    // notifications (vieil iPhone, Android sans services Google). Une adresse
    // vide retire le repli sans toucher au push.
    if (action === "email-secours") {
      const auth = await authentifierBoutique(supabaseAdmin, body);
      if ("erreur" in auth) return jsonResponse(req, { error: auth.erreur[1] }, auth.erreur[0]);
      const refusCode = await verifierCodeBoutique(req, supabaseAdmin, auth, body);
      if (refusCode) return refusCode;
      const email = text(body.email, 120).toLowerCase();
      if (email && !EMAIL_VALIDE.test(email)) {
        return jsonResponse(req, { error: "Adresse e-mail invalide" }, 400);
      }
      const digits = normalizeMaliPhone(auth.etat.telephone).replace(/\D/g, "").slice(-8);
      if (!digits) return jsonResponse(req, { error: "Numéro de boutique invalide" }, 400);

      const { data: existante } = await supabaseAdmin
        .from("preferences_notification")
        .select("mode_notification")
        .eq("telephone_boutique", digits)
        .maybeSingle();
      const mode = text(existante?.mode_notification, 20) || "webpush";
      const { error: erreurPref } = await supabaseAdmin
        .from("preferences_notification")
        .upsert({
          telephone_boutique: digits,
          nom_boutique: auth.etat.nomAffiche,
          mode_notification: mode,
          email_notification: email || null,
          maj_le: new Date().toISOString(),
        }, { onConflict: "telephone_boutique" });
      if (erreurPref) {
        console.error("[email secours] enregistrement impossible", erreurPref.message);
        return jsonResponse(req, { error: "Enregistrement impossible" }, 500);
      }
      return jsonResponse(req, { success: true, email_secours: email || null });
    }

    /* -------------------- 2. MES ARTICLES -------------------- */
    if (action === "mes-produits") {
      const auth = await authentifierBoutique(supabaseAdmin, body);
      if ("erreur" in auth) return jsonResponse(req, { error: auth.erreur[1] }, auth.erreur[0]);
      const refusCode = await verifierAppareilOuCode(req, supabaseAdmin, auth, body);
      if (refusCode) return refusCode;
      const { data, error } = await supabaseAdmin
        .from("produits")
        .select("id, nom, prix, stock, image_url, categorie_id, sous_categorie_id, masque, telephone_boutique, nom_boutique, commission")
        .order("created_at", { ascending: false })
        .limit(1_000);
      if (error) return jsonResponse(req, { error: "Catalogue indisponible" }, 500);
      const mes = (data || [])
        .map((p) => p as unknown as Record<string, unknown>)
        .filter((p) => canonBoutique(p.nom_boutique) === auth.nomCle);
      // Adresse de secours éventuellement enregistrée (repli quand le téléphone
      // de la boutique ne peut pas recevoir les notifications).
      const digitsPref = normalizeMaliPhone(auth.etat.telephone).replace(/\D/g, "").slice(-8);
      let emailSecours: string | null = null;
      if (digitsPref) {
        const { data: pref } = await supabaseAdmin
          .from("preferences_notification")
          .select("email_notification")
          .eq("telephone_boutique", digitsPref)
          .maybeSingle();
        const brut = text(pref?.email_notification, 120).toLowerCase();
        if (EMAIL_VALIDE.test(brut)) emailSecours = brut;
      }
      // Commission réellement appliquée (remise de lancement/fidélité
      // comprise) : recalculée pour la boutique, affichée dans le mode
      // boutiquier et enregistrée sur chaque article si elle diffère.
      const remise = await remiseBoutique(supabaseAdmin, auth.etat.nomAffiche || body.nom_boutique);
      const commissionsStockees = new Map<number, number>();
      for (const p of mes) commissionsStockees.set(Number(p.id), Number(p.commission ?? -1));
      const articlesParCommission = new Map<number, number[]>();
      for (const p of mes) {
        const prix = Math.max(0, Math.round(Number(p.prix) || 0));
        const commission = prix > 0
          ? appliquerRemiseCommission(calculerCommissionPrimeService(prix), remise.coefficient)
          : 0;
        p.commission = commission;
        p.remise_pct = remise.remise_pct;
        if (prix > 0 && commissionsStockees.get(Number(p.id)) !== commission) {
          const ids = articlesParCommission.get(commission) || [];
          ids.push(Number(p.id));
          articlesParCommission.set(commission, ids);
        }
      }
      for (const [commission, ids] of articlesParCommission) {
        const { error: erreurCommission } = await supabaseAdmin
          .from("produits")
          .update({ commission })
          .in("id", ids);
        if (erreurCommission) {
          console.error("[mes-produits] mise à jour commission impossible", erreurCommission.message);
        }
      }
      return jsonResponse(req, {
        success: true,
        nom_affiche: auth.etat.nomAffiche,
        telephone_masque: masquerTelephone(String((auth.ligne as { telephone_boutique?: string }).telephone_boutique || auth.etat.telephone)),
        email_secours: emailSecours,
        produits: mes.map((p) => ({
          id: p.id,
          nom: p.nom,
          prix: p.prix,
          stock: p.stock,
          image_url: p.image_url,
          categorie_id: p.categorie_id,
          sous_categorie_id: p.sous_categorie_id,
          masque: p.masque,
          commission: p.commission,
          remise_pct: p.remise_pct,
        })),
      });
    }

    /* -------------------- 2 bis. PILOTAGE DE LA BOUTIQUE --------------------
       Quatre chiffres affichés en tête de l'espace boutique : commandes du
       jour, chiffre d'affaires du jour, commission de la semaine en cours et
       arriérés des semaines passées. Tout est recalculé depuis les vraies
       commandes, avec la même clé boutique que les commissions. */
    if (action === "pilotage-boutique") {
      const auth = await authentifierBoutique(supabaseAdmin, body);
      if ("erreur" in auth) return jsonResponse(req, { error: auth.erreur[1] }, auth.erreur[0]);
      const refusCode = await verifierAppareilOuCode(req, supabaseAdmin, auth, body);
      if (refusCode) return refusCode;

      const maintenant = new Date();
      const debutJour = new Date(Date.UTC(
        maintenant.getUTCFullYear(),
        maintenant.getUTCMonth(),
        maintenant.getUTCDate(),
      ));
      const debutSemaine = new Date(debutJour.getTime() - debutJour.getUTCDay() * 86_400_000);
      const semaineCle = debutSemaine.toISOString().slice(0, 10);
      const depuis = new Date(maintenant.getTime() - 8 * 7 * 86_400_000);

      const { data: commandes, error: erreurCommandes } = await supabaseAdmin
        .from("commandes")
        .select("id, created_at, articles")
        .gte("created_at", depuis.toISOString())
        .order("created_at", { ascending: false })
        .limit(2_000);
      if (erreurCommandes) return jsonResponse(req, { error: "Commandes indisponibles" }, 500);

      let commandesJour = 0;
      let caJour = 0;
      const parSemaine = new Map<string, number>();
      for (const commande of (commandes || []) as Record<string, unknown>[]) {
        const quand = new Date(String(commande.created_at));
        if (isNaN(quand.getTime())) continue;
        const jourSemaine = new Date(Date.UTC(
          quand.getUTCFullYear(),
          quand.getUTCMonth(),
          quand.getUTCDate() - quand.getUTCDay(),
        )).toISOString().slice(0, 10);
        const articles = Array.isArray(commande.articles) ? commande.articles as Record<string, unknown>[] : [];
        let caCommande = 0;
        let commissionCommande = 0;
        for (const article of articles) {
          if (canonBoutique(article?.nom_boutique) !== auth.nomCle) continue;
          const quantite = Math.max(1, Math.min(99, Number(article?.quantite) || 1));
          caCommande += (Number(article?.prix) || 0) * quantite;
          commissionCommande += Math.max(0, Math.round(Number(article?.commission) || 0)) * quantite;
        }
        if (caCommande <= 0) continue;
        parSemaine.set(jourSemaine, (parSemaine.get(jourSemaine) || 0) + commissionCommande);
        if (quand.getTime() >= debutJour.getTime()) {
          commandesJour += 1;
          caJour += caCommande;
        }
      }

      const { data: paiements } = await supabaseAdmin
        .from("commissions_semaine_payees")
        .select("semaine")
        .eq("nom_cle", auth.nomCle)
        .limit(500);
      const payees = new Set(
        (paiements || []).map((ligne) => String((ligne as { semaine?: string }).semaine).slice(0, 10)),
      );

      let reste = 0;
      for (const [cle, montant] of parSemaine.entries()) {
        if (cle >= semaineCle || montant <= 0) continue;
        if (payees.has(cle)) continue;
        reste += montant;
      }

      const { data: blocage, error: erreurBlocage } = await supabaseAdmin
        .from("boutiques_bloquees")
        .select("nom_boutique")
        .eq("nom_boutique", auth.nomCle)
        .maybeSingle();

      return jsonResponse(req, {
        success: true,
        semaine: semaineCle,
        commandes_du_jour: commandesJour,
        ca_du_jour: Math.round(caJour),
        commission_semaine: parSemaine.get(semaineCle) || 0,
        reste_a_verser: reste,
        suspendue: !erreurBlocage && !!blocage,
      });
    }

    /* -------------------- 2 ter. COMMANDES DE LA SEMAINE --------------------
       Le boutiquier retrouve les commandes de la semaine en cours (lundi →
       dimanche) présentées comme dans la notification : ses articles, le
       client, le quartier, la précision et le montant à recevoir. Seuls SES
       articles sont montrés : un panier partagé avec une autre boutique ne
       divulgue jamais les articles des autres. */
    if (action === "commandes-semaine") {
      const auth = await authentifierBoutique(supabaseAdmin, body);
      if ("erreur" in auth) return jsonResponse(req, { error: auth.erreur[1] }, auth.erreur[0]);
      const refusCode = await verifierAppareilOuCode(req, supabaseAdmin, auth, body);
      if (refusCode) return refusCode;

      const { debut, fin } = semaineDesCommandes(new Date());
      const { data, error } = await supabaseAdmin
        .from("commandes")
        .select("id, created_at, nom_client, telephone_client, quartier_client, precision_livraison, paiement, articles")
        .gte("created_at", debut.toISOString())
        .lt("created_at", fin.toISOString())
        .order("created_at", { ascending: false })
        .limit(1_000);
      if (error) return jsonResponse(req, { error: "Commandes indisponibles" }, 500);

      const commandes: Record<string, unknown>[] = [];
      for (const ligne of (data || []) as Record<string, unknown>[]) {
        const articles = Array.isArray(ligne.articles) ? ligne.articles as Record<string, unknown>[] : [];
        const miens = articles.filter((article) => canonBoutique(article?.nom_boutique) === auth.nomCle);
        // Une commande déjà validée par cette boutique n'est plus à traiter :
        // elle reste en base (historique admin et commission), mais disparaît
        // de cette liste.
        const enAttente = miens.filter((article) => !article?.validee_le);
        if (!enAttente.length) continue;
        let montant = 0;
        const details = enAttente.map((article) => {
          const quantite = Math.max(1, Math.min(99, Number(article?.quantite) || 1));
          const prix = Math.max(0, Math.round(Number(article?.prix) || 0));
          montant += prix * quantite;
          return {
            nom: text(article?.nom, 160) || "Article",
            quantite,
            prix,
            image_url: text(article?.image_url, 500),
          };
        });
        commandes.push({
          id: String(ligne.id),
          created_at: String(ligne.created_at),
          nom_client: text(ligne.nom_client, 120) || "Client",
          telephone_client: text(ligne.telephone_client, 40),
          quartier_client: text(ligne.quartier_client, 160),
          precision_livraison: text(ligne.precision_livraison, 300),
          paiement: text(ligne.paiement, 60) || "à la livraison",
          montant,
          articles: details,
        });
      }
      return jsonResponse(req, {
        success: true,
        semaine: {
          debut: debut.toISOString().slice(0, 10),
          fin: fin.toISOString().slice(0, 10),
        },
        commandes,
      });
    }

    /* -------------------- 2 quater. VALIDER UNE COMMANDE --------------------
       « Valider » = la commande est préparée puis livrée. Seuls les articles
       de CETTE boutique sont marqués « validee_le » : la commande reste en
       base (historique admin et commission intacts). Elle disparaît de la
       liste « commandes à traiter » du boutiquier et ses relances push sont
       arrêtées. Les articles des AUTRES boutiques restent à traiter. */
    if (action === "valider-commande") {
      const auth = await authentifierBoutique(supabaseAdmin, body);
      if ("erreur" in auth) return jsonResponse(req, { error: auth.erreur[1] }, auth.erreur[0]);
      const refusCode = await verifierAppareilOuCode(req, supabaseAdmin, auth, body);
      if (refusCode) return refusCode;

      const commandeId = text(body.commande_id, 60);
      if (!/^[0-9a-fA-F-]{36}$/.test(commandeId)) {
        return jsonResponse(req, { error: "Commande invalide" }, 400);
      }
      const { data: commande, error: erreurCommande } = await supabaseAdmin
        .from("commandes")
        .select("id, articles")
        .eq("id", commandeId)
        .maybeSingle();
      if (erreurCommande) return jsonResponse(req, { error: "Commande indisponible" }, 500);
      if (!commande) {
        return jsonResponse(req, { error: "Commande introuvable — elle a peut-être déjà été validée." }, 404);
      }

      const articles = Array.isArray(commande.articles) ? commande.articles as Record<string, unknown>[] : [];
      const maintenant = new Date().toISOString();
      let articlesBoutique = 0;
      let dejaValides = 0;
      const misAJour = articles.map((article) => {
        if (canonBoutique(article?.nom_boutique) !== auth.nomCle) return article;
        articlesBoutique += 1;
        if (article?.validee_le) {
          dejaValides += 1;
          return article;
        }
        return { ...article, validee_le: maintenant };
      });
      if (articlesBoutique === 0) {
        return jsonResponse(req, { error: "Cette commande ne contient aucun article de votre boutique." }, 403);
      }
      if (dejaValides === articlesBoutique) {
        return jsonResponse(req, { error: "Cette commande est déjà validée pour votre boutique." }, 409);
      }

      const { error } = await supabaseAdmin
        .from("commandes")
        .update({ articles: misAJour })
        .eq("id", commandeId);
      if (error) return jsonResponse(req, { error: "Validation impossible : " + error.message }, 500);

      const digits = normalizeMaliPhone(auth.etat.telephone).replace(/\D/g, "").slice(-8);
      if (digits) {
        const { error: erreurNotifs } = await supabaseAdmin
          .from("notifications_boutiquiers")
          .delete()
          .eq("commande_id", commandeId)
          .eq("telephone_boutique", digits);
        if (erreurNotifs) console.error("[valider-commande] relances non supprimées", erreurNotifs.message);
      }

      return jsonResponse(req, {
        success: true,
        commande_supprimee: false,
        validee_le: maintenant,
      });
    }

    /* -------------------- 3. MODIFIER UN ARTICLE (nom et/ou prix) -------------------- */
    if (action === "modifier-produit") {
      if (numeroBoutiqueVerrouille(body)) {
        return jsonResponse(req, { error: "🔒 Le numéro de la boutique est verrouillé — il ne peut pas être modifié" }, 403);
      }
      const nomCle = canonBoutique(body.nom_boutique);
      if (!nomCle) return jsonResponse(req, { error: "Nom de boutique manquant" }, 400);
      // Cette pré-lecture sert uniquement à déterminer l'id avant l'appel à
      // authentifierBoutique (qui lit elle-même le catalogue).
      const auth = await authentifierBoutique(supabaseAdmin, body);
      if ("erreur" in auth) return jsonResponse(req, { error: auth.erreur[1] }, auth.erreur[0]);
      const refusCode = await verifierAppareilOuCode(req, supabaseAdmin, auth, body);
      if (refusCode) return refusCode;

      const { data: tous, error: erreurLecture } = await supabaseAdmin
        .from("produits")
        .select("id, nom, prix, stock, masque, nom_boutique, commission")
        .order("created_at", { ascending: false })
        .limit(1_000);
      if (erreurLecture) return jsonResponse(req, { error: "Catalogue indisponible" }, 500);
      const produit = (tous || [])
        .map((p) => p as unknown as Record<string, unknown>)
        .find((p) => Number(p.id) === Number(body.id) && canonBoutique(p.nom_boutique) === auth.nomCle);
      if (!produit) return jsonResponse(req, { error: "Article introuvable dans votre boutique" }, 404);
      const nomBoutiqueCommission = produit.nom_boutique;

      const changements: Record<string, unknown> = {};
      const nouveauNom = text(body.nom, 160);
      if (nouveauNom) {
        if (nouveauNom.length < 2) return jsonResponse(req, { error: "Le nom de l'article doit contenir au moins 2 caractères" }, 400);
        changements.nom = nouveauNom;
      }
      if (body.prix !== undefined && body.prix !== null && body.prix !== "") {
        const nouveauPrix = Math.round(Number(body.prix));
        if (!Number.isFinite(nouveauPrix) || nouveauPrix < PRIX_MINIMUM) {
          return jsonResponse(req, { error: `Prix minimum ${PRIX_MINIMUM.toLocaleString("fr-FR")} FCFA` }, 400);
        }
        changements.prix = nouveauPrix;
        // La commission est calculée à part (5 %, minimum 100 FCFA) : elle
        // n'est jamais ajoutée au prix affiché, qui reste celui saisi ici.
        changements.commission = await commissionEffectivePourBoutique(supabaseAdmin, nomBoutiqueCommission, nouveauPrix);
      }
      if (body.stock !== undefined && body.stock !== null && body.stock !== "") {
        const nouveauStock = Math.round(Number(body.stock));
        if (!Number.isFinite(nouveauStock) || nouveauStock < 0 || nouveauStock > 9_999) {
          return jsonResponse(req, { error: "Stock invalide : indiquez un nombre entre 0 et 9 999" }, 400);
        }
        changements.stock = nouveauStock;
        // Stock à zéro : article masqué (invisible, non commandable).
        // Stock remis au-dessus de zéro : il redevient visible.
        changements.masque = nouveauStock === 0;
      }
      // Masquer / afficher un article depuis le mode boutiquier.
      // Le choix explicite du boutiquier passe après la règle du stock.
      if (typeof body.masque === "boolean") {
        changements.masque = body.masque;
      }
      if (Object.keys(changements).length === 0) {
        return jsonResponse(req, { error: "Rien à enregistrer — saisissez un nouveau nom ou un nouveau prix" }, 400);
      }
      const { data: misAJour, error: erreurUpdate } = await supabaseAdmin
        .from("produits")
        .update(changements)
        .eq("id", Number(produit.id) as number)
        .select("id, nom, prix, stock, masque, commission")
        .single();
      if (erreurUpdate) return jsonResponse(req, { error: "Enregistrement impossible : " + erreurUpdate.message }, 500);

      // Journal : uniquement les valeurs réellement modifiées, avec l'heure.
      const lignesJournal: LigneJournal[] = [];
      if (changements.prix !== undefined && Number(produit.prix) !== Number(changements.prix)) {
        lignesJournal.push({
          type: "prix",
          ancienne: String(Math.round(Number(produit.prix) || 0)),
          nouvelle: String(changements.prix),
        });
      }
      if (changements.stock !== undefined && Number(produit.stock) !== Number(changements.stock)) {
        lignesJournal.push({
          type: "stock",
          ancienne: produit.stock === null || produit.stock === undefined ? null : String(produit.stock),
          nouvelle: String(changements.stock),
        });
      }
      await journaliser(supabaseAdmin, {
        nomCle: auth.nomCle,
        nomBoutique: auth.etat.nomAffiche,
        produitId: Number(produit.id),
        nomArticle: text(changements.nom, 160) || text(produit.nom, 160),
        lignes: lignesJournal,
      });

      return jsonResponse(req, { success: true, produit: misAJour });
    }

    /* -------------------- 3ter. JOURNAL DES MODIFICATIONS (prix et stock) -------------------- */
    if (action === "journal-articles") {
      const auth = await authentifierBoutique(supabaseAdmin, body);
      if ("erreur" in auth) return jsonResponse(req, { error: auth.erreur[1] }, auth.erreur[0]);
      const refusCode = await verifierAppareilOuCode(req, supabaseAdmin, auth, body);
      if (refusCode) return refusCode;
      const limiteDemandee = Number(body.limite);
      const limite = Number.isFinite(limiteDemandee)
        ? Math.min(Math.max(Math.round(limiteDemandee), 1), 50)
        : 20;
      const { data, error } = await supabaseAdmin
        .from("journal_articles")
        .select("type, nom_article, ancienne_valeur, nouvelle_valeur, created_at")
        .eq("nom_cle", auth.nomCle)
        .order("created_at", { ascending: false })
        .limit(limite);
      if (error) {
        // Table absente (migration non appliquée) : journal simplement vide,
        // l'écran des articles continue de fonctionner.
        return jsonResponse(req, { success: true, entrees: [] });
      }
      return jsonResponse(req, {
        success: true,
        entrees: (data || []).map((ligne) => {
          const entree = ligne as unknown as Record<string, unknown>;
          return {
            type: text(entree.type, 12) === "stock" ? "stock" : "prix",
            nom_article: text(entree.nom_article, 160),
            ancienne_valeur: entree.ancienne_valeur === null || entree.ancienne_valeur === undefined
              ? null
              : text(entree.ancienne_valeur, 40),
            nouvelle_valeur: entree.nouvelle_valeur === null || entree.nouvelle_valeur === undefined
              ? null
              : text(entree.nouvelle_valeur, 40),
            created_at: text(entree.created_at, 40),
          };
        }),
      });
    }

    /* -------------------- 3bis. SUPPRIMER UN ARTICLE -------------------- */
    // Le boutiquier n'a plus d'accès direct en écriture sur la table : la
    // suppression passe par ici, après vérification du nom ET du numéro.
    if (action === "supprimer-produit") {
      const nomCle = canonBoutique(body.nom_boutique);
      if (!nomCle) return jsonResponse(req, { error: "Nom de boutique manquant" }, 400);
      const auth = await authentifierBoutique(supabaseAdmin, body);
      if ("erreur" in auth) return jsonResponse(req, { error: auth.erreur[1] }, auth.erreur[0]);
      const refusCode = await verifierAppareilOuCode(req, supabaseAdmin, auth, body);
      if (refusCode) return refusCode;

      const { data: tous, error: erreurLecture } = await supabaseAdmin
        .from("produits")
        .select("id, nom, nom_boutique")
        .order("created_at", { ascending: false })
        .limit(1_000);
      if (erreurLecture) return jsonResponse(req, { error: "Catalogue indisponible" }, 500);
      const produit = (tous || [])
        .map((p) => p as unknown as Record<string, unknown>)
        .find((p) => Number(p.id) === Number(body.id) && canonBoutique(p.nom_boutique) === auth.nomCle);
      if (!produit) return jsonResponse(req, { error: "Article introuvable dans votre boutique" }, 404);

      const { error: erreurSuppression } = await supabaseAdmin
        .from("produits")
        .delete()
        .eq("id", Number(produit.id) as number);
      if (erreurSuppression) {
        return jsonResponse(req, { error: "Suppression impossible : " + erreurSuppression.message }, 500);
      }
      return jsonResponse(req, { success: true, id: Number(produit.id), nom: produit.nom });
    }

    /* -------------------- 4. ADMIN : PANNEAU (liste d'une boutique) -------------------- */
    if (action === "admin-panneau") {
      const denied = await requireAdmin(req);
      if (denied) return denied;
      const nomDemande = canonBoutique(body.nom_boutique);
      const { data, error } = await supabaseAdmin
        .from("produits")
        .select("id, nom, prix, image_url, categorie_id, sous_categorie_id, masque, nom_boutique, telephone_boutique, telephone")
        .order("created_at", { ascending: false })
        .limit(1_000);
      if (error) return jsonResponse(req, { error: "Catalogue indisponible" }, 500);
      const lignes = (data || []) as Record<string, unknown>[];
      /* Sans nom → liste récapitulative de toutes les boutiques (pour le
         choix dans l'admin) ; avec nom → la boutique précise. */
      if (!nomDemande) {
        const groupes = new Map<string, { nom_affiche: string; telephone: string; count: number }>();
        for (const ligne of lignes) {
          const cle = canonBoutique(ligne.nom_boutique);
          if (!cle) continue;
          const existant = groupes.get(cle) || {
            nom_affiche: text(ligne.nom_boutique, 160),
            telephone: "",
            count: 0,
          };
          existant.count++;
          if (!existant.telephone) {
            const candidat = normalizeMaliPhone((ligne.telephone_boutique as string) || (ligne.telephone as string) || "");
            if (candidat) existant.telephone = candidat;
          }
          groupes.set(cle, existant);
        }
        const boutiques = [...groupes.entries()]
          .map(([cle, valeur]) => ({ nom_cle: cle, ...valeur, telephone_masque: masquerTelephone(valeur.telephone) }))
          .sort((a, b) => b.count - a.count || a.nom_affiche.localeCompare(b.nom_affiche, "fr"));
        return jsonResponse(req, { success: true, boutiques });
      }
      const produits = lignes.filter((p) => canonBoutique(p.nom_boutique) === nomDemande);
      if (produits.length === 0) return jsonResponse(req, { error: "Aucune boutique ne porte ce nom." }, 404);
      const ligneEnregistrement = await ligneAcces(supabaseAdmin, nomDemande);
      const numeroCommission = produits.find((p) => (p.telephone_boutique as string) || (p.telephone as string));
      const numero = normalizeMaliPhone(
        String((numeroCommission as Record<string, unknown> | undefined)?.telephone_boutique || (numeroCommission as Record<string, unknown> | undefined)?.telephone || ""),
      );
      return jsonResponse(req, {
        success: true,
        nom_affiche: text((produits[0] as Record<string, unknown>).nom_boutique, 160),
        telephone_masque: numero ? masquerTelephone(numero) : "—",
        session_active: !!ligneEnregistrement,
        produits: produits.map((p) => ({
          id: p.id,
          nom: p.nom,
          prix: p.prix,
          stock: p.stock,
          image_url: p.image_url,
          categorie_id: p.categorie_id,
          sous_categorie_id: p.sous_categorie_id,
          masque: p.masque,
        })),
      });
    }

    /* -------------------- 4bis. ADMIN : COMMISSION RÉELLEMENT APPLIQUÉE -------------------- */
    // Renvoie la commission d'un article pour une boutique, remise de
    // lancement ou de fidélité comprise. Utilisée par le formulaire admin.
    if (action === "admin-commission") {
      const denied = await requireAdmin(req);
      if (denied) return denied;
      const prix = Math.round(Number(body.prix));
      if (!Number.isFinite(prix) || prix < 0) return jsonResponse(req, { error: "Prix invalide" }, 400);
      const remise = await remiseBoutique(supabaseAdmin, text(body.nom_boutique, 160));
      const commissionBase = calculerCommissionPrimeService(prix);
      return jsonResponse(req, {
        success: true,
        commission: appliquerRemiseCommission(commissionBase, remise.coefficient),
        commission_base: commissionBase,
        remise_pct: remise.remise_pct,
      });
    }

    /* -------------------- 5. ADMIN : MODIFIER UN ARTICLE -------------------- */
    if (action === "admin-modifier") {
      const denied = await requireAdmin(req);
      if (denied) return denied;
      if (numeroBoutiqueVerrouille(body)) {
        return jsonResponse(req, { error: "🔒 Le numéro de la boutique est verrouillé — il ne peut pas être modifié" }, 403);
      }
      const id = Number(body.id);
      if (!Number.isFinite(id) || id <= 0) return jsonResponse(req, { error: "Article manquant" }, 400);
      const { data: articleAdmin } = await supabaseAdmin
        .from("produits")
        .select("nom_boutique")
        .eq("id", id)
        .maybeSingle();
      const nomBoutiqueCommission = articleAdmin?.nom_boutique;
      const changements: Record<string, unknown> = {};
      const nouveauNom = text(body.nom, 160);
      if (nouveauNom) {
        if (nouveauNom.length < 2) return jsonResponse(req, { error: "Le nom de l'article doit contenir au moins 2 caractères" }, 400);
        changements.nom = nouveauNom;
      }
      if (body.prix !== undefined && body.prix !== null && body.prix !== "") {
        const nouveauPrix = Math.round(Number(body.prix));
        if (!Number.isFinite(nouveauPrix) || nouveauPrix < PRIX_MINIMUM) {
          return jsonResponse(req, { error: `Prix minimum ${PRIX_MINIMUM.toLocaleString("fr-FR")} FCFA` }, 400);
        }
        changements.prix = nouveauPrix;
        // La commission est calculée à part (5 %, minimum 100 FCFA) : elle
        // n'est jamais ajoutée au prix affiché, qui reste celui saisi ici.
        changements.commission = await commissionEffectivePourBoutique(supabaseAdmin, nomBoutiqueCommission, nouveauPrix);
      }
      if (body.stock !== undefined && body.stock !== null && body.stock !== "") {
        const nouveauStock = Math.round(Number(body.stock));
        if (!Number.isFinite(nouveauStock) || nouveauStock < 0 || nouveauStock > 9_999) {
          return jsonResponse(req, { error: "Stock invalide : indiquez un nombre entre 0 et 9 999" }, 400);
        }
        changements.stock = nouveauStock;
        // Stock à zéro : article masqué (invisible, non commandable).
        // Stock remis au-dessus de zéro : il redevient visible.
        changements.masque = nouveauStock === 0;
      }
      if (Object.keys(changements).length === 0) {
        return jsonResponse(req, { error: "Rien à enregistrer — saisissez un nouveau nom ou un nouveau prix" }, 400);
      }
      const { data: misAJour, error: erreurUpdate } = await supabaseAdmin
        .from("produits")
        .update(changements)
        .eq("id", Number(id) as number)
        .select("id, nom, prix, stock, masque, commission")
        .single();
      if (erreurUpdate) return jsonResponse(req, { error: "Enregistrement impossible : " + erreurUpdate.message }, 500);
      return jsonResponse(req, { success: true, produit: misAJour });
    }

    /* -------------------- 5bis. ADMIN : Réinitialiser le code d'une boutique -------------------- */
    // Utilisé quand le titulaire a perdu son code : le propriétaire génère un
    // nouveau code depuis l'espace vendeur et le lui dicte. Tous les appareils
    // autorisés sont révoqués par la même occasion.
    if (action === "admin-reinitialiser-code") {
      const denied = await requireAdmin(req);
      if (denied) return denied;
      const nomCle = canonBoutique(body.nom_boutique);
      if (!nomCle) return jsonResponse(req, { error: "Nom de boutique manquant" }, 400);
      const ligne = await ligneAcces(supabaseAdmin, nomCle);
      if (!ligne) {
        return jsonResponse(req, { error: "Cette boutique n'a pas encore d'espace boutiquier actif." }, 404);
      }
      const code = genererCodePartage();
      const maintenant = new Date();
      const { error } = await supabaseAdmin
        .from("acces_boutiquiers")
        .update({
          code_partage: code,
          code_tentatives: 0,
          code_verrou_jusqua: null,
          code_revele_le: null,
          code_visible_jusqua: null,
          code_revele_jour: null,
          code_revele_fois: 0,
          maj_le: maintenant.toISOString(),
        })
        .eq("nom_cle", nomCle);
      if (error) return jsonResponse(req, { error: "Réinitialisation impossible : " + error.message }, 500);
      const appareilsRevoques = await revoquerAppareils(supabaseAdmin, nomCle, null);
      return jsonResponse(req, {
        success: true,
        code,
        nom_affiche: text(ligne.nom_affiche, 160) || nomCle,
        appareils_revoques: appareilsRevoques,
      });
    }

    /* -------------------- 6. ADMIN : SUPPRIMER UNE BOUTIQUE ET SES TRACES -------------------- */
    // Suppression définitive demandée par l'exploitant : articles, abonnements
    // push, préférences/emails, accès boutique, notifications en attente et
    // blocages. L'historique de commandes et de commissions réclamées est
    // conservé (comptabilité) : la boutique n'y apparaît plus comme active.
    if (action === "admin-supprimer-boutique") {
      const denied = await requireAdmin(req);
      if (denied) return denied;
      const nomCle = canonBoutique(body.nom_boutique);
      const telephoneIsole = text(body.telephone, 40);
      if (!nomCle && !telephoneIsole) {
        return jsonResponse(req, { error: "Nom de boutique ou numéro manquant" }, 400);
      }

      const { data: tous, error: erreurLecture } = await supabaseAdmin
        .from("produits")
        .select("id, nom_boutique, telephone_boutique, telephone")
        .limit(5_000);
      if (erreurLecture) return jsonResponse(req, { error: "Catalogue indisponible" }, 500);
      const lignes = (tous || [])
        .map((p) => p as unknown as Record<string, unknown>)
        .filter((p) => nomCle && canonBoutique(p.nom_boutique) === nomCle);
      // Un commerçant qui a renoncé au service n'a parfois plus AUCUN article :
      // le numéro suffit alors pour effacer ses traces (abonnements, préférences,
      // notifications, accès).
      if (!lignes.length && !telephoneIsole) {
        return jsonResponse(req, { error: "Aucun article pour cette boutique" }, 404);
      }

      const idsArticles = lignes.map((p) => Number(p.id)).filter((id) => Number.isFinite(id));
      const numeros = new Set<string>();
      if (telephoneIsole) {
        numeros.add(telephoneIsole);
        const normaliseIsole = normalizeMaliPhone(telephoneIsole);
        if (normaliseIsole) numeros.add(normaliseIsole);
      }
      for (const ligne of lignes) {
        const brut = text(ligne.telephone_boutique, 40) || text(ligne.telephone, 40);
        if (brut) numeros.add(brut);
        const normalise = normalizeMaliPhone(brut);
        if (normalise) numeros.add(normalise);
      }
      const listeNumeros = [...numeros];
      const effacements: Record<string, number> = {};

      // Supprime les lignes d'une petite table dont la colonne « telephone » ou
      // « nom » correspond à la boutique (ids d'abord : robuste aux variantes
      // d'écriture du numéro).
      const purger = async (table: string, colonne: string, valeurs: string[], colonneId = "id") => {
        if (!valeurs.length) return;
        let total = 0;
        for (const valeur of valeurs) {
          const { data, error } = await supabaseAdmin.from(table).select(colonneId).eq(colonne, valeur).limit(500);
          if (error) { console.error(`[purge] ${table}`, error.message); continue; }
          const ids = (data || []).map((ligne) => (ligne as unknown as Record<string, unknown>)[colonneId]).filter(Boolean);
          if (!ids.length) continue;
          const { error: erreurSuppression } = await supabaseAdmin.from(table).delete().in(colonneId, ids);
          if (erreurSuppression) { console.error(`[purge] ${table}`, erreurSuppression.message); continue; }
          total += ids.length;
        }
        effacements[table] = (effacements[table] || 0) + total;
      };

      // 1) Articles de la boutique.
      for (let debut = 0; debut < idsArticles.length; debut += 100) {
        const paquet = idsArticles.slice(debut, debut + 100);
        const { error } = await supabaseAdmin.from("produits").delete().in("id", paquet);
        if (error) return jsonResponse(req, { error: "Suppression des articles impossible : " + error.message }, 500);
        effacements.produits = (effacements.produits || 0) + paquet.length;
      }

      // 2) Traces de notification et d'abonnement rattachées au numéro.
      await purger("abonnements_push", "telephone_boutique", listeNumeros);
      await purger("preferences_notification", "telephone_boutique", listeNumeros);
      await purger("notifications_boutiquiers", "telephone_boutique", listeNumeros);
      await purger("suivis_notifications_boutiquiers", "telephone_boutique", listeNumeros);

      // 3) Accès boutique, journal des modifications et blocage éventuel.
      if (nomCle) {
        await purger("journal_articles", "nom_cle", [nomCle]);
        await purger("appareils_boutique", "nom_cle", [nomCle]);
        const { error: erreurAcces } = await supabaseAdmin.from("acces_boutiquiers").delete().eq("nom_cle", nomCle);
        if (erreurAcces) console.error("[purge] acces_boutiquiers", erreurAcces.message);
        await purger("boutiques_bloquees", "nom_boutique", [nomCle, text(body.nom_boutique, 160)]);
      }

      return jsonResponse(req, {
        success: true,
        boutique: nomCle,
        articles: idsArticles.length,
        effacements,
      });
    }

    return jsonResponse(req, { error: "Action inconnue" }, 400);
  } catch (error) {
    console.error("[acces-boutiquier] erreur", error instanceof Error ? error.message : error);
    return jsonResponse(req, { error: "Requête impossible à traiter" }, 500);
  }
});
