import util from "node:util";
import { Client, Pool } from "pg";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  DEFAULT_DATABASE_SCHEMA,
  DEFAULT_REFERENCE_PREFIX,
  MAX_OVERLAP_WINDOW_MS,
  RECOGNIZED_ENV_VARS,
  assertAllowedDestination,
  createVerifiedProviderScopeProof,
  isAllowedDestination,
  parseConfig,
  parseEncryptionKeys,
  readCallback,
  readDatabasePool,
  readQueueAdapter,
  readSecretBytes,
  readSecretString,
  validateApplicationOrigin,
  validateDatabaseSchema,
  type CallbackHandle,
  type DatabasePoolHandle,
  type DatabasePoolLike,
  type QueueAdapterHandle,
  type QueueAdapterLike,
  type RooqxConfigInput,
  type SecretHandle,
  type ValidatedRooqxConfig,
  type VerifiedProviderScopeProof
} from "../../../src/foundation/config";
import { isRooqxError, toSafeError } from "../../../src/foundation/errors";
import { emitLog, type LogOptions } from "../../../src/foundation/logger";

afterEach(() => {
  vi.restoreAllMocks();
});

const NOW = new Date("2026-12-18T00:00:00.000Z");
const FUTURE_WITHIN_WINDOW = new Date(NOW.getTime() + 7 * 24 * 60 * 60 * 1000);
const DEPLOYED_ORIGIN = "https://shop.example.invalid";
const DEPLOYED_DB_URL =
  "postgresql://rooqx:synthetic_db_pw_canary_01@db.example.invalid:5432/rooqx_pay?sslmode=verify-full";
const LOCAL_DB_URL =
  "postgresql://rooqx:synthetic_local_pw_01@localhost:5432/rooqx_pay";

function makeSyntheticKeyB64(fillByte: number): string {
  return Buffer.alloc(32, fillByte).toString("base64");
}

function makeCanarySecret(parts: readonly string[]): string {
  return parts.join("_");
}

function makeCanaryStrongToken(tag: string): string {
  return `${tag}_synthetic_high_entropy_canary_value_32chars`;
}

function defaultTestSecret(
  provider: "stripe" | "paystack" | "flutterwave",
  environment: "test" | "live"
): string {
  if (provider === "stripe") {
    return makeCanarySecret(["sk", environment, "stripe", "canary", "default"]);
  }
  if (provider === "paystack") {
    return makeCanarySecret(["sk", environment, "paystack", "canary", "default"]);
  }
  return environment === "test"
    ? ["FLWSECK_TEST", "canary", "default", "01"].join("-")
    : ["FLWSECK", "live", "flw", "canary", "default"].join("-");
}

function expectRooqxError(
  fn: () => unknown,
  expectedCode: "VALIDATION_ERROR" | "UNSUPPORTED_CAPABILITY" = "VALIDATION_ERROR"
): unknown {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(isRooqxError(caught)).toBe(true);
  if (isRooqxError(caught)) {
    expect(caught.code).toBe(expectedCode);
    expect(caught.outcome).toBe("not_applied");
    expect(caught.retryable).toBe(false);
    expect(caught.nextAction).toBe("fix_input");
  }
  return caught;
}

function makeTestProof(
  provider: "stripe" | "paystack" | "flutterwave",
  environment: "test" | "live",
  overrides?: {
    merchantRef?: string;
    credentialVersion?: number;
    credentialSource?: "environment" | "vault";
    credentialSecret?: string;
    vaultSecretRef?: string;
    method?: "provider_api_read" | "operator_attested_binding";
    verifiedAt?: Date;
  }
): VerifiedProviderScopeProof {
  const method = overrides?.method ?? "provider_api_read";
  const credentialSource = overrides?.credentialSource ?? "environment";
  const common = {
    provider,
    environment,
    merchantRef: overrides?.merchantRef ?? `acct_${provider}_${environment}_01`,
    credentialVersion: overrides?.credentialVersion ?? 1,
    verifiedAt: overrides?.verifiedAt ?? NOW
  };

  if (credentialSource === "vault") {
    const vaultSource = {
      ...common,
      credentialSource: "vault" as const,
      vaultSecretRef: overrides?.vaultSecretRef ?? "11111111-1111-4111-8111-111111111111"
    };
    if (method === "operator_attested_binding") {
      return createVerifiedProviderScopeProof({
        ...vaultSource,
        method: "operator_attested_binding",
        approvedBy: "ops_owner_01",
        evidenceRef: "ticket_1001"
      });
    }
    return createVerifiedProviderScopeProof({
      ...vaultSource,
      method: "provider_api_read"
    });
  }

  const envSource = {
    ...common,
    credentialSource: "environment" as const,
    credentialSecret: overrides?.credentialSecret ?? defaultTestSecret(provider, environment)
  };
  if (method === "operator_attested_binding") {
    return createVerifiedProviderScopeProof({
      ...envSource,
      method: "operator_attested_binding",
      approvedBy: "ops_owner_01",
      evidenceRef: "ticket_1001"
    });
  }
  return createVerifiedProviderScopeProof({
    ...envSource,
    method: "provider_api_read"
  });
}

function stringifyWithBigInt(value: unknown): string {
  return JSON.stringify(value, (_, item) =>
    typeof item === "bigint" ? item.toString() : item
  );
}

