import { TranslationError } from './translation-response';
import BizError from '../error/biz-error';
import { t } from '../i18n/i18n';
import { languages } from './translation-config';
import { extractMail, prepareTranslation, translateWithFallback, TranslationTimeout } from './translation-engine';
import { readTranslation, saveTranslation } from './translation-cache';
import { isDel } from '../const/entity-const';

function fail(c, key, status) {
	throw new BizError(t(key, null, c), status);
}

function errorKey(err) {
	if (err instanceof TranslationTimeout) return 'trTimeout';
	return err instanceof TranslationError ? err.key : 'trFailed';
}

function testDetails(c, attempts) {
	return attempts.map(({ model, elapsedMs, error }) => {
		const reason = error ? ' · ' + t(errorKey(error), null, c) : '';
		const code = error?.providerCode ? ' (Cloudflare ' + error.providerCode + ')' : '';
		return model + ' · ' + elapsedMs + ' ms' + reason + code;
	}).join('\n');
}

async function reserve(c, limit) {
	// A single statement for all sessions. Charge once per mail, including retries
	// and failures once the request has reached the AI service.
	const row = await c.env.db.prepare(`INSERT INTO translation_usage(day, used) VALUES(date('now'), 1)
		ON CONFLICT(day) DO UPDATE SET used = used + 1 WHERE used < ? RETURNING used`).bind(limit).first();
	if (!row) fail(c, 'trLimit', 429);
}

export async function translateMail(c, config, params, scope, { onProgress, signal } = {}) {
	const ai = c.env.ai || c.env.AI;
	if (!config.enabled || !ai?.run) fail(c, 'trUnavailable', 400);
	const { emailId, target = config.target, refresh = false } = params || {};
	if (typeof target !== 'string' || !Object.hasOwn(languages, target) || typeof refresh !== 'boolean') fail(c, 'trInvalid', 400);
	const useCache = config.cache && scope !== 'test';
	let mail;
	if (scope === 'test') {
		mail = { subject: '', text: target === 'en'
			? '请确认你的邮箱地址。'
			: 'Please confirm your email address.' };
	} else {
		if (!Number.isSafeInteger(emailId) || emailId < 1) fail(c, 'trInvalid', 400);
		// Fetch a live cache reference in the same authorized read as the message.
		// Never use a client-supplied cache key or need another D1 round trip.
		const lookup = useCache && !refresh;
		const cacheColumn = lookup ? `, (SELECT cache_key FROM translation_cache t
			WHERE t.email_id = email.email_id AND t.target = ? AND t.expires > unixepoch()
			ORDER BY t.rowid DESC LIMIT 1) AS cache_key` : '';
		const args = lookup ? [target, emailId] : [emailId];
		let sql = 'SELECT subject, content, text, code' + cacheColumn + ' FROM email WHERE email_id = ?';
		if (scope !== 'all') {
			sql += ' AND user_id = ? AND is_del = ?';
			args.push(c.get('user').userId, isDel.NORMAL);
		}
		mail = await c.env.db.prepare(sql).bind(...args).first();
		if (!mail) fail(c, 'trMissing', 404);
	}
	signal?.throwIfAborted();
	const input = extractMail(mail);
	const size = input.subject.length + input.lines.join('\n').length;
	if (scope !== 'test' && size > config.maxChars) fail(c, 'trLong', 413);
	let fingerprint;
	if (useCache) {
		const bytes = new TextEncoder().encode(JSON.stringify([config.model, config.fast, config.skipSame, mail.code, input]));
		fingerprint = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))).join('-');
		if (mail.cache_key) {
			const cached = await readTranslation(c.env, mail.cache_key, fingerprint).catch(() => null);
			if (cached) return { input, ...cached, cached: true };
		}
	}
	signal?.throwIfAborted();
	const prepared = prepareTranslation(input, mail.code, onProgress);
	prepared.signal = signal;
	if (!prepared.batches.length) fail(c, 'trEmpty', 400);
	if (prepared.batches.length > 32) fail(c, 'trLong', 413);
	await reserve(c, config.daily);
	const attempts = scope === 'test' ? [] : undefined;
	let output;
	const started = Date.now();
	try {
		const testSource = scope === 'test' ? (target === 'en' ? 'zh' : 'en') : undefined;
		output = await translateWithFallback(ai, config, target, prepared,
			config.skipSame && !refresh && scope !== 'test', testSource, attempts);
		if (attempts) output.details = testDetails(c, attempts);
	} catch (err) {
		signal?.throwIfAborted();
		const key = errorKey(err);
		const code = err instanceof TranslationError ? err.providerCode : undefined;
		console.warn('Mail translation failed', {
			reason: key, providerCode: code, batches: prepared.batches.length, elapsedMs: Date.now() - started
		});
		const status = key === 'trTimeout' ? 504 : key === 'trLong' ? 413 : 502;
		if (attempts?.length) throw new BizError(testDetails(c, attempts), status);
		throw new BizError(t(key, null, c) + (code ? ' (Cloudflare ' + code + ')' : ''), status);
	}
	if (useCache && !output.partial) {
		const save = saveTranslation(c.env, emailId, target, fingerprint, output, config.days)
			.catch(() => console.warn('Unable to cache translation'));
		if (c.executionCtx?.waitUntil) c.executionCtx.waitUntil(save);
		else await save;
	}
	return { input, ...output, cached: false, elapsedMs: Date.now() - started };
}
