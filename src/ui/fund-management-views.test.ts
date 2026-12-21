import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { buildWorld, worldSnapshot } from '../core/demo.js';
import { FundManagementPanel } from './fund-management-views.js';

const noop = async () => {};
const h = React.createElement;

function dataForRole(role: string) {
  const data = worldSnapshot(buildWorld());
  return {
    ...data,
    security: { ...data.security, activeRoleId: role, activeProfileId: role },
  };
}

describe('Fund Management panel', () => {
  it('server-renders the operator dashboard and all solution forms', () => {
    const html = renderToString(h(FundManagementPanel, { data: worldSnapshot(buildWorld()), onReload: noop }));
    for (const text of [
      'Fund Management', 'Portfolio dashboard', 'Create fund &amp; opening valuation',
      'Descriptive fund update', 'Fund lifecycle', 'Register instrument', 'Record market price',
      'Publish NAV / correction', 'Ownership &amp; instrument look-through', 'Reports &amp; dashboards',
      'Fund composition', 'Generate &amp; download',
    ]) expect(html).toContain(text);
  });

  it('renders an explicit denial instead of operator data when the snapshot is suppressed', () => {
    const data = worldSnapshot(buildWorld(), { includeFundManagement: false });
    const html = renderToString(h(FundManagementPanel, { data, onReload: noop }));
    expect(html).toContain('not available to the selected role');
    expect(html).not.toContain('Create fund &amp; opening valuation');
  });

  it('keeps fund setup and lifecycle controls out of the officer view', () => {
    const html = renderToString(h(FundManagementPanel, { data: dataForRole('fund-investment-officer'), onReload: noop }));
    expect(html).toContain('Register instrument');
    expect(html).toContain('Publish NAV / correction');
    expect(html).toContain('Reports &amp; dashboards');
    expect(html).not.toContain('Create fund &amp; opening valuation');
    expect(html).not.toContain('Descriptive fund update');
    expect(html).not.toContain('Fund lifecycle');
  });

  it.each(['fund-investment-manager', 'fund-configuration'])('shows configuration controls to %s', (role) => {
    const html = renderToString(h(FundManagementPanel, { data: dataForRole(role), onReload: noop }));
    expect(html).toContain('Create fund &amp; opening valuation');
    expect(html).toContain('Descriptive fund update');
    expect(html).toContain('Fund lifecycle');
  });
});
