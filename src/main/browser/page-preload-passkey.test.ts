import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { matchChromePageValues, shouldRefuseWebAuthnPasskeyGet } from './page-preload';

test('shouldRefuseWebAuthnPasskeyGet allows only exclusive security-key hints or exclusively security-key credential transports', () => {
  // Blocked cases (would open modal platform Passkey sheet on macOS/Linux)
  assert.equal(shouldRefuseWebAuthnPasskeyGet({ publicKey: { challenge: new Uint8Array([1]) } }), true);
  assert.equal(
    shouldRefuseWebAuthnPasskeyGet({
      publicKey: { challenge: new Uint8Array([1]), allowCredentials: [] },
    }),
    true,
  );
  assert.equal(
    shouldRefuseWebAuthnPasskeyGet({
      publicKey: {
        challenge: new Uint8Array([1]),
        allowCredentials: [{ type: 'public-key', id: new Uint8Array([1]), transports: [] }],
      },
    }),
    true,
    'empty transports list must reject instead of hanging on platform passkey sheet',
  );
  assert.equal(
    shouldRefuseWebAuthnPasskeyGet({
      publicKey: {
        challenge: new Uint8Array([1]),
        allowCredentials: [{ type: 'public-key', id: new Uint8Array([1]) }],
      },
    }),
    true,
    'omitted transports list must reject',
  );
  assert.equal(
    shouldRefuseWebAuthnPasskeyGet({
      publicKey: {
        challenge: new Uint8Array([1]),
        allowCredentials: [{ type: 'public-key', id: new Uint8Array([1]), transports: ['internal', 'usb'] }],
      },
    }),
    true,
    'mixed internal + usb transports must reject',
  );
  assert.equal(
    shouldRefuseWebAuthnPasskeyGet({
      publicKey: {
        challenge: new Uint8Array([1]),
        allowCredentials: [
          { type: 'public-key', id: new Uint8Array([1]), transports: ['usb'] },
          { type: 'public-key', id: new Uint8Array([2]), transports: ['hybrid'] },
        ],
      },
    }),
    true,
    'mixed credentials where any credential allows non-security-key transport must reject',
  );
  assert.equal(
    shouldRefuseWebAuthnPasskeyGet({
      publicKey: {
        challenge: new Uint8Array([1]),
        hints: ['client-device', 'security-key'],
      } as unknown as PublicKeyCredentialRequestOptions,
    }),
    true,
    'mixed platform + security-key hints must reject',
  );

  // Allowed hardware security-key and non-modal cases
  assert.equal(
    shouldRefuseWebAuthnPasskeyGet({
      publicKey: {
        challenge: new Uint8Array([1]),
        hints: ['security-key'],
      } as unknown as PublicKeyCredentialRequestOptions,
    }),
    false,
  );
  assert.equal(
    shouldRefuseWebAuthnPasskeyGet({
      publicKey: {
        challenge: new Uint8Array([1]),
        allowCredentials: [
          { type: 'public-key', id: new Uint8Array([1]), transports: ['usb', 'nfc'] },
          {
            type: 'public-key',
            id: new Uint8Array([2]),
            transports: ['ble', 'smart-card' as AuthenticatorTransport],
          },
        ],
      },
    }),
    false,
  );
  assert.equal(
    shouldRefuseWebAuthnPasskeyGet({
      mediation: 'conditional',
      publicKey: { challenge: new Uint8Array([1]) },
    }),
    false,
  );
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(
    shouldRefuseWebAuthnPasskeyGet({
      signal: aborted.signal,
      publicKey: { challenge: new Uint8Array([1]) },
    }),
    false,
  );
  assert.equal(shouldRefuseWebAuthnPasskeyGet(undefined), false);
});

test('matchChromePageValues executes self-contained via toString() and enforces NotAllowedError on macOS/Linux CredentialsContainer.get', async () => {
  let passThroughCount = 0;
  class FakeCredentialsContainer {
    get(_options?: CredentialRequestOptions): Promise<string> {
      passThroughCount += 1;
      return Promise.resolve('hardware-key-assertion');
    }
  }
  class FakeHTMLIFrameElement {
    get contentWindow(): null {
      return null;
    }
    get contentDocument(): null {
      return null;
    }
  }
  class FakePerformanceNavigationTiming {}

  const sandbox: Record<string, unknown> = {
    // tsx/esbuild injects __name() around function declarations at runtime in dev/test mode.
    __name: <T>(fn: T) => fn,
    navigator: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
    },
    CredentialsContainer: FakeCredentialsContainer,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    PerformanceNavigationTiming: FakePerformanceNavigationTiming,
    DOMException,
    performance: {
      timeOrigin: 1000,
      now: () => 25,
      getEntriesByType: () => [],
      getEntriesByName: () => [],
    },
    print: () => {},
    innerWidth: 1280,
    innerHeight: 800,
    outerWidth: 1280,
    outerHeight: 800,
    screenX: 0,
    screenY: 0,
    screenLeft: 0,
    screenTop: 0,
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  sandbox.parent = sandbox;
  sandbox.globalThis = sandbox;

  // Serialize via toString() exactly as Electron contextBridge.executeInMainWorld({ func }) does.
  vm.createContext(sandbox);
  vm.runInContext(`(${matchChromePageValues.toString()})()`, sandbox);

  const container = new (sandbox.CredentialsContainer as typeof FakeCredentialsContainer)();

  await assert.rejects(
    () =>
      container.get({
        publicKey: {
          challenge: new Uint8Array([1]),
          allowCredentials: [{ type: 'public-key', id: new Uint8Array([1]), transports: ['internal', 'usb'] }],
        },
      }),
    (err: unknown) => err instanceof DOMException && err.name === 'NotAllowedError',
  );

  await assert.rejects(
    () =>
      container.get({
        publicKey: {
          challenge: new Uint8Array([1]),
          allowCredentials: [{ type: 'public-key', id: new Uint8Array([1]), transports: [] }],
        },
      }),
    (err: unknown) => err instanceof DOMException && err.name === 'NotAllowedError',
  );
  assert.equal(passThroughCount, 0);

  const allowedRes = await container.get({
    publicKey: {
      challenge: new Uint8Array([1]),
      allowCredentials: [{ type: 'public-key', id: new Uint8Array([1]), transports: ['usb'] }],
    },
  });
  assert.equal(allowedRes, 'hardware-key-assertion');
  assert.equal(passThroughCount, 1);
});
