// Réglages de déploiement.
//
// BACKEND :
//   'local'    -> relais de test sur cet ordinateur (python server/relay.py)
//   'supabase' -> relais en ligne
//
// La clé ci-dessous est la clé « publishable » de Supabase. Elle est faite
// pour être publique : elle ne donne accès à aucune table, seulement aux
// fonctions duo_* qui vérifient chacune le mot de passe commun.
// Ne mettez JAMAIS ici la clé « secret » (sb_secret_… ou service_role).

export const BACKEND = 'supabase';
export const SUPABASE_URL = 'https://ijgbimnocbuqmcddrvxg.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_Co--aCFhX6q_NqRk937QgQ_QWFLh_8b';
