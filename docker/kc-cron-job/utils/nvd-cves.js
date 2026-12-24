import axios from 'axios';

export const NVD_API_URL = 'https://services.nvd.nist.gov/rest/json/cves/2.0';

export const MED_CVSS_SCORE = 4.0;
export const HIGH_CVSS_SCORE = 7.0;
export const CRITICAL_CVSS_SCORE = 9.0;
export const MAX_ALERTS_PER_RUN = 10;
const PAGE_SIZE = 2000;
const MAX_ATTEMPTS = 3;
const RETRY_STATUSES = new Set([403, 429, 500, 502, 503, 504]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {Date} now - End of the window
 * @param {number} lookbackHours - Size of the window in hours
 * @returns {{start: string, end: string}} - ISO-8601 timestamps accepted by the NVD API
 */
export const getTimeWindow = (now, lookbackHours) => ({
  start: new Date(now.getTime() - lookbackHours * 60 * 60 * 1000).toISOString(),
  end: now.toISOString()
});

/**
 * Highest CVSS base score on a CVE. v4.0/v3.x scores are preferred, v2 is only a fallback
 * for older CVEs. CNA (secondary) and NVD (primary) scores are both considered.
 * @param {object} cve - NVD CVE object
 * @returns {number|null} - Highest base score, or null if the CVE has not been scored yet
 */
export const getMaxCvssScore = (cve) => {
  const metrics = cve?.metrics || {};
  const scores = (keys) =>
    keys.flatMap((key) => (metrics[key] || []).map((m) => m?.cvssData?.baseScore)).filter((s) => typeof s === 'number');

  const modern = scores(['cvssMetricV40', 'cvssMetricV31', 'cvssMetricV30']);
  const found = modern.length > 0 ? modern : scores(['cvssMetricV2']);
  return found.length > 0 ? Math.max(...found) : null;
};

/**
 * @param {number} score - CVSS base score
 * @returns {{label: string, priority: string}} - Severity label and JSM priority for the score
 */
export const getSeverity = (score) => {
  if (score >= CRITICAL_CVSS_SCORE) return { label: 'CRITICAL', priority: 'P5' };
  if (score >= HIGH_CVSS_SCORE) return { label: 'HIGH', priority: 'P5' };
  return { label: 'MEDIUM', priority: 'P5' };
};

/**
 * @param {object} cve - NVD CVE object
 * @returns {boolean} - True if the CVE is a non-rejected CVE scoring at or above the medium score
 */
export const isRelevantCve = (cve) => {
  if (!cve?.id || /^rejected/i.test(cve.vulnStatus || '')) return false;
  const score = getMaxCvssScore(cve);
  return score !== null && score >= MED_CVSS_SCORE;
};

/**
 * Caps the number of alerts per run, keeping the highest scored CVEs first.
 * @param {object[]} cves - Relevant NVD CVE objects
 * @param {number} max - Maximum number of CVEs to keep
 * @returns {{selected: object[], skipped: object[]}}
 */
export const limitAlerts = (cves, max = MAX_ALERTS_PER_RUN) => {
  const sorted = [...cves].sort((a, b) => getMaxCvssScore(b) - getMaxCvssScore(a));
  return { selected: sorted.slice(0, max), skipped: sorted.slice(max) };
};

const getEnglishDescription = (cve) =>
  (cve.descriptions || []).find((d) => d.lang === 'en')?.value || 'No description available.';

/**
 * Builds a JSM alert payload. The CVE ID is used as the alias, which JSM uses to deduplicate:
 * while an alert with the same alias is open, new requests only increment its count.
 * @param {object} cve - NVD CVE object
 * @returns {object} - JSM alert payload
 */
export const buildAlert = (cve) => {
  const score = getMaxCvssScore(cve);
  const { label, priority } = getSeverity(score);
  const url = `https://nvd.nist.gov/vuln/detail/${cve.id}`;
  return {
    message: `[${label}] ${cve.id} (CVSS ${score}) affects Keycloak`.slice(0, 130),
    alias: cve.id,
    description: `${getEnglishDescription(cve)}\n\n${url}`,
    priority,
    source: 'kc-cron-job nvd-keycloak-cves',
    tags: ['keycloak', 'cve', 'nvd'],
    details: {
      cve: cve.id,
      cvssScore: String(score),
      published: cve.published || '',
      lastModified: cve.lastModified || '',
      nvdUrl: url
    }
  };
};

/**
 * Fetches all CVEs mentioning "keycloak" that were modified (or published) within the window.
 * @param {{start: string, end: string}} window - Time window
 * @returns {Promise<object[]>} - NVD CVE objects
 */
export const fetchKeycloakCves = async ({ start, end }) => {
  const cves = [];
  let startIndex = 0;
  let total;

  do {
    const params = {
      keywordSearch: 'keycloak',
      lastModStartDate: start,
      lastModEndDate: end,
      resultsPerPage: PAGE_SIZE,
      startIndex
    };

    let data;
    for (let attempt = 1; ; attempt++) {
      try {
        ({ data } = await axios.get(NVD_API_URL, { params, timeout: 30000 }));
        break;
      } catch (err) {
        if (attempt >= MAX_ATTEMPTS || !RETRY_STATUSES.has(err.response?.status)) throw err;
        await sleep(attempt * 6000);
      }
    }

    total = data.totalResults || 0;
    const vulnerabilities = data.vulnerabilities || [];
    cves.push(...vulnerabilities.map((v) => v.cve));
    startIndex += vulnerabilities.length;
    if (vulnerabilities.length === 0) break;
  } while (startIndex < total);

  return cves;
};

/**
 * @param {object} alert - JSM alert payload
 * @param {string} webhookUrl - JSM integration URL
 * @param {string} apiKey - JSM integration API key
 */
export const sendJsmAlert = async (alert, webhookUrl, apiKey) => {
  await axios.post(webhookUrl, alert, {
    headers: { Authorization: `GenieKey ${apiKey}`, 'Content-Type': 'application/json' },
    timeout: 30000
  });
};
