import { randomUUID } from 'node:crypto';
import { HttpError, isUuid } from './http.js';

const games = new Set(['cod-mobile', 'pubg-mobile', 'mlbb', 'clash-of-clans']);
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
const clientEvents = new Set(['attempt_started', 'attempt_finished', 'submission_failed']);
const outcomes = new Set(['http', 'network_error', 'timeout', 'aborted', 'send_error', 'invalid_response']);
const networkTypes = new Set(['slow-2g', '2g', '3g', '4g']);

export function uploadField(value) {
  return typeof value === 'string' && /^(?:teamLogo|paymentProof|leader\.(?:portrait|idFront|idBack)|(?:player-[2-5]|sub-[12])\.(?:idFront|idBack))$/.test(value)
    ? value : 'unknown';
}

function integer(value, max) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
}

function errorCode(error) {
  return typeof error?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : null;
}

function errorReason(error) {
  const known = [
    [/unexpected end of form/i, 'incomplete_multipart'],
    [/boundary not found/i, 'missing_multipart_boundary'],
    [/malformed part header/i, 'malformed_multipart_header'],
    [/request aborted/i, 'request_aborted'],
    [/connection terminated/i, 'database_connection_terminated'],
    [/registration retry does not match/i, 'retry_payload_changed'],
    [/current form and rulebook must be accepted/i, 'active_form_mismatch'],
    [/team size does not match/i, 'team_size_mismatch'],
    [/timeout|timed out/i, 'timeout'],
  ];
  return known.find(([pattern]) => pattern.test(error.message))?.[1] ?? null;
}

function write(config, event, details, level = 'info') {
  const entry = { time: new Date().toISOString(), level, event, ...details };
  if (config.registrationLog) config.registrationLog(entry);
  else console.log(JSON.stringify(entry));
}

export function registrationDiagnostics(config) {
  return (req, res, next) => {
    const match = req.path.match(/^\/api\/public\/registrations\/([a-z-]{1,32})\/?$/);
    if (req.method !== 'POST' || !match) return next();
    const started = performance.now();
    const headerId = req.get('X-Trinity-Request-Id');
    const headerUpload = req.get('X-Trinity-Upload-Id');
    const attempt = Number(req.get('X-Trinity-Attempt'));
    const state = {
      game: games.has(match[1]) ? match[1] : 'unknown',
      requestId: isUuid(headerId) ? headerId : null,
      uploadId: isUuid(headerUpload) ? headerUpload : randomUUID(),
      // A browser or proxy can repeat one XHR's POST, so each HTTP request also gets its own ID.
      serverRequestId: randomUUID(),
      attempt: Number.isInteger(attempt) && attempt >= 1 && attempt <= 3 ? attempt : null,
      phase: 'headers',
      originAllowed: config.allowedOrigins?.includes(req.get('Origin')) ?? false,
      contentType: req.is('multipart/form-data') ? 'multipart/form-data' : req.is('application/json') ? 'application/json' : 'other',
      declaredBytes: /^\d{1,12}$/.test(req.get('Content-Length') ?? '') ? Number(req.get('Content-Length')) : null,
      receivedBytes: null,
      databaseSaved: false,
    };
    let failureLogged = false;
    let counting = false;
    let responseFinished = false;
    const count = chunk => { state.receivedBytes += chunk.length; };
    const log = (event, details = {}, level = 'info') => {
      const memory = process.memoryUsage();
      write(config, event, { ...state, durationMs: Math.round(performance.now() - started),
        requestComplete: req.complete, responseFinished,
        status: res.headersSent || responseFinished ? res.statusCode : null,
        rssBytes: memory.rss, externalBytes: memory.external, ...details }, level);
    };
    const stop = () => {
      clearInterval(heartbeat);
      req.off('data', count);
    };
    const trace = {
      set(details) { Object.assign(state, details); },
      stage(phase, details = {}) { Object.assign(state, details, { phase }); log('registration_stage'); },
      log,
      trackBody() {
        // Multer must attach its parser before this observer starts the stream flowing.
        if (counting || !req.is('multipart/form-data')) return;
        counting = true;
        state.receivedBytes = 0;
        req.on('data', count);
      },
      failure(error, status = error.status ?? 500) {
        if (failureLogged) return;
        failureLogged = true;
        log('registration_failed', { errorCode: errorCode(error), reason: errorReason(error), httpStatus: status,
          constraint: typeof error.constraint === 'string' && /^[a-z0-9_]{1,63}$/.test(error.constraint) ? error.constraint : null,
          errorType: ['Error', 'TypeError', 'RangeError', 'MulterError', 'SyntaxError', 'AbortError'].includes(error.name) ? error.name : 'Error',
          field: error.field ? uploadField(error.field) : state.field ?? null,
          message: error instanceof HttpError ? error.message : undefined }, status >= 500 ? 'error' : 'warn');
      },
    };
    req.registrationTrace = trace;
    res.set('X-Trinity-Upload-Id', state.uploadId);
    res.set('X-Trinity-Server-Request-Id', state.serverRequestId);
    req.once('aborted', () => log('registration_request_aborted', {}, 'warn'));
    req.once('error', error => log('registration_request_error', { errorCode: errorCode(error) }, 'warn'));
    res.once('finish', () => { responseFinished = true; log('registration_response_finished'); stop(); });
    res.once('close', () => {
      if (!responseFinished) log('registration_connection_closed', {}, 'warn');
      stop();
    });
    const heartbeat = setInterval(() => log('registration_progress'), config.registrationProgressMs ?? 15_000);
    heartbeat.unref();
    log('registration_started');
    next();
  };
}

