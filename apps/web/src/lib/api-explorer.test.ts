import { describe, expect, it } from 'vitest';
import { buildSnippets, canRunLive, customerFacingPaths, isMutatingMethod } from './api-explorer';

describe('API explorer', () => {
  it('removes internal admin and secops routes from the customer view', () => {
    const paths = { '/payments': 1, '/admin/users': 2, '/secops/audit/verify': 3, '/administrators': 4 };
    expect(Object.keys(customerFacingPaths(paths))).toEqual(['/payments', '/administrators']);
  });

  it('blocks mutating live runs for viewers but allows reads', () => {
    expect(canRunLive('viewer', 'post')).toBe(false);
    expect(canRunLive('viewer', 'get')).toBe(true);
    expect(canRunLive('admin', 'delete')).toBe(true);
    expect(canRunLive(null, 'patch')).toBe(false);
    expect(isMutatingMethod('PATCH')).toBe(true);
  });

  it('generates copy-ready curl, fetch and python snippets with the workspace header', () => {
    const s = buildSnippets({
      method: 'post',
      url: 'https://api.example.test/v1/alert-rules',
      headers: { 'X-Workspace-Id': 'ws_1', 'Content-Type': 'application/json' },
      body: { name: "it's fine" },
    });
    expect(s.curl).toContain("-X POST 'https://api.example.test/v1/alert-rules'");
    expect(s.curl).toContain("-H 'X-Workspace-Id: ws_1'");
    expect(s.curl).toContain("it'\\''s fine");
    expect(s.fetch).toContain('method: "POST"');
    expect(s.fetch).toContain('"X-Workspace-Id": "ws_1"');
    expect(s.python).toContain('requests.request("POST"');
    expect(s.python).toContain('data=');
  });
});
