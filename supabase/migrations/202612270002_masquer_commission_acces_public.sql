-- La commission d'un article (8 %, minimum 300 FCFA) est un montant interne :
-- elle ne doit être lisible que par le propriétaire (espace admin, fonctions
-- serveur) et par le boutiquier (espace « Mes articles »). Les clients ne
-- doivent pas pouvoir la lire, même en interrogeant directement l'API des
-- articles avec la clé publique (rôle anon) ou avec un compte connecté
-- ordinaire (rôle authenticated) : le site n'affiche déjà plus cette colonne.
--
-- On retire la lecture de la table à ces rôles, puis on rend lisibles toutes
-- les colonnes SAUF commission. Les fonctions serveur (service_role) et
-- l'administrateur de la base gardent leur accès complet. Les écritures
-- (insertion, modification, suppression) ne changent pas : les politiques RLS
-- existantes continuent de les contrôler.
revoke select on table public.produits from public, anon, authenticated;
grant select (
  id,
  created_at,
  nom,
  prix,
  categorie_id,
  sous_categorie_id,
  adresse,
  lat,
  lng,
  image_url,
  telephone,
  stock,
  nom_boutique,
  masque,
  telephone_boutique,
  nom_boutiquier
) on table public.produits to anon, authenticated;
