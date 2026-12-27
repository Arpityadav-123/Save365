'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Parser = require('../apps-script/EmailParser.gs');
const Nvidia = require('../apps-script/NvidiaClient.gs');

function mockRes(code, body) {
  return {
    getResponseCode: () => code,
    getContentText: () => (typeof body === 'string' ? body : JSON.stringify(body))
  };
}

test('rankModels prioritizes lightweight multilingual instruct models and excludes vision/embed', () => {
  const ranked = Nvidia.rankModels([
    { id: 'nvidia/nv-embedqa-e5-v5' },
    { id: 'meta/llama-3.1-405b-instruct' },
    { id: 'meta/llama-3.1-8b-instruct' },
    { id: 'google/gemma-2-9b-it' },
    { id: 'stabilityai/stable-diffusion-xl' }
  ]);
  const ids = ranked.map((r) => r.id);
  assert.equal(ids.includes('nvidia/nv-embedqa-e5-v5'), false);
  assert.equal(ids.includes('stabilityai/stable-diffusion-xl'), false);
  assert.equal(ids[0], 'meta/llama-3.1-8b-instruct');
  assert.equal(ids[1], 'google/gemma-2-9b-it');
});

test('discoverNvidiaModels probes endpoint availability before selecting a model', () => {
  const fakeFetch = (url, opts) => {
    if (url.endsWith('/models')) {
      return mockRes(200, {
        data: [
          { id: 'meta/llama-3.1-8b-instruct' },
          { id: 'google/gemma-2-9b-it' }
        ]
      });
    }
    const payload = JSON.parse(opts.payload);
    if (payload.model === 'meta/llama-3.1-8b-instruct') {
      return mockRes(404, { detail: 'Model not available' });
    }
    return mockRes(200, { choices: [{ message: { content: 'OK' } }] });
  };

  const result = Nvidia.discoverNvidiaModels(
    { nvidiaApiKey: 'test-only-placeholder', nvidiaBaseUrl: 'https://integrate.api.nvidia.com/v1' },
    fakeFetch
  );
  assert.equal(result.ok, true);
  assert.equal(result.selectedModel, 'google/gemma-2-9b-it');
  assert.equal(result.probeResults.length, 2);
});

test('validateAiClassification enforces strict key whitelist and exact types', () => {
  assert.equal(Nvidia.validateAiClassification('not json'), null);
  assert.equal(Nvidia.validateAiClassification('{"intent":"delete_all","amounts":[],"max_amount":null,"confidence":0.9,"reason":"x"}'), null);
  assert.equal(Nvidia.validateAiClassification('{"intent":"record_deposit","amounts":[],"max_amount":null,"confidence":0.9,"reason":"x"}'), null);
  assert.equal(Nvidia.validateAiClassification('{"intent":"record_deposit","amounts":[12.5],"max_amount":null,"confidence":0.9,"reason":"x"}'), null);
  assert.equal(Nvidia.validateAiClassification('{"intent":"record_deposit","amounts":[500],"max_amount":null,"confidence":0.9,"reason":"x"}'), null);
  // Reject unexpected account/command keys!
  assert.equal(
    Nvidia.validateAiClassification('{"intent":"record_deposit","amounts":[23],"max_amount":null,"confidence":0.9,"reason":"x","user_id":"victim-uuid"}'),
    null
  );
  assert.equal(
    Nvidia.validateAiClassification('{"intent":"record_deposit","amounts":[23],"max_amount":null,"confidence":0.9,"reason":"x","command":"drop"}'),
    null
  );

  const valid = Nvidia.validateAiClassification(
    '```json\n{"intent":"record_deposit","amounts":[12,35],"max_amount":null,"confidence":0.94,"reason":"hinglish"}\n```'
  );
  assert.deepEqual(valid, {
    intent: 'record_deposit',
    amounts: [12, 35],
    maxAmount: null,
    confidence: 0.94,
    reason: 'hinglish',
    parserSource: 'nvidia_ai'
  });
});

