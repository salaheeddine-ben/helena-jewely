# Mise en production directe (sans sandbox)

Sans bac à sable, la première vraie écriture dans Jewely est la seule vérification du format. On avance donc par paliers.

## 1. Serveur
0. Le plus rapide : créer le VPS en collant `deploy/cloud-init.yaml` dans le champ « cloud-init / user data ». Tout est installé au premier démarrage ; il reste à remplir `/opt/helena-jewely/.env` puis relancer `./deploy/install.sh`.
1. VPS Ubuntu avec IP fixe (Hetzner / OVH), un sous-domaine (ex. `sync.helenajoy.fr`) pointé vers son IP (enregistrement A).
2. `git clone https://github.com/salaheeddine-ben/helena-jewely && cd helena-jewely`
3. `./deploy/install.sh` : crée `.env`, génère `ADMIN_TOKEN` et `JEWELY_WEBHOOK_URL_TOKEN`, affiche l'IP à faire autoriser par Jewely.

## 2. `.env` de production
`JEWELY_BASE_URL`, `JEWELY_API_TOKEN` (production), `JEWELY_WEB_SALE_POINT_ID`, `JEWELY_OPERATOR_ID`, `JEWELY_PAYMENT_OPTION_ID`,
`SHOPIFY_CLIENT_ID` / `SHOPIFY_CLIENT_SECRET`, `PUBLIC_URL=https://<sous-domaine>`, `DRY_RUN=true`, `SYNC_PRODUCTS=false`,
`JEWELY_ORDER_MODE=customer_order`.

## 3. Paliers
1. **Lecture seule** (`DRY_RUN=true`) : `npm run discover` puis une vraie commande Shopify. Le log montre les corps qui seraient envoyés : vérifier les montants (centimes / euros), la TVA, le `externalId` `#numéro`.
2. **Rejeu** : `npm run replay-order -- "#1418"` passe une vraie commande dans l'import sans rien écrire (le dry-run a sa propre base, `connector-dryrun.sqlite`).
3. **Première écriture réelle** : `DRY_RUN=false`, `docker compose up -d connector`, puis `npm run setup:webhooks` (en dry-run il ne crée rien). À partir de là, toute commande payée part dans Jewely. Une seule commande de test d'un petit montant. Contrôler dans Jewely : client, paiement (montant exact), commande client, statut « à traiter ». Si Jewely refuse la commande (422), passer `JEWELY_ORDER_FORMAT=order_entries`.
4. **Régime normal** : surveiller `GET /admin/status` (Bearer `ADMIN_TOKEN`) les premiers jours ; jobs en échec → `POST /admin/retry-dead`. Page de suivi : `<PUBLIC_URL>/suivi` (`DASHBOARD_PASSWORD`). Brancher une surveillance externe sur `/health/jobs` (503 = commande bloquée ou contrôle en échec).

## 4. Rollback
`DRY_RUN=true` dans `.env`, puis `docker compose up -d connector`, coupe toute écriture. **Pas `restart`** : il ne relit pas `.env`. Les enregistrements créés par erreur se corrigent dans Jewely (le `externalId` empêche les doublons).

## Shopify authentication when the app is in another organisation than the store

Custom-distribution app (created in the agency organisation, installed on a store owned by the client): the client
credentials grant is refused with `shop_not_permitted`. Use the authorization code grant instead:

1. In the Dev Dashboard, app settings: tick "Use legacy install flow" and set the redirect URL to
   `https://<PUBLIC_URL>/auth/callback`; publish a new version.
2. Start the connector (`DRY_RUN=true` is enough, the Jewely IDs may still be missing).
3. Install (or uninstall then reinstall) the app on the store from its install link. Shopify first opens the App URL (`/`),
   where the connector starts the OAuth authorization (redirect to the shop's `/admin/oauth/authorize`); after the merchant
   approves, Shopify redirects to `/auth/callback`; the connector checks the signature, exchanges the code and stores the offline token in
   `data/shopify-token.json` (mode 600). `/admin/status` then shows `shopifyAuth: offline token (installed)`.
4. The app IP allowlist (Dev Dashboard) must contain the server IP.
