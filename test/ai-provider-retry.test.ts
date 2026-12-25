/**
 * Retry policy for transient provider failures (#636, AC#4).
 *
 * The adapter was proven against one short call and has no notion of a retryable
 * status: every non-2xx becomes a terminal provider error. These tests pin the
 * transport-level policy — 429/503 are retried inside one attempt(), with a
 * bounded budget and a breaker — using an injected clock so nothing waits.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  OpenAICompatibleProvider,
  ProviderError,
  resolveProviderSettings,
  type Transport,
} from '../src/ai/provider';

type RecordedCall = { url: string; init: RequestInit };
type Handler = (call: number, init: RequestInit) => Response | Promise<Response>;

function recorder(handler: Handler): { transport: Transport; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const transport: Transport = async (url, init) => {
    calls.push({ url, init });
    return handler(calls.length, init);
  };
  return { transport, calls };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function completion(content: string): Response {
  return jsonResponse({ choices: [{ message: { content } }] });
}

const KEY = 'testkey-retry-3d81b4';

function settings() {
  return resolveProviderSettings(
    { baseUrl: 'https://gw.example/v1', apiKey: KEY, model: 'test-model' },
    {}
  );
}

/** A sleep that records nothing and returns immediately: no test waits on real time. */
const instant = async (_ms: number): Promise<void> => {};

/**
 * Waits for a transport call to start, but reports a request that settles first.
 *
 * @remarks
 * Awaiting a start signal alone hangs when the provider refuses before it reaches the
 * transport — exactly the regression several of these tests exist for. Racing the signal
 * against the request turns that into a failed assertion instead of a suite that never
 * finishes.
 */
async function untilStarted(started: Promise<void>, request: Promise<unknown>): Promise<void> {
  const settled = request.then(
    () => 'resolved before the transport started',
    (error: unknown) =>
      `failed before the transport started: ${String(error instanceof Error ? error.message : error)}`
  );
  const outcome = await Promise.race([started.then(() => 'started'), settled]);
  assert.strictEqual(outcome, 'started', outcome);
}

function providerFor(handler: Handler, options: Record<string, unknown> = {}) {
  const { transport, calls } = recorder(handler);
  const p = new OpenAICompatibleProvider(settings(), { transport, ...options });
  return { p, calls };
}

