// Accès au relais. Tout ce qui passe ici est déjà chiffré.
// Deux relais possibles, choisis dans config.js : le relais local de test,
// ou Supabase en ligne. Le reste de l'app ne voit pas la différence.

import { BACKEND } from './config.js';
import * as local from './api-local.js';
import * as supabase from './api-supabase.js';

const impl = BACKEND === 'supabase' ? supabase : local;

export const MAX_FILE = impl.MAX_FILE; // taille maximale d'un fichier, en octets
export const setAuth = impl.setAuth;
export const join = impl.join;
export const fetchMessages = impl.fetchMessages;
export const postMessage = impl.postMessage;
export const deleteMessage = impl.deleteMessage;
export const resetPeer = impl.resetPeer;
export const postState = impl.postState;
export const putBlob = impl.putBlob;
export const getBlob = impl.getBlob;
