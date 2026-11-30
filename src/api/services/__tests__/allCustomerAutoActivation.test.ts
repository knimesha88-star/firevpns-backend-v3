import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isAutoActivateNewOrdersEnabled,
  isAutoActivateNewOrdersAllCustomersEnabled,
  getAutoActivateNewOrdersAllowlist,
  isUserAuthorizedForAutoActivateNewOrders,
  isAutoActivateRenewalsEnabled,
  isAutoActivateRenewalsAllCustomersEnabled,
  getAutoActivateRenewalsAllowlist,
  isUserAuthorizedForAutoActivateRenewals,
  isPaymentSlipStoragePathOwnedByUser,
} from '../../controllers/renewController.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONTROLLER_PATH = path.resolve(__dirname, '../../controllers/renewController.ts');
const ROUTES_PATH = path.resolve(__dirname, '../../routes/renewRoutes.ts');
const XUI_SERVICE_PATH = path.resolve(__dirname, '../xuiService.ts');

const MANAGED_ENV_KEYS = [
  'AUTO_ACTIVATE_NEW_ORDERS_ENABLED',
  'AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS',
  'AUTO_ACTIVATE_NEW_ORDERS_ALLOWLIST',
  'AUTO_ACTIVATE_RENEWALS_ENABLED',
  'AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS',
  'AUTO_ACTIVATE_RENEWALS_ALLOWLIST',
] as const;

type EnvMap = Partial<Record<(typeof MANAGED_ENV_KEYS)[number], string | undefined>>;

