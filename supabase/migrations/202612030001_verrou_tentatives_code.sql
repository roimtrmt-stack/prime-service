begin;

-- Verrou temporaire de l'accès boutiquier après 5 codes incorrects.
-- Le compteur d'essais reste la colonne code_tentatives (déjà présente) ;
-- cette colonne mémorise seulement la fin du verrou, afin qu'une connexion
-- légitime redevienne possible dès le délai écoulé (sans réinitialisation).
alter table public.acces_boutiquiers
  add column if not exists code_verrou_jusqua timestamptz;

comment on column public.acces_boutiquiers.code_verrou_jusqua is
  'Fin du verrou temporaire après 5 codes incorrects ; null ou passé = aucune restriction.';

commit;
