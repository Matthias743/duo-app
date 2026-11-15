# Duo

Messagerie privée pour deux personnes, chiffrée de bout en bout.

Texte, photos, vidéos courtes, messages vocaux et fichiers, story de 24 h,
flammes, réactions, galerie privée. Le serveur ne voit jamais un message en
clair : tout est chiffré sur le téléphone avant de partir.

## Comment c'est construit

| Partie | Rôle | Où |
|---|---|---|
| L'app | Interface et chiffrement, sans dépendance ni outil de build | `app/` sur GitHub Pages |
| Le relais | Stocke et transmet du contenu déjà chiffré | Supabase (`supabase/schema.sql`) |
| Le relais de test | Même rôle, sur l'ordinateur, pour développer | `server/relay.py` |

### Le chiffrement

- Chaque appareil a sa paire de clés ECDH P-256, créée et gardée sur l'appareil.
- La clé de conversation combine l'échange de clés des deux appareils et un
  mot de passe commun choisi à deux. Il faut les deux pour lire quoi que ce soit.
- Messages et fichiers : AES-GCM 256, IV aléatoire, liés à leur contexte.
- Tout ce qui reste sur l'appareil (clés, galerie, réglages, cache) est chiffré
  par une clé maîtresse, elle-même protégée par le code secret de l'utilisateur.
- Un code de sécurité à comparer de vive voix doit être confirmé avant de
  pouvoir écrire.
- Uniquement WebCrypto, intégré au navigateur. Aucune cryptographie maison.

### Ce que voit le relais

Des identifiants, des clés publiques, des horaires, des tailles et le nombre
d'envois de chacun. Jamais un texte, une photo, un surnom ou une clé.

## Développer

Lancer l'app avec le relais de test :

```bash
python server/relay.py
```

Puis ouvrir http://localhost:8787. Pour jouer la deuxième personne, ouvrir
http://127.0.0.1:8787 dans un autre onglet : les deux adresses ont chacune leur
propre stockage. Le relais utilisé se choisit dans `app/config.js`.

Tests :

```bash
python -m unittest discover -s tests
```

`tests/test_supabase.py` teste le vrai relais en ligne. Il s'exécute tant que
la phase de test n'a pas été refermée par `supabase/lock.sql`.

## Mettre en place le relais Supabase

1. Créer un projet Supabase.
2. Coller `supabase/schema.sql` dans *SQL Editor* et l'exécuter.
3. Reporter l'adresse du projet et sa clé *publishable* dans `app/config.js`.
4. Après les essais, exécuter `supabase/lock.sql` : le relais n'accepte plus
   qu'un seul espace.

La clé *publishable* est faite pour être publique. Elle ne donne accès à aucune
table, seulement aux fonctions `duo_*`, qui vérifient chacune le mot de passe
commun. La clé *secret* ne doit jamais apparaître dans ce dépôt.

## Mise en ligne

- `.github/workflows/deploy.yml` publie `app/` sur GitHub Pages à chaque envoi
  sur `main`.
- `.github/workflows/keepalive.yml` appelle le relais deux fois par semaine
  pour que Supabase ne le mette pas en pause.

## Organisation

```
app/            l'application
  main.js       discussion et interface
  crypto.js     tout le chiffrement
  store.js      stockage chiffré sur l'appareil
  api.js        choix du relais (local ou Supabase)
  camera.js     appareil photo, vidéo courte
  editor.js     légende, dessin, filtres
supabase/       relais en ligne (SQL)
server/         relais de test local
tests/          tests automatiques des deux relais
tools/          génération des icônes
```
