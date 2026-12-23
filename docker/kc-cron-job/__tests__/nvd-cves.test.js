import { vi, expect, describe, it, beforeEach } from 'vitest';
import axios from 'axios';
import {
  getTimeWindow,
  getMaxCvssScore,
  isRelevantCve,
  buildAlert,
  fetchKeycloakCves,
  limitAlerts
} from '../utils/nvd-cves.js';

vi.mock('axios');

const cve = (overrides = {}) => ({
  id: 'CVE-2026-0001',
  vulnStatus: 'Analyzed',
  descriptions: [
    { lang: 'es', value: 'hola' },
    { lang: 'en', value: 'A Keycloak flaw' }
  ],
  metrics: { cvssMetricV31: [{ cvssData: { baseScore: 8.1 } }] },
  ...overrides
});

describe('nvd-cves', () => {
  beforeEach(() => vi.resetAllMocks());

  it('builds a 3 hour window', () => {
    const { start, end } = getTimeWindow(new Date('2026-01-01T12:00:00.000Z'), 3);
    expect(start).toBe('2026-01-01T09:00:00.000Z');
    expect(end).toBe('2026-01-01T12:00:00.000Z');
  });

  it('prefers v3/v4 scores and falls back to v2', () => {
    expect(
      getMaxCvssScore(
        cve({
          metrics: { cvssMetricV31: [{ cvssData: { baseScore: 5 } }], cvssMetricV2: [{ cvssData: { baseScore: 9 } }] }
        })
      )
    ).toBe(5);
    expect(getMaxCvssScore(cve({ metrics: { cvssMetricV2: [{ cvssData: { baseScore: 7.5 } }] } }))).toBe(7.5);
    expect(getMaxCvssScore(cve({ metrics: {} }))).toBeNull();
  });

  it('only treats scored, non-rejected CVEs at or above 4.0 as relevant', () => {
    expect(isRelevantCve(cve())).toBe(true);
    expect(isRelevantCve(cve({ metrics: { cvssMetricV31: [{ cvssData: { baseScore: 4.0 } }] } }))).toBe(true);
    expect(isRelevantCve(cve({ metrics: { cvssMetricV31: [{ cvssData: { baseScore: 3.9 } }] } }))).toBe(false);
    expect(isRelevantCve(cve({ metrics: {} }))).toBe(false);
    expect(isRelevantCve(cve({ vulnStatus: 'Rejected' }))).toBe(false);
  });

  it('uses the CVE id as the dedupe alias and maps priority', () => {
    const high = buildAlert(cve());
    expect(high.alias).toBe('CVE-2026-0001');
    expect(high.priority).toBe('P5');
    expect(high.description).toContain('A Keycloak flaw');
    const critical = buildAlert(cve({ metrics: { cvssMetricV31: [{ cvssData: { baseScore: 9.8 } }] } }));
    expect(critical.priority).toBe('P5');
    expect(critical.message).toMatch(/^\[CRITICAL\]/);
    expect(high.message).toMatch(/^\[HIGH\]/);
    const medium = buildAlert(cve({ metrics: { cvssMetricV31: [{ cvssData: { baseScore: 5.3 } }] } }));
    expect(medium.priority).toBe('P5');
    expect(medium.message).toMatch(/^\[MEDIUM\]/);
    expect(critical.alias).toBe(high.alias);
  });

  it('caps alerts per run, keeping the highest scored CVEs', () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      cve({ id: `CVE-${i}`, metrics: { cvssMetricV31: [{ cvssData: { baseScore: 7 + i / 10 } }] } })
    );
    const { selected, skipped } = limitAlerts(many);
    expect(selected).toHaveLength(10);
    expect(skipped.map((c) => c.id)).toEqual(['CVE-1', 'CVE-0']);
    expect(selected[0].id).toBe('CVE-11');
  });

  it('paginates through results', async () => {
    axios.get
      .mockResolvedValueOnce({ data: { totalResults: 2, vulnerabilities: [{ cve: cve({ id: 'A' }) }] } })
      .mockResolvedValueOnce({ data: { totalResults: 2, vulnerabilities: [{ cve: cve({ id: 'B' }) }] } });
    const result = await fetchKeycloakCves({ start: 's', end: 'e' });
    expect(result.map((c) => c.id)).toEqual(['A', 'B']);
    expect(axios.get.mock.calls[1][1].params.startIndex).toBe(1);
  });
});
