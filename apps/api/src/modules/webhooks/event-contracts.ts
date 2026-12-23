/**
 * Versioned webhook event contract registry (#1211).
 *
 * Every event type has an ordered list of schema versions and a compatibility policy.
 * Deliveries are validated against a registered version before they are serialized, and the
 * signed envelope carries both the stable event type (`event`) and the `schemaVersion` the
 * payload was produced with. Retries and replays pin to the version the original delivery used
 * unless an operator explicitly migrates them.
 *
 * Nothing here substitutes a payload when a transformation or validation fails. Failures are
 * returned as structured errors that the caller records on the delivery log.
 */

export const WEBHOOK_SCHEMA_VALIDATION_ERROR = 'EVENT_SCHEMA_VALIDATION_FAILED';
export const WEBHOOK_TRANSFORM_ERROR = 'EVENT_TRANSFORM_FAILED';

const EVENT_TYPE_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

export type WebhookFieldType = 'string' | 'number' | 'boolean' | 'object' | 'array';

export interface WebhookFieldSpec {
  type: WebhookFieldType;
  required: boolean;
}

export interface WebhookEventSchema {
  /** Positive integer, strictly increasing per event type. */
  version: number;
  fields: Readonly<Record<string, WebhookFieldSpec>>;
}

/**
 * `backward`: a new version must stay readable by consumers of the previous one. It may add
 * optional fields only; it may not remove fields, change a field's type, or add required fields.
 * `none`: no check is run at registration (for internal or experimental events).
 */
export type WebhookCompatibilityPolicy = 'backward' | 'none';

export interface WebhookValidationResult {
  ok: boolean;
  errors: string[];
}

export interface ResolvedSchemaVersion {
  version: number;
  source: 'original' | 'latest' | 'migrated';
}

export interface WebhookEventError {
  code: typeof WEBHOOK_SCHEMA_VALIDATION_ERROR | typeof WEBHOOK_TRANSFORM_ERROR;
  eventType: string;
  schemaVersion: number | null;
  errors: string[];
}

export type SerializeWebhookEventResult =
  | { ok: true; body: string; schemaVersion: number }
  | { ok: false; error: WebhookEventError };

export class WebhookEventRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookEventRegistryError';
  }
}

function isFieldValue(value: unknown, type: WebhookFieldType): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
  }
}

/** Returns the reasons `next` would break consumers that read `prev`. Empty means compatible. */
export function checkBackwardCompatible(prev: WebhookEventSchema, next: WebhookEventSchema): string[] {
  const violations: string[] = [];
  for (const [name, spec] of Object.entries(prev.fields)) {
    const after = next.fields[name];
    if (!after) {
      violations.push(`field "${name}" was removed`);
    } else if (after.type !== spec.type) {
      violations.push(`field "${name}" changed type from ${spec.type} to ${after.type}`);
    }
  }
  for (const [name, spec] of Object.entries(next.fields)) {
    if (!(name in prev.fields) && spec.required) {
      violations.push(`new field "${name}" must be optional`);
    }
  }
  return violations;
}

interface RegisteredEvent {
  policy: WebhookCompatibilityPolicy;
  versions: Map<number, WebhookEventSchema>;
  latest: number;
}

export class WebhookEventRegistry {
  private readonly events = new Map<string, RegisteredEvent>();

  /** Registers the next version of an event type. Versions must increase by registration order. */
  register(eventType: string, policy: WebhookCompatibilityPolicy, schema: WebhookEventSchema): void {
    if (!EVENT_TYPE_PATTERN.test(eventType)) {
      throw new WebhookEventRegistryError(`invalid event type "${eventType}"`);
    }
    if (!Number.isInteger(schema.version) || schema.version < 1) {
      throw new WebhookEventRegistryError('schema version must be a positive integer');
    }

    let entry = this.events.get(eventType);
    if (!entry) {
      entry = { policy, versions: new Map(), latest: 0 };
      this.events.set(eventType, entry);
    }
    if (schema.version <= entry.latest) {
      throw new WebhookEventRegistryError(
        `${eventType} v${schema.version} must be greater than latest v${entry.latest}`,
      );
    }
    if (entry.latest > 0 && entry.policy === 'backward') {
      const previous = entry.versions.get(entry.latest) as WebhookEventSchema;
      const violations = checkBackwardCompatible(previous, schema);
      if (violations.length > 0) {
        throw new WebhookEventRegistryError(
          `${eventType} v${schema.version} breaks backward compatibility: ${violations.join('; ')}`,
        );
      }
    }
    entry.versions.set(schema.version, schema);
    entry.latest = schema.version;
  }

  latestVersion(eventType: string): number | null {
    const entry = this.events.get(eventType);
    return entry && entry.latest > 0 ? entry.latest : null;
  }

