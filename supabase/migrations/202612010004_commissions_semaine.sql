-- Récapitulatif des commissions de la semaine (espace vendeur).
--
-- Une ligne = une boutique marquée comme ayant payé sa commission pour un
-- cycle de collecte, identifié par le DIMANCHE qui ouvre la semaine (la
-- collecte a lieu le samedi qui la ferme, comme le total affiché dans les
-- notifications de commande).
--
-- Le montant attendu n'est pas stocké : il est recalculé depuis les vraies
-- commandes de la semaine. Seul le paiement est enregistré ici, avec l'heure
-- du marquage, pour distinguer « à verser » de « reçu ».
--
-- Écriture réservée au compte administrateur connecté (session Google
-- Supabase) : aucune autre personne ne peut marquer une commission payée.

create table if not exists public.commissions_semaine_payees (
  nom_cle text not null,
  semaine date not null,
  nom_affiche text,
  montant integer not null default 0,
  commandes integer not null default 0,
  paye_le timestamp with time zone not null default now(),
  primary key (nom_cle, semaine)
);

alter table public.commissions_semaine_payees enable row level security;

drop policy if exists "Administrateur gere les paiements de commission" on public.commissions_semaine_payees;
create policy "Administrateur gere les paiements de commission"
  on public.commissions_semaine_payees
  for all
  to authenticated
  using (lower(coalesce(auth.jwt() ->> 'email', '')) = 'roimtrmt@gmail.com')
  with check (lower(coalesce(auth.jwt() ->> 'email', '')) = 'roimtrmt@gmail.com');

comment on table public.commissions_semaine_payees is
  'Commissions hebdomadaires déjà encaissées, par boutique et par semaine (dimanche d''ouverture). Lecture et écriture réservées à l''administrateur.';
