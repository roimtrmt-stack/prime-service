-- Commission Prime Service : passage de 8 % à 7 %.
-- Recalcule la commission des articles existants à partir du prix affiché
-- (la commission n'est jamais ajoutée au prix : le prix ne change pas).
-- Règle : 7 % du prix, arrondis au multiple de 100 supérieur, minimum 300 FCFA.
-- Exemples : prix 2000 → 300 │ prix 5000 → 400 │ prix 10000 → 700.
-- Idempotente : relancée, elle ne change plus rien.
update public.produits
set commission = greatest(300, ceil((prix::numeric * 7) / 10000) * 100)::integer
where prix > 0
  and coalesce(commission, -1) <> greatest(300, ceil((prix::numeric * 7) / 10000) * 100)::integer;
