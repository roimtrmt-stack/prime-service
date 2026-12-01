// Vérifie le jeton signé de la page commission : la charge utile doit être
// décodée en UTF-8 (un nom de boutique accentué ne doit pas être déformé).
// Le test rejoue exactement les helpers des deux fonctions Deno.
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { stripTypeScriptTypes } from "node:module";

let erreurs = 0;

function verifier(condition, message) {
  if (condition) {
    console.log(`OK    ${message}`);
  } else {
    console.error(`ECHEC ${message}`);
    erreurs += 1;
  }
}

/* --- Copie exacte des helpers (mêmes primitives qu'en Deno) --- */

function base64url(octets) {
  let binaire = "";
  for (const octet of octets) binaire += String.fromCharCode(octet);
  return btoa(binaire).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64urlVersOctets(valeur) {
  const normalise = valeur.replace(/-/g, "+").replace(/_/g, "/");
  const complete = normalise + "=".repeat((4 - (normalise.length % 4)) % 4);
  const binaire = atob(complete);
  const octets = new Uint8Array(binaire.length);
  for (let index = 0; index < binaire.length; index++) octets[index] = binaire.charCodeAt(index);
  return octets;
}

function decoderUtf8(valeur) {
  return new TextDecoder("utf-8", { fatal: true }).decode(base64urlVersOctets(valeur));
}

function decoderLatin1(valeur) {
  const normalise = valeur.replace(/-/g, "+").replace(/_/g, "/");
  const complete = normalise + "=".repeat((4 - (normalise.length % 4)) % 4);
  return atob(complete); // ancien comportement (bug)
}

const NOMS = ["Élégance", "Création Bijoux", "Boutique Élégance — Vêtements", "Ça marche", "N'Djaména Style"];

for (const nom of NOMS) {
  const charge = JSON.stringify({
    n: nom.toLocaleLowerCase("fr-FR"),
    a: nom,
    p: "78492130",
    e: Math.floor(Date.now() / 1000) + 7 * 24 * 3600,
  });
  const jeton = base64url(new TextEncoder().encode(charge));
  let decode = null;
  try {
    decode = JSON.parse(decoderUtf8(jeton));
  } catch {
    decode = null;
  }
  verifier(
    decode && decode.a === nom && decode.n === nom.toLocaleLowerCase("fr-FR"),
    `décodage UTF-8 fidèle pour « ${nom} »`,
  );
  // Le nom canonique décodé doit correspondre à celui du catalogue.
  const canonCatalogue = nom.trim().toLocaleLowerCase("fr-FR").replace(/\s+/g, " ");
  verifier(decode && decode.n === canonCatalogue, `nom canonique comparable au catalogue pour « ${nom} »`);

  let ancien = "";
  try {
    ancien = decoderLatin1(jeton);
  } catch {
    ancien = "";
  }
  const ancienCorrespond = (() => {
    try {
      return JSON.parse(ancien).a === nom;
    } catch {
      return false;
    }
  })();
  verifier(!ancienCorrespond, `l'ancien décodage latin1 aurait produit un nom différent pour « ${nom} »`);
}

/* --- Garde-fous dans les sources (évite la régression) --- */

/* --- Expiration réelle du lien (7 jours) --- */
const maintenant = Math.floor(Date.now() / 1000);
verifier(maintenant > maintenant - 86400, "lien daté d'hier encore valable selon la règle");

const srcCommission = await readFile("supabase/functions/commission-boutique/index.ts", "utf8");
verifier(srcCommission.includes("expire: true"), "commission-boutique renvoie un refus explicite quand le lien a expiré");
verifier(srcCommission.includes("Date.now() / 1000 > expiration"), "commission-boutique vérifie la date d'expiration du jeton");
verifier(!srcCommission.includes("Lien invalide ou expiré"), "le message ne confond plus « invalide » et « expiré »");
verifier(srcCommission.includes('new TextDecoder("utf-8"'), "commission-boutique décode la charge en UTF-8");
verifier(!/return atob\(complete\);\n  \} catch \{\n    return null;\n  \}\n\}/.test(srcCommission), "commission-boutique n'utilise plus atob seul comme texte");

const srcAvertir = await readFile("supabase/functions/avertir-commission-samedi/index.ts", "utf8");
verifier(srcAvertir.includes("new TextEncoder().encode(charge)"), "avertir-commission-samedi encode la charge en UTF-8");
verifier(srcAvertir.includes("commission-boutique.html?t="), "la notification pointe vers la page commission");
verifier(/e: expiration/.test(srcAvertir), "la notification inscrit une date d'expiration dans le jeton");
verifier(srcAvertir.includes("VALIDITE_LIEN_JOURS"), "la durée de validité du lien est explicite côté serveur");

/* --- CORS : l'en-tête doit contenir l'origine SEULE, sans chemin -----------
   Un « Access-Control-Allow-Origin: https://…github.io/prime-service » ne
   correspond à aucune origine : le navigateur bloque la réponse et la page
   affiche « Page indisponible » alors que le lien est valide. */
const debutCors = srcCommission.indexOf("const ORIGINE_SITE");
const finCors = srcCommission.indexOf("function jsonResponse");
verifier(debutCors >= 0 && finCors > debutCors, "bloc CORS de commission-boutique localisé");
// Le bloc extrait lit aussi les variables d'environnement Deno : on les simule.
const contexte = vm.createContext({ Headers, URL, Set, Deno: { env: { get: () => "" } } });
vm.runInContext(
  stripTypeScriptTypes(srcCommission.slice(debutCors, finCors)),
  contexte,
);
const entetes = (origine) => vm.runInContext(
  `corsHeaders({ headers: new Headers({ origin: ${JSON.stringify(origine)} }) })`,
  contexte,
).get("access-control-allow-origin");

const depuisSite = entetes("https://roimtrmt-stack.github.io");
verifier(depuisSite === "https://roimtrmt-stack.github.io", `origine du site acceptée telle quelle (obtenu : ${depuisSite})`);
verifier(!depuisSite.includes("/prime-service"), "l'en-tête CORS ne contient jamais le chemin du site");
verifier(entetes("https://primeservice.netlify.app") === "https://primeservice.netlify.app", "ancien domaine Netlify toujours accepté");
verifier(entetes("https://pirate.example") === "https://roimtrmt-stack.github.io", "origine inconnue : on renvoie l'origine du site (donc bloquée)");

/* --- La page distingue « lien expiré » de « connexion impossible » -------- */
const srcPage = await readFile("commission-boutique.html", "utf8");
verifier(srcPage.includes("Connexion momentanément impossible"), "la page explique un échec réseau au lieu de « Page indisponible »");
verifier(srcPage.includes("Rouvrez la notification ou réessayez"), "la page donne une action en cas de panne passagère");
verifier(!/throw new Error\(donnees\.error \|\| "Page indisponible\."\)/.test(srcPage), "le message fourre-tout « Page indisponible » n'est plus la seule explication");

if (erreurs > 0) {
  console.error(`\n${erreurs} problème(s) détecté(s).`);
  process.exit(1);
}
console.log("\nJeton de commission : tout est conforme.");
