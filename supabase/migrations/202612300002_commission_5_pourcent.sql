-- Commission Prime Service : passage de 7 % à 5 %.
-- Recalcule la commission des articles existants à partir du prix affiché
-- (la commission n'est jamais ajoutée au prix : le prix ne change pas).
-- Règle : 5 % du prix, arrondis au multiple de 100 supérieur, minimum 100 FCFA.
-- Exemples : prix 1000 → 100 │ prix 2000 → 100 │ prix 5000 → 300 │ prix 10000 → 500.
-- Idempotente : relancée, elle ne change plus rien.
update public.produits
set commission = greatest(100, ceil((prix::numeric * 5) / 10000) * 100)::integer
where prix > 0
  and coalesce(commission, -1) <> greatest(100, ceil((prix::numeric * 5) / 10000) * 100)::integer;