export function receivedUpload(req) {
  const files = req.files ?? [];
  const id = req.body?.requestId;
  req.registrationTrace?.stage('body_received', {
    ...(isUuid(id) ? { bodyRequestId: id, ...(!isUuid(req.get('X-Trinity-Request-Id')) ? { requestId: id } : {}) } : {}),
    fileCount: files.length,
    fileBytes: files.reduce((total, file) => total + file.size, 0),
    textFieldCount: Object.keys(req.body ?? {}).length,
    files: files.map(file => ({ field: uploadField(file.fieldname), bytes: file.size,
      type: imageTypes.has(file.mimetype) ? file.mimetype : 'other' })),
  });
}

export function recordClientUpload(config, req) {
  const body = req.body;
  if (!games.has(req.params.game) || !body || !isUuid(body.requestId) || !isUuid(body.uploadId) ||
      !clientEvents.has(body.event) || !Number.isInteger(body.attempt) || body.attempt < 1 || body.attempt > 3) {
    throw new HttpError(400, 'Invalid upload diagnostic.');
  }
  write(config, 'registration_client_report', {
    clientReported: true, game: req.params.game, requestId: body.requestId, uploadId: body.uploadId,
    clientEvent: body.event, attempt: body.attempt,
    outcome: outcomes.has(body.outcome) ? body.outcome : null,
    httpStatus: integer(body.status, 599), durationMs: integer(body.durationMs, 2 * 60 * 60_000),
    uploadedBytes: integer(body.uploadedBytes, 100 * 1024 * 1024), uploadTotalBytes: integer(body.uploadTotalBytes, 100 * 1024 * 1024),
    fileCount: integer(body.fileCount, 17), fileBytes: integer(body.fileBytes, 100 * 1024 * 1024),
    uploadCompleted: typeof body.uploadCompleted === 'boolean' ? body.uploadCompleted : null,
    online: typeof body.online === 'boolean' ? body.online : null,
    visibility: ['visible', 'hidden'].includes(body.visibility) ? body.visibility : null,
    effectiveType: networkTypes.has(body.effectiveType) ? body.effectiveType : null,
    serverUploadId: isUuid(body.serverUploadId) ? body.serverUploadId : null,
    serverRequestId: isUuid(body.serverRequestId) ? body.serverRequestId : null,
  }, body.event === 'submission_failed' || ['network_error', 'timeout', 'send_error'].includes(body.outcome) ? 'warn' : 'info');
}
