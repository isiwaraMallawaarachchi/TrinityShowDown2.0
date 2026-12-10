export async function fetchEvent(signal) {
  const response = await fetch('/api/public/event', { signal, cache: 'no-store' });
  if (!response.ok) throw new Error('The registration service is unavailable.');
  return response.json();
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function reportUpload(gameId, details) {
  // Reports are small, contain no form values or filenames, and never block an upload.
  try {
    void fetch('/api/public/registration-diagnostics/' + gameId, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...details, online: globalThis.navigator?.onLine,
        visibility: globalThis.document?.visibilityState,
        effectiveType: globalThis.navigator?.connection?.effectiveType }),
      cache: 'no-store', keepalive: true,
    }).catch(() => {});
  } catch { /* A diagnostic failure must not change the registration result. */ }
}

function uploadRegistration(url, data, signal, onStatus, context) {
  const xhr = new XMLHttpRequest();
  const abort = () => xhr.abort();
  return new Promise(resolve => {
    signal.throwIfAborted();
    const started = performance.now();
    let settled = false;
    let uploadedBytes = 0;
    let uploadTotalBytes = null;
    let uploadCompleted = false;
    const complete = kind => {
      if (settled) return;
      settled = true;
      const status = xhr.status || 0;
      const body = xhr.response;
      const diagnostics = { ...context, status, durationMs: Math.round(performance.now() - started),
        uploadedBytes, uploadTotalBytes, uploadCompleted,
        outcome: kind === 'http' && status >= 200 && status < 300 && !body?.reference ? 'invalid_response' : kind,
        serverUploadId: xhr.getResponseHeader?.('X-Trinity-Upload-Id') ?? null,
        serverRequestId: xhr.getResponseHeader?.('X-Trinity-Server-Request-Id') ?? null };
      reportUpload(context.gameId, { ...diagnostics, event: 'attempt_finished' });
      resolve({ status, body, diagnostics });
    };
    xhr.onload = () => complete('http');
    xhr.onerror = () => complete('network_error');
    xhr.ontimeout = () => complete('timeout');
    xhr.onabort = () => complete('aborted');
    xhr.upload.onprogress = ({ loaded, total, lengthComputable }) => {
      uploadedBytes = loaded;
      uploadTotalBytes = lengthComputable ? total : null;
      if (!lengthComputable || !total || loaded >= total) return;
      onStatus(`Uploading images… ${Math.floor(loaded / total * 10) * 10}%`);
    };
    xhr.upload.onload = () => {
      uploadCompleted = true;
      onStatus('Upload sent. Waiting for confirmation…');
    };
    reportUpload(context.gameId, { ...context, event: 'attempt_started' });
    try {
      xhr.open('POST', url);
      xhr.responseType = 'json';
      xhr.timeout = 9 * 60_000;
      xhr.setRequestHeader('X-Trinity-Request-Id', context.requestId);
      xhr.setRequestHeader('X-Trinity-Upload-Id', context.uploadId);
      xhr.setRequestHeader('X-Trinity-Attempt', String(context.attempt));
      signal.addEventListener('abort', abort, { once: true });
      xhr.send(data);
    } catch { complete('send_error'); }
  }).finally(() => signal.removeEventListener('abort', abort));
}

export async function submitRegistration(gameId, data, { signal, onStatus }) {
  const url = '/api/public/registrations/' + gameId;
  const retryDelays = [0, 1500, 4000];
  const id = data.get('requestId');
  const requestId = typeof id === 'string' && uuid.test(id) ? id : crypto.randomUUID();
  const files = [...data.values()].filter(value => value instanceof File && value.size);
  const fileCount = files.length;
  const fileBytes = files.reduce((total, file) => total + file.size, 0);
  let error;
  let lastAttempt;
  const failure = message => {
    reportUpload(gameId, { ...lastAttempt, event: 'submission_failed' });
    return new Error(`${message} Support reference: ${requestId}.`);
  };
  for (const [index, delay] of retryDelays.entries()) {
    signal.throwIfAborted();
    if (delay) {
      onStatus('Connection interrupted. Retrying…');
      await new Promise(resolve => setTimeout(resolve, delay));
      signal.throwIfAborted();
    }
    onStatus('Uploading images… Keep this page open.');
    const { status, body, diagnostics } = await uploadRegistration(url, data, signal, onStatus,
      { gameId, requestId, uploadId: crypto.randomUUID(), attempt: index + 1, fileCount, fileBytes });
    lastAttempt = diagnostics;
    signal.throwIfAborted();
    const success = status >= 200 && status < 300;
    if (success && body?.reference) return body;
    error = body?.error;
    if (!success && ![0, 408, 502, 503, 504].includes(status)) {
      throw failure(error ?? 'The registration service could not accept the submission. Try again from this page.');
    }
  }
  throw failure(error ?? 'We couldn’t confirm your registration. Your details and images are still here. Retry from this page.');
}