  getSchema(eventType: string, version: number): WebhookEventSchema | null {
    return this.events.get(eventType)?.versions.get(version) ?? null;
  }

  /** Validates a payload against a registered version. Extra fields are allowed for forward compatibility. */
  validate(eventType: string, version: number, data: unknown): WebhookValidationResult {
    const schema = this.getSchema(eventType, version);
    if (!schema) return { ok: false, errors: [`no schema registered for ${eventType} v${version}`] };
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      return { ok: false, errors: ['payload data must be an object'] };
    }
    const record = data as Record<string, unknown>;
    const errors: string[] = [];
    for (const [name, spec] of Object.entries(schema.fields)) {
      if (!(name in record) || record[name] === undefined) {
        if (spec.required) errors.push(`missing required field "${name}"`);
        continue;
      }
      if (!isFieldValue(record[name], spec.type)) {
        errors.push(`field "${name}" must be a ${spec.type}`);
      }
    }
    return { ok: errors.length === 0, errors };
  }

  /**
   * Chooses the schema version for a delivery. An original version is kept when it is still
   * registered. An operator migration must name a registered version. Otherwise the latest is used.
   * An original version that is no longer registered is an error, not a silent switch.
   */
  resolveSchemaVersion(input: {
    eventType: string;
    originalVersion?: number | null;
    migrateTo?: number;
  }): ResolvedSchemaVersion | WebhookEventError {
    const { eventType } = input;
    const fail = (message: string): WebhookEventError => ({
      code: WEBHOOK_SCHEMA_VALIDATION_ERROR,
      eventType,
      schemaVersion: input.originalVersion ?? null,
      errors: [message],
    });

    if (input.migrateTo !== undefined) {
      if (!this.getSchema(eventType, input.migrateTo)) {
        return fail(`migration target ${eventType} v${input.migrateTo} is not registered`);
      }
      return { version: input.migrateTo, source: 'migrated' };
    }
    if (input.originalVersion !== undefined && input.originalVersion !== null) {
      if (!this.getSchema(eventType, input.originalVersion)) {
        return fail(`original schema ${eventType} v${input.originalVersion} is no longer registered`);
      }
      return { version: input.originalVersion, source: 'original' };
    }
    const latest = this.latestVersion(eventType);
    if (latest === null) return fail(`no schema registered for ${eventType}`);
    return { version: latest, source: 'latest' };
  }
}

export interface WebhookEnvelope {
  /** Stable event type, e.g. `payment.received`. Consumers route on this field. */
  event: string;
  /** Schema version the `data` payload was validated against. */
  schemaVersion: number;
  /** When the event happened; replays reuse the original value. */
  timestamp: string;
  data: Record<string, unknown>;
}

export interface SerializeWebhookEventInput {
  eventType: string;
  schemaVersion: number;
  timestamp: string;
  data: unknown;
  /** Optional payload transformation. Throwing or returning a non-object fails the delivery. */
  transform?: (data: unknown) => unknown;
}

/**
 * Validates and serializes an event into the exact JSON body that gets signed. Validation happens
 * before any bytes are produced, so an invalid payload never reaches the queue.
 */
export function serializeWebhookEvent(
  registry: WebhookEventRegistry,
  input: SerializeWebhookEventInput,
): SerializeWebhookEventResult {
  let data: unknown = input.data;
  if (input.transform) {
    try {
      data = input.transform(input.data);
    } catch (err) {
      return {
        ok: false,
        error: {
          code: WEBHOOK_TRANSFORM_ERROR,
          eventType: input.eventType,
          schemaVersion: input.schemaVersion,
          errors: [err instanceof Error ? err.message : String(err)],
        },
      };
    }
  }

  const validation = registry.validate(input.eventType, input.schemaVersion, data);
  if (!validation.ok) {
    return {
      ok: false,
      error: {
        code: WEBHOOK_SCHEMA_VALIDATION_ERROR,
        eventType: input.eventType,
        schemaVersion: input.schemaVersion,
        errors: validation.errors,
      },
    };
  }

  const envelope: WebhookEnvelope = {
    event: input.eventType,
    schemaVersion: input.schemaVersion,
    timestamp: input.timestamp,
    data: data as Record<string, unknown>,
  };
  return { ok: true, body: JSON.stringify(envelope), schemaVersion: input.schemaVersion };
}

/** The registry used by the webhook service. Event types are added here as their schemas are settled. */
export function createDefaultWebhookEventRegistry(): WebhookEventRegistry {
  const registry = new WebhookEventRegistry();
  registry.register('webhook.ping', 'backward', {
    version: 1,
    fields: {
      webhookId: { type: 'string', required: true },
      message: { type: 'string', required: true },
    },
  });
  return registry;
}