test('classifyReply blocks hallucinated amounts and safety-critical AI overrides', () => {
  const cfg = {
    nvidiaApiKey: 'test-placeholder',
    nvidiaBaseUrl: 'https://integrate.api.nvidia.com/v1',
    nvidiaModel: 'meta/llama-3.1-8b-instruct'
  };

  // AI returns 500 -> deterministic fallback
  const res500 = Nvidia.classifyReply('Aaj 48 rupaye save kiye', { suggestedAmount: 3 }, cfg, Parser, () => mockRes(500, 'error'));
  assert.equal(res500.parserSource, 'deterministic');
  assert.deepEqual(res500.amounts, [48]);

  // AI hallucinates amount 99 not present in message text -> rejected!
  const resHallucinated = Nvidia.classifyReply('Today saved 23 rupees', { suggestedAmount: 3 }, cfg, Parser, () =>
    mockRes(200, { choices: [{ message: { content: '{"intent":"record_deposit","amounts":[99],"max_amount":null,"confidence":0.95,"reason":"guess"}' } }] })
  );
  assert.equal(resHallucinated.parserSource, 'deterministic');
  assert.deepEqual(resHallucinated.amounts, [23]);

  // Mixed future commitment -> AI cannot override!
  const resMixedFuture = Nvidia.classifyReply('Saved 20 today, will save 30 tomorrow', { suggestedAmount: 3 }, cfg, Parser, () =>
    mockRes(200, { choices: [{ message: { content: '{"intent":"record_deposit","amounts":[20],"max_amount":null,"confidence":0.99,"reason":"partial"}' } }] })
  );
  assert.equal(resMixedFuture.intent, 'non_deposit');

  // Negative statement -> AI cannot override!
  const resNeg = Nvidia.classifyReply("I didn't save 23 today", { suggestedAmount: 3 }, cfg, Parser, () =>
    mockRes(200, { choices: [{ message: { content: '{"intent":"record_deposit","amounts":[23],"max_amount":null,"confidence":0.99,"reason":"override"}' } }] })
  );
  assert.equal(resNeg.intent, 'non_deposit');

  // Ambiguous choice -> AI cannot override!
  const resAmb = Nvidia.classifyReply('Maybe 20 or 30', { suggestedAmount: 3 }, cfg, Parser, () =>
    mockRes(200, { choices: [{ message: { content: '{"intent":"record_deposit","amounts":[20],"max_amount":null,"confidence":0.99,"reason":"pick"}' } }] })
  );
  assert.equal(resAmb.intent, 'ambiguous');
});

test('generateMotivationLine rejects null content (reasoning-model exhaustion) and number hallucinations', () => {
  const cfg = {
    nvidiaApiKey: 'test-placeholder',
    nvidiaBaseUrl: 'https://integrate.api.nvidia.com/v1',
    nvidiaModel: 'meta/llama-3.1-8b-instruct'
  };
  const nullContent = Nvidia.generateMotivationLine('daily_morning', { dailyStreak: 4 }, cfg, () =>
    mockRes(200, { choices: [{ message: { content: null, reasoning_content: 'thinking...' } }] })
  );
  assert.notEqual(nullContent.toLowerCase(), 'null');
  assert.ok(nullContent.length > 10);

  const bad = Nvidia.generateMotivationLine('daily_morning', { dailyStreak: 4 }, cfg, () =>
    mockRes(200, { choices: [{ message: { content: 'You have saved ₹99,999 already!' } }] })
  );
  assert.equal(bad.includes('99,999'), false);
  const good = Nvidia.generateMotivationLine('daily_morning', { dailyStreak: 4 }, cfg, () =>
    mockRes(200, { choices: [{ message: { content: 'Steady daily habits turn small steps into lasting freedom.' } }] })
  );
  assert.equal(good, 'Steady daily habits turn small steps into lasting freedom.');
});
