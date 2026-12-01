#!/usr/bin/env node
/* Applique les migrations SQL du dépôt au projet Supabase via l'API de
   gestion (POST /v1/projects/{ref}/database/migrations), qui exécute chaque
   fichier dans une transaction et l'enregistre dans l'historique des
   migrations — exactement ce que fait « supabase db push ».

   Le jeton n'est JAMAIS écrit ici : il est lu dans la variable
   d'environnement SUPABASE_ACCESS_TOKEN.

   Usage :
     SUPABASE_ACCESS_TOKEN=... node scripts/appliquer-migrations.mjs
     ... node scripts/appliquer-migrations.mjs --seulement 202612010001
*/

import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const racine = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dossierMigrations = path.join(racine, "supabase", "migrations");

const jeton = (process.env.SUPABASE_ACCESS_TOKEN || "").trim();
if (!jeton) {
  console.error("SUPABASE_ACCESS_TOKEN manquant : impossible d'appeler l'API de gestion.");
  process.exit(2);
}

const config = await readFile(path.join(racine, "supabase", "config.toml"), "utf8");
const projet = (config.match(/project_id\s*=\s*"([^"]+)"/) || [])[1];
if (!projet) {
  console.error("project_id introuvable dans supabase/config.toml");
  process.exit(2);
}

const filtre = process.argv.includes("--seulement")
  ? process.argv[process.argv.indexOf("--seulement") + 1]
  : "";

const fichiers = (await readdir(dossierMigrations))
  .filter((nom) => nom.endsWith(".sql"))
  .filter((nom) => (filtre ? nom.startsWith(filtre) : true))
  .sort();

if (fichiers.length === 0) {
  console.error("Aucune migration à appliquer.");
  process.exit(2);
}

let echecs = 0;
for (const nom of fichiers) {
  const sql = await readFile(path.join(dossierMigrations, nom), "utf8");
  const reponse = await fetch(`https://api.supabase.com/v1/projects/${projet}/database/migrations`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${jeton}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: nom.replace(/\.sql$/, ""), query: sql }),
  });
  const texte = await reponse.text();
  if (reponse.ok) {
    console.log(`OK    ${nom}`);
  } else {
    echecs += 1;
    console.error(`ECHEC ${nom} — HTTP ${reponse.status} ${texte.slice(0, 400)}`);
    // Une migration en échec peut rendre les suivantes incohérentes : on s'arrête.
    break;
  }
}

if (echecs > 0) {
  console.error(`\n${echecs} migration(s) en échec — rien d'autre n'a été appliqué.`);
  process.exit(1);
}
console.log("\nMigrations appliquées.");
