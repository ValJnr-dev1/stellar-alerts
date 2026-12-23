'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { useSession } from 'next-auth/react';
import { useWorkspaceMode } from '@/lib/workspace-mode';

const api = process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:3001';

interface BrandingFormState {
  displayName: string;
  logoUrl: string;
  supportEmail: string;
  taxId: string;
  receiptFooter: string;
}

const EMPTY_FORM: BrandingFormState = {
  displayName: '',
  logoUrl: '',
  supportEmail: '',
  taxId: '',
  receiptFooter: '',
};

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function BusinessBrandingTab() {
  const { data: session } = useSession();
  const { activeWorkspace, can } = useWorkspaceMode();
  const token = session?.accessToken;
  const workspaceId = activeWorkspace.id;
  const canManage = can('workspace:manage');
  const url = `${api}/workspaces/${encodeURIComponent(workspaceId)}/branding`;

  const [form, setForm] = useState<BrandingFormState>(EMPTY_FORM);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<keyof BrandingFormState, string>>>({});
  const [loadError, setLoadError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!token || activeWorkspace.type !== 'business') return;
    const controller = new AbortController();
    fetch(url, {
      headers: { Authorization: `Bearer ${token}`, 'x-workspace-id': workspaceId },
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error('Could not load branding settings.');
        const data = await response.json();
        const branding = data.workspace?.branding;
        if (branding) {
          setForm({
            displayName: branding.displayName ?? '',
            logoUrl: branding.logoUrl ?? '',
            supportEmail: branding.supportEmail ?? '',
            taxId: branding.taxId ?? '',
            receiptFooter: branding.receiptFooter ?? '',
          });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadError('Could not load branding settings.');
      });
    return () => controller.abort();
  }, [url, token, workspaceId, activeWorkspace.type]);

  function validate(values: BrandingFormState): Partial<Record<keyof BrandingFormState, string>> {
    const errors: Partial<Record<keyof BrandingFormState, string>> = {};
    if (!values.displayName.trim()) {
      errors.displayName = 'Display name is required.';
    } else if (values.displayName.trim().length > 120) {
      errors.displayName = 'Display name must be 120 characters or fewer.';
    }
    if (values.logoUrl.trim() && !isHttpsUrl(values.logoUrl.trim())) {
      errors.logoUrl = 'Logo URL must be a valid https:// link.';
    }
    if (values.supportEmail.trim() && !EMAIL_PATTERN.test(values.supportEmail.trim())) {
      errors.supportEmail = 'Enter a valid support email address.';
    }
    if (values.taxId.length > 64) {
      errors.taxId = 'Tax/VAT id must be 64 characters or fewer.';
    }
    if (values.receiptFooter.length > 280) {
      errors.receiptFooter = 'Receipt footer must be 280 characters or fewer.';
    }
    return errors;
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMessage('');
    setSaveError('');
    const errors = validate(form);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0 || !token) return;

    setBusy(true);
    try {
      const response = await fetch(url, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'x-workspace-id': workspaceId,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          displayName: form.displayName.trim(),
          logoUrl: form.logoUrl.trim() || null,
          supportEmail: form.supportEmail.trim() || null,
          taxId: form.taxId.trim() || null,
          receiptFooter: form.receiptFooter.trim() || null,
        }),
      });
      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.error?.message || 'Could not save branding settings.');
      }
      setMessage('Branding settings saved.');
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Could not save branding settings.');
    } finally {
      setBusy(false);
    }
  }

  if (activeWorkspace.type !== 'business') return null;

  if (!canManage) {
    return (
      <section data-testid="business-branding-tab" className="space-y-2">
        <h2 className="text-lg font-semibold">Merchant branding</h2>
        <p role="status">Only workspace owners and administrators can edit merchant branding.</p>
      </section>
    );
  }

  return (
    <section data-testid="business-branding-tab" className="space-y-3">
      <h2 className="text-lg font-semibold">Merchant branding</h2>
      {loadError && <p role="alert">{loadError}</p>}
      <form className="space-y-3" onSubmit={submit} noValidate>
        <label className="block">
          Display name
          <input
            value={form.displayName}
            onChange={(e) => setForm({ ...form, displayName: e.target.value })}
            data-testid="branding-display-name"
          />
        </label>
        {fieldErrors.displayName && <p role="alert">{fieldErrors.displayName}</p>}

        <label className="block">
          Logo URL
          <input
            value={form.logoUrl}
            onChange={(e) => setForm({ ...form, logoUrl: e.target.value })}
            data-testid="branding-logo-url"
            placeholder="https://"
          />
        </label>
        {fieldErrors.logoUrl && <p role="alert">{fieldErrors.logoUrl}</p>}

        <label className="block">
          Support email
          <input
            value={form.supportEmail}
            onChange={(e) => setForm({ ...form, supportEmail: e.target.value })}
            data-testid="branding-support-email"
          />
        </label>
        {fieldErrors.supportEmail && <p role="alert">{fieldErrors.supportEmail}</p>}

        <label className="block">
          Tax / VAT id
          <input
            value={form.taxId}
            onChange={(e) => setForm({ ...form, taxId: e.target.value })}
            data-testid="branding-tax-id"
          />
        </label>
        {fieldErrors.taxId && <p role="alert">{fieldErrors.taxId}</p>}

        <label className="block">
          Receipt footer
          <textarea
            value={form.receiptFooter}
            onChange={(e) => setForm({ ...form, receiptFooter: e.target.value })}
            data-testid="branding-receipt-footer"
            maxLength={280}
          />
        </label>
        {fieldErrors.receiptFooter && <p role="alert">{fieldErrors.receiptFooter}</p>}

        {saveError && <p role="alert">{saveError}</p>}
        {message && <p role="status">{message}</p>}

        <button type="submit" disabled={busy}>
          Save branding
        </button>
      </form>
    </section>
  );
}
