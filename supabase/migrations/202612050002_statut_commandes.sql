-- Statut des commandes : « à livrer », « livrée », « annulée ».
--
-- La commission due n'est comptée QUE sur les commandes livrées : une vente
-- qui n'a pas eu lieu (panier abandonné, client qui ne paie pas, livraison
-- annulée) ne doit jamais être facturée à la boutique.
--
-- Les commandes déjà enregistrées passent en « à livrer » : elles restent
-- visibles, mais ne créent aucune commission tant que l'administrateur ne les
-- marque pas comme livrées.

alter table public.commandes
  add column if not exists statut text not null default 'a_livrer';

alter table public.commandes
  drop constraint if exists commandes_statut_valide;

alter table public.commandes
  add constraint commandes_statut_valide
  check (statut in ('a_livrer', 'livree', 'annulee'));

create index if not exists commandes_statut_created_at_idx
  on public.commandes (statut, created_at desc);

comment on column public.commandes.statut is
  'a_livrer = commande reçue, livree = vente réalisée (seule à générer une commission), annulee = vente abandonnée.';

-- Le statut ne peut être changé que par le compte administrateur connecté
-- (même règle que la suppression et la lecture des commandes).
drop policy if exists "Maj statut commandes admin uniquement" on public.commandes;
create policy "Maj statut commandes admin uniquement"
  on public.commandes
  for update
  to authenticated
  using (lower(coalesce(auth.jwt() ->> 'email', '')) = 'roimtrmt@gmail.com')
  with check (lower(coalesce(auth.jwt() ->> 'email', '')) = 'roimtrmt@gmail.com');

grant update on public.commandes to authenticated;
