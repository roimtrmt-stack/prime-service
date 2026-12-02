-- Relances automatiques de commission + suspension progressive des boutiques.
--
-- 1. relances_commission : verrou anti-doublon. Une ligne = une relance déjà
--    envoyée pour une boutique, une semaine de collecte et un créneau
--    (vendredi/samedi 13h, 16h, 18h). La clé primaire rend l'envoi idempotent :
--    même si le cron est appelé plusieurs fois dans le même créneau, la
--    deuxième tentative n'envoie rien.
--
-- 2. boutiques_bloquees : la table existait déjà (blocage manuel depuis
--    l'espace vendeur). On y ajoute le motif et l'origine du blocage, pour
--    distinguer une suspension automatique (commission impayée) d'un blocage
--    décidé à la main. Un paiement ne réactive que les blocages automatiques.
--
-- 3. Cron : relances le vendredi et le samedi à 13h, 16h et 18h (UTC = heure
--    de Bamako), et contrôle de suspension tous les jours à 09h.
--
-- Aucune donnée de commande n'est dupliquée ici : les montants sont toujours
-- recalculés depuis les commandes, comme dans l'espace vendeur.

create table if not exists public.relances_commission (
  nom_cle text not null,
  semaine date not null,
  creneau text not null,
  nom_affiche text,
  montant integer not null default 0,
  canal text,
  envoye_le timestamp with time zone not null default now(),
  primary key (nom_cle, semaine, creneau)
);

alter table public.relances_commission enable row level security;

comment on table public.relances_commission is
  'Verrou anti-doublon des relances automatiques de commission (une par boutique, semaine et créneau). Écrite uniquement par les Edge Functions en service_role.';

-- Table créée ici seulement si elle n'existe pas encore (elle a été créée à la
-- main sur le projet existant) : le reste du bloc ne fait que la compléter.
create table if not exists public.boutiques_bloquees (
  id uuid primary key default gen_random_uuid(),
  nom_boutique text not null unique,
  nom_affiche text,
  telephone_boutique text,
  bloque_le timestamp with time zone not null default now(),
  motif text,
  automatique boolean not null default false
);

alter table public.boutiques_bloquees add column if not exists motif text;
alter table public.boutiques_bloquees add column if not exists automatique boolean not null default false;
alter table public.boutiques_bloquees add column if not exists bloque_le timestamp with time zone not null default now();

alter table public.boutiques_bloquees enable row level security;

-- Lecture publique : le catalogue et la page boutique doivent savoir qu'une
-- boutique est suspendue, même pour un visiteur non connecté.
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'boutiques_bloquees'
      and policyname = 'Lecture publique des boutiques bloquees'
  ) then
    create policy "Lecture publique des boutiques bloquees"
      on public.boutiques_bloquees
      for select
      to anon, authenticated
      using (true);
  end if;
end $$;

-- Écriture réservée à l'administrateur connecté (mêmes règles que les
-- commissions). Les fonctions planifiées passent en service_role et ne sont
-- pas concernées par la RLS.
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'boutiques_bloquees'
      and policyname = 'Administrateur gere les boutiques bloquees'
  ) then
    create policy "Administrateur gere les boutiques bloquees"
      on public.boutiques_bloquees
      for all
      to authenticated
      using (lower(coalesce(auth.jwt() ->> 'email', '')) = 'roimtrmt@gmail.com')
      with check (lower(coalesce(auth.jwt() ->> 'email', '')) = 'roimtrmt@gmail.com');
  end if;
end $$;

comment on table public.boutiques_bloquees is
  'Boutiques suspendues : blocage manuel (automatique = false) ou suspension automatique pour commission impayée après la semaine de grâce (automatique = true).';

-- ---------------------------------------------------------------------------
-- Planification
-- ---------------------------------------------------------------------------

do $$
begin
  perform cron.unschedule('relancer-commissions-commission');
exception
  when others then null;
end $$;

-- Vendredi (5) et samedi (6), à 13h, 16h et 18h UTC.
select cron.schedule(
  'relancer-commissions-commission',
  '0 13,16,18 * * 5,6',
  $$
    select net.http_post(
      url := 'https://kfxalpvbtbvkncztjwzc.supabase.co/functions/v1/relancer-commissions',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'apikey', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImtmeGFscHZidGJ2a25jenRqd3pjIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQxNTE2MDgsImV4cCI6MjA5OTcyNzYwOH0.bO1aExLXi1XTCNPMe98h0BFZrOHSM_bII_4WFX5ZPpg',
        'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImtmeGFscHZidGJ2a25jenRqd3pjIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQxNTE2MDgsImV4cCI6MjA5OTcyNzYwOH0.bO1aExLXi1XTCNPMe98h0BFZrOHSM_bII_4WFX5ZPpg'
      ),
      body := '{"action":"relances"}'::jsonb
    );
  $$
);

do $$
begin
  perform cron.unschedule('suspendre-commissions-impayees');
exception
  when others then null;
end $$;

-- Contrôle quotidien : suspend la publication des boutiques dont une
-- commission reste impayée plus d'une semaine après la collecte (la semaine
-- de grâce est réservée à la confirmation manuelle du paiement).
select cron.schedule(
  'suspendre-commissions-impayees',
  '0 9 * * *',
  $$
    select net.http_post(
      url := 'https://kfxalpvbtbvkncztjwzc.supabase.co/functions/v1/relancer-commissions',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'apikey', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImtmeGFscHZidGJ2a25jenRqd3pjIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQxNTE2MDgsImV4cCI6MjA5OTcyNzYwOH0.bO1aExLXi1XTCNPMe98h0BFZrOHSM_bII_4WFX5ZPpg',
        'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImtmeGFscHZidGJ2a25jenRqd3pjIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQxNTE2MDgsImV4cCI6MjA5OTcyNzYwOH0.bO1aExLXi1XTCNPMe98h0BFZrOHSM_bII_4WFX5ZPpg'
      ),
      body := '{"action":"suspension"}'::jsonb
    );
  $$
);
