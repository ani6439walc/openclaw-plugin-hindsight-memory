import {
  createClient,
  type HindsightClient,
} from "@vectorize-io/hindsight-client";
type InternalHeyApiClient = ReturnType<typeof createClient>;

export interface AuthorityGuardHandle {
  assertAuthority: () => void;
  rethrowAuthorityError: () => void;
  guardedFetch: typeof fetch;
}

/**
 * Build an invocation-scoped authority guard whose `guardedFetch` re-validates
 * live invocation and memory-audience authority synchronously immediately
 * before dispatching `fetch`, closing the async gap inside SDK request
 * preparation (`await beforeRequest(...)`) and across capacity retries.
 */
export function createAuthorityGuardHandle(
  assertAuthorityCurrent: () => void,
  baseFetch?: typeof fetch,
): AuthorityGuardHandle {
  let authorityError: unknown;
  const assertAuthority = (): void => {
    try {
      assertAuthorityCurrent();
    } catch (err) {
      authorityError ??= err;
      throw err;
    }
  };
  const rethrowAuthorityError = (): void => {
    if (authorityError !== undefined) {
      throw authorityError;
    }
  };
  const guardedFetch: typeof fetch = (input, init) => {
    assertAuthority();
    const dispatch = baseFetch ?? globalThis.fetch;
    return dispatch(input, init).then((response) => {
      assertAuthority();
      return response;
    });
  };
  return { assertAuthority, rethrowAuthorityError, guardedFetch };
}

/**
 * Derive an invocation-scoped `HindsightClient` view backed by a transport
 * that enforces `guard.assertAuthority()` synchronously before every `fetch`
 * without mutating the source client.
 */
export function withAuthorityGuardedClient(
  client: HindsightClient,
  guard: AuthorityGuardHandle,
): HindsightClient {
  const innerClient = (client as unknown as { client?: InternalHeyApiClient })
    .client;
  if (typeof innerClient?.getConfig !== "function") {
    throw new Error(
      "HindsightClient internal transport is unavailable for authority guard injection",
    );
  }
  const existingConfig = innerClient.getConfig();
  const existingFetch = existingConfig.fetch as typeof fetch | undefined;
  const transportFetch: typeof fetch =
    existingFetch && existingFetch !== guard.guardedFetch
      ? (input, init) => {
          guard.assertAuthority();
          return existingFetch(input, init).then((response) => {
            guard.assertAuthority();
            return response;
          });
        }
      : guard.guardedFetch;
  const guardedInnerClient = createClient({
    ...existingConfig,
    fetch: transportFetch,
  });
  return Object.assign(
    Object.create(Object.getPrototypeOf(client)) as object,
    client,
    { client: guardedInnerClient },
  ) as HindsightClient;
}
