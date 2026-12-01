-- Empêche de publier un nouvel article pour une boutique qui ne peut recevoir
-- aucune alerte de commande : sans appareil push et sans e-mail, la commande
-- serait perdue en silence (le client paie, le boutiquier ne sait jamais).
--
-- Portée volontairement limitée aux écritures publiques (rôles anon et
-- authenticated, c'est-à-dire le formulaire « Publier un article » du site).
-- Les écritures serveur (inscription via envoyer-inscription, corrections du
-- catalogue, maintenance) utilisent le rôle service_role et restent permises :
-- l'inscription ne doit jamais être bloquée par cette règle.
--
-- Le contrôle lit abonnements_push et preferences_notification, deux tables
-- fermées à la RLS publique : d'où security definer (search_path figé).

create or replace function public.verifier_canal_boutique_article()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  role_appel text;
  numero text;
begin
  -- Rôle de l'appel REST (PostgREST l'expose dans les revendications JWT).
  -- Absent hors API (migration, dashboard) : on laisse passer.
  role_appel := coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    (nullif(current_setting('request.jwt.claims', true), ''))::jsonb ->> 'role'
  );

  if role_appel is null or role_appel not in ('anon', 'authenticated') then
    return new;
  end if;

  numero := regexp_replace(
    coalesce(nullif(new.telephone_boutique, ''), nullif(new.telephone, ''), ''),
    '\D', '', 'g'
  );
  numero := right(regexp_replace(numero, '^(00223|223)', ''), 8);

  -- Numéro inexploitable : les contrôles habituels du site le refusent déjà,
  -- cette règle ne doit pas devenir une seconde raison d'échec.
  if numero !~ '^\d{8}$' then
    return new;
  end if;

  if exists (
    select 1
    from public.abonnements_push a
    where right(regexp_replace(coalesce(a.telephone_boutique, ''), '\D', '', 'g'), 8) = numero
  ) then
    return new;
  end if;

  if exists (
    select 1
    from public.preferences_notification p
    where right(regexp_replace(coalesce(p.telephone_boutique, ''), '\D', '', 'g'), 8) = numero
      and coalesce(p.email_notification, '') ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]{2,}$'
  ) then
    return new;
  end if;

  raise exception
    'Boutique injoignable : activez les notifications Prime Service sur le téléphone de la boutique, ou enregistrez un e-mail de secours, avant de publier un nouvel article.'
    using errcode = 'check_violation';
end;
$$;

comment on function public.verifier_canal_boutique_article() is
  'Refuse la publication publique d''un article pour une boutique sans appareil push et sans e-mail de secours.';

drop trigger if exists produits_verifier_canal_boutique on public.produits;
create trigger produits_verifier_canal_boutique
before insert on public.produits
for each row execute function public.verifier_canal_boutique_article();