function withAutoActivationEnv(overrides: EnvMap, fn: () => void): void {
  const previous: Record<string, string | undefined> = {};
  for (const key of MANAGED_ENV_KEYS) {
    previous[key] = process.env[key];
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    fn();
  } finally {
    for (const key of MANAGED_ENV_KEYS) {
      if (previous[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous[key];
      }
    }
  }
}

test('ALL-CUST-1: Both master flags disabled or unset block all auto-activation even when ALL_CUSTOMERS=true and allowlists match', () => {
  // Completely unset defaults
  withAutoActivationEnv({}, () => {
    assert.equal(isAutoActivateNewOrdersEnabled(), false);
    assert.equal(isAutoActivateNewOrdersAllCustomersEnabled(), false);
    assert.equal(isAutoActivateRenewalsEnabled(), false);
    assert.equal(isAutoActivateRenewalsAllCustomersEnabled(), false);
    assert.equal(isUserAuthorizedForAutoActivateNewOrders('uid-1', 'customer@example.com'), false);
    assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-1', 'customer@example.com'), false);
  });

  // Master flags explicitly false, ALL_CUSTOMERS=true, allowlists matching
  withAutoActivationEnv(
    {
      AUTO_ACTIVATE_NEW_ORDERS_ENABLED: 'false',
      AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS: 'true',
      AUTO_ACTIVATE_NEW_ORDERS_ALLOWLIST: 'pilot@example.com,uid-pilot',
      AUTO_ACTIVATE_RENEWALS_ENABLED: 'false',
      AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS: 'true',
      AUTO_ACTIVATE_RENEWALS_ALLOWLIST: 'pilot@example.com,uid-pilot',
    },
    () => {
      assert.equal(isAutoActivateNewOrdersEnabled(), false);
      assert.equal(isAutoActivateNewOrdersAllCustomersEnabled(), true);
      assert.equal(isAutoActivateRenewalsEnabled(), false);
      assert.equal(isAutoActivateRenewalsAllCustomersEnabled(), true);

      assert.equal(isUserAuthorizedForAutoActivateNewOrders('uid-pilot', 'pilot@example.com'), false);
      assert.equal(isUserAuthorizedForAutoActivateNewOrders('uid-other', 'other@example.com'), false);
      assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-pilot', 'pilot@example.com'), false);
      assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-other', 'other@example.com'), false);
    }
  );
});

test('ALL-CUST-2: Both global flags enabled authorize all authenticated customers regardless of allowlists', () => {
  // With empty allowlists
  withAutoActivationEnv(
    {
      AUTO_ACTIVATE_NEW_ORDERS_ENABLED: 'true',
      AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS: 'true',
      AUTO_ACTIVATE_RENEWALS_ENABLED: 'true',
      AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS: 'true',
    },
    () => {
      assert.equal(isAutoActivateNewOrdersEnabled(), true);
      assert.equal(isAutoActivateNewOrdersAllCustomersEnabled(), true);
      assert.equal(isAutoActivateRenewalsEnabled(), true);
      assert.equal(isAutoActivateRenewalsAllCustomersEnabled(), true);

      assert.equal(isUserAuthorizedForAutoActivateNewOrders('uid-any-1', 'alice@example.com'), true);
      assert.equal(isUserAuthorizedForAutoActivateNewOrders('uid-only', null), true);
      assert.equal(isUserAuthorizedForAutoActivateNewOrders(null, 'email-only@example.com'), true);

      assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-any-1', 'alice@example.com'), true);
      assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-only', null), true);
      assert.equal(isUserAuthorizedForAutoActivateRenewals(null, 'email-only@example.com'), true);
    }
  );

  // With non-empty pilot allowlists still configured (ALL_CUSTOMERS=true expands to all authenticated users)
  withAutoActivationEnv(
    {
      AUTO_ACTIVATE_NEW_ORDERS_ENABLED: 'TRUE',
      AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS: ' true ',
      AUTO_ACTIVATE_NEW_ORDERS_ALLOWLIST: 'pilot@example.com',
      AUTO_ACTIVATE_RENEWALS_ENABLED: ' true ',
      AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS: 'TRUE',
      AUTO_ACTIVATE_RENEWALS_ALLOWLIST: 'pilot@example.com',
    },
    () => {
      assert.equal(isUserAuthorizedForAutoActivateNewOrders('uid-regular', 'regular@example.com'), true);
      assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-regular', 'regular@example.com'), true);
    }
  );
});

test('ALL-CUST-3: Each global flag operates independently without cross-feature bleed', () => {
  // New orders global enabled, renewals global disabled (allowlist only)
  withAutoActivationEnv(
    {
      AUTO_ACTIVATE_NEW_ORDERS_ENABLED: 'true',
      AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS: 'true',
      AUTO_ACTIVATE_NEW_ORDERS_ALLOWLIST: 'pilot@example.com',
      AUTO_ACTIVATE_RENEWALS_ENABLED: 'true',
      AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS: 'false',
      AUTO_ACTIVATE_RENEWALS_ALLOWLIST: 'pilot@example.com',
    },
    () => {
      assert.equal(isUserAuthorizedForAutoActivateNewOrders('uid-regular', 'regular@example.com'), true);
      assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-regular', 'regular@example.com'), false);
      assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-pilot', 'pilot@example.com'), true);
    }
  );

  // Renewals global enabled, new orders global disabled with pilot allowlist
  withAutoActivationEnv(
    {
      AUTO_ACTIVATE_NEW_ORDERS_ENABLED: 'true',
      AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS: 'false',
      AUTO_ACTIVATE_NEW_ORDERS_ALLOWLIST: 'pilot@example.com',
      AUTO_ACTIVATE_RENEWALS_ENABLED: 'true',
      AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS: 'true',
      AUTO_ACTIVATE_RENEWALS_ALLOWLIST: '',
    },
    () => {
      assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-regular', 'regular@example.com'), true);
      assert.equal(isUserAuthorizedForAutoActivateNewOrders('uid-regular', 'regular@example.com'), false);
      assert.equal(isUserAuthorizedForAutoActivateNewOrders('uid-pilot', 'pilot@example.com'), true);
    }
  );

  // Renewals global enabled while new orders master flag is disabled
  withAutoActivationEnv(
    {
      AUTO_ACTIVATE_NEW_ORDERS_ENABLED: 'false',
      AUTO_ACTIVATE_RENEWALS_ENABLED: 'true',
      AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS: 'true',
    },
    () => {
      assert.equal(isUserAuthorizedForAutoActivateNewOrders('uid-regular', 'regular@example.com'), false);
      assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-regular', 'regular@example.com'), true);
    }
  );
});

test('ALL-CUST-4: Global flags false or unset preserve exact backward-compatible authorization behavior', () => {
  // Unset ALL_CUSTOMERS + empty new-order allowlist => new orders allowed for authenticated customers; renewals fail closed
  withAutoActivationEnv(
    {
      AUTO_ACTIVATE_NEW_ORDERS_ENABLED: 'true',
      AUTO_ACTIVATE_RENEWALS_ENABLED: 'true',
    },
    () => {
      assert.equal(isUserAuthorizedForAutoActivateNewOrders('uid-1', 'customer@example.com'), true);
      assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-1', 'customer@example.com'), false);
    }
  );

  // Explicit false ALL_CUSTOMERS + scoped allowlists
  withAutoActivationEnv(
    {
      AUTO_ACTIVATE_NEW_ORDERS_ENABLED: 'true',
      AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS: 'false',
      AUTO_ACTIVATE_NEW_ORDERS_ALLOWLIST: 'new-pilot@example.com',
      AUTO_ACTIVATE_RENEWALS_ENABLED: 'true',
      AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS: 'false',
      AUTO_ACTIVATE_RENEWALS_ALLOWLIST: 'renew-pilot@example.com',
    },
    () => {
      assert.equal(isUserAuthorizedForAutoActivateNewOrders('uid-1', 'new-pilot@example.com'), true);
      assert.equal(isUserAuthorizedForAutoActivateNewOrders('uid-2', 'renew-pilot@example.com'), false);
      assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-2', 'renew-pilot@example.com'), true);
      assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-1', 'new-pilot@example.com'), false);
    }
  );
});

test('ALL-CUST-5: Existing test-account allowlists preserve UID, case-insensitive email, trimming, and isolation', () => {
  withAutoActivationEnv(
    {
      AUTO_ACTIVATE_NEW_ORDERS_ENABLED: 'true',
      AUTO_ACTIVATE_NEW_ORDERS_ALLOWLIST: ' Pilot.One@Example.COM , uid-NEW-123 , , ',
      AUTO_ACTIVATE_RENEWALS_ENABLED: 'true',
      AUTO_ACTIVATE_RENEWALS_ALLOWLIST: ' Renew.Pilot@Example.COM , uid-REN-456 ',
    },
    () => {
      assert.deepEqual(getAutoActivateNewOrdersAllowlist(), ['pilot.one@example.com', 'uid-new-123']);
      assert.deepEqual(getAutoActivateRenewalsAllowlist(), ['renew.pilot@example.com', 'uid-ren-456']);

      assert.equal(isUserAuthorizedForAutoActivateNewOrders('other-uid', 'PILOT.ONE@EXAMPLE.COM'), true);
      assert.equal(isUserAuthorizedForAutoActivateNewOrders('UID-NEW-123', 'other@example.com'), true);
      assert.equal(isUserAuthorizedForAutoActivateNewOrders('other-uid', 'other@example.com'), false);

      assert.equal(isUserAuthorizedForAutoActivateRenewals('other-uid', 'renew.pilot@example.com'), true);
      assert.equal(isUserAuthorizedForAutoActivateRenewals('UID-REN-456', 'other@example.com'), true);
      assert.equal(isUserAuthorizedForAutoActivateRenewals('UID-NEW-123', 'pilot.one@example.com'), false);
    }
  );
});

test('ALL-CUST-6: Unauthenticated or missing-identity requests are always denied even when ALL_CUSTOMERS=true, and routes keep auth/rate-limit/Turnstile', () => {
  withAutoActivationEnv(
    {
      AUTO_ACTIVATE_NEW_ORDERS_ENABLED: 'true',
      AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS: 'true',
      AUTO_ACTIVATE_RENEWALS_ENABLED: 'true',
      AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS: 'true',
    },
    () => {
      const missingIdentities: Array<[string | null | undefined, string | null | undefined]> = [
        [undefined, undefined],
        [null, null],
        ['', ''],
        ['   ', '   '],
        [null, '   '],
        ['   ', undefined],
      ];

      for (const [uid, email] of missingIdentities) {
        assert.equal(isUserAuthorizedForAutoActivateNewOrders(uid, email), false);
        assert.equal(isUserAuthorizedForAutoActivateRenewals(uid, email), false);
      }
    }
  );

  // Also verify empty new-order allowlist without ALL_CUSTOMERS still rejects missing identity
  withAutoActivationEnv(
    {
      AUTO_ACTIVATE_NEW_ORDERS_ENABLED: 'true',
    },
    () => {
      assert.equal(isUserAuthorizedForAutoActivateNewOrders(null, null), false);
      assert.equal(isUserAuthorizedForAutoActivateNewOrders('', '  '), false);
    }
  );

  // Route middleware invariants remain intact (router-level authMiddleware precedes all order/renewal endpoints)
  const routesSrc = fs.readFileSync(ROUTES_PATH, 'utf8');
  const authIdx = routesSrc.indexOf('router.use(authMiddleware)');
  const ordersIdx = routesSrc.indexOf("router.post('/orders', orderRateLimit, turnstileMiddleware, createOrder)");
  const requestIdx = routesSrc.indexOf("router.post('/request', orderRateLimit, createRenewRequest)");
  const notifyIdx = routesSrc.indexOf("router.post('/order-notify', orderRateLimit, createOrderNotification)");
  assert.ok(authIdx !== -1, 'router.use(authMiddleware) must remain mounted');
  assert.ok(ordersIdx > authIdx, '/orders must remain behind authMiddleware with orderRateLimit and turnstileMiddleware');
  assert.ok(requestIdx > authIdx, '/request must remain behind authMiddleware with orderRateLimit');
  assert.ok(notifyIdx > authIdx, '/order-notify must remain behind authMiddleware with orderRateLimit');
});

test('ALL-CUST-7: Empty renewal allowlist remains strictly fail-closed when AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS is unset or false', () => {
  for (const allowlistValue of [undefined, '', '   ', ' , , ']) {
    withAutoActivationEnv(
      {
        AUTO_ACTIVATE_NEW_ORDERS_ENABLED: 'true',
        AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS: 'true',
        AUTO_ACTIVATE_NEW_ORDERS_ALLOWLIST: 'pilot@example.com',
        AUTO_ACTIVATE_RENEWALS_ENABLED: 'true',
        AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS: undefined,
        AUTO_ACTIVATE_RENEWALS_ALLOWLIST: allowlistValue,
      },
      () => {
        assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-pilot', 'pilot@example.com'), false);
        assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-any', 'any@example.com'), false);
      }
    );
  }
});

test('ALL-CUST-8: Invalid environment variable values and wildcard allowlists never accidentally enable auto-activation', () => {
  const strictlyNonTrueValues = ['1', 'yes', 'on', 'enabled', '*', 'all', 'true1', 't', 'false', '0', 'null', 'undefined', ''];

  for (const invalidVal of strictlyNonTrueValues) {
    withAutoActivationEnv(
      {
        AUTO_ACTIVATE_NEW_ORDERS_ENABLED: 'true',
        AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS: invalidVal,
        AUTO_ACTIVATE_NEW_ORDERS_ALLOWLIST: 'pilot@example.com',
        AUTO_ACTIVATE_RENEWALS_ENABLED: 'true',
        AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS: invalidVal,
        AUTO_ACTIVATE_RENEWALS_ALLOWLIST: '',
      },
      () => {
        assert.equal(isAutoActivateNewOrdersAllCustomersEnabled(), false, `new orders ALL_CUSTOMERS=${JSON.stringify(invalidVal)}`);
        assert.equal(isAutoActivateRenewalsAllCustomersEnabled(), false, `renewals ALL_CUSTOMERS=${JSON.stringify(invalidVal)}`);
        assert.equal(isUserAuthorizedForAutoActivateNewOrders('uid-regular', 'regular@example.com'), false);
        assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-regular', 'regular@example.com'), false);
      }
    );
  }

  // Invalid master flag values must block everything even when ALL_CUSTOMERS=true
  for (const invalidMaster of strictlyNonTrueValues) {
    withAutoActivationEnv(
      {
        AUTO_ACTIVATE_NEW_ORDERS_ENABLED: invalidMaster,
        AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS: 'true',
        AUTO_ACTIVATE_RENEWALS_ENABLED: invalidMaster,
        AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS: 'true',
      },
      () => {
        assert.equal(isAutoActivateNewOrdersEnabled(), false);
        assert.equal(isAutoActivateRenewalsEnabled(), false);
        assert.equal(isUserAuthorizedForAutoActivateNewOrders('uid-1', 'user@example.com'), false);
        assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-1', 'user@example.com'), false);
      }
    );
  }

  // Wildcard '*' in allowlists must NEVER match customers or literal '*'
  withAutoActivationEnv(
    {
      AUTO_ACTIVATE_NEW_ORDERS_ENABLED: 'true',
      AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS: 'false',
      AUTO_ACTIVATE_NEW_ORDERS_ALLOWLIST: '*',
      AUTO_ACTIVATE_RENEWALS_ENABLED: 'true',
      AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS: 'false',
      AUTO_ACTIVATE_RENEWALS_ALLOWLIST: '*',
    },
    () => {
      assert.equal(isUserAuthorizedForAutoActivateNewOrders('uid-regular', 'regular@example.com'), false);
      assert.equal(isUserAuthorizedForAutoActivateNewOrders('*', '*'), false);
      assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-regular', 'regular@example.com'), false);
      assert.equal(isUserAuthorizedForAutoActivateRenewals('*', '*'), false);
    }
  );
});

test('ALL-CUST-9: Existing receipt ownership, manual billing_page exclusion, and provisional activation safety invariants remain intact', () => {
  // Storage slip ownership validation remains strict
  const ownSlip = isPaymentSlipStoragePathOwnedByUser({
    slipUrl: 'https://proj.supabase.co/storage/v1/object/public/payment-slips/orders/alice@example.com/slip-1.jpg',
    uid: 'uid-alice',
    email: 'alice@example.com',
  });
  assert.equal(ownSlip.valid, true);

  const foreignSlip = isPaymentSlipStoragePathOwnedByUser({
    slipUrl: 'https://proj.supabase.co/storage/v1/object/public/payment-slips/orders/bob@example.com/slip-1.jpg',
    uid: 'uid-alice',
    email: 'alice@example.com',
  });
  assert.equal(foreignSlip.valid, false);
  assert.equal(foreignSlip.reason, 'OWNERSHIP_MISMATCH');

  const traversalSlip = isPaymentSlipStoragePathOwnedByUser({
    slipUrl: 'https://proj.supabase.co/storage/v1/object/public/payment-slips/orders/alice@example.com/../bob@example.com/slip.jpg',
    uid: 'uid-alice',
    email: 'alice@example.com',
  });
  assert.equal(traversalSlip.valid, false);
  assert.equal(traversalSlip.reason, 'PATH_TRAVERSAL_OR_INVALID');

  // Controller & service safety invariants remain intact
  const controllerSrc = fs.readFileSync(CONTROLLER_PATH, 'utf8');
  const xuiSrc = fs.readFileSync(XUI_SERVICE_PATH, 'utf8');

  // Manual billing_page orders never auto-activate
  assert.match(controllerSrc, /const isManualBilling = data\.source === 'billing_page';/);
  assert.match(controllerSrc, /if \(autoActivateOrdersEnabled && !isManualBilling\)/);
  assert.match(
    controllerSrc,
    /if \(isUserAuthorizedForAutoActivateNewOrders\(uid, authEmail\) && resolvedExtra\.source !== 'billing_page'\)/
  );

  // Receipt SHA-256 verification and claim hooks remain present for both orders and renewals
  assert.match(controllerSrc, /computePaymentSlipSha256AndVerifyStorage/);
  assert.match(controllerSrc, /claimPaymentReceiptForAutoActivation/);
  assert.match(controllerSrc, /claimPaymentReceiptForRenewal/);

  // Provisional activation, confirmation, revocation, and single-unresolved-renewal guard remain present
  assert.match(controllerSrc, /provisional:\s*true/);
  assert.match(controllerSrc, /provisionProvisionalRenewal/);
  assert.match(controllerSrc, /confirmProvisionalRenewal/);
  assert.match(controllerSrc, /revokeProvisionalRenewal/);
  assert.match(xuiSrc, /assertNoUnresolvedClientRenewalGrant/);
});
