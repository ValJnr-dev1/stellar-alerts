import type { ApiComponents } from '@stellar-alerts/shared';

export type CreateWalletInput = ApiComponents['schemas']['CreateWalletInput'];
export type CreateWebhookInput = ApiComponents['schemas']['CreateWebhookInput'];
export type CreateExportInput = ApiComponents['schemas']['CreateExportInput'];
export type ListDeadLettersQuery = ApiComponents['schemas']['ListDeadLettersQuery'];
export type ErrorResponse = ApiComponents['schemas']['ErrorResponse'];
export type AlertRuleDecisionTrace = ApiComponents['schemas']['AlertRuleDecisionTrace'];

export interface CursorPage<T> {
  items: T[];
  pagination: {
    limit: number;
    nextCursor?: string;
    hasNextPage: boolean;
  };
}

export interface StellarAlertsApiErrorData {
  code: string;
  message: string;
  details?: unknown;
  requestId: string;
}

export class StellarAlertsApiError extends Error {
  readonly status: number;
  readonly requestId?: string;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, data: StellarAlertsApiErrorData) {
    super(data.message);
    this.name = 'StellarAlertsApiError';
    this.status = status;
    this.code = data.code;
    this.requestId = data.requestId;
    this.details = data.details;
  }
}

export interface FetchLike {
  (input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

export interface StellarAlertsClientOptions {
  baseUrl: string;
  bearerToken?: string;
  apiKey?: string;
  workspaceId?: string;
  fetch?: FetchLike;
}

export class StellarAlertsClient {
  private readonly baseUrl: string;
  private readonly bearerToken?: string;
  private readonly apiKey?: string;
  private readonly fetchImpl: FetchLike;
  private workspaceId?: string;

  constructor(options: StellarAlertsClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.bearerToken = options.bearerToken;
    this.apiKey = options.apiKey;
    this.workspaceId = options.workspaceId;
    this.fetchImpl = options.fetch ?? fetch;
  }

  setWorkspace(workspaceId: string): void {
    this.workspaceId = workspaceId;
  }

  clearWorkspace(): void {
    this.workspaceId = undefined;
  }

  async wallets(): Promise<unknown[]> {
    return this.request<unknown[]>('/wallets');
  }

  async createWallet(input: CreateWalletInput): Promise<unknown> {
    return this.request<unknown>('/wallets', { method: 'POST', body: JSON.stringify(input) });
  }

  async payments(params: Record<string, string | number | undefined> = {}): Promise<unknown> {
    return this.request<unknown>(this.withQuery('/payments', params));
  }

  async exports(params: Record<string, string | number | undefined> = {}): Promise<unknown> {
    return this.request<unknown>(this.withQuery('/exports', params));
  }

  async createExport(input: CreateExportInput): Promise<unknown> {
    return this.request<unknown>('/exports', { method: 'POST', body: JSON.stringify(input) });
  }

  async deadLetters(params: ListDeadLettersQuery = {} as ListDeadLettersQuery): Promise<CursorPage<unknown>> {
    return this.request<CursorPage<unknown>>(this.withQuery('/dead-letters', params));
  }

  async workspaces(): Promise<unknown[]> {
    return this.request<unknown[]>('/workspaces');
  }

  async alertRuleTraces(
    ruleId: string,
    params: { cursor?: string; limit?: number } = {},
  ): Promise<CursorPage<AlertRuleDecisionTrace>> {
    return this.request<CursorPage<AlertRuleDecisionTrace>>(
      this.withQuery(`/alert-rules/${encodeURIComponent(ruleId)}/traces`, params),
    );
  }

  async *paginate<T>(
    firstPage: () => Promise<CursorPage<T>>,
    nextPage: (cursor: string) => Promise<CursorPage<T>>,
  ): AsyncGenerator<CursorPage<T>> {
    let page = await firstPage();
    yield page;
    while (page.pagination.hasNextPage && page.pagination.nextCursor) {
      page = await nextPage(page.pagination.nextCursor);
      yield page;
    }
  }

  private withQuery(path: string, params: Record<string, string | number | undefined>): string {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) query.set(key, String(value));
    }
    const suffix = query.toString();
    return suffix ? `${path}?${suffix}` : path;
  }

  private headers(extra?: HeadersInit): Headers {
    const headers = new Headers(extra);
    headers.set('Accept', 'application/json');
    if (this.bearerToken) headers.set('Authorization', `Bearer ${this.bearerToken}`);
    if (this.apiKey) headers.set('X-API-Key', this.apiKey);
    if (this.workspaceId) headers.set('X-Workspace-Id', this.workspaceId);
    return headers;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const isBodyRequest = init.body !== undefined;
    const headers = this.headers(init.headers);
    if (isBodyRequest) headers.set('Content-Type', 'application/json');
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers,
    });

    if (!response.ok) {
      const body: unknown = await response.json();
      if (this.isErrorEnvelope(body)) {
        throw new StellarAlertsApiError(response.status, body.error);
      }
      throw new StellarAlertsApiError(response.status, {
        code: 'UNEXPECTED_ERROR',
        message: response.statusText || 'Request failed',
        requestId: response.headers.get('x-request-id') ?? 'unknown',
      });
    }

    if (response.status === 204) {
      throw new Error(`Expected a JSON response for ${path}`);
    }
    return response.json();
  }

  private isErrorEnvelope(value: unknown): value is ErrorResponse {
    if (!value || typeof value !== 'object') return false;
    if (!('error' in value)) return false;
    const error = value.error;
    return Boolean(error && typeof error === 'object' && 'code' in error && 'message' in error && 'requestId' in error);
  }
}
