import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";

/* Verrou de « Donne mon code » : le numéro de la boutique est public, donc la
   révélation exige soit un appareil enrôlé (jeton secret local, empreinte en
   base), soit le code actuel. Ces règles vivent côté serveur : impossible de
   les contourner depuis le navigateur. */

const root = new URL("..", import.meta.url);
const read = (name) => readFile(new URL(name, root), "utf8");

const acces = await read("supabase/functions/acces-boutiquier/index.ts");
const page = await read("mes-articles.html");
const admin = await read("index.html");
const migration = await read("supabase/migrations/202612010005_appareils_boutique.sql");

// --- Preuve d'appareil ------------------------------------------------------
assert.match(acces, /function nouveauJetonAppareil\(/);
assert.match(acces, /crypto\.getRandomValues\(new Uint8Array\(32\)\)/);
assert.match(acces, /async function empreinteJeton\(/);
assert.match(acces, /crypto\.subtle\.digest\("SHA-256"/);
// La base ne reçoit que l'empreinte, jamais le jeton.
assert.match(acces, /empreinte,/);
assert.doesNotMatch(acces, /jeton_appareil|appareil_jeton/);

// --- Révélation verrouillée -------------------------------------------------
assert.match(acces, /const appareil = await appareilReconnu\(supabaseAdmin, auth\.nomCle, body\.appareil\)/);
assert.match(acces, /const codeSaisiValide = codeFourniValide\(ligne, body\.code\)/);
assert.match(
  acces,
  /if \(!appareil && !codeSaisiValide && !premierCode\) \{[\s\S]{0,400}?code_requis: true/,
);
assert.match(acces, /Cet appareil n'est pas autorisé/);
// Un accès prouvé par le code enrôle l'appareil pour la suite.
assert.match(acces, /if \(!appareil\) \{[\s\S]{0,220}?enrolerAppareil\(supabaseAdmin, auth\.nomCle, body\.appareil_nom\)/);
// Une connexion de gérant avec le code autorise aussi son téléphone.
assert.match(acces, /action === "connexion-boutique"[\s\S]{0,2600}?enrolerAppareil\(/);

// --- Gestion des appareils --------------------------------------------------
assert.match(acces, /action === "appareils-boutique"/);
assert.match(acces, /action === "revoquer-appareil"/);
assert.match(acces, /from\("appareils_boutique"\)[\s\S]{0,200}?is\("revoque_le", null\)/);
// Retirer un appareil exige le code (un téléphone volé ne doit pas couper les autres).
assert.match(acces, /action === "revoquer-appareil"[\s\S]{0,500}?codeFourniValide/);
// Rotation et réinitialisation admin coupent les autres appareils.
assert.match(acces, /await revoquerAppareils\(/);
assert.match(acces, /action === "admin-reinitialiser-code"/);
assert.match(acces, /requireAdmin\(req\)[\s\S]{0,400}?admin-reinitialiser-code|admin-reinitialiser-code[\s\S]{0,200}?requireAdmin\(req\)/);
assert.match(acces, /purger\("appareils_boutique", "nom_cle"/);

// --- Récupération du code perdu (push ou e-mail de secours) -----------------
const emailModule = await read("supabase/functions/acces-boutiquier/email-code-secours.ts");
const recuperationMigration = await read("supabase/migrations/202612010006_recuperation_code.sql");
assert.match(acces, /action === "demander-recuperation"/);
assert.match(acces, /action === "valider-recuperation"/);
// Le code de secours n'est jamais stocké ni renvoyé en clair.
assert.match(acces, /recuperation_hash: empreinte/);
assert.match(acces, /await empreinteCodeSecours\(auth\.nomCle, code\)/);
assert.doesNotMatch(acces, /recuperation_code: code/);
// Envoi par notification push aux appareils de la boutique...
assert.match(acces, /webpush\.sendNotification\(abonnement\.subscription, charge\)/);
assert.match(acces, /Votre code de secours : \$\{code\}/);
// ... ou par e-mail de secours (même chaîne que les e-mails de commande).
assert.match(acces, /envoyerEmailCodeSecours\(/);
assert.match(emailModule, /GMAIL_USER/);
assert.match(emailModule, /RESEND_API_KEY/);
assert.match(emailModule, /BREVO_API_KEY/);
// Sans aucun canal, on refuse et on renvoie vers l'administrateur.
assert.match(acces, /aucun_canal: true/);
// Limites : une seule demande par heure, 5 essais, validité 10 minutes.
assert.match(acces, /RECUPERATION_ATTENTE_MIN = 60/);
assert.match(acces, /minutes_restantes: minutesRestantes/);
assert.match(acces, /RECUPERATION_EXPIRE_MIN = 10/);
assert.match(acces, /RECUPERATION_TENTATIVES_MAX = 5/);
// Un code validé autorise l'appareil et réarme les révélations.
assert.match(acces, /recuperation_hash: null,[\s\S]{0,1500}?enrolerAppareil/);
assert.match(recuperationMigration, /recuperation_hash text/);
assert.match(recuperationMigration, /recuperation_expire_le timestamp with time zone/);
assert.match(recuperationMigration, /recuperation_demandes_jour integer/);

assert.match(page, /id="blocRecuperation"/);
assert.match(page, /action:"demander-recuperation"/);
assert.match(page, /action:"valider-recuperation"/);
assert.match(page, /window\.validerCodeSecours = validerCodeSecours;/);

// --- Table ------------------------------------------------------------------
assert.match(migration, /create table if not exists public\.appareils_boutique/);
assert.match(migration, /empreinte text not null/);
assert.match(migration, /unique \(nom_cle, empreinte\)/);
assert.match(migration, /revoque_le timestamp with time zone/);
assert.match(migration, /enable row level security/);
assert.doesNotMatch(migration, /create policy/i);

// --- Interface boutiquier ---------------------------------------------------
const scripts = [...page.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
assert.ok(scripts.length > 0);
for (const [index, script] of scripts.entries()) {
  try {
    Function(script); // eslint-disable-line no-new-func
  } catch (error) {
    throw new Error(`mes-articles.html, script inline #${index + 1}: ${error.message}`);
  }
}
assert.match(page, /CLE_APPAREIL = "ps_appareil_boutique"/);
assert.match(page, /appareil: lireJetonAppareil\(\)/);
assert.match(page, /memoriserJetonAppareil\(resultat\.appareil\)/);
assert.match(page, /action:"appareils-boutique"/);
assert.match(page, /action:"revoquer-appareil"/);
assert.match(page, /id="listeAppareils"/);
assert.match(page, /déjà autorisé|téléphone déjà autorisé/);

// --- Interface administrateur ----------------------------------------------
assert.match(admin, /reinitialiserCodeBoutique\(/);
assert.match(admin, /action: "admin-reinitialiser-code"/);

console.log("OK: révélation du code verrouillée par appareil, gestion et révocation vérifiées");
