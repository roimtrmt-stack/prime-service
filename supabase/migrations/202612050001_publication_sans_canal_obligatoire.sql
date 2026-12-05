-- Publication ouverte à toutes les boutiques.
--
-- La règle du 1er décembre 2026 (202612010002_bloquer_publication_sans_canal)
-- refusait tout nouvel article quand le numéro de la boutique n'avait ni
-- appareil push ni e-mail enregistré. Elle bloquait donc la publication depuis
-- un appareil inconnu (nouveau téléphone, navigateur sans notifications), alors
-- que publier doit rester possible pour toute boutique qui a des articles à
-- vendre.
--
-- Les boutiques qui ne peuvent recevoir aucune alerte restent signalées par le
-- contrôle quotidien « boutiques injoignables »
-- (202612010001_alerte_boutiques_injoignables.sql) : on informe, on ne bloque
-- plus. La fonction verifier_canal_boutique_article() est conservée pour
-- pouvoir réactiver la règle sans la réécrire.

drop trigger if exists produits_verifier_canal_boutique on public.produits;

comment on function public.verifier_canal_boutique_article() is
  'Contrôle historique du canal d''alerte d''une boutique. Non attaché à la table produits depuis le 05/12/2026 : la publication n''est plus bloquée.';
