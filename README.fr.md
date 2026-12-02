# Restock Alerts : une app Shopify d'alertes « retour en stock », pensée pour la fiabilité

*Version française. La documentation complète est en anglais : [README.md](README.md).*

Un client tombe sur une variante en rupture et laisse son e-mail. Quand le marchand
réapprovisionne, l'app envoie **un seul** e-mail à ce client. Elle reste juste même quand
les webhooks arrivent en double, en retard ou pas du tout, quand le fournisseur d'e-mails
tombe en panne, ou quand les jetons d'accès expirent toutes les heures.

## Ce que fait l'app, en trois flux

1. **Abonnement.** Un bloc de thème (« Notify me ») envoie l'e-mail à l'App Proxy de Shopify.
   Shopify signe la requête, l'app vérifie la signature, valide les données et enregistre l'abonnement.
2. **Retour en stock.** Shopify envoie le webhook `inventory_levels/update`. L'app vérifie la
   signature (HMAC), note l'identifiant du webhook pour ignorer les doublons, met une tâche en file
   d'attente et répond 200 en quelques millisecondes. Un worker relit le stock réel via l'Admin
   GraphQL API, puis envoie un e-mail par abonné, avec une clé d'idempotence.
3. **Checkout.** Une Shopify Function (validation du panier et du checkout) limite le nombre
   d'unités par commande. Quand un produit revient en petite quantité, chaque client alerté a
   donc sa chance.

## Les échecs gérés

| Problème | Ce que fait l'app |
| --- | --- |
| Shopify renvoie le même webhook | Identifiant déjà connu : réponse 200, aucun double traitement |
| 10 mouvements de stock en une seconde | Une seule vérification en attente |
| Webhook en retard ou dans le désordre | Le stock est relu dans l'API, le contenu du webhook ne fait pas foi |
| Webhook jamais reçu | Un rattrapage revérifie toutes les 15 minutes |
| API Shopify saturée (throttling) | Attente calculée à partir du « seau » de coût, puis reprise |
| Fournisseur d'e-mails en panne | 8 essais avec un délai croissant, puis mise de côté (« dead letter ») avec un bouton Réessayer |
| Plantage juste après l'envoi | Même clé d'idempotence : pas de second e-mail |
| Jeton d'accès expiré (1 h) | Renouvelé automatiquement ; le nouveau jeton de renouvellement est enregistré (rotation) |
| Jeton révoqué ou app désinstallée | Boutique marquée « à ré-authentifier » ; reprise dès que le marchand rouvre l'app |

## Lancer le projet

```bash
npm ci
npm test       # 82 tests
npm run demo   # le parcours complet, raconté dans le terminal, sans compte Shopify
```

## Documentation

- [Architecture](docs/ARCHITECTURE.md) : composants, schémas de séquence, modèle de données, choix techniques
- [Gestion des échecs](docs/FAILURE-HANDLING.md) : 25 cas, avec le code et le test associés
- [Contraintes de la plateforme](docs/PLATFORM-CONSTRAINTS.md) : ce que Shopify permet ou impose, et l'effet sur le code
- [Sécurité](docs/SECURITY.md) · [Runbook (diagnostic en production)](docs/RUNBOOK.md) · [Installation](docs/SETUP.md)

## Ma contribution

Projet réalisé seul : architecture, backend, extensions, tests et documentation. Il prolonge une
fonctionnalité de thème « quick add + Notify me » que j'avais construite, dont le formulaire était
seulement simulé côté navigateur. Ce service en est le vrai backend.

Erfero Keoula · Développeur Shopify · [github.com/Erfero](https://github.com/Erfero)
