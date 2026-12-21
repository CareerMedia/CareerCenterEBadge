import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import * as port from '../src/modules/migration/v1-port.js';
import {
  buildSyntheticSnapshot,
  SYNTHETIC_SITE_CONFIG,
  SYNTHETIC_TEMPLATES
} from './fixtures/legacy-v1-synthetic.js';

const require = createRequire(import.meta.url);
const legacyUtils = require('../../../lib/credential-utils.js');
const legacyStore = require('../../../lib/store.js');

const snapshot = buildSyntheticSnapshot('ZZPARITY');
const badges = (
  JSON.parse(snapshot.files.get('data/badges.json')!.toString('utf8')) as unknown[]
).filter((b): b is Record<string, unknown> => typeof b === 'object' && b !== null);
const site = { ...legacyStore.DEFAULT_SITE_CONFIG, ...SYNTHETIC_SITE_CONFIG };

describe('V1 port parity with the legacy implementation', () => {
  it('ports defaults exactly', () => {
    const legacyDefaults = { ...legacyStore.DEFAULT_SITE_CONFIG };
    for (const key of port.V1_EMAIL_CONFIG_KEYS) delete legacyDefaults[key];
    expect(port.V1_DEFAULT_SITE_CONFIG).toEqual(legacyDefaults);
    expect(port.V1_DEFAULT_CERTIFICATE_TEMPLATE).toEqual(legacyStore.DEFAULT_CERTIFICATE_TEMPLATE);
    expect(port.V1_DEFAULT_TEMPLATE_FIELDS).toEqual(legacyStore.DEFAULT_TEMPLATE_FIELDS);
  });

  it('builds identical slugs, URLs, and verification hashes', () => {
    expect(badges.length).toBeGreaterThan(10);
    for (const badge of badges) {
      expect(port.buildBadgeSlug(badge)).toBe(legacyStore.buildBadgeSlug(badge));
      expect(port.getPublicBadgeUrl(site, String(badge.slug))).toBe(
        legacyStore.getPublicBadgeUrl(site, badge.slug)
      );
      expect(port.buildVerificationHash(badge)).toBe(legacyUtils.buildVerificationHash(badge));
    }
    expect(port.slugify('Zoë Ñandú-O’Brien 李')).toBe(legacyStore.slugify('Zoë Ñandú-O’Brien 李'));
    expect(port.normalizeUrl('https://x.example.invalid///')).toBe(
      legacyStore.normalizeUrl('https://x.example.invalid///')
    );
    expect(
      port.hasConfiguredPublicUrl({ publicSiteUrl: legacyStore.DEFAULT_SITE_CONFIG.publicSiteUrl })
    ).toBe(false);
  });

  it('renders byte-identical portable artifacts', () => {
    for (const badge of badges) {
      expect(port.badgeToOpenBadge(badge, site)).toEqual(legacyUtils.badgeToOpenBadge(badge, site));
      expect(port.badgeToVcJson(badge, site)).toEqual(legacyUtils.badgeToVcJson(badge, site));
      expect(JSON.stringify(port.badgeToOpenBadge(badge, site))).toBe(
        JSON.stringify(legacyUtils.badgeToOpenBadge(badge, site))
      );
      expect(JSON.stringify(port.badgeToVcJson(badge, site))).toBe(
        JSON.stringify(legacyUtils.badgeToVcJson(badge, site))
      );
    }
  });

  it('normalizes templates and certificate layouts like V1', () => {
    for (const template of SYNTHETIC_TEMPLATES) {
      expect(port.normalizeBadgeTemplate(template)).toEqual(
        legacyStore.normalizeBadgeTemplate(template)
      );
      const normalized = legacyStore.normalizeBadgeTemplate(template);
      expect(
        port.certificateLayoutForTemplate(normalized, legacyStore.DEFAULT_CERTIFICATE_TEMPLATE)
      ).toEqual(
        legacyStore.getCertificateTemplateForTemplate(
          normalized,
          legacyStore.DEFAULT_CERTIFICATE_TEMPLATE
        )
      );
    }
    expect(port.normalizeCertificateConfig({ nameX: '12', bogus: true })).toEqual(
      legacyStore.normalizeCertificateConfig({ nameX: '12', bogus: true })
    );
    expect(port.parseListField('a, b; c\nd')).toEqual(legacyUtils.parseListField('a, b; c\nd'));
  });
});
