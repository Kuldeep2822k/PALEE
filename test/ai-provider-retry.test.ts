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

function providerFor(handler: Handler, options: Record<string, unknown> = {}) {
  const { transport, calls } = recorder(handler);
  const p = new OpenAICompatibleProvider(settings(), { transport, ...options });
  return { p, calls };
}

describe('transient failure retries (#636 AC#4)', () => {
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
      /failed 3 times in a row/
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

    const { p, calls } = providerFor(
      async (call) => {
        if (call <= 3) return jsonResponse({ error: 'provider down' }, 503);
        // Only the trial parks. An unexpected competing send — the regression this pins —
        // answers at once, so `assert.rejects` reports it instead of waiting on a gate
        // nobody opens, and the healthy post-trial call still succeeds.
        if (call === 4) {
          reachedTrial();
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

    const request = { messages: [{ role: 'user' as const, content: 'ping' }] };
    for (let i = 0; i < 3; i += 1) await assert.rejects(() => p.complete(request));
    assert.strictEqual(calls.length, 3, 'three failures open the breaker');

    // The cooldown expires while the endpoint is still down: the documented policy is
    // one trial request, so a second caller must not race it onto the wire.
    clock += 1_001;
    const trial = p.complete(request);
    await trialStarted;

    await assert.rejects(() => p.complete(request), /trial request is already in flight/);
    assert.strictEqual(calls.length, 4, 'a concurrent call must not send while the trial is in flight');

    release();
    assert.strictEqual((await trial).text, 'OK');
    // A succeeding trial closes the breaker, so the next call is an ordinary one.
    assert.strictEqual((await p.complete(request)).text, 'OK');
    assert.strictEqual(calls.length, 5, 'the closed breaker lets the next caller through');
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
    assert.match(String(firstError instanceof Error ? firstError.message : firstError), /failed 2 times in a row/);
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
          retryParked();
          return retryGate;
        },
      },
    });

    const request = { messages: [{ role: 'user' as const, content: 'a' }] };
    const retrying = p.complete(request).catch((e: unknown) => e);
    await parked; // call 1 failed, so this call sits between its two tries

    await assert.rejects(() => p.complete(request)); // call 2 opens the breaker
    assert.strictEqual(calls.length, 2);

    clock += 1_001; // the cooldown expires while the first call is still parked
    const trial = p.complete(request); // call 3 claims the half-open trial
    await trialReached;

    releaseRetry();
    const retryError = await retrying;
    assert.match(
      String(retryError instanceof Error ? retryError.message : retryError),
      /trial request is already in flight/
    );
    assert.strictEqual(calls.length, 3, 'a parked retry must not send under another call’s trial');

    releaseTrial();
    assert.strictEqual((await trial).text, 'OK');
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
    await slowReached;

    for (let i = 0; i < 3; i += 1) await assert.rejects(() => p.complete(request));
    assert.strictEqual(calls.length, 4, 'three failures open the breaker');

    clock += 1_001;
    const trial = p.complete(request); // call 5 owns the half-open trial
    await trialReached;

    // The call admitted before the breaker opened now succeeds, resetting the count
    // the admission check reads. The trial is still out, so nobody else may send.
    releaseSlow();
    assert.strictEqual((await slow).text, 'SLOW');

    await assert.rejects(() => p.complete(request), /trial request is already in flight/);
    assert.strictEqual(calls.length, 5, 'a reset counter must not open the trial to other callers');

    releaseTrial();
    assert.strictEqual((await trial).text, 'OK');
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
        sleep: () =>
          new Promise<void>((resolve) => {
            releaseSleep.push(resolve);
            if (releaseSleep.length === 2) twoParked();
          }),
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
    await bothParked;

    await assert.rejects(() => p.complete(request));
    assert.strictEqual(calls.length, 3, 'three failures open the breaker');

    // The 100 ms cooldown expires while both calls still park on a 250 ms backoff, so
    // each of them resumes into the half-open state it never claimed.
    clock += 101;
    releaseSleep[0]?.();
    await trialReached; // the first resumed call sends the trial

    releaseSleep[1]?.();
    const secondResult = await second;
    assert.strictEqual(secondResult.ok, false, 'a resumed retry must not send under the trial');
    assert.match(secondResult.text, /trial request is already in flight/);
    assert.strictEqual(calls.length, 4, 'only the trial owner may send in the half-open state');

    releaseTrial();
    const firstResult = await first;
    assert.strictEqual(firstResult.ok, true, firstResult.text);
    assert.strictEqual(firstResult.text, 'OK');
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
        sleep: instant,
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
    await bothSlow;
    for (let i = 0; i < 3; i += 1) await assert.rejects(() => p.complete(request));
    assert.strictEqual(calls.length, 5, 'three failures open the breaker');

    clock += 1_001;
    const trial = p.complete(request).catch((e: unknown) => e); // call 6
    await trialReached;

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
    await postTrialReached;
    await assert.rejects(() => p.complete(request), /trial request is already in flight/);
    assert.strictEqual(calls.length, 7, 'only one request may follow the renewed cooldown');
    releasePostTrial();
    assert.strictEqual((await postTrial).text, 'OK');
  });
});
