/**
 * Structured-output fallback (#636, AC#5).
 *
 * The adapter asks for `response_format: { type: 'json_object' }`. Some
 * OpenAI-compatible endpoints reject that field with HTTP 400. Today that is a
 * terminal failure. The fallback is deliberately rationed: it consumes the same
 * single retry INV-39 allows, so a request gets either the JSON-parse retry or the
 * fallback retry — never both.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  OpenAICompatibleProvider,
  ProviderError,
  resolveProviderSettings,
  type Transport,
} from '../src/ai/provider';

type Call = { body: Record<string, unknown> };
type Handler = (call: number, body: Record<string, unknown>) => Response;

function recorder(handler: Handler): { transport: Transport; calls: Call[] } {
  const calls: Call[] = [];
  const transport: Transport = async (_url, init) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ body });
    return handler(calls.length, body);
  };
  return { transport, calls };
}

const json = (payload: unknown, status = 200): Response =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const completion = (content: string, status = 200): Response =>
  json({ choices: [{ message: { content } }] }, status);

const KEY = 'testkey-fallback-55ae12';

function providerFor(handler: Handler, baseUrl = 'https://gw.example/v1') {
  const { transport, calls } = recorder(handler);
  const settings = resolveProviderSettings(
    { baseUrl, apiKey: KEY, model: 'test-model' },
    {}
  );
  const p = new OpenAICompatibleProvider(settings, { transport });
  return { p, calls };
}

const jsonRequest = (): { messages: [{ role: 'user'; content: string }]; expectJson: true } => ({
  messages: [{ role: 'user', content: 'give me json' }],
  expectJson: true,
});

describe('structured-output fallback (#636 AC#5)', () => {
  test('a 400 on response_format retries once without the field and succeeds', async () => {
    const { p, calls } = providerFor((call) =>
      call === 1 ? json({ error: 'response_format unsupported' }, 400) : completion('{"ok":true}')
    );

    const reply = await p.complete(jsonRequest());

    assert.deepStrictEqual(reply.json, { ok: true });
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(calls[0]?.body.response_format, { type: 'json_object' });
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(calls[1]?.body ?? {}, 'response_format'),
      false,
      'the fallback must not send response_format again'
    );
  });

  test('the fallback consumes the single retry: a second 400 surfaces as a provider error', async () => {
    const { p, calls } = providerFor(() => json({ error: 'response_format still unsupported' }, 400));

    await assert.rejects(
      () => p.complete(jsonRequest()),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError);
        assert.strictEqual(err.kind, 'provider');
        assert.strictEqual(err.status, 400);
        return true;
      }
    );
    assert.strictEqual(calls.length, 2, 'never more than one fallback attempt');
  });

  test('a non-JSON fallback reply is a schema error with no third attempt', async () => {
    const { p, calls } = providerFor((call) =>
      call === 1 ? json({ error: 'response_format unsupported' }, 400) : completion('not json at all')
    );

    await assert.rejects(
      () => p.complete(jsonRequest()),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError);
        assert.strictEqual(err.kind, 'schema');
        return true;
      }
    );
    assert.strictEqual(calls.length, 2, 'the retry slot was already spent on the fallback');
  });

  test('a plain non-JSON reply still gets the INV-39 parse retry, not the fallback', async () => {
    const { p, calls } = providerFor(() => completion('still not json'));

    await assert.rejects(
      () => p.complete(jsonRequest()),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError);
        assert.strictEqual(err.kind, 'schema');
        return true;
      }
    );
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(
      calls[1]?.body.response_format,
      { type: 'json_object' },
      'the parse retry keeps asking for JSON; only a 400 triggers the fallback'
    );
  });

  test('a generic 400 without format-refusal wording is not retried', async () => {
    for (const error of ['model not found', 'malformed JSON in request']) {
      const { p, calls } = providerFor(() => json({ error }, 400));

      await assert.rejects(
        () => p.complete(jsonRequest()),
        (err: unknown) => {
          assert.ok(err instanceof ProviderError);
          assert.strictEqual(err.kind, 'provider');
          assert.strictEqual(err.status, 400);
          return true;
        }
      );
      assert.strictEqual(calls.length, 1, `a generic 400 must not spend a second request: ${error}`);
      assert.deepStrictEqual(calls[0]?.body.response_format, { type: 'json_object' });
    }
  });

  for (const [reason, payload] of Object.entries({
    'echoed request': { error: 'model not found', request: { response_format: { type: 'json_object' } } },
    'unrelated nested error': { error: { message: 'model not found' }, debug: 'response_format unsupported' },
    'model name': { error: 'Unsupported JSON model' },
    'incidental mention': { error: 'Invalid model for this request with response_format enabled' },
    'a separate format mention': { error: 'This model does not support the temperature parameter with response_format enabled' },
    'missing diagnostic': { request: { message: 'response_format unsupported' } },
    'a different rejected parameter': { error: { message: 'Unrecognized request argument supplied: model. Using response_format' } },
    'no refusal': { error: { param: 'response_format', code: null, message: 'The response_format parameter is required' } },
    'an unsupported model': { error: { param: 'response_format', message: 'This model is not supported.' } },
    'a different parameter': { error: { param: 'temperature', message: 'This parameter is not supported by the model.' } },
    'no parameter name': { error: { message: 'This parameter is not supported by the model.' } },
  })) {
    test(`a 400 with ${reason} does not spend the format fallback`, async () => {
      const { p, calls } = providerFor(() => json(payload, 400));
      await assert.rejects(() => p.complete(jsonRequest()), { kind: 'provider', status: 400 });
      assert.strictEqual(calls.length, 1);
    });
  }

  test('json-mode in the endpoint URL does not turn a model error into a format rejection', async () => {
    const { p, calls } = providerFor(
      () => json({ error: 'model not found' }, 400),
      'https://gw.example/json-mode/v1'
    );

    await assert.rejects(() => p.complete(jsonRequest()), /model not found/);
    assert.strictEqual(calls.length, 1);
  });

  test('format-refusal wordings from the provider trigger the single fallback retry', async () => {
    const rejections = [
      { error: { message: "Unsupported parameter: 'response_format'" } },
      { error: 'JSON mode is not supported' },
      { message: 'This model does not support JSON mode' },
      { error: { param: 'response_format', code: null, message: 'This model does not support the response_format parameter' } },
      { error: "This model doesn't support the 'response_format' parameter" },
      { error: { param: 'response_format', code: 'unsupported_parameter' } },
      { error: { param: 'response_format', message: 'This parameter is not supported by the model.' } },
      { error: { param: 'response_format', message: 'Unsupported parameter' } },
      { error: { param: 'response_format', message: 'Not supported by this model' } },
      { error: { param: 'response_format', code: null, message: 'The response_format parameter is not supported by this model' } },
      { error: { param: 'response_format', code: null, message: 'Unrecognized request argument supplied: response_format' } },
      { error: 'response_format: json_object is unsupported' },
      { error: 'x'.repeat(350) + ' response_format unsupported' },
    ];
    for (const rejection of rejections) {
      const { p, calls } = providerFor((call) =>
        call === 1 ? json(rejection, 400) : completion('{"ok":true}')
      );

      const reply = await p.complete(jsonRequest());

      assert.deepStrictEqual(reply.json, { ok: true });
      assert.strictEqual(calls.length, 2);
      assert.strictEqual(
        Object.prototype.hasOwnProperty.call(calls[1]?.body ?? {}, 'response_format'),
        false,
        'the fallback must not send response_format again'
      );
    }
  });

  test('plain-text refusals qualify, but malformed envelopes and mismatched parameters do not', async () => {
    for (const [body, retry] of [
      ['Unsupported parameter: response_format', true],
      ['{"request":"response_format unsupported"', false],
      ['[{"message":"response_format unsupported"}]', false],
      ['{"error":{"param":"model","code":"unsupported_parameter"}}', false],
      ['{"error":null}', false],
    ] as const) {
      const { p, calls } = providerFor(() => new Response(body, { status: 400 }));
      await assert.rejects(() => p.complete(jsonRequest()), { kind: 'provider', status: 400 });
      assert.strictEqual(calls.length, retry ? 2 : 1, body);
    }
  });

  test('an oversized 400 is a local refusal, so it does not spend the fallback slot', async () => {
    const oversized = 'x'.repeat(300 * 1024);
    const { p, calls } = providerFor(() => {
      const response = new Response(oversized, {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
      // The diagnostic URL mentions response_format even though the body was refused locally.
      Object.defineProperty(response, 'url', { value: 'https://gw.example/response_format' });
      return response;
    });

    await assert.rejects(
      () => p.complete(jsonRequest()),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError);
        assert.strictEqual(err.kind, 'provider');
        assert.strictEqual(err.status, 400);
        assert.strictEqual(err.retryable, false);
        return true;
      }
    );
    assert.strictEqual(calls.length, 1, 're-sending a body the client refused is pointless');
  });

  test('a non-JSON request is never given a fallback attempt', async () => {
    const { p, calls } = providerFor(() => json({ error: 'response_format unsupported' }, 400));

    await assert.rejects(() => p.complete({ messages: [{ role: 'user', content: 'hi' }] }));
    assert.strictEqual(calls.length, 1, 'expectJson is what makes a 400 a format rejection');
  });
});
