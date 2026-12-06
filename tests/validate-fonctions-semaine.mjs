import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import vm from "node:vm";
import { stripTypeScriptTypes } from "node:module";

/* Vérification comportementale (pas seulement structurelle) des fonctions
   pures ajoutées : calcul de la semaine de commission et courbe de croissance
   côté navigateur, masquage d'e-mail côté serveur. */

const racine = new URL("..", import.meta.url);
const lire = (nom) => readFile(new URL(nom, racine), "utf8");

const page = await lire("index.html");
const serveur = await lire("supabase/functions/acces-boutiquier/index.ts");

function extraire(source, debut, fin) {
  const a = source.indexOf(debut);
  const b = source.indexOf(fin, a + 1);
  assert.ok(a >= 0 && b > a, `extrait introuvable : ${debut}`);
  return source.slice(a, b);
}

const blocSemaines =
  extraire(page, "function debutSemaineCommission(", "function ouvrirCommissionsSemaine(") +
  extraire(page, "function semainesCroissance(", "function svgCroissance(");
const blocEmail = stripTypeScriptTypes(
  extraire(serveur, "function masquerEmail(", "function masquerTelephone("),
);

const contexte = vm.createContext({ Date, Math, Number, String, assert });
vm.runInContext(`${blocSemaines}\n${blocEmail}`, contexte);

// --- Semaine de collecte : dimanche → samedi --------------------------------
const dimanche = vm.runInContext("debutSemaineCommission(new Date(Date.UTC(2026, 11, 2, 15, 30)))", contexte);
assert.equal(dimanche.getUTCDay(), 0, "le cycle doit commencer un dimanche");
assert.equal(vm.runInContext("cleJourCommission(debutSemaineCommission(new Date(Date.UTC(2026, 11, 2))) )", contexte), "2026-11-29");
assert.equal(vm.runInContext("cleJourCommission(debutSemaineCommission(new Date(Date.UTC(2026, 11, 5))) )", contexte), "2026-11-29");
assert.equal(vm.runInContext("cleJourCommission(debutSemaineCommission(new Date(Date.UTC(2026, 11, 6))) )", contexte), "2026-12-06");

// --- Courbe de croissance : 8 semaines, commandes bien réparties -----------
// Dates relatives à la semaine de commission en cours : le test doit passer
// n'importe quel jour de la semaine (le dimanche, la semaine courante vient
// de commencer et les dates fixes tombaient dans la semaine précédente).
const debutSemaineCourante = vm.runInContext("debutSemaineCommission(new Date())", contexte);
const jourDeLaSemaine = (decalage) =>
  new Date(debutSemaineCourante.getTime() + decalage * 86_400_000).toISOString();

const semaines = vm.runInContext(`
  semainesCroissance([
    { created_at: "${jourDeLaSemaine(2)}", articles: [{ commission: 800, quantite: 2 }] },
    { created_at: "${jourDeLaSemaine(1)}", articles: [{ commission: 400, quantite: 1 }] },
    { created_at: "${jourDeLaSemaine(-6)}", articles: [{ commission: 300, quantite: 3 }] },
    { created_at: "2025-01-01T09:00:00Z", articles: [{ commission: 900, quantite: 1 }] },
    { created_at: "date invalide", articles: [] },
  ])
`, contexte);
assert.equal(semaines.length, 8);
const cleCourante = vm.runInContext("cleJourCommission(debutSemaineCommission(new Date()))", contexte);
const courante = semaines[semaines.length - 1];
assert.equal(courante.cle, cleCourante, "la dernière semaine doit être la semaine en cours");
assert.equal(courante.commandes, 2, "les commandes de la semaine en cours doivent être comptées");
assert.equal(courante.commission, 2000, "commission = 800×2 + 400×1");
const precedente = semaines[semaines.length - 2];
assert.equal(precedente.commandes, 1);
assert.equal(precedente.commission, 900, "commission = 300×3");
assert.equal(
  semaines.reduce((somme, semaine) => somme + semaine.commandes, 0),
  3,
  "une commande hors des 8 semaines (ou invalide) ne doit pas être comptée",
);

// --- Masquage de l'e-mail de secours ---------------------------------------
const masque = vm.runInContext('masquerEmail("boutique.kadi@gmail.com")', contexte);
assert.match(masque, /^bo•{11}@gmail\.com$/, `masque inattendu : ${masque}`);
assert.equal(vm.runInContext('masquerEmail("ab@x.ml")', contexte), "ab••@x.ml");
assert.equal(vm.runInContext('masquerEmail("invalide")', contexte), "");

console.log("OK: semaine de commission, courbe de croissance et masquage e-mail vérifiés");
