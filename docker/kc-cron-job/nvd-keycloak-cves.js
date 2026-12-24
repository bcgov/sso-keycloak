import dotenv from 'dotenv';
import { sendRcNotification, sanitizeError } from './helpers.js';
import {
  getTimeWindow,
  fetchKeycloakCves,
  isRelevantCve,
  limitAlerts,
  buildAlert,
  sendJsmAlert,
  MAX_ALERTS_PER_RUN,
  MED_CVSS_SCORE
} from './utils/nvd-cves.js';

dotenv.config();

// The job runs hourly but looks back 3 hours so a missed or failed run is covered by the next ones.
// It is stateless: repeated CVEs are deduplicated by JSM using the CVE ID as the alert alias.
// LOOKBACK_HOURS can be set to override the window, e.g. for local testing.
const parsedLookback = Number(process.env.LOOKBACK_HOURS);
const LOOKBACK_HOURS = parsedLookback > 0 ? parsedLookback : 3;

async function main() {
  console.info('Starting nvd-keycloak-cves');
  const webhookUrl = process.env.JSM_WEBHOOK_URL;
  const apiKey = process.env.JSM_API_KEY;

  try {
    if (!webhookUrl || !apiKey) throw new Error('JSM_WEBHOOK_URL and JSM_API_KEY are required');

    const window = getTimeWindow(new Date(), LOOKBACK_HOURS);
    console.info(`Checking NVD for Keycloak CVEs modified between ${window.start} and ${window.end}`);

    const cves = await fetchKeycloakCves(window);
    const relevant = cves.filter(isRelevantCve);
    console.info(`Found ${cves.length} CVEs, ${relevant.length} with CVSS >= ${MED_CVSS_SCORE}`);

    const { selected, skipped } = limitAlerts(relevant);
    if (skipped.length > 0) {
      const skippedIds = skipped.map((cve) => cve.id).join(', ');
      console.warn(`Alert limit of ${MAX_ALERTS_PER_RUN} reached, not sending alerts for: ${skippedIds}`);
      await sendRcNotification(
        'nvd-keycloak-cves',
        `**Alert limit of ${MAX_ALERTS_PER_RUN} reached.** No JSM alerts were sent for: ${skippedIds}`,
        true
      );
    }

    const failures = [];
    for (const cve of selected) {
      try {
        await sendJsmAlert(buildAlert(cve), webhookUrl, apiKey);
        console.info(`Sent alert for ${cve.id}`);
      } catch (err) {
        // The JSM URL/key must not be logged, so only log sanitized errors.
        console.error(`Failed to send alert for ${cve.id}`, sanitizeError(err));
        failures.push(cve.id);
      }
    }

    if (failures.length > 0) throw new Error(`Failed to create JSM alerts for: ${failures.join(', ')}`);
    console.info('Completed');
  } catch (err) {
    console.error(sanitizeError(err));
    await sendRcNotification('nvd-keycloak-cves', `**${err.message || err}**`, true);
    process.exitCode = 1;
  }
}

await main();
