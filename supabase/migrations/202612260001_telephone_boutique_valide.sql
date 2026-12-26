-- Empêche la publication d'articles avec un faux numéro de boutique
-- (ex. 0000000000) : un numéro portable malien valide est exigé pour que les
-- notifications de commande et les SMS arrivent toujours.
-- Un numéro valide comporte 8 chiffres (avec ou sans préfixe +223), commence
-- par 5, 6, 7, 8 ou 9 (portables maliens) et n'est pas une suite de chiffres
-- identiques (00000000, 77777777...). Les lignes déjà en base ne sont pas
-- modifiées : seules les nouvelles publications et les changements de numéro
-- sont contrôlés.

create or replace function public.numero_malien_valide(valeur text)
returns boolean
language plpgsql
immutable
as $$
declare
  chiffres text;
  national text;
begin
  chiffres := regexp_replace(coalesce(valeur, ''), '\D', '', 'g');
  if length(chiffres) = 11 and left(chiffres, 3) = '223' then
    national := substr(chiffres, 4);
  else
    national := chiffres;
  end if;
  if length(national) <> 8 then
    return false;
  end if;
  if left(national, 1) not in ('5', '6', '7', '8', '9') then
    return false;
  end if;
  if national = repeat(left(national, 1), 8) then
    return false;
  end if;
  return true;
end;
$$;

create or replace function public.verifier_numero_boutique_article()
returns trigger
language plpgsql
as $$
declare
  numero text;
begin
  numero := coalesce(nullif(btrim(new.telephone_boutique), ''), nullif(btrim(new.telephone), ''));
  if not public.numero_malien_valide(numero) then
    raise exception 'Numéro de boutique invalide : entrez un numéro portable malien à 8 chiffres (ex : 76 12 34 56).'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

drop trigger if exists produits_verifier_numero_boutique on public.produits;
create trigger produits_verifier_numero_boutique
before insert or update of telephone_boutique, telephone on public.produits
for each row execute function public.verifier_numero_boutique_article();

comment on function public.numero_malien_valide(text) is
  'Vrai si le texte contient un numéro portable malien valide à 8 chiffres (préfixe +223 accepté).';
comment on function public.verifier_numero_boutique_article() is
  'Refuse la publication ou le changement de numéro de boutique avec un faux numéro (ex. 0000000000).';
