import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";

/* Rotation du code boutique + journal des modifications (prix et stock).
   Vérifications de structure : ces règles tiennent au serveur (le navigateur
   ne peut pas les contourner), donc elles sont testées dans la fonction. */

const root = new URL("..", import.meta.url);
const read = (name) => readFile(new URL(name, root), "utf8");

const acces = await read("supabase/functions/acces-boutiquier/index.ts");
const page = await read("mes-articles.html");
const migration = await read("supabase/migrations/202612010003_journal_articles.sql");

// --- Rotation du code -------------------------------------------------------
assert.match(acces, /action === "regenerer-code"/);
// Le code actuel est exigé : le numéro de la boutique est public, il ne peut
// pas servir d'autorisation pour invalider le code d'autrui.
assert.match(
  acces,
  /regenerer-code[\s\S]{0,600}?codeFourniValide\(auth\.ligne as Record<string, unknown>, body\.code\)/,
);
// Remplacement immédiat : une seule écriture, le nouveau code remplace l'ancien.
assert.match(acces, /code_partage: code,/);
assert.match(acces, /code_tentatives: 0,/);
assert.match(acces, /const code = genererCodePartage\(\);/);

// --- Journal des modifications ---------------------------------------------
assert.match(acces, /async function journaliser\(/);
assert.match(acces, /from\("journal_articles"\)\.insert\(/);
assert.match(acces, /action === "journal-articles"/);
assert.match(acces, /type: "prix"/);
assert.match(acces, /type: "stock"/);
// Journalisation seulement quand la valeur change réellement.
assert.match(acces, /Number\(produit\.prix\) !== Number\(changements\.prix\)/);
assert.match(acces, /Number\(produit\.stock\) !== Number\(changements\.stock\)/);
// Jamais bloquant : une erreur de journal ne fait pas échouer l'enregistrement.
assert.match(acces, /\[journal\] enregistrement impossible/);
// La purge admin efface aussi le journal de la boutique.
assert.match(acces, /purger\("journal_articles", "nom_cle"/);

assert.match(migration, /create table if not exists public\.journal_articles/);
assert.match(migration, /ancienne_valeur text/);
assert.match(migration, /nouvelle_valeur text/);
assert.match(migration, /enable row level security/);
assert.doesNotMatch(migration, /create policy/i);

// --- Interface boutiquier ---------------------------------------------------
const scripts = [...page.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
assert.ok(scripts.length > 0, "mes-articles.html : aucun script inline trouvé");
for (const [index, script] of scripts.entries()) {
  try {
    Function(script); // eslint-disable-line no-new-func
  } catch (error) {
    throw new Error(`mes-articles.html, script inline #${index + 1}: ${error.message}`);
  }
}

assert.match(page, /id="btnRegenerer"/);
assert.match(page, /onclick="regenererCode\(\)"/);
assert.match(page, /window\.regenererCode = regenererCode;/);
assert.match(page, /action:"regenerer-code"/);
assert.match(page, /L'ancien code cesse de fonctionner immédiatement/);
assert.match(page, /id="listeJournal"/);
assert.match(page, /action:"journal-articles"/);
assert.match(page, /function dessinerJournal\(/);
// Le journal se met à jour après un enregistrement de prix ou de stock.
assert.match(page, /majEtiquette\(bloc, article\);[\s\S]{0,400}?chargerJournal\(\);/);
assert.match(page, /toLocaleTimeString\("fr-FR", \{ hour:"2-digit", minute:"2-digit" \}\)/);

console.log("OK: rotation du code (ancien invalide aussitôt) et journal des modifications vérifiés");
