-- Contrôle quotidien des boutiques injoignables.
--
-- Une boutique sans appareil push et sans e-mail ne reçoit jamais l'avis
-- d'une commande. Le job appelle la fonction alerte-boutique-injoignable qui
-- prévient le propriétaire sur Discord, avec le nombre de commandes non
-- délivrées de la semaine (depuis lundi).
--
-- La table sert de verrou : une seule alerte par jour, même si l'appel est
-- répété (le point d'entrée accepte la clé publishable, comme les autres
-- tâches planifiées). Écriture réservée au serveur : la RLS est active et
-- aucune politique n'est créée.

create table if not exists public.alertes_quotidiennes (
  cle text primary key,
  derniere_envoi date not null,
  maj_le timestamp with time zone not null default now()
);

alter table public.alertes_quotidiennes enable row level security;

comment on table public.alertes_quotidiennes is
  'Verrou des alertes quotidiennes (une par jour et par cle). Écrit et lu uniquement par les Edge Functions en service_role.';

-- 08:00 à Bamako (UTC+0) : avant l'ouverture des boutiques, donc le
-- propriétaire a le temps de réparer le canal avant les premières commandes.
do $$
begin
  perform cron.unschedule('alerter-boutiques-injoignables');
exception
  when others then null;
end $$;

select cron.schedule(
  'alerter-boutiques-injoignables',
  '0 8 * * *',
  $$
    select net.http_post(
      url := 'https://kfxalpvbtbvkncztjwzc.supabase.co/functions/v1/alerte-boutique-injoignable',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'apikey', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImtmeGFscHZidGJ2a25jenRqd3pjIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQxNTE2MDgsImV4cCI6MjA5OTcyNzYwOH0.bO1aExLXi1XTCNPMe98h0BFZrOHSM_bII_4WFX5ZPpg',
        'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImtmeGFscHZidGJ2a25jenRqd3pjIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQxNTE2MDgsImV4cCI6MjA5OTcyNzYwOH0.bO1aExLXi1XTCNPMe98h0BFZrOHSM_bII_4WFX5ZPpg'
      ),
      body := '{}'::jsonb
    );
  $$
);