describe('transient failure retries (#636 AC#4)', () => {
  test('an elevated breaker threshold cannot raise the three-try transport limit', async () => {
    const { p, calls } = providerFor(() => jsonResponse({}, 503), {
      retry: { sleep: instant, maxTransportTries: 5, breakerThreshold: 10 },
    });
    await assert.rejects(p.complete({ messages: [{ role: 'user', content: 'ping' }] }), /HTTP 503/);
    assert.strictEqual(calls.length, 3);
  });

  test('a non-transient failure interrupts the breaker streak', async () => {
    const { p, calls } = providerFor(
      (call) => call === 5 ? completion('OK') : jsonResponse({}, call === 3 ? 400 : 503),
      { retry: { maxTransportTries: 1, now: () => 1000 } }
    );
    const request = { messages: [{ role: 'user' as const, content: 'ping' }] };
    for (const status of [503, 503, 400, 503]) {
      await assert.rejects(p.complete(request), new RegExp(`HTTP ${status}`));
    }
    assert.strictEqual((await p.complete(request)).text, 'OK');
    assert.strictEqual(calls.length, 5);
  });

  test('a 429 is retried once and the retry reply is returned', async () => {
    const { p, calls } = providerFor(
      (call) => (call === 1 ? jsonResponse({ error: 'rate limited' }, 429) : completion('OK')),
      { retry: { sleep: instant, random: () => 0 } }
    );

    const reply = await p.complete({ messages: [{ role: 'user', content: 'ping' }] });

    assert.strictEqual(reply.text, 'OK');
    assert.strictEqual(calls.length, 2, 'expected one transport retry, not a second logical attempt');
  });

  test('the breaker opens after three consecutive transient failures and fails fast', async () => {
    let clock = 1_000;
    const { p, calls } = providerFor(
      () => jsonResponse({ error: 'provider down' }, 503),
      {
        retry: {
          sleep: instant,
          random: () => 0,
          maxTransportTries: 1,
          breakerThreshold: 3,
          breakerCooldownMs: 5_000,
          now: () => clock,
        },
      }
    );

    const request = { messages: [{ role: 'user' as const, content: 'ping' }] };
    await assert.rejects(() => p.complete(request));
    await assert.rejects(() => p.complete(request));
    await assert.rejects(() => p.complete(request));
    assert.strictEqual(calls.length, 3, 'one round trip per failed attempt');

    await assert.rejects(
      () => p.complete(request),
      /circuit breaker for .* is open/
    );
    assert.strictEqual(calls.length, 3, 'an open breaker must not send a request');

    clock += 5_001;
    await assert.rejects(() => p.complete(request));
    assert.strictEqual(calls.length, 4, 'after the cooldown one trial request is allowed');
  });

  test('the half-open trial is exclusive: a concurrent call is refused while it runs', async () => {
    let clock = 1_000;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reachedTrial!: () => void;
    const trialStarted = new Promise<void>((resolve) => { reachedTrial = resolve; });
    let releasePost!: () => void;
    const postGate = new Promise<void>((resolve) => { releasePost = resolve; });
    let reachedPost!: () => void;
    const postStarted = new Promise<void>((resolve) => { reachedPost = resolve; });
    let postPhase = false;

    const { p, calls } = providerFor(
      async (call) => {
        if (call <= 3) return jsonResponse({ error: 'provider down' }, 503);
        // Only the trial parks. An unexpected competing send — the regression this pins —
        // answers at once, so `assert.rejects` reports it instead of waiting on a gate
        // nobody opens, and the healthy post-trial call still succeeds.
        if (call === 4) {
          reachedTrial();
          await gate;
          return completion('OK');
        }
        if (call === 5 && postPhase) {
          reachedPost();
          await postGate;
        }
        return completion('OK');
      },
      {
        retry: {
          sleep: instant,
          random: () => 0,
          maxTransportTries: 1,
          breakerThreshold: 3,
          breakerCooldownMs: 1_000,
          now: () => clock,
        },
      }
    );

    const request = { messages: [{ role: 'user' as const, content: 'ping' }] };
    for (let i = 0; i < 3; i += 1) await assert.rejects(() => p.complete(request));
    assert.strictEqual(calls.length, 3, 'three failures open the breaker');

    // The cooldown expires while the endpoint is still down: the documented policy is
    // one trial request, so a second caller must not race it onto the wire.
    clock += 1_001;
    const trial = p.complete(request);
    try {
      await untilStarted(trialStarted, trial);

      await assert.rejects(() => p.complete(request), /trial request is already in flight/);
      assert.strictEqual(calls.length, 4, 'a concurrent call must not send while the trial is in flight');

      release();
      assert.strictEqual((await trial).text, 'OK');
      // A succeeding trial closes the breaker, so calls are ordinary again: two overlapping
      // requests must both reach the transport, not be serialised into one trial each.
      postPhase = true;
      const first = p.complete(request); // call 5, parked
      await untilStarted(postStarted, first);
      assert.strictEqual((await p.complete(request)).text, 'OK'); // call 6 must be admitted
      assert.strictEqual(calls.length, 6, 'the closed breaker admits concurrent calls');
      releasePost();
      assert.strictEqual((await first).text, 'OK');
    } finally {
      // A failed assertion must not leave a parked handler waiting on its gate.
      release();
      releasePost();
    }
  });

  test('an abort during backoff ends the wait without another transport try', async () => {
    const controller = new AbortController();
    const { p, calls } = providerFor(() => jsonResponse({ error: 'rate limited' }, 429), {
      signal: controller.signal,
      retry: {
        maxTransportTries: 3,
        random: () => 1,
        // The user interrupts while the client is waiting to retry. The wait never
        // resolves — a cancelled sleep is abandoned, not completed — so the abort is
        // the only thing that can end it.
        sleep: () =>
          new Promise<void>(() => {
            controller.abort();
          }),
      },
    });

    await assert.rejects(
      () => p.complete({ messages: [{ role: 'user', content: 'ping' }] }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError);
        assert.strictEqual(err.kind, 'network');
        assert.match(err.message, /cancelled/i);
        return true;
      }
    );
    assert.strictEqual(calls.length, 1, 'a cancelled wait must not start another request');
  });

  test('an oversized body is refused locally and never re-sent', async () => {
    const oversized = 'x'.repeat(300 * 1024);
    const { p, calls } = providerFor(
      () => new Response(oversized, { status: 429, headers: { 'content-type': 'application/json' } }),
      { retry: { sleep: instant, random: () => 0 } }
    );

    await assert.rejects(() => p.complete({ messages: [{ role: 'user', content: 'ping' }] }));
    assert.strictEqual(calls.length, 1, 'the size guard is a local refusal, not a provider request');
  });

  test('a retry in backoff does not send once another call has opened the breaker', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const inBackoff = new Promise<void>((resolve) => { entered = resolve; });
    const { transport, calls } = recorder(() => jsonResponse({ error: 'down' }, 503));
    const clock = 0;

    const p = new OpenAICompatibleProvider(settings(), {
      transport,
      retry: {
        maxTransportTries: 2,
        breakerThreshold: 2,
        breakerCooldownMs: 5_000,
        random: () => 1,
        now: () => clock,
        sleep: () => { entered(); return gate; },
      },
    });

    const first = p.complete({ messages: [{ role: 'user', content: 'a' }] }).catch((e: unknown) => e);
    await inBackoff; // the first call is now parked between tries

    await p.complete({ messages: [{ role: 'user', content: 'b' }] }).catch(() => undefined);
    release();

    const firstError = await first;
    assert.strictEqual(calls.length, 2, 'the parked retry must not send after the breaker opened');
    assert.match(String(firstError instanceof Error ? firstError.message : firstError), /circuit breaker for .* is open/);
  });

  test('the open-breaker message reports the cooldown actually configured', async () => {
    const clock = 0;
    const { p } = providerFor(() => jsonResponse({ error: 'down' }, 503), {
      retry: {
        sleep: instant,
        random: () => 0,
        maxTransportTries: 1,
        breakerThreshold: 1,
        breakerCooldownMs: 5_000,
        now: () => clock,
      },
    });

    await assert.rejects(() => p.complete({ messages: [{ role: 'user', content: 'ping' }] }));
    await assert.rejects(
      () => p.complete({ messages: [{ role: 'user', content: 'ping' }] }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError);
        assert.match(err.message, /5000 ms/, 'a caller told "1s" will retry into an open breaker');
        return true;
      }
    );
  });

  test('a retry parked before the breaker opened does not race the half-open trial', async () => {
    let clock = 1_000;
    let releaseRetry!: () => void;
    const retryGate = new Promise<void>((resolve) => { releaseRetry = resolve; });
    let retryParked!: () => void;
    const parked = new Promise<void>((resolve) => { retryParked = resolve; });
    let retryParkedCount = 0;
    let releaseTrial!: () => void;
    const trialGate = new Promise<void>((resolve) => { releaseTrial = resolve; });
    let trialStarted!: () => void;
    const trialReached = new Promise<void>((resolve) => { trialStarted = resolve; });

    // Call 1 is the retrying call's first try, call 2 opens the breaker, call 3 is
    // the half-open trial and parks until released.
    const { transport, calls } = recorder(async (call) => {
      if (call <= 2) return jsonResponse({ error: 'down' }, 503);
      // Only the trial parks. An extra call — the regression this test exists for —
      // fails at once, so the assertions below report it instead of waiting on a gate
      // that nothing is left to open.
      if (call > 3) return jsonResponse({ error: 'unexpected extra request' }, 500);
      trialStarted();
      await trialGate;
      return completion('OK');
    });
    const p = new OpenAICompatibleProvider(settings(), {
      transport,
      retry: {
        maxTransportTries: 2,
        breakerThreshold: 2,
        breakerCooldownMs: 1_000,
        random: () => 1,
        now: () => clock,
        sleep: () => {
          // Only the first call may park. A second backoff means the breaker never opened,
          // so the setup call must fail loudly here instead of waiting on a gate the test
          // only opens once the trial is in flight.
          if (retryParkedCount > 0) {
            return Promise.reject(new Error('a second backoff means the breaker did not open'));
          }
          retryParkedCount += 1;
          retryParked();
          return retryGate;
        },
      },
    });

    const request = { messages: [{ role: 'user' as const, content: 'a' }] };
    const retrying = p.complete(request).catch((e: unknown) => e);
    try {
      await untilStarted(parked, retrying); // call 1 failed, so this call sits between tries

      await assert.rejects(() => p.complete(request)); // call 2 opens the breaker
      assert.strictEqual(calls.length, 2);

      clock += 1_001; // the cooldown expires while the first call is still parked
      const trial = p.complete(request); // call 3 claims the half-open trial
      await untilStarted(trialReached, trial);

      releaseRetry();
      const retryError = await retrying;
      assert.match(
        String(retryError instanceof Error ? retryError.message : retryError),
        /trial request is already in flight/
      );
      assert.strictEqual(calls.length, 3, 'a parked retry must not send under another call’s trial');

      releaseTrial();
      assert.strictEqual((await trial).text, 'OK');
    } finally {
      // A failed assertion must not leave the parked retry or the trial waiting on a gate.
      releaseRetry();
      releaseTrial();
    }
  });

  test('a success that resets the counter does not admit a caller past the trial owner', async () => {
    let clock = 1_000;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    let slowStarted!: () => void;
    const slowReached = new Promise<void>((resolve) => { slowStarted = resolve; });
    let releaseTrial!: () => void;
    const trialGate = new Promise<void>((resolve) => { releaseTrial = resolve; });
    let trialStarted!: () => void;
    const trialReached = new Promise<void>((resolve) => { trialStarted = resolve; });

    let call = 0;
    const { transport, calls } = recorder(async () => {
      call += 1;
      // Call 1 is admitted while the breaker is closed and answers late; calls 2-4
      // fail and open the breaker; call 5 is the half-open trial.
      if (call === 1) {
        slowStarted();
        await slowGate;
        return completion('SLOW');
      }
      if (call <= 4) return jsonResponse({ error: 'down' }, 503);
      // Only the trial parks; an admitted extra call fails at once, so a regression
      // cannot leave this test waiting on the gate.
      if (call > 5) return jsonResponse({ error: 'unexpected extra request' }, 500);
      trialStarted();
      await trialGate;
      return completion('OK');
    });
    const p = new OpenAICompatibleProvider(settings(), {
      transport,
      retry: {
        sleep: instant,
        random: () => 0,
        maxTransportTries: 1,
        breakerThreshold: 3,
        breakerCooldownMs: 1_000,
        now: () => clock,
      },
    });

    const request = { messages: [{ role: 'user' as const, content: 'a' }] };
    const slow = p.complete(request);
    try {
      await untilStarted(slowReached, slow);

      for (let i = 0; i < 3; i += 1) await assert.rejects(() => p.complete(request));
      assert.strictEqual(calls.length, 4, 'three failures open the breaker');

      clock += 1_001;
      const trial = p.complete(request); // call 5 owns the half-open trial
      await untilStarted(trialReached, trial);

      // The call admitted before the breaker opened now succeeds, resetting the count
      // the admission check reads. The trial is still out, so nobody else may send.
      releaseSlow();
      assert.strictEqual((await slow).text, 'SLOW');

      await assert.rejects(() => p.complete(request), /trial request is already in flight/);
      assert.strictEqual(calls.length, 5, 'a reset counter must not open the trial to other callers');

      releaseTrial();
      assert.strictEqual((await trial).text, 'OK');
    } finally {
      // A failed assertion must not leave a parked handler waiting on its gate.
      releaseSlow();
      releaseTrial();
    }
  });

  test('a resumed retry claims the half-open trial before it sends', async () => {
    let clock = 1_000;
    const releaseSleep: Array<() => void> = [];
    let twoParked!: () => void;
    const bothParked = new Promise<void>((resolve) => { twoParked = resolve; });
    let releaseTrial!: () => void;
    const trialGate = new Promise<void>((resolve) => { releaseTrial = resolve; });
    let trialStarted!: () => void;
    const trialReached = new Promise<void>((resolve) => { trialStarted = resolve; });

    // Calls 1-3 fail and open the breaker; call 4 is the trial a resumed retry must
    // claim; anything later fails at once rather than parking.
    const { transport, calls } = recorder(async (call) => {
      if (call <= 3) return jsonResponse({ error: 'down' }, 503);
      if (call > 4) return jsonResponse({ error: 'unexpected extra request' }, 500);
      trialStarted();
      await trialGate;
      return completion('OK');
    });
    const p = new OpenAICompatibleProvider(settings(), {
      transport,
      retry: {
        maxTransportTries: 2,
        breakerThreshold: 3,
        breakerCooldownMs: 100,
        random: () => 1,
        now: () => clock,
        sleep: () => {
          // Only the two parked retries may back off. A third means the setup did not open
          // the breaker, so it has to fail here rather than park on a gate the test never
          // opens.
          if (releaseSleep.length >= 2) {
            return Promise.reject(new Error('a third backoff means the breaker did not open'));
          }
          return new Promise<void>((resolve) => {
            releaseSleep.push(resolve);
            if (releaseSleep.length === 2) twoParked();
          });
        },
      },
    });

    const request = { messages: [{ role: 'user' as const, content: 'a' }] };
    const settle = (promise: Promise<{ text: string }>): Promise<{ ok: boolean; text: string }> =>
      promise.then(
        (reply) => ({ ok: true, text: reply.text }),
        (error: unknown) => ({ ok: false, text: String(error instanceof Error ? error.message : error) })
      );

    // Both calls are admitted while the breaker is closed and park on their backoff
    // before the third one opens it.
    const first = settle(p.complete(request));
    const second = settle(p.complete(request));
    try {
      // Neither request may settle here: they park between their two tries, and a retry
      // budget that stopped them early must fail the test rather than hang it.
      await Promise.race([
        bothParked,
        first.then(() => {
          throw new Error('the first request settled before it parked between tries');
        }),
        second.then(() => {
          throw new Error('the second request settled before it parked between tries');
        }),
      ]);

      await assert.rejects(() => p.complete(request), /HTTP 503/);
      assert.strictEqual(calls.length, 3, 'three failures open the breaker');

      // The 100 ms cooldown expires while both calls still park on a 250 ms backoff, so
      // each of them resumes into the half-open state it never claimed.
      clock += 101;
      releaseSleep[0]?.();
      await untilStarted(trialReached, first); // the first resumed call sends the trial

      releaseSleep[1]?.();
      const secondResult = await second;
      assert.strictEqual(secondResult.ok, false, 'a resumed retry must not send under the trial');
      assert.match(secondResult.text, /trial request is already in flight/);
      assert.strictEqual(calls.length, 4, 'only the trial owner may send in the half-open state');

      releaseTrial();
      const firstResult = await first;
      assert.strictEqual(firstResult.ok, true, firstResult.text);
      assert.strictEqual(firstResult.text, 'OK');
    } finally {
      // A failed assertion must not leave a request parked on a sleep gate.
      for (const release of releaseSleep) release();
      releaseTrial();
    }
  });

  test('a failed trial reopens the cooldown and older completions cannot clear it', async () => {
    let clock = 1_000;
    const releaseSlow: Array<() => void> = [];
    let twoSlow!: () => void;
    const bothSlow = new Promise<void>((resolve) => { twoSlow = resolve; });
    let releaseTrial!: () => void;
    const trialGate = new Promise<void>((resolve) => { releaseTrial = resolve; });
    let trialStarted!: () => void;
    const trialReached = new Promise<void>((resolve) => { trialStarted = resolve; });
    let releasePostTrial!: () => void;
    const postTrialGate = new Promise<void>((resolve) => { releasePostTrial = resolve; });
    let postTrialStarted!: () => void;
    const postTrialReached = new Promise<void>((resolve) => { postTrialStarted = resolve; });
    let postCooldown = false;

    let call = 0;
    const { transport, calls } = recorder(async () => {
      call += 1;
      if (call <= 2) {
        // Two ordinary calls admitted while the breaker is closed, answering late.
        const index = call;
        await new Promise<void>((resolve) => {
          releaseSlow.push(resolve);
          if (releaseSlow.length === 2) twoSlow();
        });
        return completion(`SLOW${index}`);
      }
      if (call <= 5) return jsonResponse({ error: 'down' }, 503);
      if (call === 6) {
        trialStarted();
        await trialGate;
        return jsonResponse({ error: 'down' }, 503);
      }
      // The post-cooldown trial parks only once the test has entered that phase; an
      // earlier unexpected send answers at once so a regression fails instead of waiting.
      if (call === 7 && postCooldown) {
        postTrialStarted();
        await postTrialGate;
        return completion('OK');
      }
      return jsonResponse({ error: 'unexpected extra request' }, 500);
    });
    const p = new OpenAICompatibleProvider(settings(), {
      transport,
      retry: {
        // Every call in this fixture has a one-try budget, so a backoff means the fixture
        // is broken: fail loudly here instead of parking the setup and waiting.
        sleep: () => Promise.reject(new Error('no call in this fixture may back off')),
        random: () => 0,
        maxTransportTries: 1,
        breakerThreshold: 3,
        breakerCooldownMs: 1_000,
        now: () => clock,
      },
    });

    const request = { messages: [{ role: 'user' as const, content: 'a' }] };
    const slow1 = p.complete(request);
    const slow2 = p.complete(request);
    try {
      // Neither setup request may settle first: they park, and a regression that stopped
      // them early has to fail the test rather than leave it waiting for both signals.
      await Promise.race([
        bothSlow,
        slow1.then(
          () => {
            throw new Error('the first setup request settled before parking');
          },
          () => {
            throw new Error('the first setup request failed before parking');
          }
        ),
        slow2.then(
          () => {
            throw new Error('the second setup request settled before parking');
          },
          () => {
            throw new Error('the second setup request failed before parking');
          }
        ),
      ]);
      for (let i = 0; i < 3; i += 1) await assert.rejects(() => p.complete(request), /HTTP 503/);
      assert.strictEqual(calls.length, 5, 'three failures open the breaker');

      clock += 1_001;
      const trial = p.complete(request).catch((e: unknown) => e); // call 6
      await untilStarted(trialReached, trial);

      // One call admitted before the breaker opened succeeds while the trial is out: its
      // success says nothing about the trial, so the cooldown has to reopen anyway.
      releaseSlow[0]?.();
      assert.strictEqual((await slow1).text, 'SLOW1');
      releaseTrial();
      await trial;

      await assert.rejects(() => p.complete(request), /not sending another request/);
      assert.strictEqual(calls.length, 6, 'a failed trial must rest the endpoint again');

      // The second one completes *after* the reopen. Its success clears the failure count,
      // and the reopened state must survive that, or the next cooldown expiry admits every
      // caller at once instead of exactly one trial.
      releaseSlow[1]?.();
      assert.strictEqual((await slow2).text, 'SLOW2');

      clock += 1_001;
      postCooldown = true;
      const postTrial = p.complete(request); // call 7
      await untilStarted(postTrialReached, postTrial);
      await assert.rejects(() => p.complete(request), /trial request is already in flight/);
      assert.strictEqual(calls.length, 7, 'only one request may follow the renewed cooldown');
      releasePostTrial();
      assert.strictEqual((await postTrial).text, 'OK');
    } finally {
      // A failed assertion must not leave a parked handler waiting on its gate.
      for (const release of releaseSlow) release();
      releaseTrial();
      releasePostTrial();
    }
  });

  test('a trial only closes the cooldown it was admitted to test', async () => {
    let clock = 1_000;
    let releaseOlder!: () => void;
    const olderGate = new Promise<void>((resolve) => { releaseOlder = resolve; });
    let olderStarted!: () => void;
    const olderReached = new Promise<void>((resolve) => { olderStarted = resolve; });
    let releaseTrial!: () => void;
    const trialGate = new Promise<void>((resolve) => { releaseTrial = resolve; });
    let trialStarted!: () => void;
    const trialReached = new Promise<void>((resolve) => { trialStarted = resolve; });
    let releaseNext!: () => void;
    const nextGate = new Promise<void>((resolve) => { releaseNext = resolve; });
    let nextStarted!: () => void;
    const nextReached = new Promise<void>((resolve) => { nextStarted = resolve; });
    let nextCooldown = false;

    const { p, calls } = providerFor(
      async (call) => {
        // Call 1 was admitted while the breaker was closed and answers after it opens.
        if (call === 1) {
          olderStarted();
          await olderGate;
          return jsonResponse({ error: 'down' }, 503);
        }
        if (call <= 4) return jsonResponse({ error: 'down' }, 503);
        if (call === 5) {
          trialStarted();
          await trialGate;
          return completion('OK');
        }
        if (call === 6 && nextCooldown) {
          nextStarted();
          await nextGate;
          return completion('OK');
        }
        return jsonResponse({ error: 'unexpected extra request' }, 500);
      },
      {
        retry: {
          sleep: instant,
          random: () => 0,
          maxTransportTries: 1,
          breakerThreshold: 3,
          breakerCooldownMs: 1_000,
          now: () => clock,
        },
      }
    );

    const request = { messages: [{ role: 'user' as const, content: 'a' }] };
    const older = p.complete(request).catch((e: unknown) => e); // call 1
    try {
      await untilStarted(olderReached, older);
      for (let i = 0; i < 3; i += 1) await assert.rejects(() => p.complete(request));
      assert.strictEqual(calls.length, 4, 'three failures open the breaker');

      clock += 1_001;
      const trial = p.complete(request); // call 5, admitted to test the first cooldown
      await untilStarted(trialReached, trial);

      // The call admitted before the breaker opened now fails too, opening a *newer*
      // cooldown while the trial is still out.
      releaseOlder();
      await older;

      // That trial then succeeds, but the opening it tested is superseded: its success
      // must not close the newer cooldown, which still needs a trial of its own.
      releaseTrial();
      assert.strictEqual((await trial).text, 'OK');
      await assert.rejects(() => p.complete(request), /not sending another request/);
      assert.strictEqual(calls.length, 5, 'the newer cooldown still blocks sends');

      clock += 1_001;
      nextCooldown = true;
      const next = p.complete(request); // call 6, the newer cooldown's trial
      await untilStarted(nextReached, next);
      await assert.rejects(() => p.complete(request), /trial request is already in flight/);
      assert.strictEqual(calls.length, 6, 'the newer opening still gets exactly one trial');
      releaseNext();
      assert.strictEqual((await next).text, 'OK');
    } finally {
      // A failed assertion must not leave a parked handler waiting on its gate.
      releaseOlder();
      releaseTrial();
      releaseNext();
    }
  });

  test('a JSON-field refusal from the trial closes that opening instead of re-claiming it', async () => {
    let clock = 1_000;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let inFlight!: () => void;
    const started = new Promise<void>((resolve) => { inFlight = resolve; });

    const { p, calls } = providerFor(
      async (call) => {
        if (call <= 3) return jsonResponse({ error: 'down' }, 503);
        // Call 4 is the trial, carrying `response_format`; call 5 is the automatic fallback
        // that omits it. Both are refused, so the refusal is the only thing that can close
        // the opening.
        if (call === 4 || call === 5) {
          return jsonResponse({ error: 'response_format is not supported' }, 400);
        }
        if (call === 6) {
          inFlight();
          await gate;
        }
        return completion('OK');
      },
      {
        retry: {
          sleep: instant,
          random: () => 0,
          maxTransportTries: 1,
          breakerThreshold: 3,
          breakerCooldownMs: 1_000,
          now: () => clock,
        },
      }
    );

    const jsonRequest = { messages: [{ role: 'user' as const, content: 'ping' }], expectJson: true };
    const plainRequest = { messages: [{ role: 'user' as const, content: 'ping' }] };
    for (let i = 0; i < 3; i += 1) await assert.rejects(() => p.complete(plainRequest));
    clock += 1_001;

    // The trial is refused the JSON field. That refusal is an answer, not an outage: the
    // opening is over, so the breaker closes and the refusal does not leave a trial armed
    // for the next caller to re-claim.
    await assert.rejects(() => p.complete(jsonRequest));
    assert.match(String(calls[3]?.init.body), /response_format/, 'the trial must carry the field it was refused');
    assert.doesNotMatch(String(calls[4]?.init.body), /response_format/, 'the fallback omits it');
    assert.strictEqual(calls.length, 5, 'one trial refusal plus the automatic fallback');

    const first = p.complete(plainRequest); // call 6, parked
    try {
      await untilStarted(started, first);
      assert.strictEqual((await p.complete(plainRequest)).text, 'OK'); // call 7 must be admitted
      assert.strictEqual(calls.length, 7, 'the closed breaker admits concurrent calls');
      release();
      assert.strictEqual((await first).text, 'OK');
    } finally {
      release();
    }
  });

  test('a plain call is admitted while the JSON fallback is pending', async () => {
    let clock = 1_000;
    let releaseFallback!: () => void;
    const fallbackGate = new Promise<void>((resolve) => { releaseFallback = resolve; });
    let fallbackStarted!: () => void;
    const fallbackReached = new Promise<void>((resolve) => { fallbackStarted = resolve; });

    const { p, calls } = providerFor(
      async (call) => {
        if (call <= 3) return jsonResponse({ error: 'down' }, 503);
        if (call === 4) return jsonResponse({ error: "Unknown parameter: 'response_format'." }, 400);
        if (call === 5) {
          fallbackStarted();
          await fallbackGate;
          return completion('{"ok":true}');
        }
        return completion('OK');
      },
      {
        retry: {
          sleep: instant,
          random: () => 0,
          maxTransportTries: 1,
          breakerThreshold: 3,
          breakerCooldownMs: 1_000,
          now: () => clock,
        },
      }
    );

    const jsonRequest = { messages: [{ role: 'user' as const, content: 'ping' }], expectJson: true };
    const plainRequest = { messages: [{ role: 'user' as const, content: 'ping' }] };
    for (let i = 0; i < 3; i += 1) await assert.rejects(() => p.complete(plainRequest));
    clock += 1_001;

    const json = p.complete(jsonRequest); // call 4 is the trial, call 5 the parked fallback
    try {
      await untilStarted(fallbackReached, json);
      assert.strictEqual(calls.length, 5, 'the trial refusal plus the compatibility fallback');
      // The trial answered, so the breaker is closed: a plain call goes through while the
      // fallback is still pending, instead of being refused as a concurrent trial.
      assert.strictEqual((await p.complete(plainRequest)).text, 'OK'); // call 6
      assert.strictEqual(calls.length, 6, 'a plain call must reach the transport');
      releaseFallback();
      assert.deepStrictEqual((await json).json, { ok: true });
    } finally {
      releaseFallback();
    }
  });

  test('a capability table that mentions response_format is not a field refusal', async () => {
    let clock = 1_000;
    let releaseNext!: () => void;
    const nextGate = new Promise<void>((resolve) => { releaseNext = resolve; });
    let nextStarted!: () => void;
    const nextReached = new Promise<void>((resolve) => { nextStarted = resolve; });
    let postCooldown = false;

    const { p, calls } = providerFor(
      (call) => {
        if (call <= 3) return jsonResponse({ error: 'down' }, 503);
        // The trial's 400 mentions the field only in a capability table and carries no error
        // message: it refuses nothing, so it must not close the opening.
        if (call === 4) {
          return jsonResponse(
            {
              error: { type: 'bad_request' },
              capabilities: { response_format: 'supported', max_tokens: 'unsupported' },
            },
            400
          );
        }
        if (call === 5) return jsonResponse({ error: 'down' }, 503); // the next plain trial
        // Parked only once the test expects the post-cooldown trial; an earlier send answers
        // at once, so a missing cooldown fails the assertion instead of hanging the test.
        if (call === 6 && postCooldown) {
          nextStarted();
          return nextGate.then(() => completion('OK'));
        }
        return completion('OK');
      },
      {
        retry: {
          sleep: instant,
          random: () => 0,
          maxTransportTries: 1,
          breakerThreshold: 3,
          breakerCooldownMs: 1_000,
          now: () => clock,
        },
      }
    );

    const jsonRequest = { messages: [{ role: 'user' as const, content: 'ping' }], expectJson: true };
    const plainRequest = { messages: [{ role: 'user' as const, content: 'ping' }] };
    for (let i = 0; i < 3; i += 1) await assert.rejects(() => p.complete(plainRequest), /HTTP 503/);
    clock += 1_001;

    await assert.rejects(() => p.complete(jsonRequest), /HTTP 400/);
    assert.strictEqual(calls.length, 4, 'metadata alone must not trigger a fallback');

    // The next plain call still owns a trial. Its single 503 reopens the cooldown.
    await assert.rejects(() => p.complete(plainRequest), /HTTP 503/);
    await assert.rejects(() => p.complete(plainRequest), /not sending another request/);
    assert.strictEqual(calls.length, 5, 'the reopened cooldown blocks sends');

    // The opening is still armed, so the next call after the cooldown is another trial and a
    // concurrent one is refused while it runs. A wrongly closed breaker would admit both.
    clock += 1_001;
    postCooldown = true;
    const next = p.complete(plainRequest); // call 6, parked
    try {
      await untilStarted(nextReached, next);
      await assert.rejects(() => p.complete(plainRequest), /trial request is already in flight/);
      assert.strictEqual(calls.length, 6, 'the breaker stayed armed');
      releaseNext();
      assert.strictEqual((await next).text, 'OK');
    } finally {
      releaseNext();
    }
  });

  test('a stalled body read ends at the request deadline and releases the trial', async () => {
    let clock = 1_000;
    let cancelled = false;
    let releaseNext!: () => void;
    const nextGate = new Promise<void>((resolve) => { releaseNext = resolve; });
    let nextStarted!: () => void;
    const nextReached = new Promise<void>((resolve) => { nextStarted = resolve; });
    let postCooldown = false;
    const { p, calls } = providerFor(
      (call) => {
        if (call <= 3) return jsonResponse({ error: 'down' }, 503);
        if (call === 4) {
          // A body whose reads never settle: the request timer can abort the signal, but
          // it cannot settle this read.
          const stalled = new ReadableStream<Uint8Array>({
            pull() {
              return new Promise<void>(() => {});
            },
            cancel() {
              cancelled = true;
            },
          });
          return new Response(stalled, { status: 200 });
        }
        // Parked only once the test expects the post-cooldown trial; an earlier send answers
        // at once, so a missing cooldown fails the assertion instead of hanging.
        if (call === 5 && postCooldown) {
          nextStarted();
          return nextGate.then(() => completion('OK'));
        }
        return completion('OK');
      },
      {
        timeoutMs: 50,
        retry: {
          sleep: instant,
          random: () => 0,
          maxTransportTries: 1,
          breakerThreshold: 3,
          breakerCooldownMs: 1_000,
          now: () => clock,
        },
      }
    );

    const request = { messages: [{ role: 'user' as const, content: 'a' }] };
    for (let i = 0; i < 3; i += 1) await assert.rejects(() => p.complete(request));
    clock += 1_001;

    const trial = p.complete(request).then(
      () => 'resolved' as const,
      (err: unknown) => err
    );
    let watchdog: NodeJS.Timeout | undefined;
    const expired = new Promise<'watchdog'>((resolve) => {
      watchdog = setTimeout(() => resolve('watchdog'), 2_000);
      watchdog.unref();
    });
    try {
      const outcome = await Promise.race([trial, expired]);
      assert.notStrictEqual(outcome, 'watchdog', 'a stalled read must not hold the trial forever');
      assert.ok(outcome instanceof ProviderError, `expected a ProviderError, got ${String(outcome)}`);
      assert.match(outcome.message, /within 50 ms/);
    } finally {
      if (watchdog !== undefined) clearTimeout(watchdog);
    }
    assert.ok(cancelled, 'the deadline must cancel the stalled reader, not just walk away');

    // The timeout released the trial but did not report recovery: it rests the endpoint for
    // another cooldown. Before that cooldown expires a plain call is refused without reaching
    // the transport — that is what proves the cooldown was renewed, not just re-admitted.
    await assert.rejects(() => p.complete(request), /not sending another request/);
    assert.strictEqual(calls.length, 4, 'the renewed cooldown blocks sends');

    // The call after the cooldown is another trial, so a concurrent one is refused while it
    // runs. A wrongly closed breaker would admit both.
    clock += 1_001;
    postCooldown = true;
    const next = p.complete(request); // call 5, parked
    try {
      await untilStarted(nextReached, next);
      await assert.rejects(() => p.complete(request), /trial request is already in flight/);
      assert.strictEqual(calls.length, 5, 'the released trial is still the only request allowed');
      releaseNext();
      assert.strictEqual((await next).text, 'OK');
    } finally {
      releaseNext();
    }
  });

  test('a non-retryable local refusal on the parse-recovery retry stays non-retryable', async () => {
    // The oversized body is refused locally after the response was read; without
    // preserving `retryable`, the wrapper's default relabels it as retryable.
    const oversized = 'x'.repeat(300 * 1024);
    const { p, calls } = providerFor(
      (call) =>
        call === 1
          ? completion('prose')
          : new Response(oversized, { status: 429, headers: { 'content-type': 'application/json' } }),
      { retry: { sleep: instant, random: () => 0 } }
    );

    await assert.rejects(
      () =>
        p.complete({
          messages: [{ role: 'user', content: 'json please' }],
          expectJson: true,
        }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError);
        assert.strictEqual(err.kind, 'provider');
        assert.strictEqual(err.status, 429);
        assert.strictEqual(err.retryable, false);
        assert.match(err.message, /the retry failed/);
        return true;
      }
    );
    assert.strictEqual(calls.length, 2, 'the local refusal on the retry is not re-sent');
  });

  test('prototype getters supply one consistent snapshot for the request and masking', async () => {
    let keyReads = 0;
    let urlReads = 0;
    class Settings {
      get baseUrl() { return ++urlReads === 1 ? 'https://gw.example/v1' : 'https://other.example/v1'; }
      get apiKey() { return ++keyReads === 1 ? KEY : 'other-key'; }
      get model() { return 'getter-model'; }
      get keySource() { return 'config' as const; }
    }
    const { transport, calls } = recorder(() => completion(`echo ${KEY}`));
    const p = new OpenAICompatibleProvider(new Settings(), { transport });
    const reply = await p.complete({ messages: [{ role: 'user', content: 'ping' }] });
    const call = calls[0];
    assert.ok(call);
    assert.strictEqual(call.url, 'https://gw.example/v1/chat/completions');
    assert.strictEqual(new Headers(call.init.headers).get('authorization'), `Bearer ${KEY}`);
    assert.strictEqual(JSON.parse(String(call.init.body)).model, 'getter-model');
    assert.ok(!reply.text.includes(KEY));
    assert.strictEqual(keyReads, 1);
    assert.strictEqual(urlReads, 1);
  });

  test('mutating the settings object after construction cannot swap the credential or model', async () => {
    const mutable = settings();
    const SUCCESSOR_KEY = 'testkey-successor-00000000';
    const { transport, calls } = recorder((call) => {
      if (call === 1) {
        mutable.apiKey = SUCCESSOR_KEY;
        mutable.model = 'successor-model';
        return jsonResponse({ error: 'rate limited' }, 429);
      }
      return completion('OK');
    });
    const p = new OpenAICompatibleProvider(mutable, {
      transport,
      retry: { sleep: instant, random: () => 0 },
    });

    const reply = await p.complete({ messages: [{ role: 'user', content: 'ping' }] });

    assert.strictEqual(reply.text, 'OK');
    assert.strictEqual(calls.length, 2);
    const second = calls[1];
    assert.ok(second, 'expected the retry to have been sent');
    const headers = second.init.headers as Record<string, string>;
    assert.strictEqual(headers.authorization, `Bearer ${KEY}`, 'the original key must not be replaced mid-flight');
    const body = JSON.parse(String(second.init.body)) as Record<string, unknown>;
    assert.strictEqual(body.model, 'test-model', 'the original model must not be replaced mid-flight');
    assert.strictEqual(p.model, 'test-model');
  });
});
