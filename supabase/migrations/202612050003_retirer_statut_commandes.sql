-- Retire le statut des commandes ajouté par 202612050002_statut_commandes.sql.
--
-- La colonne, sa contrainte, son index et la politique UPDATE associée sont
-- supprimés. Les commandes restent enregistrées et la commission est de nouveau
-- calculée sur toutes les commandes, comme avant ce changement.

drop policy if exists "Maj statut commandes admin uniquement" on public.commandes;

drop index if exists public.commandes_statut_created_at_idx;

alter table public.commandes
  drop constraint if exists commandes_statut_valide;

alter table public.commandes
  drop column if exists statut;
