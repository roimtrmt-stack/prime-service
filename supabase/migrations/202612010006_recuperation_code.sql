-- Récupération du code d'une boutique (téléphone perdu, code oublié).
--
-- Le code de secours à six chiffres n'est jamais stocké en clair : seule son
-- empreinte SHA-256 est conservée, avec sa date d'expiration et le compteur
-- d'essais. Il est envoyé par notification push aux appareils de la boutique
-- ou, à défaut, par e-mail de secours. Sans appareil et sans e-mail, aucune
-- preuve de possession n'existe : la récupération est refusée et le
-- propriétaire réinitialise le code depuis l'espace vendeur.
--
-- Table déjà fermée au navigateur (revoke anon/authenticated) : ces colonnes
-- ne sont jamais exposées au client.

alter table public.acces_boutiquiers
  add column if not exists recuperation_hash text,
  add column if not exists recuperation_expire_le timestamp with time zone,
  add column if not exists recuperation_tentatives integer not null default 0,
  add column if not exists recuperation_derniere_demande timestamp with time zone,
  add column if not exists recuperation_jour date,
  add column if not exists recuperation_demandes_jour integer not null default 0;

comment on column public.acces_boutiquiers.recuperation_hash is
  'Empreinte SHA-256 du code de secours en cours (jamais le code en clair)';
comment on column public.acces_boutiquiers.recuperation_expire_le is
  'Fin de validité du code de secours (10 minutes)';
comment on column public.acces_boutiquiers.recuperation_demandes_jour is
  'Nombre de demandes de code de secours sur le jour UTC (3 maximum)';
