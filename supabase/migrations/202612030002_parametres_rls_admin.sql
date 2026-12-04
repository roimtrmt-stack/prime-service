begin;

-- Sécurité : la table « parametres » (pause du site, catégories masquées)
-- était modifiable avec la clé publique anon, comme l'étaient les produits
-- avant la migration 202611160001. La clé anon étant publique dans le site,
-- n'importe quel visiteur pouvait mettre le site en pause ou masquer des
-- rayons.
--
-- Lecture : publique (l'état de pause et les catégories masquées sont lus par
-- tous les visiteurs, y compris en temps réel).
-- Écriture : réservée à l'administrateur connecté, même règle que produits et
-- boutiques_bloquees (email du propriétaire dans le jeton).
-- Les Edge Functions en service_role ne sont pas concernées par la RLS.

alter table public.parametres enable row level security;

-- Repart d'une base saine : retire toutes les politiques existantes de la
-- table, y compris d'éventuelles politiques publiques d'écriture.
do $$
declare
  politique record;
begin
  for politique in
    select policyname
    from pg_policies
    where schemaname = 'public' and tablename = 'parametres'
  loop
    execute format('drop policy if exists %I on public.parametres', politique.policyname);
  end loop;
end $$;

create policy "Lecture publique des parametres"
  on public.parametres
  for select
  to anon, authenticated
  using (true);

create policy "Administrateur gere les parametres"
  on public.parametres
  for all
  to authenticated
  using (lower(coalesce(auth.jwt() ->> 'email', '')) = 'roimtrmt@gmail.com')
  with check (lower(coalesce(auth.jwt() ->> 'email', '')) = 'roimtrmt@gmail.com');

-- Défense supplémentaire au niveau des privilèges : la clé publique ne peut
-- plus écrire, même si une politique publique était recréée par erreur.
revoke insert, update, delete on public.parametres from anon;

commit;
