-- Commission Prime Service : barème « 5 % plafonné » (option B).
-- Règle : 5 % du prix affiché jusqu'à 100 000 FCFA, puis plafond de
-- 5 000 FCFA par article ; arrondie au multiple de 100 supérieur, minimum
-- 100 FCFA. Le prix affiché ne change jamais (la commission n'y est plus
-- ajoutée). Exemples : 10 000 → 500 │ 60 000 → 3 000 │ 100 000 → 5 000 │
-- 200 000 → 5 000 │ 400 000 → 5 000.
-- La courbe (lancement −30 %, fidélité −10 %) s'applique au moment de la
-- commande dans envoyer-commande ; la colonne produits.commission garde la
-- commission de base du barème.
-- Idempotente : relancée, elle ne change plus rien.
update public.produits
set commission = greatest(
  100,
  least(ceil((prix::numeric * 5) / 10000) * 100, 5000)
)::integer
where prix > 0
  and coalesce(commission, -1) <> greatest(
    100,
    least(ceil((prix::numeric * 5) / 10000) * 100, 5000)
  )::integer;
