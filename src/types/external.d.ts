declare module '@projecttacoma/node-fhir-server-core' {
  import { Application, RequestHandler } from 'express';
  import { Container, Logger, LoggerOptions, transports } from 'winston';

  export const constants: {
    ISSUE: {
      SEVERITY: {
        FATAL: 'fatal';
        ERROR: 'error';
        WARNING: 'warning';
        INFO: 'information';
      };
      CODE: {
        INVALID: 'invalid';
        STRUCTURE: 'structure';
        REQUIRED: 'required';
        VALUE: 'value';
        INVARIANT: 'invariant';
        SECURITY: 'security';
        LOGIN: 'login';
        UNKNOWN: 'unknown';
        EXPIRED: 'expired';
        FORBIDDEN: 'forbidden';
        SUPPRESSED: 'surpressed';
        PROCESSING: 'processing';
        NOT_SUPPORTED: 'not-supported';
        DUPLICATE: 'duplicate';
        NOT_FOUND: 'not-found';
        TOO_LONG: 'too-long';
        CODE_INVALID: 'code-invalid';
        EXTENSION: 'extension';
        TOO_COSTLY: 'too-costly';
        BUSINESS_RULE: 'business-rule';
        CONFLICT: 'conflict';
        INCOMPLETE: 'incomplete';
        TRANSIENT: 'transient';
        LOCK_ERROR: 'lock-error';
        NO_STORE: 'no-store';
        EXCEPTION: 'exception';
        TIMEOUT: 'timeout';
        THROTTLED: 'throttled';
        INFORMATIONAL: 'informational';
      };
    };
    INTERACTIONS: {
      SEARCH: 'search';
      SEARCH_BY_ID: 'searchById';
      SEARCH_BY_VID: 'searchByVersionId';
      HISTORY: 'history';
      HISTORY_BY_ID: 'historyById';
      CREATE: 'create';
      UPDATE: 'update';
      DELETE: 'remove';
      PATCH: 'patch';
      OPERATIONS_POST: 'operationsPost';
      OPERATIONS_GET: 'operationsGet';
    };
    VERSIONS: {
      '1_0_2': '1_0_2';
      '2_0_0': '2_0_0';
      '3_0_1': '3_0_1';
      '4_0_0': '4_0_0';
      '4_0_1': '4_0_1';
    };
    EVENTS: {
      AUDIT: 'audit-event';
      PROVENANCE: 'provenance';
    };
    RESOURCES: {
      PRACTITIONER: 'practitioner';
    };
  };

  export interface ServerErrorOptions {
    statusCode?: number;
    issue?: Array<{
      severity: 'fatal' | 'error' | 'warning' | 'information';
      code: string;
      details?: { text?: string; coding?: unknown[] };
      diagnostics?: string;
      location?: string[];
      expression?: string[];
    }>;
    [key: string]: unknown;
  }

  export class ServerError extends Error {
    constructor(message?: string, options?: ServerErrorOptions);
    statusCode?: number;
    issue?: ServerErrorOptions['issue'];
  }

  export interface SearchParameter {
    name: string;
    versions: string;
    type: string;
    fhirtype?: string;
    xpath?: string;
    definition?: string;
    description?: string;
    [key: string]: unknown;
  }

  export function getSearchParameters(
    profile: string,
    version: string,
    customArgsModule?: string,
    logger?: Logger
  ): SearchParameter[];

  export interface SchemaInstance {
    [key: string]: object;
    toJSON(): object;
  }

  export function resolveSchema(version?: string, schema?: string): new (opts?: object) => SchemaInstance;

  export interface ServerConfig {
    server?: {
      port?: number | string;
      host?: string;
      ssl?: { key: string; cert: string };
      sessionStore?: RequestHandler;
      [key: string]: unknown;
    };
    logging?: { level?: string };
    [key: string]: unknown;
  }

  export class Server {
    constructor(config?: ServerConfig, app?: Application);
    config: ServerConfig;
    app: Application | import('http').Server;
    logger: Logger;
    env: { IS_PRODUCTION: boolean; USE_HTTPS?: { key: string; cert: string } };
    configureMiddleware(): this;
    configureHelmet(helmetConfig?: Record<string, unknown>): this;
    configureSession(session?: RequestHandler): this;
    configureAuthorization(): this;
    configurePassport(): this;
    setPublicDirectory(publicDirectory?: string): this;
    setProfileRoutes(): this;
    configureLoggers(fun: (container: Container, availableTransports: typeof transports) => void): this;
    setErrorRoutes(): this;
    listen(port?: number | string, host?: string, callback?: () => void): void;
    listen(port: number | string, callback: () => void): void;
    listen(callback: () => void): void;
  }

  export const loggers: {
    container: Container;
    get(name?: string, options?: LoggerOptions): Logger;
    initialize(config?: { level?: string }): void;
    transports: typeof transports;
  };

  export function initialize(config?: ServerConfig, app?: Application): Server;
}

declare module '@asymmetrik/fhir-qb';
