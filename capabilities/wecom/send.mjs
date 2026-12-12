/**
 * WeCom private push notification capability for fstack.
 * Sends signed JSON payload { text } to webhook-wechat-push.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { assertCapabilityEnabled, expandHome, isCapabilityEnabled, isCliMain, loadEnv } from '../core/env.mjs';

export const WECOM_MAX_BYTES = 2048;

export function truncateUtf8Bytes(text, maxBytes = WECOM_MAX_BYTES) {
  const str = String(text ?? '');
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  let buf = Buffer.from(str, 'utf8').subarray(0, maxBytes);
  // Trim trailing incomplete UTF-8 continuation bytes
  while (buf.length > 0 && (buf[buf.length - 1] & 0xc0) === 0x80) {
    buf = buf.subarray(0, -1);
  }
  if (buf.length > 0 && (buf[buf.length - 1] & 0x80) !== 0) {
    const last = buf[buf.length - 1];
    const expected = (last & 0xe0) === 0xc0 ? 2 : (last & 0xf0) === 0xe0 ? 3 : (last & 0xf8) === 0xf0 ? 4 : 1;
    if (expected > 1) buf = buf.subarray(0, -1);
  }
  return buf.toString('utf8');
}

export function resolveWecomTarget(options = {}, config = {}, env = process.env) {
  const hookUrl = options.hookUrl
    || env.FSTACK_WECOM_HOOK_URL
    || config.wecom?.hook_url
    || '';
  const secretFileRaw = options.secretFile !== undefined
    ? options.secretFile
    : (env.FSTACK_WECOM_SECRET_FILE ?? config.wecom?.secret_file ?? '');
  const secretFile = secretFileRaw ? expandHome(secretFileRaw, env) : '';
  return { hookUrl, secretFile };
}

export function readWecomSecret(secretFile) {
  if (!secretFile) return '';
  try {
    return fs.readFileSync(secretFile, 'utf8').trim();
  } catch {
    return '';
  }
}

export function signWecomPayload(bodyText, secret) {
  if (!secret) return null;
  return crypto.createHmac('sha256', secret).update(bodyText, 'utf8').digest('hex');
}

export async function postWecomPayload(payload, { hookUrl, secret = '', timeoutMs = 8000, fetchImpl = fetch } = {}) {
  if (!hookUrl) {
    return {
      ok: false,
      skipped: false,
      hookUrl: '',
      bytes: 0,
      detail: 'wecom.hook_url is not configured in config.json',
    };
  }
  const message = typeof payload?.text === 'string' ? payload.text : String(payload?.text ?? '');
  const bytes = Buffer.byteLength(message, 'utf8');
  if (bytes > WECOM_MAX_BYTES) {
    return {
      ok: false,
      skipped: false,
      hookUrl,
      bytes,
      detail: `Message exceeds WeCom ${WECOM_MAX_BYTES}B limit (${bytes} bytes)`,
    };
  }

  const body = JSON.stringify({ text: message });
  const headers = { 'content-type': 'application/json' };
  const sig = signWecomPayload(body, secret);
  if (sig) headers['x-hook-signature'] = sig;

  try {
    const res = await fetchImpl(hookUrl, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const rawText = await res.text().catch(() => '');
    let parsed = null;
    try { parsed = JSON.parse(rawText); } catch {}
    if (res.ok) {
      const wecomStatus = parsed?.results?.wecom?.status;
      if (wecomStatus && wecomStatus !== 'sent' && wecomStatus !== 'ok' && wecomStatus !== 200) {
        const wecomErr = parsed?.results?.wecom?.error || parsed?.results?.wecom?.errmsg || wecomStatus;
        return {
          ok: false,
          skipped: false,
          hookUrl,
          status: res.status,
          bytes,
          detail: `Hook returned HTTP ${res.status} but WeCom failed: ${wecomErr}`,
        };
      }
      return { ok: true, skipped: false, hookUrl, status: res.status, bytes };
    }
    const errText = rawText.replace(/\s+/g, ' ').trim().slice(0, 200);
    return {
      ok: false,
      skipped: false,
      hookUrl,
      detail: `HTTP ${res.status}${errText ? ` (${errText})` : ''}`,
    };
  } catch (error) {
    return {
      ok: false,
      skipped: false,
      hookUrl,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function pushWecom(message, options = {}) {
  const env = options.env ?? process.env;
  const { config } = loadEnv({ homeDir: options.homeDir, config: options.config, env });

  if (!isCapabilityEnabled(config, 'wecom', false)) {
    return { ok: false, skipped: true, reason: 'disabled', detail: 'capabilities.wecom is disabled in config.json' };
  }

  const { hookUrl, secretFile } = resolveWecomTarget(options, config, env);
  const bytes = Buffer.byteLength(String(message ?? ''), 'utf8');
  if (options.dryRun) {
    if (bytes > WECOM_MAX_BYTES) {
      return { ok: false, dryRun: true, skipped: false, hookUrl, bytes, detail: `Message exceeds WeCom ${WECOM_MAX_BYTES}B limit (${bytes} bytes)` };
    }
    return { ok: true, dryRun: true, skipped: false, hookUrl, bytes };
  }

  const secret = readWecomSecret(secretFile);
  return postWecomPayload({ text: message }, {
    hookUrl,
    secret,
    timeoutMs: options.timeoutMs ?? 8000,
    fetchImpl: options.fetchImpl ?? fetch,
  });
}

function parseArgs(argv) {
  const opts = { text: undefined, file: undefined, json: false, strict: false, dryRun: false, help: false };
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--strict') opts.strict = true;
    else if (a === '--dry-run' || a === '--check') opts.dryRun = true;
    else if (a === '--file') opts.file = argv[++i];
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a.startsWith('-')) throw new Error(`Unknown flag: ${a}`);
    else positionals.push(a);
  }
  if (positionals.length > 0) opts.text = positionals.join(' ');
  return opts;
}

export async function runWecomCli(argv = process.argv.slice(2), deps = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }

  if (opts.help) {
    process.stdout.write('Usage: fstack wecom "<text>" | --file <path|-> [--dry-run] [--strict] [--json]\n');
    return 0;
  }

  if (opts.text && opts.file !== undefined) {
    process.stderr.write('Specify either positional text or --file, not both.\n');
    return 2;
  }

  let message = '';
  if (opts.file !== undefined) {
    try {
      message = opts.file === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(opts.file, 'utf8');
    } catch (error) {
      process.stderr.write(`Cannot read --file ${opts.file}: ${error.message}\n`);
      return 1;
    }
  } else if (opts.text) {
    message = opts.text;
  }
  message = message.trim();
  if (!message) {
    process.stderr.write('Usage: fstack wecom "<text>" | --file <path|-> [--dry-run] [--strict] [--json]\n');
    return 2;
  }

  const res = await pushWecom(message, { ...deps, dryRun: opts.dryRun });
  if (res.skipped) {
    if (opts.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    else process.stdout.write(`WeCom skipped: ${res.detail}\n`);
    return opts.strict ? 1 : 0;
  }

  if (!res.ok) {
    if (opts.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    else process.stderr.write(`WeCom push failed (${res.hookUrl}): ${res.detail}\n`);
    return 1;
  }

  if (opts.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  else if (res.dryRun) process.stdout.write(`WeCom dry-run ok (${res.hookUrl}, ${res.bytes} bytes)\n`);
  else process.stdout.write(`WeCom sent (HTTP ${res.status}, ${res.bytes} bytes)\n`);
  return 0;
}

if (isCliMain(import.meta.filename)) {
  process.exitCode = await runWecomCli();
}