describe("foundation config validation (RQXP-1B.4)", () => {
  test("rejects deployed configuration with non-HTTPS origin, misleading destination, and unproven provider scope", () => {
    const unsafeInput = {
      environment: "live" as const,
      database: DEPLOYED_DB_URL,
      appOrigin: "http://checkout.example.invalid",
      allowedDestinations: ["https://checkout.example.invalid.evil.invalid/return"],
      providers: [{ provider: "stripe" as const }]
    };

    expectRooqxError(() =>
      parseConfig(unsafeInput as unknown as RooqxConfigInput, {
        STRIPE_SECRET_KEY: makeCanarySecret(["sk", "live", "synthetic", "canary", "01"]),
        STRIPE_WEBHOOK_SECRET: makeCanarySecret(["whsec", "synthetic", "canary", "01"])
      })
    );
  });

  test("validates minimal deployed configuration and enforces exact defaults", () => {
    const config = parseConfig({
      environment: "test",
      database: DEPLOYED_DB_URL,
      appOrigin: DEPLOYED_ORIGIN,
      allowedDestinations: ["/checkout/success", `${DEPLOYED_ORIGIN}/checkout/cancel`]
    });

    expect(DEFAULT_DATABASE_SCHEMA).toBe("rooqx_pay");
    expect(DEFAULT_REFERENCE_PREFIX).toBe("rqx");
    expect(RECOGNIZED_ENV_VARS).toContain("PAYSTACK_WEBHOOK_SECRET");
    expect(RECOGNIZED_ENV_VARS).toContain("ENCRYPTION_KEYS");
    expect(RECOGNIZED_ENV_VARS).toContain("RQXP_CRON_SECRET");

    expect(config.environment).toBe("test");
    expect(config.deployment).toBe("deployed");
    expect(config.schema).toBe("rooqx_pay");
    expect(config.referencePrefix).toBe("rqx");
    expect(config.appOrigin).toBe(DEPLOYED_ORIGIN);
    expect(config.allowedDestinations).toEqual([
      `${DEPLOYED_ORIGIN}/checkout/success`,
      `${DEPLOYED_ORIGIN}/checkout/cancel`
    ]);
    expect(config.providers).toEqual([]);
    expect(config.vault).toEqual({ enabled: false });
    expect(config.cron).toEqual({ enabled: false });
    expect(config.vercelCron).toEqual({ enabled: false });
    expect(config.admin).toEqual({ mode: "disabled" });
    expect(config.queue).toEqual({ mode: "postgres" });
    expect(config.checkout).toEqual({ pullVerifyOnStatus: true });
    expect(config.plans).toEqual({});
    expect(config.packs).toEqual({});
    expect(config.routing).toEqual({ byCurrency: {} });
    expect(config.hooks).toEqual({});
    expect(config.database.kind).toBe("url");
    if (config.database.kind === "url") {
      expect(config.database.host).toBe("db.example.invalid");
      expect(config.database.port).toBe(5432);
      expect(config.database.databaseName).toBe("rooqx_pay");
      expect(config.database.tlsVerified).toBe(true);
      expect(config.database.owned).toBe(true);
      expect(readSecretString(config.database.connectionUrl)).toBe(DEPLOYED_DB_URL);
    }
  });

  test("validates minimal local test configuration without origin or remote TLS", () => {
    const config = parseConfig(
      {
        environment: "test",
        deployment: "local"
      },
      {
        DATABASE_URL: LOCAL_DB_URL
      }
    );

    expect(config.deployment).toBe("local");
    expect(config.environment).toBe("test");
    expect(config.appOrigin).toBeUndefined();
    expect(config.allowedDestinations).toEqual([]);
    expect(config.database.kind).toBe("url");
    if (config.database.kind === "url") {
      expect(config.database.tlsVerified).toBe(false);
    }
  });

  test("validates full configuration with all three providers, rotation overlaps, unsorted keyring, operations, and PRD callbacks without invoking handles", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const poolQuerySpy = vi.fn();
    const pool: DatabasePoolLike = { query: poolQuerySpy };
    const queueEnqueueSpy = vi.fn();
    const queueAdapter: QueueAdapterLike = { enqueue: queueEnqueueSpy };
    const authorizeSpy = vi.fn(() => true);
    const resolveCustomerSpy = vi.fn(() => ({ id: "cust_1" }));
    const paymentHookSpy = vi.fn();

    const stripeLiveV2 = makeCanarySecret(["sk", "live", "stripe", "canary", "v2"]);
    const stripeLiveV1 = makeCanarySecret(["sk", "live", "stripe", "canary", "v1"]);
    const paystackLiveV1 = makeCanarySecret(["sk", "live", "paystack", "canary", "v1"]);
    const flwLiveV1 = ["FLWSECK", "live", "flw", "canary", "v1"].join("-");

    const stripeProof = makeTestProof("stripe", "live", {
      merchantRef: "acct_stripe_live_main",
      credentialVersion: 2,
      credentialSecret: stripeLiveV2
    });
    const stripePrevProof = makeTestProof("stripe", "live", {
      merchantRef: "acct_stripe_live_main",
      credentialVersion: 1,
      credentialSecret: stripeLiveV1
    });
    const paystackProof = makeTestProof("paystack", "live", {
      merchantRef: "merch_paystack_live_main",
      credentialVersion: 1,
      credentialSecret: paystackLiveV1
    });
    const flutterwaveProof = makeTestProof("flutterwave", "live", {
      merchantRef: "merch_flw_live_main",
      credentialVersion: 1,
      credentialSecret: flwLiveV1,
      method: "operator_attested_binding"
    });

    const keyV1 = makeSyntheticKeyB64(0x11);
    const keyV3 = makeSyntheticKeyB64(0x33);
    const keyV2 = makeSyntheticKeyB64(0x22);

    const env = {
      UNRELATED_HOST_VAR: "arbitrary-host-value-ignored",
      NODE_ENV: "production",
      STRIPE_SECRET_KEY: stripeLiveV2,
      STRIPE_SECRET_KEY_PREVIOUS: stripeLiveV1,
      STRIPE_WEBHOOK_SECRET: makeCanarySecret(["whsec", "stripe", "canary", "v2"]),
      STRIPE_WEBHOOK_SECRET_PREVIOUS: makeCanarySecret(["whsec", "stripe", "canary", "v1"]),
      PAYSTACK_SECRET_KEY: paystackLiveV1,
      PAYSTACK_WEBHOOK_SECRET: makeCanaryStrongToken("paystack_wh_live"),
      FLUTTERWAVE_SECRET_KEY: flwLiveV1,
      FLUTTERWAVE_WEBHOOK_SECRET: makeCanaryStrongToken("flw_wh_live"),
      ENCRYPTION_KEYS: `1:${keyV1},3:${keyV3},2:${keyV2}`,
      RQXP_CRON_SECRET: makeCanaryStrongToken("rqxp_cron"),
      CRON_SECRET: makeCanaryStrongToken("vercel_cron"),
      ROOQX_ADMIN_SECRET: makeCanaryStrongToken("unused_in_embedded")
    };

    const config = parseConfig(
      {
        environment: "live",
        deployment: "deployed",
        database: pool,
        schema: "billing_v1",
        referencePrefix: "acme9",
        appOrigin: DEPLOYED_ORIGIN,
        allowedDestinations: ["/checkout/success", "/checkout/cancel"],
        providers: [
          {
            provider: "stripe",
            credentialVersion: 2,
            scopeProof: stripeProof,
            webhookOverlap: { validUntil: FUTURE_WITHIN_WINDOW },
            previousApiCredential: {
              version: 1,
              validUntil: FUTURE_WITHIN_WINDOW,
              scopeProof: stripePrevProof,
              eligible: true,
              autoFallbackOnAuthFailure: false
            }
          },
          {
            provider: "paystack",
            scopeProof: paystackProof,
            webhookSigningMode: "current"
          },
          {
            provider: "flutterwave",
            apiVersion: "v3",
            scopeProof: flutterwaveProof
          }
        ],
        vault: { enabled: true },
        cron: { enabled: true },
        vercelCron: { enabled: true },
        admin: { mode: "embedded", authorize: authorizeSpy },
        queue: { mode: "bullmq", adapter: queueAdapter },
        security: {
          checkoutSigningKey: makeCanaryStrongToken("checkout_hmac"),
          tempDataEncryptionKey: new Uint8Array(32).fill(0x44)
        },
        checkout: { pullVerifyOnStatus: false },
        plans: {
          pro_monthly: {
            amountMinor: 2000,
            currency: "USD",
            interval: "month",
            entitlements: ["pro", "priority_support"],
            trialDays: 14
          }
        },
        packs: {
          starter_pack: {
            amountMinor: 50000,
            currency: "NGN",
            creditAmount: 500,
            expiresInDays: 90,
            reversalPolicy: "proportional"
          }
        },
        routing: {
          byCurrency: { USD: "stripe", NGN: "paystack", KES: "flutterwave" },
          fallback: "stripe"
        },
        resolveCustomer: resolveCustomerSpy,
        hooks: { onPaymentSucceeded: paymentHookSpy }
      },
      env,
      NOW
    );

    expect(config.schema).toBe("billing_v1");
    expect(config.referencePrefix).toBe("acme9");
    expect(config.database.kind).toBe("pool");
    expect(config.database.owned).toBe(false);
    if (config.database.kind === "pool") {
      expect(readDatabasePool(config.database.pool)).toBe(pool);
    }
    expect(config.vault.enabled).toBe(true);
    if (config.vault.enabled) {
      expect(config.vault.activeVersion).toBe(1);
      expect(config.vault.keys.map((k) => k.version)).toEqual([1, 3, 2]);
      expect(readSecretBytes(config.vault.keys[0]!.key)).toEqual(new Uint8Array(32).fill(0x11));
    }
    expect(config.providers).toHaveLength(3);
    expect(config.providers[0]?.merchant.merchantRef).toBe("acct_stripe_live_main");
    expect(config.providers[0]?.apiCredential.version).toBe(2);
    expect(config.providers[0]?.apiCredential.previous?.version).toBe(1);
    expect(config.providers[0]?.apiCredential.previous?.autoFallbackOnAuthFailure).toBe(false);
    expect(config.providers[0]?.webhookSigning.overlap?.validUntil).toEqual(FUTURE_WITHIN_WINDOW);
    expect(config.providers[2]?.apiVersion).toBe("v3");
    expect(config.providers[2]?.merchant.method).toBe("operator_attested_binding");
    expect(config.providers[2]?.merchant.approvedBy).toBe("ops_owner_01");
    expect(config.admin.mode).toBe("embedded");
    if (config.admin.mode === "embedded") {
      expect(readCallback(config.admin.authorize)).toBe(authorizeSpy);
    }
    expect(config.queue.mode).toBe("bullmq");
    if (config.queue.mode === "bullmq" && config.queue.source === "handle") {
      expect(readQueueAdapter(config.queue.adapter)).toBe(queueAdapter);
    }
    expect(config.checkout.pullVerifyOnStatus).toBe(false);
    expect(config.plans.pro_monthly?.amountMinor).toBe(2000n);
    expect(config.packs.starter_pack?.creditAmount).toBe(500n);
    expect(readCallback(config.resolveCustomer!)).toBe(resolveCustomerSpy);
    expect(readCallback(config.hooks.onPaymentSucceeded!)).toBe(paymentHookSpy);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(poolQuerySpy).not.toHaveBeenCalled();
    expect(queueEnqueueSpy).not.toHaveBeenCalled();
    expect(authorizeSpy).not.toHaveBeenCalled();
    expect(resolveCustomerSpy).not.toHaveBeenCalled();
    expect(paymentHookSpy).not.toHaveBeenCalled();
  });

  test("validates database URLs with offline pg.Client parity, rejects overrides/conflicts/encodings, and validates schemas & referencePrefix", () => {
    const base = {
      environment: "test" as const,
      appOrigin: DEPLOYED_ORIGIN,
      allowedDestinations: ["/cb"]
    };

    // Offline pg.Client parity across local loopback and verified remote `.invalid` URLs (zero connect calls).
    const parityCases = [
      {
        url: LOCAL_DB_URL,
        expectedHost: "localhost",
        expectedPort: 5432,
        expectedDb: "rooqx_pay",
        expectedTls: false,
        expectedPgSsl: false
      },
      {
        url: "postgresql://rooqx:synthetic_pw@127.0.0.1:5433/rooqx_local?sslmode=disable",
        expectedHost: "127.0.0.1",
        expectedPort: 5433,
        expectedDb: "rooqx_local",
        expectedTls: false,
        expectedPgSsl: false
      },
      {
        url: "postgresql://rooqx:synthetic_pw@[::1]:5432/rooqx_v6?sslmode=verify-full",
        expectedHost: "::1",
        expectedPort: 5432,
        expectedDb: "rooqx_v6",
        expectedTls: true,
        expectedPgSsl: {}
      },
      {
        url: DEPLOYED_DB_URL,
        expectedHost: "db.example.invalid",
        expectedPort: 5432,
        expectedDb: "rooqx_pay",
        expectedTls: true,
        expectedPgSsl: {}
      }
    ];

    for (const item of parityCases) {
      const parsed = parseConfig({ ...base, database: item.url });
      const pgClient = new Client({ connectionString: item.url });
      expect(parsed.database.kind).toBe("url");
      if (parsed.database.kind === "url") {
        expect(parsed.database.host).toBe(item.expectedHost);
        expect(parsed.database.port).toBe(item.expectedPort);
        expect(parsed.database.databaseName).toBe(item.expectedDb);
        expect(parsed.database.tlsVerified).toBe(item.expectedTls);
      }
      expect(pgClient.host).toBe(item.expectedHost);
      expect(pgClient.port).toBe(item.expectedPort);
      expect(pgClient.database).toBe(item.expectedDb);
      expect(pgClient.ssl).toEqual(item.expectedPgSsl);
    }

    // Pool alone (without DATABASE_URL) succeeds.
    const soloPool: DatabasePoolLike = { query: vi.fn() };
    const soloPoolConfig = parseConfig({ ...base, database: soloPool });
    expect(soloPoolConfig.database.kind).toBe("pool");
    if (soloPoolConfig.database.kind === "pool") {
      expect(readDatabasePool(soloPoolConfig.database.pool)).toBe(soloPool);
    }

    // Boundary valid schemas (1 char and 63 chars) and prefixes (2 chars and 12 chars).
    expect(validateDatabaseSchema("a")).toBe("a");
    expect(validateDatabaseSchema("a" + "b0_".repeat(20) + "cd")).toBe("a" + "b0_".repeat(20) + "cd");
    const boundaryOk = parseConfig({
      ...base,
      database: DEPLOYED_DB_URL,
      schema: "a",
      referencePrefix: "ab"
    });
    expect(boundaryOk.schema).toBe("a");
    expect(boundaryOk.referencePrefix).toBe("ab");
    expect(
      parseConfig({
        ...base,
        database: DEPLOYED_DB_URL,
        referencePrefix: "merchant1234"
      }).referencePrefix
    ).toBe("merchant1234");

    // Invalid schemas rejected without normalization.
    for (const badSchema of [
      "",
      "public",
      "information_schema",
      "pg_catalog",
      "pg_toast",
      "pg_temp_1",
      "ROOQX",
      "1abc",
      "rooqx-pay",
      " rooqx",
      "rooqx;drop",
      "a".repeat(64)
    ]) {
      expectRooqxError(() => validateDatabaseSchema(badSchema));
      expectRooqxError(() =>
        parseConfig({ ...base, database: DEPLOYED_DB_URL, schema: badSchema })
      );
    }

    // Reference prefix drift (length <2, >12, uppercase, hyphen, whitespace, Unicode).
    for (const badPrefix of ["", "a", "abcdefgh12345", "RQX", "rq-x", " rqx", "\u0430bc"]) {
      expectRooqxError(() =>
        parseConfig({ ...base, database: DEPLOYED_DB_URL, referencePrefix: badPrefix })
      );
    }

    // Conflicting or invalid database settings (C1).
    expectRooqxError(() => parseConfig({ ...base }));
    expectRooqxError(() =>
      parseConfig({ ...base, database: DEPLOYED_DB_URL }, { DATABASE_URL: `${DEPLOYED_DB_URL}_other` })
    );
    expectRooqxError(() =>
      parseConfig({ ...base, database: soloPool }, { DATABASE_URL: DEPLOYED_DB_URL })
    );
    expectRooqxError(() =>
      parseConfig({ ...base, database: soloPool }, { DATABASE_URL: LOCAL_DB_URL })
    );
    expectRooqxError(() =>
      parseConfig({ ...base, database: soloPool }, { DATABASE_URL: "" })
    );
    expectRooqxError(() =>
      parseConfig({
        ...base,
        database: { query: vi.fn(), url: DEPLOYED_DB_URL } as unknown as DatabasePoolLike
      })
    );

    for (const badDbUrl of [
      "mysql://user:pw@db.example.invalid:3306/db",
      "postgresql://rooqx:pw@db.example.invalid:5432/rooqx_pay",
      "postgresql://rooqx:pw@db.example.invalid:5432/rooqx_pay?sslmode=disable",
      "postgresql://rooqx:pw@db.example.invalid:5432/rooqx_pay?sslmode=require",
      "postgresql://rooqx:pw@db.example.invalid:5432/rooqx_pay?sslmode=verify-ca",
      "postgresql://rooqx:pw@db.example.invalid:5432/rooqx_pay?sslmode=no-verify",
      "postgresql://rooqx:pw@localhost:5432/rooqx_pay?host=remote.example.invalid&sslmode=disable",
      "postgresql://rooqx:pw@localhost:5432/rooqx_pay?hostaddr=192.0.2.10&sslmode=disable",
      "postgresql://rooqx:pw@localhost:5432/rooqx_pay?port=6432",
      "postgresql://rooqx:pw@localhost:5432/rooqx_pay?dbname=other",
      "postgresql://rooqx:pw@db.example.invalid:5432/rooqx_pay?sslmode=verify-full&ssl=false",
      "postgresql://rooqx:pw@db.example.invalid:5432/rooqx_pay?sslmode=verify-full&uselibpqcompat=true",
      "postgresql://rooqx:pw@db.example.invalid:5432/rooqx_pay?sslmode=verify-full&application_name=app",
      "postgresql://rooqx:pw@db.example.invalid:5432/rooqx_pay?sslmode=verify-full&sslmode=disable",
      "postgresql://rooqx:pw@db.example.invalid:5432/rooqx_pay?",
      "postgresql://rooqx:pw@0x7f000001:5432/rooqx_pay",
      "postgresql://rooqx:pw@127.1:5432/rooqx_pay",
      "postgresql://rooqx:pw@%2ftmp:5432/rooqx_pay",
      "postgresql://rooqx:pw@db.example.invalid:5432/%72ooqx_pay?sslmode=verify-full",
      "postgresql://rooqx:pw@db.example.invalid:5432/",
      "postgresql://rooqx:pw@db.example.invalid:5432/a/b",
      "postgresql://rooqx:pw@0.0.0.0:5432/rooqx_pay?sslmode=verify-full"
    ]) {
      expectRooqxError(() => parseConfig({ ...base, database: badDbUrl }));
    }
  });

  test("validates application origins and rejects deceptive, substring, userinfo, and traversal destinations", () => {
    expect(validateApplicationOrigin(DEPLOYED_ORIGIN)).toBe(DEPLOYED_ORIGIN);
    expect(
      validateApplicationOrigin("http://127.0.0.1:3000", { allowLoopbackHttp: true })
    ).toBe("http://127.0.0.1:3000");

    for (const badOrigin of [
      "http://shop.example.invalid",
      "https://shop.example.invalid/",
      "https://shop.example.invalid:443",
      "https://shop.example.invalid:8443",
      "https://shop.example.invalid/path",
      "https://user:pass@shop.example.invalid",
      "https://localhost",
      "https://sub.localhost",
      "https://127.0.0.1",
      "https://[::1]",
      "https://0.0.0.0"
    ]) {
      expectRooqxError(() => validateApplicationOrigin(badOrigin));
    }

    // Local posture rejected in live environment or production/Vercel markers.
    expectRooqxError(() =>
      parseConfig({ environment: "live", deployment: "local", database: LOCAL_DB_URL })
    );
    expectRooqxError(() =>
      parseConfig(
        { environment: "test", deployment: "local", database: LOCAL_DB_URL },
        { NODE_ENV: "production" }
      )
    );
    expectRooqxError(() =>
      parseConfig(
        { environment: "test", deployment: "local", database: LOCAL_DB_URL },
        { VERCEL: "1" }
      )
    );

    const config = parseConfig({
      environment: "test",
      database: DEPLOYED_DB_URL,
      appOrigin: DEPLOYED_ORIGIN,
      allowedDestinations: ["/checkout/success", `${DEPLOYED_ORIGIN}/checkout/cancel`]
    });

    expect(isAllowedDestination(config, `${DEPLOYED_ORIGIN}/checkout/success`)).toBe(true);
    expect(isAllowedDestination(config, "/checkout/cancel")).toBe(true);
    expect(assertAllowedDestination(config, "/checkout/success")).toBe(
      `${DEPLOYED_ORIGIN}/checkout/success`
    );

    const deceptiveTargets = [
      "https://shop.example.invalid.evil.invalid/checkout/success",
      "https://sub.shop.example.invalid/checkout/success",
      "https://evilshop.example.invalid/checkout/success",
      "https://shop.example.invalid@evil.invalid/checkout/success",
      "https://user:pass@shop.example.invalid/checkout/success",
      "https://shop.example.invalid:8443/checkout/success",
      "http://shop.example.invalid/checkout/success",
      "//evil.invalid/checkout/success",
      "https://shop.example.invalid\\@evil.invalid/checkout/success",
      "https://shop.example.invalid/checkout/success/../../admin",
      "/checkout/success/../cancel",
      "/checkout/%2e%2e/checkout/success",
      "https://shop.example.invalid/checkout/success?next=https://evil.invalid",
      "https://shop.example.invalid/checkout/success#frag",
      "https://shop.example.invalid/checkout/success-extra",
      "https://shop.example.invalid/checkout/success/nested",
      "javascript:alert(1)"
    ];

    for (const target of deceptiveTargets) {
      expect(isAllowedDestination(config, target)).toBe(false);
      expectRooqxError(() => assertAllowedDestination(config, target));
    }

    // Registration rejects deceptive destination patterns up front too.
    for (const badRegistration of [
      "https://other.example.invalid/checkout/success",
      "//evil.invalid/checkout/success",
      "/checkout/success/*",
      "/checkout/success?x=1",
      "/checkout/../success",
      "https://shop.example.invalid@evil.invalid/checkout/success"
    ]) {
      expectRooqxError(() =>
        parseConfig({
          environment: "test",
          database: DEPLOYED_DB_URL,
          appOrigin: DEPLOYED_ORIGIN,
          allowedDestinations: [badRegistration]
        })
      );
    }
  });

  test("enforces credential-bound scope proofs (C3), rejects future/forged proofs, mixed modes, unverified previous accounts, stale overlaps, and Paystack legacy misuse", () => {
    const base = {
      environment: "test" as const,
      database: DEPLOYED_DB_URL,
      appOrigin: DEPLOYED_ORIGIN,
      allowedDestinations: ["/cb"]
    };
    const stripeKeyA = makeCanarySecret(["sk", "test", "stripe", "canary", "01a"]);
    const stripeKeyB = makeCanarySecret(["sk", "test", "stripe", "canary", "01b"]);
    const stripePrevKey = makeCanarySecret(["sk", "test", "stripe", "prev", "01"]);
    const stripeTestEnv = {
      STRIPE_SECRET_KEY: stripeKeyA,
      STRIPE_WEBHOOK_SECRET: makeCanarySecret(["whsec", "stripe", "canary", "01"])
    };

    // Missing or forged scopeProof (e.g., plain `{ verified: true }` or proxy).
    expectRooqxError(() =>
      parseConfig(
        {
          ...base,
          providers: [
            { provider: "stripe" } as unknown as RooqxConfigInput["providers"] extends readonly (infer T)[] | undefined
              ? T
              : never
          ]
        },
        stripeTestEnv
      )
    );
    expectRooqxError(() =>
      parseConfig(
        {
          ...base,
          providers: [
            {
              provider: "stripe",
              scopeProof: {
                provider: "stripe",
                environment: "test",
                merchantRef: "acct_forged",
                verified: true
              } as unknown as VerifiedProviderScopeProof
            }
          ]
        },
        stripeTestEnv
      )
    );

    // C3: Proof bound to stripeKeyA fails when stripeKeyB is substituted under identical metadata.
    const proofBoundToA = makeTestProof("stripe", "test", {
      merchantRef: "acct_c3",
      credentialVersion: 1,
      credentialSecret: stripeKeyA
    });
    const okUnchanged = parseConfig(
      { ...base, providers: [{ provider: "stripe", scopeProof: proofBoundToA }] },
      stripeTestEnv,
      NOW
    );
    expect(okUnchanged.providers[0]?.merchant.merchantRef).toBe("acct_c3");

    expectRooqxError(() =>
      parseConfig(
        { ...base, providers: [{ provider: "stripe", scopeProof: proofBoundToA }] },
        { ...stripeTestEnv, STRIPE_SECRET_KEY: stripeKeyB },
        NOW
      )
    );

    // C3: Future verifiedAt (> evaluatedAt) rejected for both active and previous proofs.
    const futureActiveProof = makeTestProof("stripe", "test", {
      merchantRef: "acct_c3_future",
      credentialVersion: 1,
      credentialSecret: stripeKeyA,
      verifiedAt: new Date(NOW.getTime() + 1)
    });
    expectRooqxError(() =>
      parseConfig(
        { ...base, providers: [{ provider: "stripe", scopeProof: futureActiveProof }] },
        stripeTestEnv,
        NOW
      )
    );

    // C3: Vault-backed provider proof binds to vaultSecretRef UUID and rejects substitution.
    const vaultRef1 = "11111111-1111-4111-8111-111111111111";
    const vaultRef2 = "22222222-2222-4222-8222-222222222222";
    const vaultProof1 = makeTestProof("stripe", "test", {
      credentialSource: "vault",
      vaultSecretRef: vaultRef1
    });
    const vaultOk = parseConfig(
      {
        ...base,
        vault: { enabled: true },
        providers: [
          {
            provider: "stripe",
            credentialSource: "vault",
            vaultSecretRef: vaultRef1,
            scopeProof: vaultProof1
          }
        ]
      },
      { ENCRYPTION_KEY: makeSyntheticKeyB64(0x19) },
      NOW
    );
    expect(vaultOk.providers[0]?.apiCredential.vaultSecretRef).toBe(vaultRef1);

    expectRooqxError(() =>
      parseConfig(
        {
          ...base,
          vault: { enabled: true },
          providers: [
            {
              provider: "stripe",
              credentialSource: "vault",
              vaultSecretRef: vaultRef2,
              scopeProof: vaultProof1
            }
          ]
        },
        { ENCRYPTION_KEY: makeSyntheticKeyB64(0x19) },
        NOW
      )
    );

    // Mixed mode: live proof or live key inside test config, and test key in live config.
    const liveStripeProof = makeTestProof("stripe", "live", {
      credentialSecret: makeCanarySecret(["sk", "live", "stripe", "canary", "01"])
    });
    expectRooqxError(() =>
      parseConfig(
        { ...base, providers: [{ provider: "stripe", scopeProof: liveStripeProof }] },
        stripeTestEnv
      )
    );
    expectRooqxError(() =>
      parseConfig(
        { ...base, providers: [{ provider: "stripe", scopeProof: proofBoundToA }] },
        {
          STRIPE_SECRET_KEY: makeCanarySecret(["sk", "live", "stripe", "canary", "01"]),
          STRIPE_WEBHOOK_SECRET: makeCanarySecret(["whsec", "stripe", "canary", "01"])
        }
      )
    );
    const flwTestKey = ["FLWSECK_TEST", "canary", "01", "long"].join("-");
    expectRooqxError(() =>
      parseConfig(
        {
          ...base,
          environment: "live",
          providers: [
            {
              provider: "flutterwave",
              scopeProof: makeTestProof("flutterwave", "live", {
                credentialSecret: ["FLWSECK", "live", "flw", "canary", "01"].join("-")
              })
            }
          ]
        },
        {
          FLUTTERWAVE_SECRET_KEY: flwTestKey,
          FLUTTERWAVE_WEBHOOK_SECRET: makeCanaryStrongToken("flw_wh_01")
        }
      )
    );

    // Stale/expired/revoked/overlong overlap and missing overlap metadata.
    expectRooqxError(() =>
      parseConfig(
        {
          ...base,
          providers: [{ provider: "stripe", scopeProof: proofBoundToA }]
        },
        {
          ...stripeTestEnv,
          STRIPE_WEBHOOK_SECRET_PREVIOUS: makeCanarySecret(["whsec", "stripe", "prev", "01"])
        },
        NOW
      )
    );
    expectRooqxError(() =>
      parseConfig(
        {
          ...base,
          providers: [
            {
              provider: "stripe",
              scopeProof: proofBoundToA,
              webhookOverlap: { validUntil: new Date(NOW.getTime()) }
            }
          ]
        },
        {
          ...stripeTestEnv,
          STRIPE_WEBHOOK_SECRET_PREVIOUS: makeCanarySecret(["whsec", "stripe", "prev", "01"])
        },
        NOW
      )
    );
    expectRooqxError(() =>
      parseConfig(
        {
          ...base,
          providers: [
            {
              provider: "stripe",
              scopeProof: proofBoundToA,
              webhookOverlap: { validUntil: new Date(NOW.getTime() + MAX_OVERLAP_WINDOW_MS + 1) }
            }
          ]
        },
        {
          ...stripeTestEnv,
          STRIPE_WEBHOOK_SECRET_PREVIOUS: makeCanarySecret(["whsec", "stripe", "prev", "01"])
        },
        NOW
      )
    );
    expectRooqxError(() =>
      parseConfig(
        {
          ...base,
          providers: [
            {
              provider: "stripe",
              scopeProof: proofBoundToA,
              webhookOverlap: { validUntil: FUTURE_WITHIN_WINDOW, revokedAt: NOW }
            }
          ]
        },
        {
          ...stripeTestEnv,
          STRIPE_WEBHOOK_SECRET_PREVIOUS: makeCanarySecret(["whsec", "stripe", "prev", "01"])
        },
        NOW
      )
    );

    // Previous API credential: rejects different merchantRef, substituted previous secret, future proof, same version, eligible:false, or auto-fallback.
    const activeV2Proof = makeTestProof("stripe", "test", {
      merchantRef: "acct_a",
      credentialVersion: 2,
      credentialSecret: stripeKeyA
    });
    const wrongMerchantV1Proof = makeTestProof("stripe", "test", {
      merchantRef: "acct_b",
      credentialVersion: 1,
      credentialSecret: stripePrevKey
    });
    const sameMerchantV1Proof = makeTestProof("stripe", "test", {
      merchantRef: "acct_a",
      credentialVersion: 1,
      credentialSecret: stripePrevKey
    });
    const substitutedPrevProof = makeTestProof("stripe", "test", {
      merchantRef: "acct_a",
      credentialVersion: 1,
      credentialSecret: makeCanarySecret(["sk", "test", "stripe", "prev", "other"])
    });
    const futurePrevProof = makeTestProof("stripe", "test", {
      merchantRef: "acct_a",
      credentialVersion: 1,
      credentialSecret: stripePrevKey,
      verifiedAt: new Date(NOW.getTime() + 1)
    });
    const sameMerchantV2Proof = makeTestProof("stripe", "test", {
      merchantRef: "acct_a",
      credentialVersion: 2,
      credentialSecret: stripePrevKey
    });

    for (const badPrev of [
      {
        version: 1,
        validUntil: FUTURE_WITHIN_WINDOW,
        scopeProof: wrongMerchantV1Proof,
        eligible: true as const
      },
      {
        version: 1,
        validUntil: FUTURE_WITHIN_WINDOW,
        scopeProof: substitutedPrevProof,
        eligible: true as const
      },
      {
        version: 1,
        validUntil: FUTURE_WITHIN_WINDOW,
        scopeProof: futurePrevProof,
        eligible: true as const
      },
      {
        version: 2,
        validUntil: FUTURE_WITHIN_WINDOW,
        scopeProof: sameMerchantV2Proof,
        eligible: true as const
      },
      {
        version: 1,
        validUntil: FUTURE_WITHIN_WINDOW,
        scopeProof: sameMerchantV1Proof,
        eligible: false as unknown as true
      },
      {
        version: 1,
        validUntil: FUTURE_WITHIN_WINDOW,
        scopeProof: sameMerchantV1Proof,
        eligible: true as const,
        autoFallbackOnAuthFailure: true as unknown as false
      }
    ]) {
      expectRooqxError(() =>
        parseConfig(
          {
            ...base,
            providers: [
              {
                provider: "stripe",
                credentialVersion: 2,
                scopeProof: activeV2Proof,
                previousApiCredential: badPrev
              }
            ]
          },
          {
            ...stripeTestEnv,
            STRIPE_SECRET_KEY_PREVIOUS: stripePrevKey
          },
          NOW
        )
      );
    }

    // Paystack signing rules: separate PAYSTACK_WEBHOOK_SECRET required by default; reusing API key rejected; legacy requires ack.
    const paystackTestApiKey = makeCanarySecret(["sk", "test", "paystack", "canary", "01"]);
    const paystackProof = makeTestProof("paystack", "test", {
      credentialSecret: paystackTestApiKey
    });
    expectRooqxError(() =>
      parseConfig(
        { ...base, providers: [{ provider: "paystack", scopeProof: paystackProof }] },
        { PAYSTACK_SECRET_KEY: paystackTestApiKey }
      )
    );
    expectRooqxError(() =>
      parseConfig(
        { ...base, providers: [{ provider: "paystack", scopeProof: paystackProof }] },
        { PAYSTACK_SECRET_KEY: paystackTestApiKey, PAYSTACK_WEBHOOK_SECRET: paystackTestApiKey }
      )
    );
    expectRooqxError(() =>
      parseConfig(
        {
          ...base,
          providers: [
            {
              provider: "paystack",
              scopeProof: paystackProof,
              webhookSigningMode: "legacy_api_secret"
            }
          ]
        },
        { PAYSTACK_SECRET_KEY: paystackTestApiKey }
      )
    );
    const legacyOk = parseConfig(
      {
        ...base,
        providers: [
          {
            provider: "paystack",
            scopeProof: paystackProof,
            webhookSigningMode: "legacy_api_secret",
            acknowledgedUnmigratedEndpoint: true
          }
        ]
      },
      { PAYSTACK_SECRET_KEY: paystackTestApiKey }
    );
    expect(legacyOk.providers[0]?.webhookSigning.mode).toBe("legacy_api_secret");
    expectRooqxError(() =>
      parseConfig(
        {
          ...base,
          providers: [
            {
              provider: "paystack",
              scopeProof: paystackProof,
              webhookSigningMode: "legacy_api_secret",
              acknowledgedUnmigratedEndpoint: true
            }
          ]
        },
        {
          PAYSTACK_SECRET_KEY: paystackTestApiKey,
          PAYSTACK_WEBHOOK_SECRET: makeCanaryStrongToken("paystack_wh_conflict")
        }
      )
    );

    // Flutterwave v4 unsupported; vault-backed provider forbids simultaneous env secrets.
    expectRooqxError(
      () =>
        parseConfig(
          {
            ...base,
            providers: [
              {
                provider: "flutterwave",
                apiVersion: "v4",
                scopeProof: makeTestProof("flutterwave", "test", { credentialSecret: flwTestKey })
              }
            ]
          },
          {
            FLUTTERWAVE_SECRET_KEY: flwTestKey,
            FLUTTERWAVE_WEBHOOK_SECRET: makeCanaryStrongToken("flw_wh_test")
          }
        ),
      "UNSUPPORTED_CAPABILITY"
    );

    expectRooqxError(() =>
      parseConfig(
        {
          ...base,
          vault: { enabled: true },
          providers: [
            {
              provider: "stripe",
              credentialSource: "vault",
              vaultSecretRef: vaultRef1,
              scopeProof: vaultProof1
            }
          ]
        },
        {
          ENCRYPTION_KEY: makeSyntheticKeyB64(0x12),
          ...stripeTestEnv
        }
      )
    );
  });

  test("parses ENCRYPTION_KEYS and ENCRYPTION_KEY strictly and rejects malformed, duplicate, ambiguous, and obsolete keys", () => {
    const k1 = makeSyntheticKeyB64(0x11);
    const k2 = makeSyntheticKeyB64(0x22);
    const k3 = makeSyntheticKeyB64(0x33);

    expect(parseEncryptionKeys({})).toEqual({ enabled: false });

    // Single ENCRYPTION_KEY implies version 1.
    const single = parseEncryptionKeys({ ENCRYPTION_KEY: k1 });
    expect(single.enabled).toBe(true);
    if (single.enabled) {
      expect(single.activeVersion).toBe(1);
      expect(single.keys).toHaveLength(1);
      expect(single.keys[0]?.version).toBe(1);
      const unwrapped = readSecretBytes(single.keys[0]!.key);
      expect(unwrapped).toEqual(new Uint8Array(32).fill(0x11));
      unwrapped.fill(0xff);
      expect(readSecretBytes(single.keys[0]!.key)).toEqual(new Uint8Array(32).fill(0x11));
    }

    // Unsorted ENCRYPTION_KEYS preserves exact order: first entry is active.
    const multi = parseEncryptionKeys({ ENCRYPTION_KEYS: `2:${k2},10:${k1},5:${k3}` });
    expect(multi.enabled).toBe(true);
    if (multi.enabled) {
      expect(multi.activeVersion).toBe(2);
      expect(multi.keys.map((entry) => entry.version)).toEqual([2, 10, 5]);
    }

    const kUrlSource = makeSyntheticKeyB64(0xfb);
    const nonCanonical = `${k1.slice(0, 42)}B=`;
    const urlSafe = kUrlSource.replace(/\+/g, "-").replace(/\//g, "_");
    expect(urlSafe).not.toBe(kUrlSource);
    const short31 = Buffer.alloc(31, 0x11).toString("base64");
    const long33 = Buffer.alloc(33, 0x11).toString("base64");
    const allZero32 = Buffer.alloc(32, 0x00).toString("base64");

    const vaultTestBase = {
      environment: "test" as const,
      database: DEPLOYED_DB_URL,
      appOrigin: DEPLOYED_ORIGIN,
      allowedDestinations: ["/cb"]
    };
    expectRooqxError(() =>
      parseConfig({ ...vaultTestBase, vault: { enabled: false } }, { ENCRYPTION_KEY: k1 })
    );
    expectRooqxError(() =>
      parseConfig({ ...vaultTestBase, vault: { enabled: true } }, {})
    );

    for (const badEnv of [
      { ENCRYPTION_KEY_PREVIOUS: k1 },
      { ENCRYPTION_KEY_PREVIOUS: "" },
      { ENCRYPTION_KEY: k1, ENCRYPTION_KEY_PREVIOUS: k2 },
      { ENCRYPTION_KEYS: `1:${k1}`, ENCRYPTION_KEY: k1 },
      { ENCRYPTION_KEY: "" },
      { ENCRYPTION_KEY: ` ${k1}` },
      { ENCRYPTION_KEY: nonCanonical },
      { ENCRYPTION_KEY: urlSafe },
      { ENCRYPTION_KEY: short31 },
      { ENCRYPTION_KEY: long33 },
      { ENCRYPTION_KEY: allZero32 },
      { ENCRYPTION_KEYS: "" },
      { ENCRYPTION_KEYS: `0:${k1}` },
      { ENCRYPTION_KEYS: `-1:${k1}` },
      { ENCRYPTION_KEYS: `01:${k1}` },
      { ENCRYPTION_KEYS: `2147483648:${k1}` },
      { ENCRYPTION_KEYS: `1:${k1},` },
      { ENCRYPTION_KEYS: `1:${k1},1:${k2}` },
      { ENCRYPTION_KEYS: `1:${k1},2:${k1}` },
      { ENCRYPTION_KEYS: `1:${k1}, 2:${k2}` },
      { ENCRYPTION_KEYS: `${k1}` }
    ]) {
      expectRooqxError(() => parseEncryptionKeys(badEnv));
    }
  });

  test("separates cron, Vercel, admin, queue, and security settings and rejects cross-purpose secret reuse", () => {
    const base = {
      environment: "test" as const,
      database: DEPLOYED_DB_URL,
      appOrigin: DEPLOYED_ORIGIN,
      allowedDestinations: ["/cb"]
    };

    expectRooqxError(() => parseConfig({ ...base, cron: { enabled: true } }, {}));
    expectRooqxError(() => parseConfig({ ...base, vercelCron: { enabled: true } }, {}));
    expectRooqxError(() => parseConfig({ ...base, admin: { mode: "standalone" } }, {}));
    expectRooqxError(() => parseConfig({ ...base, admin: { mode: "local_preview" } }, {}));
    expectRooqxError(() => parseConfig({ ...base, queue: { mode: "bullmq" } }, {}));
    expectRooqxError(
      () => parseConfig({ ...base, queue: { mode: "qstash" } }, {}),
      "UNSUPPORTED_CAPABILITY"
    );

    // Simultaneous queue adapter + REDIS_URL rejected.
    expectRooqxError(() =>
      parseConfig(
        { ...base, queue: { mode: "bullmq", adapter: { enqueue: vi.fn() } } },
        { REDIS_URL: "rediss://default:canary_redis_pw@redis.example.invalid:6380" }
      )
    );

    // Non-TLS redis:// rejected on remote host, accepted on loopback; rediss:// accepted on remote host.
    expectRooqxError(() =>
      parseConfig(
        { ...base, queue: { mode: "bullmq" } },
        { REDIS_URL: "redis://default:canary@redis.example.invalid:6379" }
      )
    );
    const bullmqRemote = parseConfig(
      { ...base, queue: { mode: "bullmq" } },
      { REDIS_URL: "rediss://default:canary_redis_pw_01@redis.example.invalid:6380" }
    );
    expect(bullmqRemote.queue.mode).toBe("bullmq");
    if (bullmqRemote.queue.mode === "bullmq" && bullmqRemote.queue.source === "url") {
      expect(bullmqRemote.queue.tls).toBe(true);
      expect(bullmqRemote.queue.host).toBe("redis.example.invalid");
    }

    // Cross-purpose secret reuse rejected.
    const sharedSecret = makeCanaryStrongToken("shared_secret_canary");
    expectRooqxError(() =>
      parseConfig(
        {
          ...base,
          cron: { enabled: true },
          admin: { mode: "standalone" }
        },
        {
          RQXP_CRON_SECRET: sharedSecret,
          ROOQX_ADMIN_SECRET: sharedSecret
        }
      )
    );

    // Routing to unconfigured provider and invalid plan/pack money rejected.
    expectRooqxError(() =>
      parseConfig({
        ...base,
        routing: { byCurrency: { USD: "stripe" } }
      })
    );
    expectRooqxError(() =>
      parseConfig({
        ...base,
        plans: {
          bad_plan: {
            amountMinor: 0,
            currency: "USD",
            interval: "month",
            entitlements: ["pro"]
          }
        }
      })
    );
    expectRooqxError(() =>
      parseConfig({
        ...base,
        packs: {
          bad_pack: {
            amountMinor: 1000,
            currency: "NGN",
            creditAmount: 1.5
          }
        }
      })
    );
  });

  test("redacts all canary secrets across error messages, safe errors, safe logs, and config serialization", () => {
    const canaries = {
      dbPassword: "synthetic_canary_db_password_9911",
      stripeApi: makeCanarySecret(["sk", "test", "canary", "stripe", "api", "9911"]),
      stripeWh: makeCanarySecret(["whsec", "canary", "stripe", "wh", "9911"]),
      admin: makeCanaryStrongToken("canary_admin_9911"),
      cron: makeCanaryStrongToken("canary_cron_9911"),
      redisPw: "synthetic_canary_redis_pw_9911",
      checkoutKey: makeCanaryStrongToken("canary_checkout_hmac_9911"),
      vaultKeyB64: makeSyntheticKeyB64(0x7a)
    };

    const validConfig = parseConfig(
      {
        environment: "test",
        database: `postgresql://rooqx:${canaries.dbPassword}@db.example.invalid:5432/rooqx_pay?sslmode=verify-full`,
        appOrigin: DEPLOYED_ORIGIN,
        allowedDestinations: ["/cb"],
        providers: [
          {
            provider: "stripe",
            scopeProof: makeTestProof("stripe", "test", { credentialSecret: canaries.stripeApi })
          }
        ],
        vault: { enabled: true },
        cron: { enabled: true },
        admin: { mode: "standalone" },
        queue: { mode: "bullmq" },
        security: { checkoutSigningKey: canaries.checkoutKey }
      },
      {
        STRIPE_SECRET_KEY: canaries.stripeApi,
        STRIPE_WEBHOOK_SECRET: canaries.stripeWh,
        ENCRYPTION_KEY: canaries.vaultKeyB64,
        RQXP_CRON_SECRET: canaries.cron,
        ROOQX_ADMIN_SECRET: canaries.admin,
        REDIS_URL: `rediss://default:${canaries.redisPw}@redis.example.invalid:6380`
      }
    );

    const serializedOutputs = [
      stringifyWithBigInt(validConfig),
      String(validConfig),
      util.inspect(validConfig, { depth: null, showHidden: true })
    ];
    for (const text of serializedOutputs) {
      for (const canary of Object.values(canaries)) {
        expect(text).not.toContain(canary);
      }
    }

    const logCalls: unknown[] = [];
    const destination = {
      info(event: unknown) {
        logCalls.push(event);
      }
    };

    const caught = expectRooqxError(() =>
      parseConfig(
        {
          environment: "test",
          database: `postgresql://rooqx:${canaries.dbPassword}@db.example.invalid:5432/rooqx_pay?sslmode=disable`,
          appOrigin: "http://shop.example.invalid",
          allowedDestinations: ["/cb"]
        },
        {
          ROOQX_ADMIN_SECRET: canaries.admin,
          ENCRYPTION_KEY_PREVIOUS: canaries.vaultKeyB64
        }
      )
    );

    emitLog(destination, { action: "settle", result: "error", error: caught } as LogOptions);
    const errorDiagnostics = [
      String(caught),
      JSON.stringify(caught),
      JSON.stringify(toSafeError(caught)),
      util.inspect(caught, { depth: null, showHidden: true }),
      JSON.stringify(logCalls)
    ];
    for (const text of errorDiagnostics) {
      for (const canary of Object.values(canaries)) {
        expect(text).not.toContain(canary);
      }
      expect(text).not.toContain("ZodError");
      expect(text).not.toContain("invalid_type");
    }
  });

  test("protects injected pg.Pool, queue adapter, and callback objects from JSON, deep inspect, mutation, and freezing without connecting (C2)", async () => {
    const poolCanary = "CANARY_POOL_PW_C2_9911";
    const queueCanary = "CANARY_QUEUE_PW_C2_9911";
    const callbackCanary = "CANARY_CALLBACK_SECRET_C2_9911";
    const hookHits = { poolToJson: 0, poolInspect: 0, queueToJson: 0, cbToJson: 0 };

    const pgPool = new Pool({
      connectionString: `postgresql://rooqx:${poolCanary}@db.example.invalid:5432/rooqx_pay?sslmode=verify-full`
    });
    const decoratedPool = Object.assign(pgPool, {
      toJSON() {
        hookHits.poolToJson += 1;
        return { leaked: poolCanary };
      },
      [util.inspect.custom]() {
        hookHits.poolInspect += 1;
        return poolCanary;
      }
    });

    const queueAdapter: QueueAdapterLike & { nested: { secret: string }; toJSON: () => unknown } = {
      enqueue: vi.fn(),
      nested: { secret: queueCanary },
      toJSON() {
        hookHits.queueToJson += 1;
        return { leaked: queueCanary };
      }
    };

    const authorizeFn = Object.assign(
      vi.fn(() => true),
      {
        secretTag: callbackCanary,
        toJSON() {
          hookHits.cbToJson += 1;
          return { leaked: callbackCanary };
        }
      }
    );
    const resolveCustomerFn = Object.assign(
      vi.fn(() => ({ id: "c1" })),
      { secretTag: callbackCanary }
    );
    const onPaymentSucceededFn = Object.assign(
      vi.fn(),
      { secretTag: callbackCanary }
    );

    try {
      const config = parseConfig({
        environment: "test",
        database: decoratedPool,
        appOrigin: DEPLOYED_ORIGIN,
        allowedDestinations: ["/cb"],
        admin: { mode: "embedded", authorize: authorizeFn },
        queue: { mode: "bullmq", adapter: queueAdapter },
        resolveCustomer: resolveCustomerFn,
        hooks: { onPaymentSucceeded: onPaymentSucceededFn }
      });

      const serializationTargets = [
        stringifyWithBigInt(config),
        util.inspect(config, { depth: null, showHidden: true }),
        JSON.stringify(config.database),
        util.inspect(config.database, { depth: null, showHidden: true }),
        JSON.stringify(config.queue),
        util.inspect(config.queue, { depth: null, showHidden: true }),
        JSON.stringify(config.admin),
        util.inspect(config.admin, { depth: null, showHidden: true }),
        JSON.stringify(config.hooks),
        util.inspect(config.hooks, { depth: null, showHidden: true })
      ];

      for (const text of serializationTargets) {
        expect(text).not.toContain(poolCanary);
        expect(text).not.toContain(queueCanary);
        expect(text).not.toContain(callbackCanary);
      }
      expect(hookHits).toEqual({ poolToJson: 0, poolInspect: 0, queueToJson: 0, cbToJson: 0 });
      expect(pgPool.totalCount).toBe(0);
      expect(pgPool.idleCount).toBe(0);

      // Original handles retain exact identity and are neither frozen nor mutated.
      expect(Object.isFrozen(pgPool)).toBe(false);
      expect(Object.isFrozen(queueAdapter)).toBe(false);
      expect(Object.isFrozen(authorizeFn)).toBe(false);
      if (config.database.kind === "pool") {
        expect(readDatabasePool(config.database.pool)).toBe(decoratedPool);
      }
      if (config.queue.mode === "bullmq" && config.queue.source === "handle") {
        expect(readQueueAdapter(config.queue.adapter)).toBe(queueAdapter);
      }
      if (config.admin.mode === "embedded") {
        expect(readCallback(config.admin.authorize)).toBe(authorizeFn);
      }
      expect(readCallback(config.resolveCustomer!)).toBe(resolveCustomerFn);
      expect(readCallback(config.hooks.onPaymentSucceeded!)).toBe(onPaymentSucceededFn);

      // Cross-handle unwrapping and forged handle unwrapping fail closed.
      if (config.database.kind === "pool") {
        const poolHandle = config.database.pool;
        expectRooqxError(() =>
          readQueueAdapter(poolHandle as unknown as QueueAdapterHandle)
        );
      }
      expectRooqxError(() => readDatabasePool({} as DatabasePoolHandle));
      expectRooqxError(() => readQueueAdapter({} as QueueAdapterHandle));
      expectRooqxError(() => readCallback({} as CallbackHandle<() => void>));
    } finally {
      await pgPool.end();
    }
  });

  test("keeps rotation deadlines and verification timestamps immutable against input and output Date mutations (C4)", () => {
    const apiKeyV2 = makeCanarySecret(["sk", "test", "stripe", "c4", "v2"]);
    const apiKeyV1 = makeCanarySecret(["sk", "test", "stripe", "c4", "v1"]);
    const verifiedInput = new Date(NOW.getTime() - 60_000);
    const apiOverlapInput = new Date(FUTURE_WITHIN_WINDOW.getTime());
    const webhookOverlapInput = new Date(FUTURE_WITHIN_WINDOW.getTime() + 60_000);

    const activeProof = makeTestProof("stripe", "test", {
      merchantRef: "acct_c4",
      credentialVersion: 2,
      credentialSecret: apiKeyV2,
      verifiedAt: verifiedInput
    });
    const prevProof = makeTestProof("stripe", "test", {
      merchantRef: "acct_c4",
      credentialVersion: 1,
      credentialSecret: apiKeyV1,
      verifiedAt: verifiedInput
    });

    const config = parseConfig(
      {
        environment: "test",
        database: DEPLOYED_DB_URL,
        appOrigin: DEPLOYED_ORIGIN,
        allowedDestinations: ["/cb"],
        providers: [
          {
            provider: "stripe",
            credentialVersion: 2,
            scopeProof: activeProof,
            webhookOverlap: { validUntil: webhookOverlapInput },
            previousApiCredential: {
              version: 1,
              validUntil: apiOverlapInput,
              scopeProof: prevProof,
              eligible: true
            }
          }
        ]
      },
      {
        STRIPE_SECRET_KEY: apiKeyV2,
        STRIPE_SECRET_KEY_PREVIOUS: apiKeyV1,
        STRIPE_WEBHOOK_SECRET: makeCanarySecret(["whsec", "stripe", "c4", "v2"]),
        STRIPE_WEBHOOK_SECRET_PREVIOUS: makeCanarySecret(["whsec", "stripe", "c4", "v1"])
      },
      NOW
    );

    // Mutate both input Dates and returned Dates; subsequent reads must preserve original timestamps.
    verifiedInput.setUTCFullYear(2040);
    apiOverlapInput.setUTCFullYear(2040);
    webhookOverlapInput.setUTCFullYear(2040);

    config.providers[0]!.merchant.verifiedAt.setUTCFullYear(2040);
    config.providers[0]!.apiCredential.previous!.validUntil.setUTCFullYear(2040);
    config.providers[0]!.webhookSigning.overlap!.validUntil.setUTCFullYear(2040);

    expect(config.providers[0]!.merchant.verifiedAt.getTime()).toBe(NOW.getTime() - 60_000);
    expect(config.providers[0]!.apiCredential.previous!.validUntil.getTime()).toBe(
      FUTURE_WITHIN_WINDOW.getTime()
    );
    expect(config.providers[0]!.webhookSigning.overlap!.validUntil.getTime()).toBe(
      FUTURE_WITHIN_WINDOW.getTime() + 60_000
    );
  });

  test("guards Date timestamps with native Date.prototype.getTime and prevents foreign error leaks (C5)", () => {
    const timeMarker = "SYNTHETIC_TIME_MARKER_C5_9911";
    let getTimeCalls = 0;

    function withPoisonedGetTime(date: Date): Date {
      Object.defineProperty(date, "getTime", {
        value() {
          getTimeCalls += 1;
          throw new Error(timeMarker);
        }
      });
      return date;
    }

    const apiKeyV2 = makeCanarySecret(["sk", "test", "stripe", "c5", "v2"]);
    const apiKeyV1 = makeCanarySecret(["sk", "test", "stripe", "c5", "v1"]);
    const poisonedVerifiedAt = withPoisonedGetTime(new Date(NOW.getTime()));
    const poisonedOverlapUntil = withPoisonedGetTime(new Date(FUTURE_WITHIN_WINDOW.getTime()));
    const poisonedEvalAt = withPoisonedGetTime(new Date(NOW.getTime()));

    const proofV2 = makeTestProof("stripe", "test", {
      merchantRef: "acct_c5",
      credentialVersion: 2,
      credentialSecret: apiKeyV2,
      verifiedAt: poisonedVerifiedAt
    });
    const proofV1 = makeTestProof("stripe", "test", {
      merchantRef: "acct_c5",
      credentialVersion: 1,
      credentialSecret: apiKeyV1,
      verifiedAt: poisonedVerifiedAt
    });

    const ok = parseConfig(
      {
        environment: "test",
        database: DEPLOYED_DB_URL,
        appOrigin: DEPLOYED_ORIGIN,
        allowedDestinations: ["/cb"],
        providers: [
          {
            provider: "stripe",
            credentialVersion: 2,
            scopeProof: proofV2,
            webhookOverlap: { validUntil: poisonedOverlapUntil },
            previousApiCredential: {
              version: 1,
              validUntil: poisonedOverlapUntil,
              scopeProof: proofV1,
              eligible: true
            }
          }
        ]
      },
      {
        STRIPE_SECRET_KEY: apiKeyV2,
        STRIPE_SECRET_KEY_PREVIOUS: apiKeyV1,
        STRIPE_WEBHOOK_SECRET: makeCanarySecret(["whsec", "stripe", "c5", "v2"]),
        STRIPE_WEBHOOK_SECRET_PREVIOUS: makeCanarySecret(["whsec", "stripe", "c5", "v1"])
      },
      poisonedEvalAt
    );
    expect(ok.environment).toBe("test");
    expect(getTimeCalls).toBe(0);

    // Invalid Date, poisoned revokedAt, and fake Date prototype objects fail with library-owned VALIDATION_ERROR.
    const invalidNaNDate = withPoisonedGetTime(new Date(Number.NaN));
    const fakeDateProto = Object.create(Date.prototype) as Date;
    Object.defineProperty(fakeDateProto, "getTime", {
      value() {
        getTimeCalls += 1;
        throw new Error(timeMarker);
      }
    });

    const logCalls: unknown[] = [];
    const destination = {
      info(event: unknown) {
        logCalls.push(event);
      }
    };

    for (const badEval of [invalidNaNDate, fakeDateProto]) {
      const caught = expectRooqxError(() =>
        parseConfig(
          {
            environment: "test",
            database: DEPLOYED_DB_URL,
            appOrigin: DEPLOYED_ORIGIN,
            allowedDestinations: ["/cb"]
          },
          {},
          badEval
        )
      );
      emitLog(destination, { action: "settle", result: "error", error: caught } as LogOptions);
      expect(String(caught)).not.toContain(timeMarker);
      expect(JSON.stringify(toSafeError(caught))).not.toContain(timeMarker);
    }

    expectRooqxError(() =>
      makeTestProof("stripe", "test", {
        credentialSecret: apiKeyV2,
        verifiedAt: invalidNaNDate
      })
    );
    expectRooqxError(() =>
      parseConfig(
        {
          environment: "test",
          database: DEPLOYED_DB_URL,
          appOrigin: DEPLOYED_ORIGIN,
          allowedDestinations: ["/cb"],
          providers: [
            {
              provider: "stripe",
              credentialVersion: 2,
              scopeProof: proofV2,
              webhookOverlap: {
                validUntil: FUTURE_WITHIN_WINDOW,
                revokedAt: withPoisonedGetTime(new Date(NOW.getTime()))
              }
            }
          ]
        },
        {
          STRIPE_SECRET_KEY: apiKeyV2,
          STRIPE_WEBHOOK_SECRET: makeCanarySecret(["whsec", "stripe", "c5", "v2"]),
          STRIPE_WEBHOOK_SECRET_PREVIOUS: makeCanarySecret(["whsec", "stripe", "c5", "v1"])
        },
        NOW
      )
    );
    expect(JSON.stringify(logCalls)).not.toContain(timeMarker);
    expect(getTimeCalls).toBe(0);
  });

  test("does not read process.env implicitly, does not mutate inputs, and rejects hostile proxies/getters at runtime", () => {
    const processEnvBackup = { ...process.env };
    process.env.DATABASE_URL = DEPLOYED_DB_URL;
    process.env.ROOQX_ADMIN_SECRET = makeCanaryStrongToken("process_env_should_not_be_read");

    try {
      expectRooqxError(() =>
        parseConfig({
          environment: "test",
          appOrigin: DEPLOYED_ORIGIN,
          allowedDestinations: ["/cb"]
        })
      );
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in processEnvBackup)) {
          delete process.env[key];
        }
      }
      Object.assign(process.env, processEnvBackup);
    }

    const destinations = ["/checkout/success"];
    const plansInput = {
      basic: {
        amountMinor: 1000,
        currency: "USD" as const,
        interval: "month" as const,
        entitlements: ["basic"]
      }
    };
    const rawOptions: RooqxConfigInput = {
      environment: "test",
      database: DEPLOYED_DB_URL,
      appOrigin: DEPLOYED_ORIGIN,
      allowedDestinations: destinations,
      plans: plansInput
    };
    const beforeSnapshot = JSON.stringify(rawOptions);
    const parsed = parseConfig(rawOptions);
    expect(JSON.stringify(rawOptions)).toBe(beforeSnapshot);
    expect(parsed.allowedDestinations).not.toBe(destinations);

    const trap = vi.fn(() => {
      throw new Error("Hostile trap must not run");
    });
    const proxyOptions = new Proxy(rawOptions, {
      get: trap,
      has: trap,
      ownKeys: trap,
      getOwnPropertyDescriptor: trap,
      getPrototypeOf: trap
    });
    const revokedOptions = Proxy.revocable(rawOptions, {});
    revokedOptions.revoke();
    const proxyFn = new Proxy(() => true, { apply: trap, get: trap });

    expectRooqxError(() => parseConfig(proxyOptions as unknown as RooqxConfigInput));
    expectRooqxError(() => parseConfig(revokedOptions.proxy as unknown as RooqxConfigInput));
    expectRooqxError(() =>
      parseConfig({ ...rawOptions, resolveCustomer: proxyFn as unknown as (id: string) => unknown })
    );

    const getterOptions = { ...rawOptions };
    Object.defineProperty(getterOptions, "schema", { enumerable: true, get: trap });
    expectRooqxError(() => parseConfig(getterOptions as unknown as RooqxConfigInput));

    const getterEnv: Record<string, string | undefined> = {};
    Object.defineProperty(getterEnv, "DATABASE_URL", { enumerable: true, get: trap });
    expectRooqxError(() =>
      parseConfig(
        {
          environment: "test",
          appOrigin: DEPLOYED_ORIGIN,
          allowedDestinations: ["/cb"]
        },
        getterEnv
      )
    );
    expect(trap).not.toHaveBeenCalled();

    expectRooqxError(() => readSecretString({} as SecretHandle));
    expectRooqxError(() => readSecretBytes({} as SecretHandle));

    const protoPlan = JSON.parse(
      '{"__proto__":{"amountMinor":100,"currency":"USD","interval":"month","entitlements":["x"]}}'
    ) as unknown as RooqxConfigInput["plans"];
    expectRooqxError(() => parseConfig({ ...rawOptions, plans: protoPlan }));

    expectRooqxError(() =>
      parseConfig(
        {
          environment: "test",
          appOrigin: DEPLOYED_ORIGIN,
          allowedDestinations: ["/cb"]
        },
        { DATABASE_URL: 12345 as unknown as string }
      )
    );
  });

  test("materializes default PostgreSQL port deterministically so PGPORT cannot override validated target (C1a)", () => {
    const hadPgPort = "PGPORT" in process.env;
    const prevPgPort = process.env.PGPORT;
    const portlessUrl = "postgresql://db.example.invalid/billing?sslmode=verify-full";
    const explicitDefaultUrl = "postgresql://db.example.invalid:5432/billing?sslmode=verify-full";
    const explicitNonDefaultUrl = "postgresql://db.example.invalid:5439/billing?sslmode=verify-full";
    const credsPortlessUrl =
      "postgresql://rooqx:p%40ss_canary@db.example.invalid/billing?sslmode=verify-full";
    const ipv6LocalPortlessUrl = "postgresql://[::1]/billing";

    try {
      delete process.env.PGPORT;
      const cfgAbsent = parseConfig(
        {
          environment: "test",
          database: portlessUrl,
          appOrigin: DEPLOYED_ORIGIN,
          allowedDestinations: ["/cb"]
        },
        {}
      );
      expect(cfgAbsent.database.kind).toBe("url");
      if (cfgAbsent.database.kind === "url") {
        expect(cfgAbsent.database.port).toBe(5432);
        const clientAbsent = new Client({
          connectionString: readSecretString(cfgAbsent.database.connectionUrl)
        });
        expect(clientAbsent.port).toBe(5432);
      }

      process.env.PGPORT = "5555";

      const cfgOmittedWithPgPort = parseConfig(
        {
          environment: "test",
          database: portlessUrl,
          appOrigin: DEPLOYED_ORIGIN,
          allowedDestinations: ["/cb"]
        },
        {}
      );
      expect(cfgOmittedWithPgPort.database.kind).toBe("url");
      if (cfgOmittedWithPgPort.database.kind === "url") {
        expect(cfgOmittedWithPgPort.database.port).toBe(5432);
        expect(cfgOmittedWithPgPort.database.databaseName).toBe("billing");
        expect(cfgOmittedWithPgPort.database.tlsVerified).toBe(true);
        const clientOverrideAttempt = new Client({
          connectionString: readSecretString(cfgOmittedWithPgPort.database.connectionUrl)
        });
        expect(clientOverrideAttempt.port).toBe(5432);
        expect(clientOverrideAttempt.host).toBe("db.example.invalid");
        expect(clientOverrideAttempt.database).toBe("billing");
      }

      const cfgExplicitDefault = parseConfig(
        {
          environment: "test",
          database: explicitDefaultUrl,
          appOrigin: DEPLOYED_ORIGIN,
          allowedDestinations: ["/cb"]
        },
        {}
      );
      if (cfgExplicitDefault.database.kind === "url") {
        const clientExplicitDefault = new Client({
          connectionString: readSecretString(cfgExplicitDefault.database.connectionUrl)
        });
        expect(clientExplicitDefault.port).toBe(5432);
      }

      const cfgNonDefault = parseConfig(
        {
          environment: "test",
          database: explicitNonDefaultUrl,
          appOrigin: DEPLOYED_ORIGIN,
          allowedDestinations: ["/cb"]
        },
        {}
      );
      if (cfgNonDefault.database.kind === "url") {
        expect(cfgNonDefault.database.port).toBe(5439);
        const clientNonDefault = new Client({
          connectionString: readSecretString(cfgNonDefault.database.connectionUrl)
        });
        expect(clientNonDefault.port).toBe(5439);
      }

      const cfgCreds = parseConfig(
        {
          environment: "test",
          database: credsPortlessUrl,
          appOrigin: DEPLOYED_ORIGIN,
          allowedDestinations: ["/cb"]
        },
        {}
      );
      if (cfgCreds.database.kind === "url") {
        expect(cfgCreds.database.port).toBe(5432);
        expect(cfgCreds.database.tlsVerified).toBe(true);
        const clientCreds = new Client({
          connectionString: readSecretString(cfgCreds.database.connectionUrl)
        });
        expect(clientCreds.port).toBe(5432);
        expect(clientCreds.user).toBe("rooqx");
        expect(clientCreds.password).toBe("p@ss_canary");
        expect(clientCreds.database).toBe("billing");
      }

      const cfgIpv6 = parseConfig(
        {
          environment: "test",
          deployment: "local",
          database: ipv6LocalPortlessUrl
        },
        {}
      );
      if (cfgIpv6.database.kind === "url") {
        expect(cfgIpv6.database.host).toBe("::1");
        expect(cfgIpv6.database.port).toBe(5432);
        const clientIpv6 = new Client({
          connectionString: readSecretString(cfgIpv6.database.connectionUrl)
        });
        expect(clientIpv6.host).toBe("::1");
        expect(clientIpv6.port).toBe(5432);
        expect(clientIpv6.database).toBe("billing");
      }
    } finally {
      if (hadPgPort) {
        process.env.PGPORT = prevPgPort;
      } else {
        delete process.env.PGPORT;
      }
    }
  });

  test("rejects malformed database credential escapes safely while preserving valid escaped delimiters (C1b)", () => {
    const validEscapedUrl =
      "postgresql://rooqx%40ops:p%40ss%3A1%2F2%253@db.example.invalid:5432/billing?sslmode=verify-full";
    const validCfg = parseConfig(
      {
        environment: "test",
        database: validEscapedUrl,
        appOrigin: DEPLOYED_ORIGIN,
        allowedDestinations: ["/cb"]
      },
      {}
    );
    expect(validCfg.database.kind).toBe("url");
    if (validCfg.database.kind === "url") {
      const client = new Client({
        connectionString: readSecretString(validCfg.database.connectionUrl)
      });
      expect(client.user).toBe("rooqx@ops");
      expect(client.password).toBe("p@ss:1/2%3");
    }

    const logCalls: unknown[] = [];
    const destination = {
      info(event: unknown) {
        logCalls.push(event);
      }
    };
    const badUrls = [
      "postgresql://rooqx:bad%FFpw_marker@db.example.invalid:5432/billing?sslmode=verify-full",
      "postgresql://bad%FFuser_marker:validpass1234@db.example.invalid:5432/billing?sslmode=verify-full",
      "postgresql://rooqx:bad%2@db.example.invalid:5432/billing?sslmode=verify-full",
      "postgresql://bad%ZZuser_marker:validpass1234@db.example.invalid:5432/billing?sslmode=verify-full"
    ];

    for (const badUrl of badUrls) {
      const caught = expectRooqxError(() =>
        parseConfig(
          {
            environment: "test",
            database: badUrl,
            appOrigin: DEPLOYED_ORIGIN,
            allowedDestinations: ["/cb"]
          },
          {}
        )
      );
      if (isRooqxError(caught)) {
        expect(caught.cause).toBeUndefined();
      }
      emitLog(destination, { action: "settle", result: "error", error: caught } as LogOptions);
      const rendered = `${String(caught)} ${JSON.stringify(toSafeError(caught))}`;
      expect(rendered).not.toContain("db.example.invalid");
      expect(rendered).not.toContain("pw_marker");
      expect(rendered).not.toContain("user_marker");
      expect(rendered).not.toContain("URIError");
    }
    const serializedLogs = JSON.stringify(logCalls);
    expect(serializedLogs).not.toContain("db.example.invalid");
    expect(serializedLogs).not.toContain("pw_marker");
    expect(serializedLogs).not.toContain("user_marker");
    expect(serializedLogs).not.toContain("URIError");
  });

  test("guards binary security key snapshots against detached buffers and caller conversion hooks (C6)", () => {
    const keyFields = ["checkoutSigningKey", "tempDataEncryptionKey"] as const;

    for (const field of keyFields) {
      const intact = new Uint8Array(32).map((_, idx) => (idx + 0x21) & 0xff);
      const intactCopy = new Uint8Array(intact);
      const cfg = parseConfig(
        {
          environment: "test",
          database: DEPLOYED_DB_URL,
          appOrigin: DEPLOYED_ORIGIN,
          allowedDestinations: ["/cb"],
          security: { [field]: intact }
        },
        {}
      );

      // Mutating caller buffer after parseConfig must not alter stored secret bytes.
      intact.fill(0);
      const handle = cfg.security[field]!;
      expect(Array.from(readSecretBytes(handle))).toEqual(Array.from(intactCopy));

      // Poisoned caller hooks must never execute on either intact or detached views.
      let hookCalls = 0;
      const poisonMarker = `POISON_BINARY_HOOK_${field}`;
      function poisonViewHooks(view: Uint8Array): Uint8Array {
        for (const prop of [Symbol.iterator, "valueOf", "toJSON", "slice"] as const) {
          Object.defineProperty(view, prop, {
            configurable: true,
            value() {
              hookCalls += 1;
              throw new Error(poisonMarker);
            }
          });
        }
        for (const prop of ["byteLength", "buffer"] as const) {
          Object.defineProperty(view, prop, {
            configurable: true,
            get() {
              hookCalls += 1;
              throw new Error(poisonMarker);
            }
          });
        }
        return view;
      }

      const intactHooked = poisonViewHooks(new Uint8Array(intactCopy));
      const cfgHooked = parseConfig(
        {
          environment: "test",
          database: DEPLOYED_DB_URL,
          appOrigin: DEPLOYED_ORIGIN,
          allowedDestinations: ["/cb"],
          security: { [field]: intactHooked }
        },
        {}
      );
      expect(Array.from(readSecretBytes(cfgHooked.security[field]!))).toEqual(
        Array.from(intactCopy)
      );
      expect(hookCalls).toBe(0);

      // Detached buffer created via structuredClone transfer must throw library-owned VALIDATION_ERROR.
      const original = new Uint8Array(32).fill(0x5a);
      structuredClone(original, { transfer: [original.buffer] });
      const detachedCaught = expectRooqxError(() =>
        parseConfig(
          {
            environment: "test",
            database: DEPLOYED_DB_URL,
            appOrigin: DEPLOYED_ORIGIN,
            allowedDestinations: ["/cb"],
            security: { [field]: original }
          },
          {}
        )
      );
      if (isRooqxError(detachedCaught)) {
        expect(detachedCaught.cause).toBeUndefined();
      }
      expect(String(detachedCaught)).not.toContain("TypeError");

      const originalWithHooks = new Uint8Array(32).fill(0x6b);
      structuredClone(originalWithHooks, { transfer: [originalWithHooks.buffer] });
      poisonViewHooks(originalWithHooks);
      const detachedHookedCaught = expectRooqxError(() =>
        parseConfig(
          {
            environment: "test",
            database: DEPLOYED_DB_URL,
            appOrigin: DEPLOYED_ORIGIN,
            allowedDestinations: ["/cb"],
            security: { [field]: originalWithHooks }
          },
          {}
        )
      );
      if (isRooqxError(detachedHookedCaught)) {
        expect(detachedHookedCaught.cause).toBeUndefined();
      }
      expect(String(detachedHookedCaught)).not.toContain(poisonMarker);
      expect(hookCalls).toBe(0);

      // Spoofed prototype object masquerading as Uint8Array must fail cleanly without calling hooks.
      const fakeUint8 = poisonViewHooks(
        Object.create(Uint8Array.prototype) as unknown as Uint8Array
      );
      expectRooqxError(() =>
        parseConfig(
          {
            environment: "test",
            database: DEPLOYED_DB_URL,
            appOrigin: DEPLOYED_ORIGIN,
            allowedDestinations: ["/cb"],
            security: { [field]: fakeUint8 }
          },
          {}
        )
      );
      expect(hookCalls).toBe(0);
    }
  });
});

