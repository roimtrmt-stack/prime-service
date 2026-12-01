begin;

-- Code de partage « boutique » :
-- Chaque boutique dispose d'un code alphanumérique de 6 caractères, généré au
-- premier affichage. Il remplace le numéro de téléphone (public dans le
-- catalogue) comme secret d'écriture : modifier un prix, gérer le stock ou
-- supprimer un article exige nom de boutique + code.
--
-- Le code n'est jamais affiché en clair sur le site : il est révélé, sur
-- l'appareil enregistré uniquement, par le bouton « Donne mon code ».
-- Une révélation est limitée à 3 par jour ; l'affichage (et la notification)
-- expire au bout de 30 minutes.
--
-- Un gérant supplémentaire reçoit le code du titulaire et se connecte depuis
-- la page d'inscription (nom + numéro + code).

alter table public.acces_boutiquiers
  add column if not exists code_partage text,
  add column if not exists code_revele_le timestamptz,
  add column if not exists code_visible_jusqua timestamptz,
  add column if not exists code_revele_jour date,
  add column if not exists code_revele_fois integer not null default 0;

comment on column public.acces_boutiquiers.code_partage is
  'Code de partage de la boutique (6 caractères) — lecture service_role uniquement';
comment on column public.acces_boutiquiers.code_revele_jour is
  'Jour (UTC) du compteur de révélations : 3 affichages maximum par jour';
comment on column public.acces_boutiquiers.code_visible_jusqua is
  'Fin de l''affichage du code révélé (30 minutes)';

-- La table reste fermée au navigateur : seul le serveur (service_role) y accède.
alter table public.acces_boutiquiers enable row level security;
revoke all on table public.acces_boutiquiers from anon, authenticated;

commit;
