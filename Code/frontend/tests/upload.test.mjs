import assert from 'node:assert/strict';
import test from 'node:test';
import { submitRegistration } from '../src/shared/api.js';

function simulateUploads(t, outcomes, { diagnosticFailure = false } = {}) {
  const sent = [];
  const headers = [];
  const reports = [];
  const previous = globalThis.XMLHttpRequest;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.equal(url, '/api/public/registration-diagnostics/clash-of-clans');
    assert.equal(options.keepalive, true);
    reports.push(JSON.parse(options.body));
    if (diagnosticFailure) throw Error('Diagnostic endpoint unavailable');
    return { ok: true };
  };
  globalThis.XMLHttpRequest = class {
    upload = {};
    requestHeaders = {};

    open(method, url) {
      assert.equal(method, 'POST');
      assert.equal(url, '/api/public/registrations/clash-of-clans');
    }

    setRequestHeader(name, value) { this.requestHeaders[name] = value; }
    getResponseHeader(name) { return name === 'X-Trinity-Upload-Id' ? this.requestHeaders[name] : null; }
    abort() { this.status = 0; this.onabort(); }

    send(data) {
      const outcome = outcomes[sent.length];
      sent.push(data);
      headers.push(this.requestHeaders);
      queueMicrotask(() => {
        this.upload.onprogress({ loaded: 5, total: 10, lengthComputable: true });
        this.status = outcome.status;
        this.response = outcome.body;
        if (outcome.abortController) outcome.abortController.abort();
        else if (outcome.event === 'timeout') this.ontimeout();
        else if (this.status === 0) this.onerror();
        else {
          this.upload.onload();
          this.onload();
        }
      });
    }
  };
  t.after(() => {
    if (previous === undefined) delete globalThis.XMLHttpRequest;
    else globalThis.XMLHttpRequest = previous;
    globalThis.fetch = previousFetch;
  });
  return { sent, reports, headers };
}

test('an interrupted upload retries the same submission with every attachment', async t => {
  const { sent, reports, headers } = simulateUploads(t, [{ status: 0 }, { status: 201, body: { reference: 'registration-reference' } }]);
  const statuses = [];
  const data = new FormData();
  data.set('requestId', '36fb33d4-4b72-4217-96d0-17c80477f4cc');
  for (let index = 0; index < 13; index++) data.set('image-' + index, new File(['synthetic'], 'test.jpg'));
  const receipt = await submitRegistration('clash-of-clans', data, {
    signal: new AbortController().signal, onStatus: (status) => statuses.push(status),
  });
  assert.equal(receipt.reference, 'registration-reference');
  assert.equal(sent.length, 2);
  assert.ok(sent.every(body => body === data));
  assert.ok(statuses.some(status => status.includes('50%')));
  assert.ok(statuses.some(status => status.includes('Retrying')));
  assert.ok(headers.every(header => header['X-Trinity-Request-Id'] === data.get('requestId')));
  assert.notEqual(headers[0]['X-Trinity-Upload-Id'], headers[1]['X-Trinity-Upload-Id']);
  assert.deepEqual(headers.map(header => header['X-Trinity-Attempt']), ['1', '2']);
  assert.deepEqual(reports.filter(report => report.event === 'attempt_finished').map(report => report.outcome), ['network_error', 'http']);
});

test('a validation error displays the server message without reuploading', async t => {
  const { sent, reports } = simulateUploads(t, [{ status: 400, body: { error: 'Attach proof of payment.' } }]);
  await assert.rejects(submitRegistration('clash-of-clans', new FormData(), {
    signal: new AbortController().signal, onStatus() {},
  }), /Attach proof of payment\. Support reference: [0-9a-f-]{36}\./);
  assert.equal(sent.length, 1);
  assert.equal(reports.at(-1).event, 'submission_failed');
  assert.equal(reports.at(-1).status, 400);
});

test('exhausted uploads distinguish timeouts and gateway failures and show a support reference without exposing form data', async t => {
  const { reports } = simulateUploads(t, [{ status: 0, event: 'timeout' }, { status: 502 }, { status: 0 }]);
  const data = new FormData();
  const requestId = '36fb33d4-4b72-4217-96d0-17c80477f4cc';
  data.set('requestId', requestId);
  data.set('teamName', 'PRIVATE_TEAM_NAME');
  data.set('leader.email', 'private-captain@example.com');
  data.set('paymentProof', new File(['PRIVATE_IMAGE_BYTES'], 'PRIVATE_FILENAME.png'));
  await assert.rejects(submitRegistration('clash-of-clans', data, {
    signal: new AbortController().signal, onStatus() {},
  }), error => error.message.includes('We couldn’t confirm') && error.message.includes('Support reference: ' + requestId));
  assert.deepEqual(reports.filter(report => report.event === 'attempt_finished').map(report => report.outcome), ['timeout', 'http', 'network_error']);
  assert.equal(reports.at(-1).event, 'submission_failed');
  assert.ok(reports.every(report => report.requestId === requestId && report.fileCount === 1));
  assert.ok(!JSON.stringify(reports).includes('PRIVATE_'));
  assert.ok(!JSON.stringify(reports).includes('private-captain@example.com'));
});

test('a successful response without a reference is logged separately from a network failure', async t => {
  const { reports } = simulateUploads(t, [{ status: 200 }, { status: 201, body: { reference: 'saved' } }]);
  assert.equal((await submitRegistration('clash-of-clans', new FormData(), {
    signal: new AbortController().signal, onStatus() {},
  })).reference, 'saved');
  assert.equal(reports.find(report => report.event === 'attempt_finished').outcome, 'invalid_response');
});

test('a diagnostic outage does not break a successful registration', async t => {
  simulateUploads(t, [{ status: 201, body: { reference: 'saved' } }], { diagnosticFailure: true });
  assert.equal((await submitRegistration('clash-of-clans', new FormData(), {
    signal: new AbortController().signal, onStatus() {},
  })).reference, 'saved');
});

test('user cancellation is logged without retrying or replacing AbortError with a submission error', async t => {
  const controller = new AbortController();
  const { sent, reports } = simulateUploads(t, [{ status: 0, abortController: controller }]);
  await assert.rejects(submitRegistration('clash-of-clans', new FormData(), {
    signal: controller.signal, onStatus() {},
  }), { name: 'AbortError' });
  assert.equal(sent.length, 1);
  assert.equal(reports.at(-1).outcome, 'aborted');
});
