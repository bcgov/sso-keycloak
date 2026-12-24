# NVD Keycloak CVE alerts: JSM setup

The [`nvd-keycloak-cves.js`](../nvd-keycloak-cves.js) cron job runs every hour (`0 * * * *`), queries the NVD API for CVEs mentioning "keycloak" that were last modified in the previous 3 hours, keeps those with a CVSS base score >= 4.0 (medium and above), and posts one alert per CVE to Jira Service Management (JSM).

## How it works

- **Stateless:** the job stores nothing. The 3 hour window overlaps the hourly schedule, so a missed or failed run is covered by the next ones.
- **Deduplication:** each alert is sent with `alias` = CVE ID (e.g. `CVE-2026-12345`). While an alert with that alias is open, JSM does not create a new one. It increments the existing alert's count instead. The same CVE therefore does not create multiple alerts across the overlapping runs or when NVD re-modifies the record.
- **Priority and message header:** CVSS >= 9.0 is `[CRITICAL]` / `P5`, 7.0 to 8.9 is `[HIGH]` / `P5`, 4.0 to 6.9 is `[MEDIUM]` / `P5`. The thresholds are `CRITICAL_CVSS_SCORE`, `HIGH_CVSS_SCORE` and `MED_CVSS_SCORE` in `utils/nvd-cves.js`.
- **Unscored CVEs** (NVD "awaiting analysis") are skipped. When NVD scores them the record is modified again, so they alert at that point.
- **Alert cap:** at most 10 alerts are sent per run (`MAX_ALERTS_PER_RUN` in `utils/nvd-cves.js`), highest CVSS first. If more CVEs match, the skipped CVE IDs are logged and posted to Rocket.Chat. Because the window overlaps, skipped CVEs are retried on the next runs only while they are still inside the 3 hour window.
- **Failures:** NVD or JSM errors are posted to Rocket.Chat (`RC_WEBHOOK`) like the other cron jobs and the job exits non-zero.

## 1. Create the JSM integration

1. In Jira, open **Operations** (JSM) for the service project that owns SSO alerts, then **Settings > Integrations**. Alternatively, use the Atlassian admin UI for the team.
2. Select **Add integration**, choose **API**, and name it `NVD Keycloak CVEs`.
3. Assign the **team** that should be notified (the on-call team for SSO).
4. Save and copy the **API key**. Note the integration's endpoint URL. For JSM Operations it is `https://api.atlassian.com/jsm/ops/integration/v2/alerts`.
5. Turn the integration **on**.

## 2. Alert deduplication (required)

JSM only deduplicates on `alias`, which the job always sets. To confirm:

1. Send the same test alert twice with the same alias (see below). Only one alert should exist, with a count of 2.
2. Check the alert policy for the team (**Settings > Alert policies**). Do not add a policy that rewrites or clears the alias.
3. **Auto-close caveat:** deduplication only applies while an alert is open. If a team closes the alert and NVD modifies the same CVE again within 3 hours, a new alert is created. To avoid this, leave the alert open or acknowledged until the CVE is handled.

Optional but recommended policies (**Alert policies**):

Until further notice all alerts have status P5 or informational.

<!-- - Set priority from the payload (already `P1`/`P2`/`P3`), so no override is needed.
- Add a notification rule so `P1` pages immediately and `P2`/`P3` notify by email/chat. -->

## 3. Store the credentials in OpenShift

The values come from the `kc-cron-job-secret` secret, like the other cron job secrets:

| Secret key        | Env var           | Value                          |
| ----------------- | ----------------- | ------------------------------ |
| `jsm-webhook-url` | `JSM_WEBHOOK_URL` | JSM integration endpoint URL   |
| `jsm-api-key`     | `JSM_API_KEY`     | API key of the API integration |

Set the variables and recreate the secret from `helm/kc-cron-job`:

```sh
export JSM_WEBHOOK_URL=
export JSM_API_KEY=
# plus the existing variables, see helm/kc-cron-job/README.md
make kc-cron-job-secret NAMESPACE=<namespace>
```

If the secret already exists, add the keys instead of recreating it:

```sh
oc -n <namespace> patch secret kc-cron-job-secret --type merge \
  -p "{\"stringData\":{\"jsm-webhook-url\":\"$JSM_WEBHOOK_URL\",\"jsm-api-key\":\"$JSM_API_KEY\"}}"
```

## 4. Deploy

The job is enabled with `enableNvdKeycloakCves: true` in `helm/kc-cron-job/values-e4ca1d-tools.yaml` (the other namespaces are disabled). Deploy with the existing `make` targets in `helm/kc-cron-job`.

## 5. Test

Send a test alert (the alias makes repeats deduplicate):

```sh
for i in 1 2; do
  curl -s -X POST "$JSM_WEBHOOK_URL" \
    -H "Authorization: GenieKey $JSM_API_KEY" -H "Content-Type: application/json" \
    -d '{"message":"[TEST] CVE-0000-0000 affects Keycloak","alias":"CVE-0000-0000","priority":"P3"}'
done
```

Expect a single alert with count 2; then close it. To run the job manually in the cluster:

```sh
oc -n <namespace> create job --from=cronjob/kc-cron-job-nvd-keycloak-cves nvd-manual-test
oc -n <namespace> logs job/nvd-manual-test
```

## Notes

- The NVD API is used without an API key. One request per hour is far below the unauthenticated limit, so no NVD key is required. The job retries transient `403/429/5xx` responses up to 3 times.
- The match is a NVD keyword search for "keycloak" in CVE descriptions, so it can include products that merely mention Keycloak. Tighten `keywordSearch` in [`utils/nvd-cves.js`](../utils/nvd-cves.js) if this is too noisy.
