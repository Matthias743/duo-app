-- ============================================================================
-- Duo : fin de la phase de test
--
-- À lancer UNE fois dans Supabase > SQL Editor, après les essais et AVANT de
-- créer votre vrai espace dans l'app.
--
-- 1. Efface tous les espaces créés pendant les essais.
-- 2. Réserve le relais à un seul espace : le prochain créé sera le vôtre, et
--    plus personne ne pourra en ouvrir un autre.
--
-- Attention : si votre vrai espace existe déjà, ce script l'efface aussi.
-- ============================================================================

delete from duo.rooms;
delete from duo.fails;
update duo.config set max_rooms = 1 where id = 1;

select
  (select count(*) from duo.rooms) as espaces_restants,
  (select max_rooms from duo.config where id = 1) as espaces_autorises;