// Compile-only negative type assertions verified by `tsc --noEmit` (`pnpm lint`).
function verifyCompileTimeTypeRejections(): void {
  const proof = makeTestProof("stripe", "test");

  // @ts-expect-error -- providers require verified scopeProof
  parseConfig({ environment: "test", database: DEPLOYED_DB_URL, providers: [{ provider: "stripe" }] });

  // @ts-expect-error -- arbitrary extra config key is forbidden
  parseConfig({ environment: "test", database: DEPLOYED_DB_URL, unknownSetting: true });

  // @ts-expect-error -- embedded admin requires authorize callback
  parseConfig({ environment: "test", database: DEPLOYED_DB_URL, admin: { mode: "embedded" } });

  // @ts-expect-error -- raw string is not a SecretHandle
  readSecretString("raw-secret");

  // @ts-expect-error -- raw Uint8Array is not a SecretHandle
  readSecretBytes(new Uint8Array(32));

  // @ts-expect-error -- raw object is not a DatabasePoolHandle
  readDatabasePool({ query: () => undefined });

  // @ts-expect-error -- raw object is not a QueueAdapterHandle
  readQueueAdapter({ enqueue: () => undefined });

  // @ts-expect-error -- raw function is not a CallbackHandle
  readCallback(() => undefined);

  // @ts-expect-error -- environment proof requires credentialSecret
  createVerifiedProviderScopeProof({
    provider: "stripe",
    environment: "test",
    merchantRef: "m1",
    credentialVersion: 1,
    credentialSource: "environment",
    method: "provider_api_read",
    verifiedAt: NOW
  });

  // @ts-expect-error -- operator_attested_binding requires approvedBy and evidenceRef
  createVerifiedProviderScopeProof({
    provider: "flutterwave",
    environment: "test",
    merchantRef: "m1",
    credentialVersion: 1,
    credentialSource: "environment",
    credentialSecret: defaultTestSecret("flutterwave", "test"),
    method: "operator_attested_binding",
    verifiedAt: NOW
  });

  void proof;
  void (({} as unknown as ValidatedRooqxConfig).environment);
}

void verifyCompileTimeTypeRejections;
