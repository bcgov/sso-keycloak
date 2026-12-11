# About

This repository contains cron jobs for managing the keycloak instances. It contains three jobs:

- [Remove Inactive IDIR Users](./remove-inactive-idir-users.js): A script to check keycloak users against the IDIR directory, and remove and users that are no longer in the directory.
- [Remove Inactive IDIR-MFA Users](./remove-inactive-idir-mfa-users.js): A script to check keycloak users against the MS Graph directory, and remove and users that are no longer in the directory.

- [Remove DC Users](./remove-dc-users.js): This script removes DC Users to prevent build up, as each authentication creates a unique user in keycloak.

- [Backfill Deleted Custom Realm Users](./backfill-deleted-custom-realm-users.js): A one-off script (see below) that backfills the custom realm cascade cleanup for users whose upstream idir/azureidir account was already deleted before that cascade logic existed.

All jobs run in the tools namespace, and manage the three dev/test/prod environments at once.

## Local Development

1. The jobs integrate with the css-app and the dev/test/prod keycloak instances. To run those locally you can use the docker-compose file in the [sso-requests](https://github.com/bcgov/sso-requests) repository. Run `docker-compose up` from the root of that repository to start them.

1. You will also require a local postgres database running on port 5432. See the [DC helm chart](../../helm/kc-cron-job/templates/cron-remove-dc-users.yaml#L24) and [IDIR helm chart](../../helm/kc-cron-job/templates/cron-remove-inactive-users.yaml#L24) for the relevant migration details in the init container. i.e.:

   - `create database rhsso`
   - `\c rhsso`
   - run the create table command for the script you are using

1. Create a .env file rom .env.example: `cp .env.example .env`.
1. Many of the default values are pre-filled to connect with the docker-compose setup. See below for the remaining values:
   - Add your postgres user and password credentials that can connect to the rhsso database you created
   - The `kc-cron-jon-secret` in the sandbox-tools namespace can be used for the remaining values. Note that you will need to be using the VPN for the bceid webservice callouts to work.

The jobs can then be run locally from the relevant script, either `node remove-inactive-idir-users.js` or `node remove-dc-users.js`. These will connect to the keycloak instances on localhost ports 9080 (dev), 9081 (test), 9082 (prod). You can add dc or idir users to these instances to have them deleted.

**BCeID Webservice vx. Microsoft Entra**: We have previously attempted to move from the webservice to query against the entra graph API. Unfortunately these services are not kept completely in sync so the graph API is not currently usable. The function `checkUserExistsAtEntra` has been kept in case they are synced in the future. If using this function, the environment variables:

```
MS_GRAPH_API_AUTHORITY_DEV=
MS_GRAPH_API_CLIENT_ID_DEV=
MS_GRAPH_API_CLIENT_SECRET_DEV=

MS_GRAPH_API_AUTHORITY_TEST=
MS_GRAPH_API_CLIENT_ID_TEST=
MS_GRAPH_API_CLIENT_SECRET_TEST=

MS_GRAPH_API_AUTHORITY_PROD=
MS_GRAPH_API_CLIENT_ID_PROD=
MS_GRAPH_API_CLIENT_SECRET_PROD=
```

will be required. They are not currently needed.

### Github App for Siteminder Tests

- Navigate to SSO Team's Github account profile settings and create a Github App. Choose `Any account` for this app to be installed.
- Assign `Actions: read, write` permissions
- Install the app on the `bcgov` org and `sso-keycloak` repository
- Generate a private key and save it in the `keys` folder inside root of the crob job repo (`./sso-keycloak/docker/kc-cron-job`) with name `github-siteminder-tests-private-key.pem`

## Deployment

The cron jobs can be redeployed from the [helm chart](../../helm/kc-cron-job/README.md). The repository contains make commands for deploying and upgrading.

The helm chart will deploy both jobs. Code changes merged into dev will deploy a new image which will be pulled for the next run in sandbox. For production the [production github action](../../.github/workflows/publish-kc-cron-production.yml) can be run.

## One-off: Backfill Deleted Custom Realm Users

`remove-inactive-idir-users.js` / `remove-inactive-idir-mfa-users.js` cascade-disable a linked
custom realm user the moment their upstream idir/azureidir account is detected as deleted. That
cascade only fires going forward. `backfill-deleted-custom-realm-users.js` is a one-off script that
backfills this for users whose upstream account was already deleted before the cascade existed.

For each opted-in custom realm (from the realm registry's `/api/users/cleanup` endpoint), it scans
every `federated_identity` link pointing at an idir/azureidir guid, checks each guid directly
against the upstream directory (BCeID webservice / MS Graph), and for guids that no longer exist,
disables the linked custom realm user via the same `disableCustomRealmUser` path the live cron
uses — writing into the same `kc_deleted_idir_users` / `kc_deleted_idir_mfa_users` tracking tables.
No new deletion logic is introduced: the existing cron's sweep stage will hard-delete these users
after the normal retention period, and realm owners are notified the same way.

Because this can scan a large number of realms/users, it tracks progress in a new
`kc_custom_realm_backfill_scans` table (`environment`, `realm`, `scanned_at`), created automatically
on first run. A realm is only marked scanned once it completes without a fatal error, so re-running
the script is safe — already-completed `(environment, realm)` pairs are skipped, and only
interrupted or not-yet-run realms are (re)scanned. To force a realm to be re-scanned, delete its row
from that table.

This script is not deployed via the helm chart (it's meant to be run once). To run it in a cluster,
apply the pre-built Job manifest at
[`k8s/kc-cron-job/backfill-custom-realm-users-job.yaml`](../../k8s/kc-cron-job/backfill-custom-realm-users-job.yaml)
instead of cloning/editing the CronJob by hand. It mirrors the CronJob's pod spec (same
`kc-cron-job-secret` env vars, same table-creation pattern in the init container) with the command
overridden to run this script. Fill in the placeholders noted at the top of the file (job name,
namespace, image tag) for the target cluster, then:

```sh
oc apply -f k8s/kc-cron-job/backfill-custom-realm-users-job.yaml
```

Make sure the deployed `kc-cron-job` image already includes this script (i.e. it has been merged
and published via the normal [publish workflow](../../.github/workflows/publish-image-kc-cron-job.yml))
before applying the Job.
