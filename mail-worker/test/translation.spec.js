import { env } from 'cloudflare:workers';
import { reset } from 'cloudflare:test';
import { beforeEach, expect, it, vi } from 'vitest';
import { parseHTML } from 'linkedom';
import worker from '../src/index';
import loginService from '../src/service/login-service';
import settingService from '../src/service/setting-service';
import emailService from '../src/service/email-service';
import { ensureSchema } from '../src/init/schema-migrations';
import { translateMail } from '../src/service/translation-service';
import { readTranslationStream } from '../../mail-vue/src/utils/translation-stream';
import { cleanTranslations, saveTranslation } from '../src/service/translation-cache';
import { prepareTranslation, translatePrepared, translateWithFallback, TranslationTimeout } from '../src/service/translation-engine';
import { MT_MODEL } from '../src/service/translation-fast';
import { translationConfig } from '../src/service/translation-config';
import { browserPlan, translateInBrowser } from '../../mail-vue/src/utils/browser-translation';
import { createTranslationView } from '../../mail-vue/src/utils/mail-translation';

let c, ai, config;
const request = (params = {}, options = {}, scope = 'personal') =>
	translateMail(c, { ...config, ...options }, { emailId: 1, ...params }, scope);

function reply(lines) {
	return { choices: [{ message: { content: JSON.stringify({ source: 'en', lines }) } }] };
}

beforeEach(async () => {
	await reset();
	ai = { run: vi.fn(async (_, input) =>
		reply(JSON.parse(input.messages[1].content).map(line => line.replace('Hello', '你好').replace('Pay', '支付')))) };
	c = {
		env: { db: env.db, kv: env.kv, domain: ['test.org'], admin: 'owner@test.org', ai },
		get: key => key === 'user' ? { userId: 1 } : undefined
	};
	// Existing regression tests exercise the configured chat model in isolation.
	config = { ...(await settingService.query(c)).translation, fast: false };
	await env.db.prepare("INSERT INTO email(user_id, account_id, subject, text, code) VALUES (1, 1, 'Hello', ?, '836291')")
		.bind('Pay $123.50 to abc@example.org\n\nYour code 836291. Order AB-1234 https://example.org/a?q=3').run();
});

it('migrates an old settings row idempotently and validates persisted configuration', async () => {
	await env.db.prepare('ALTER TABLE setting DROP COLUMN translation').run();
	await ensureSchema(c, { force: true });
	await ensureSchema(c, { force: true });
	expect(await env.db.prepare('SELECT translation FROM setting').first('translation')).toBe('{}');
	expect(config).toMatchObject({ target: 'zh-CN', daily: 100, days: 30, auto: false, maxChars: 30000 });
	await settingService.set(c, { translation: { ...config, target: 'fr', auto: true } });
	expect((await settingService.query(c)).translation).toMatchObject({ target: 'fr', auto: true });
	for (const bad of [{ daily: -5 }, { maxChars: 60001 }, { target: 'constructor' }, { model: 'bad' }, { auto: 1 }]) {
		expect(() => translationConfig(bad)).toThrow();
	}
});

it('masks identifiers and restores them while keeping original records unchanged', async () => {
	const result = await request();
	const prompt = ai.run.mock.calls[0][1].messages[1].content;
	expect(prompt).not.toMatch(/836291|123\.50|example\.org|AB-1234/);
	expect(result.subject).toBe('你好');
	expect(result.lines).toEqual(['支付 $123.50 to abc@example.org', '', result.input.lines[2]]);
	expect(await env.db.prepare('SELECT subject FROM email').first('subject')).toBe('Hello');
});

it('does not read a cached message outside the authorized scope', async () => {
	await request();
	await env.db.prepare('UPDATE email SET user_id = 2').run();
	await expect(request()).rejects.toMatchObject({ code: 404 });
	expect((await request({}, {}, 'all')).cached).toBe(true);
	await env.db.prepare('UPDATE email SET user_id = 1, is_del = 1').run();
	await expect(request()).rejects.toMatchObject({ code: 404 });
	expect(ai.run).toHaveBeenCalledTimes(1);
});

it('separates target languages, refreshes, invalidates and deletes cached translations', async () => {
	await request();
	expect((await request()).cached).toBe(true);
	expect((await request({ target: 'fr' })).cached).toBe(false);
	expect((await request({ refresh: true })).cached).toBe(false);
	await env.db.prepare('UPDATE translation_cache SET expires = 0').run();
	await cleanTranslations(c.env);
	expect((await request()).cached).toBe(false);
	const key = await env.db.prepare('SELECT cache_key FROM translation_cache').first('cache_key');
	await emailService.physicsDelete(c, { emailIds: '1' });
	expect(await env.kv.get(key)).toBeNull();
	await expect(request()).rejects.toMatchObject({ code: 404 });
});

it('enforces the daily limit across concurrent requests and leaves hits available', async () => {
	const results = await Promise.allSettled([request({ refresh: true }, { daily: 1 }), request({ refresh: true }, { daily: 1 })]);
	expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
	expect(results.find(r => r.status === 'rejected').reason.code).toBe(429);
	expect((await request({}, { daily: 1 })).cached).toBe(true);
	expect(ai.run).toHaveBeenCalledTimes(1);
});

it('skips same-language mail and permits a forced translation', async () => {
	ai.run.mockResolvedValueOnce({ response: { source: 'zh-CN', lines: [] } });
	expect((await request()).skipped).toBe(true);
	expect((await request({ refresh: true })).subject).toBe('你好');
});

it('rejects disabled, invalid, missing and too long messages before calling AI', async () => {
	await expect(request({}, { enabled: false })).rejects.toMatchObject({ code: 400 });
	await expect(request({ target: '__proto__' })).rejects.toMatchObject({ code: 400 });
	await expect(request({ emailId: 999 })).rejects.toMatchObject({ code: 404 });
	await expect(request({}, { maxChars: 10 })).rejects.toMatchObject({ code: 413 });
	expect(ai.run).not.toHaveBeenCalled();
});

it('keeps HTML attributes and treats translations as inert text on repeated renders', async () => {
	const html = '<style>body{color:red}</style><p>Hello &amp; welcome</p><a href="https://test.org/reset">Pay</a><img src="cid:one">';
	await env.db.prepare('UPDATE email SET content = ?').bind(html).run();
	const result = await request();
	expect(result.input.lines).toEqual(['Hello & welcome', 'Pay']);
	expect(ai.run.mock.calls[0][1].messages[1].content).not.toMatch(/color|reset|cid/);
	for (const mode of ['translated', 'both']) {
		const { document } = parseHTML('<html><body>' + html + '</body></html>');
		document.body.normalize();
		result.lines[1] = '<img src="unsafe">';
		const view = createTranslationView(document.body);
		view.render(result, mode);
		expect(document.body.querySelector('a').getAttribute('href')).toBe('https://test.org/reset');
		expect(document.body.querySelectorAll('img')).toHaveLength(1);
		expect(document.body.textContent).toContain('你好');
		expect(document.body.textContent.includes('Hello')).toBe(mode === 'both');
		view.render(result, mode);
		expect(document.body.querySelectorAll('img')).toHaveLength(1);
		expect(document.body.querySelector('a').textContent).toBe((mode === 'both' ? 'Pay' : '') + '<img src="unsafe">');
	}
});

it('translates the visible reader nodes in place without flattening the login email', async () => {
	const html = '<html><head><title>Brand</title></head><body>' +
		'<div style="display:none"><p>Hidden preview</p></div><span hidden>Preview</span>' +
		'<table><tr><td><img src="cid:logo"></td></tr>' +
		'<tr><td class="intro">Hello, Alex.</td></tr>' +
		'<tr><td><div>Login code</div><div style="background:#eee" class="code">875014</div></td></tr>' +
		'<tr><td><a href="https://example.org">Open account</a></td></tr></table></body></html>';
	const { document } = parseHTML(html);
	const body = document.body;
	const original = body.innerHTML;
	const logo = body.querySelector('img');
	const code = body.querySelector('.code');
	const view = createTranslationView(body);
	expect(view.lines).toEqual(['Hello, Alex.', 'Login code', '875014', 'Open account']);
	const translated = ['你好，亚历克斯。', '登录验证码', '875014', '打开账户'];
	const translate = vi.fn(async text => translated[view.lines.indexOf(text)]);
	vi.stubGlobal('Translator', { availability: async () => 'available', create: async () => ({ translate, destroy() {} }) });
	vi.stubGlobal('LanguageDetector', { availability: async () => 'available', create: async () => ({
		detect: async () => [{ detectedLanguage: 'en', confidence: 1 }], destroy() {}
	}) });
	try {
		const { signal } = new AbortController();
		const plan = await browserPlan({ content: html, text: 'Plain preview' }, 'zh-CN', 30000, signal, view.lines);
		const result = await translateInBrowser(plan, signal);
		expect(translate.mock.calls.map(call => call[0])).toEqual(['Hello, Alex.', 'Login code', 'Open account']);
		for (const mode of ['translated', 'both', 'both', 'translated']) {
			expect(view.render(result, mode)).toBe(false);
			expect(body.querySelector('.intro').textContent).toBe((mode === 'both' ? 'Hello, Alex.' : '') + translated[0]);
			expect(body.querySelector('img')).toBe(logo);
			expect(body.querySelector('.code')).toBe(code);
			expect(code.textContent).toBe('875014');
			expect(body.querySelector('p').textContent).toBe('Hidden preview');
			expect(body.querySelector('a').getAttribute('href')).toBe('https://example.org');
		}
		view.render(null, 'original');
		expect(body.innerHTML).toBe(original);
	} finally {
		vi.unstubAllGlobals();
	}
});

it('uses unambiguous matches for mismatched HTML and keeps unmatched text in place', () => {
	const { document } = parseHTML('<html><body><img src="cid:logo"><div style="display:none">Hidden</div>' +
		'<p>Hello&nbsp;world</p><p>Keep this</p><p>Open</p><button>Sign in</button></body></html>');
	const body = document.body;
	const view = createTranslationView(body);
	const result = {
		input: { html: true, lines: ['Hidden', 'Hello world', 'Open', 'Open', 'Sign in'] },
		lines: ['私密预览', '你好', '打开', '营业中', '登录']
	};
	expect(view.render(result, 'translated')).toBe(true);
	expect([...body.querySelectorAll('p')].map(p => p.textContent)).toEqual(['你好', 'Keep this', 'Open']);
	expect(body.querySelector('button').textContent).toBe('登录');
	expect(body.querySelector('img').getAttribute('src')).toBe('cid:logo');
	expect(body.querySelector('div').textContent).toBe('Hidden');
	expect(body.textContent).not.toContain('私密预览');
});

it('fails closed on omitted markers, incomplete output, and model errors without caching them', async () => {
	ai.run.mockResolvedValueOnce(reply(['Hello','Pay','Code']))
		.mockResolvedValueOnce({ response: 'T0: Hello\nT1: Pay 987654' })
		.mockResolvedValueOnce(reply(['Hello']))
		.mockResolvedValueOnce({ response: 'T0: Hello' })
		.mockRejectedValueOnce(new Error('offline'));
	await expect(request()).rejects.toMatchObject({ code: 502, message: expect.stringContaining('protected text') });
	await expect(request()).rejects.toMatchObject({ code: 502, message: expect.stringContaining('incomplete paragraphs') });
	await expect(request()).rejects.toMatchObject({ code: 502, message: expect.stringContaining('Workers AI request failed') });
	expect(ai.run).toHaveBeenCalledTimes(5);
	expect((await request()).cached).toBe(false);
});

it('splits long paragraphs without truncating and counts a single request', async () => {
	const text = 'A long sentence. '.repeat(600);
	await env.db.prepare('UPDATE email SET text = ?').bind(text).run();
	const result = await request({}, { daily: 1, cache: false });
	expect(result.lines[0]).toBe(text);
	expect(ai.run.mock.calls.length).toBeGreaterThan(2);
	expect(await env.db.prepare('SELECT used FROM translation_usage').first('used')).toBe(1);
});

it('guards HTTP endpoints and only translates database content, never client-supplied text', async () => {
	await settingService.set(c, { translation: config });
	c.req = { header: () => undefined };
	c.env.jwt_secret = 'unit-test-only';
	const credentials = { email: c.env.admin, password: 'test-password' };
	await loginService.register(c, credentials);
	const token = await loginService.login(c, credentials);
	async function api(path, auth, method = 'POST') {
		const headers = auth ? { Authorization: token } : {};
		const body = method === 'POST' ? JSON.stringify({ emailId: 1, text: 'Untrusted body' }) : undefined;
		const res = await worker.fetch(new Request('https://test.org/api/' + path, { method, headers, body }), c.env, {});
		expect(res.headers.get('cache-control')).toContain('no-store');
		expect(res.headers.get('x-content-type-options')).toBe('nosniff');
		return res.json();
	}
	expect((await api('email/translate', false)).code).toBe(401);
	expect((await api('email/translate', true)).data.subject).toBe('你好');
	expect(ai.run.mock.calls[0][1].messages[1].content).not.toContain('Untrusted body');
	expect((await api('allEmail/translate', true)).data.cached).toBe(true);
	ai.run.mockResolvedValueOnce(reply(['请确认你的邮箱地址。']));
	expect((await api('setting/testTranslation', true)).code).toBe(200);
	expect((await api('setting/translationCache', true, 'DELETE')).code).toBe(200);
	expect((await api('email/translate', true)).data.cached).toBe(false);
	await settingService.set(c, { translation: { ...config, fast: true } });
	ai.run.mockResolvedValueOnce({ translated_text: '请确认你的邮箱地址。' });
	const test = await api('setting/testTranslation', true);
	expect(test.data.engine).toBe(MT_MODEL);
	expect(test.data.details).toContain(MT_MODEL);
	c.env.admin = 'new-owner@test.org';
	for (const path of ['allEmail/translate','setting/testTranslation','setting/translationCache']) {
		const response = await api(path, true, path.endsWith('Cache') ? 'DELETE' : 'POST');
		expect(response.code).toBe(403);
	}
});

it('preserves target-language batches in mixed messages without truncation', async () => {
	const first = '中'.repeat(1800);
	await env.db.prepare("UPDATE email SET subject = '', text = ?").bind(first + 'Hello'.repeat(250)).run();
	ai.run.mockResolvedValueOnce({ response: { source: 'zh-CN', lines: [] } });
	expect((await request()).lines[0]).toContain(first + '你好');
});

function longMail() {
	return prepareTranslation({ subject: '', lines: 'abcdefghijk'.split('').map(ch => ch.repeat(1500)) });
}

it('runs a bounded pool, preserves order, and skips repeated calls for identical text', async () => {
	const input = { subject: 'Hello', lines: ['Hello', 'Hello', 'Pay'] };
	const repeated = prepareTranslation(input);
	expect(repeated.batches[0].map(entry => entry.part)).toEqual(['Hello', 'Pay']);
	const result = await translatePrepared(ai, config, 'zh-CN', repeated, false);
	expect(result.lines).toEqual(['你好', '你好', '支付']);
	const options = ai.run.mock.calls[0][1];
	expect(options.chat_template_kwargs).toEqual({ enable_thinking: false });
	expect(options.max_completion_tokens).toBe(512);
	let concurrent = 0, peak = 0;
	ai.run.mockImplementation(async (_, params) => {
		peak = Math.max(peak, ++concurrent);
		const [line] = JSON.parse(params.messages[1].content);
		await new Promise(resolve => setTimeout(resolve, line.startsWith('a') ? 30 : 1));
		concurrent--;
		return { response: { source: line.startsWith('a') ? 'de' : 'en', lines: [line[0]] } };
	});
	const many = await translatePrepared(ai, config, 'zh-CN', longMail(), false);
	expect(peak).toBe(3);
	expect(many.source).toBe('de');
	expect(many.lines.join('')).toBe('abcdefghijk');
});

it('times out a stalled call, discards late results and stops scheduling batches', async () => {
	vi.useFakeTimers();
	try {
		ai.run.mockImplementation(() => new Promise(() => {}));
		const pending = translatePrepared(ai, config, 'zh-CN', longMail(), false);
		const check = expect(pending).rejects.toBeInstanceOf(TranslationTimeout);
		await vi.advanceTimersByTimeAsync(20000);
		await check;
		expect(ai.run).toHaveBeenCalledTimes(3);
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

it('limits total AI wait even when individual batches finish in time', async () => {
	vi.useFakeTimers();
	try {
		ai.run.mockImplementation((_, params) => new Promise(resolve =>
			setTimeout(() => resolve(reply(JSON.parse(params.messages[1].content))), 16000)));
		const pending = translatePrepared(ai, config, 'zh-CN', longMail(), false);
		await vi.advanceTimersByTimeAsync(45000);
		const result = await pending;
		expect(result.partial).toBe(true);
		expect(result.lines).toHaveLength(11);
		await vi.advanceTimersByTimeAsync(10000);
		expect(ai.run).toHaveBeenCalledTimes(9);
	} finally {
		vi.useRealTimers();
	}
});

it('serves the result without waiting for KV and still registers cache persistence', async () => {
	let complete;
	const tasks = [];
	c.executionCtx = { waitUntil: p => tasks.push(p) };
	const kv = c.env.kv;
	c.env.kv = {
		get: (...args) => kv.get(...args),
		put: (...args) => new Promise(resolve => { complete = () => resolve(kv.put(...args)); })
	};
	expect((await request()).subject).toBe('你好');
	expect(tasks).toHaveLength(1);
	complete();
	await Promise.all(tasks);
	expect((await request()).cached).toBe(true);
});

it('accepts alternative envelopes, language names and harmless placeholder spacing', async () => {
	await env.db.prepare("UPDATE email SET text = 'Pay $10'").run();
	ai.run.mockResolvedValueOnce({ result: { choices: [{ message: { content: [
		{ type: 'text', text: '<think>private</think>\n```json\n' },
		{ type: 'text', text: JSON.stringify({ source_language: 'English', translations: ['你好','支付 ⟦ 0 ⟧'] }) + '\n```' }
	] } }] } });
	expect(await request()).toMatchObject({ source: 'en', lines: ['支付 $10'] });
	expect(ai.run.mock.calls[0][1]).not.toHaveProperty('response_format');
	ai.run.mockResolvedValueOnce({ response: ['你好', '支付 ⟦0⟧'] });
	expect(await request({ refresh: true })).toMatchObject({ source: 'und', lines: ['支付 $10'] });
	expect(ai.run).toHaveBeenCalledTimes(2);
});

it('recovers malformed output without sending protected tokens or charging another request', async () => {
	ai.run.mockResolvedValueOnce({ response: '{"lines":[' }).mockImplementationOnce(async (_, params) => {
		const prose = params.messages[1].content;
		expect(prose).not.toMatch(/836291|AB-1234|example\.org|123\.50|⟦/);
		return { response: prose.replace('Hello', '你好').replace('Pay','支付').split('\n').reverse().join('\n') };
	});
	const res = await request({}, { daily: 1 });
	expect(res.lines).toEqual(['支付 $123.50 to abc@example.org', '', res.input.lines[2]]);
	expect(res.subject).toBe('你好');
	expect((await request({}, { daily: 1 })).cached).toBe(true);
	expect(ai.run).toHaveBeenCalledTimes(2);
	expect(await env.db.prepare('SELECT used FROM translation_usage').first('used')).toBe(1);
});

it('uses a messages-only retry when a custom provider rejects JSON options', async () => {
	ai.run.mockRejectedValueOnce(new Error('response_format is not supported'))
		.mockImplementationOnce(async (_, params) => ({ response: params.messages[1].content.replace('Hello', '你好') }));
	const result = await request({}, { model: '@cf/example/chat' });
	expect(result.subject).toBe('你好');
	expect(Object.keys(ai.run.mock.calls[1][1])).toEqual(['messages']);
	expect(ai.run.mock.calls[1][0]).toBe('@cf/example/chat');
});

it('rejects missing, repeated or made-up fallback labels instead of caching partial mail', async () => {
	for (const response of ['T0: Hello', 'T0: Hello\nT0: Hello', 'T99: Hello']) {
		ai.run.mockResolvedValueOnce(reply(['wrong count'])).mockResolvedValueOnce({ response });
		await expect(request()).rejects.toMatchObject({ code: 502, message: expect.stringContaining('incomplete paragraphs') });
	}
	expect((await request()).cached).toBe(false);
});

it.each([3036, 3040, 5035, 5018, 5007, 5028, 3007])('reports Cloudflare %i safely without retry', async code => {
	const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
	try {
		ai.run.mockRejectedValueOnce(new Error(code + ': private text 836291'));
		const err = await request().catch(e => e);
		expect(err.code).toBe(code === 3007 ? 504 : 502);
		expect(err.message).toContain('Cloudflare ' + code);
		expect(JSON.stringify([log.mock.calls, err.message])).not.toMatch(/private text|836291/);
		expect(ai.run).toHaveBeenCalledTimes(1);
	} finally {
		log.mockRestore();
	}
});

it('keeps the original batch timeout across recovery requests', async () => {
	vi.useFakeTimers();
	try {
		ai.run.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve('bad'), 15000)))
			.mockImplementationOnce(() => new Promise(() => {}));
		const input = prepareTranslation({ subject: 'Hello', lines: [] });
		const pending = translatePrepared(ai, config, 'zh-CN', input, false);
		const check = expect(pending).rejects.toBeInstanceOf(TranslationTimeout);
		await vi.advanceTimersByTimeAsync(20000);
		await check;
		expect(ai.run).toHaveBeenCalledTimes(2);
	} finally {
		vi.useRealTimers();
	}
});

it('upgrades old defaults without changing explicitly configured chat models', async () => {
	expect(translationConfig({ model: '@cf/google/gemma-4-26b-a4b-it' }).fast).toBe(true);
	expect(translationConfig({ model: '@cf/example/chat' }).fast).toBe(false);
	expect(translationConfig({ fast: false }).fast).toBe(false);
	expect((await settingService.websiteConfig(c)).translation.fast).toBe(true);
});

it('runs the settings sample through one direct translation call without the stalled chat model', async () => {
	ai.run.mockImplementation(async (model, params) => {
		if (model !== MT_MODEL) throw new Error('chat model should not be used');
		return { translated_text: '请确认您的电子邮件地址。' };
	});
	const result = await request({}, translationConfig(), 'test');
	expect(ai.run).toHaveBeenCalledExactlyOnceWith(MT_MODEL, {
		text: 'Please confirm your email address.', source_lang: 'en', target_lang: 'zh'
	});
	expect(result).toMatchObject({ engine: MT_MODEL, source: 'en', lines: ['请确认您的电子邮件地址。'], cached: false });
	expect(result.elapsedMs).toBeTypeOf('number');
});

it('translates an English verification mail without sending codes or URLs, and caches only the complete result', async () => {
	await env.db.prepare("UPDATE email SET subject='Verification code', text=?")
		.bind('Your verification code is 836291.\nhttps://example.org/?id=88\nPlease confirm your email address.').run();
	const seen = [];
	ai.run.mockImplementation(async (model, params) => {
		seen.push({ model, ...params });
		return { translated_text: params.text === 'Your verification code is' ? '您的验证码是' : '请确认邮箱。' };
	});
	const result = await request({}, { fast: true });
	expect(result.lines[0]).toBe('您的验证码是 836291.');
	expect(result.lines[1]).toBe('https://example.org/?id=88');
	expect(seen.every(item => item.model === MT_MODEL && item.source_lang === 'en' && item.target_lang === 'zh')).toBe(true);
	expect(JSON.stringify(seen)).not.toMatch(/836291|example\.org|id=88|⟦/);
	expect((await request({}, { fast: true })).cached).toBe(true);
	expect(await env.db.prepare('SELECT used FROM translation_usage').first('used')).toBe(1);
});

it('falls back from stalled M2M requests and ignores late arrivals', async () => {
	vi.useFakeTimers();
	try {
		const late = [];
		ai.run.mockImplementation((model, params) => {
			if (model === MT_MODEL) return new Promise(resolve => late.push(resolve));
			return Promise.resolve(reply(JSON.parse(params.messages[1].content).map(() => '备用译文')));
		});
		const input = prepareTranslation({ subject: '', lines: ['Please confirm your email address.'] });
		const pending = translateWithFallback(ai, translationConfig(), 'zh-CN', input, false, 'en');
		await vi.advanceTimersByTimeAsync(5500);
		const result = await pending;
		expect(result.lines).toEqual(['备用译文']);
		expect(ai.run).toHaveBeenCalledTimes(2);
		late[0]({ translated_text: '迟到的译文' });
		await vi.advanceTimersByTimeAsync(1);
		expect(input.rows[1].parts[0]).toBe('备用译文');
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

it('keeps completed translations and the exact original of a timed-out paragraph', async () => {
	vi.useFakeTimers();
	try {
		const input = prepareTranslation({ subject: 'Your verification code', lines: ['First line', 'Last line 765432'] });
		ai.run.mockImplementation((model, params) => {
			if (model !== MT_MODEL || params.text === 'Last line') return new Promise(() => {});
			return Promise.resolve({ translated_text: '已翻译' });
		});
		const pending = translateWithFallback(ai, translationConfig(), 'zh-CN', input, false);
		await vi.advanceTimersByTimeAsync(14000);
		expect(await pending).toMatchObject({ partial: true, subject: '已翻译', lines: ['已翻译','Last line 765432'] });
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

it('does not cache a partial translation and retries missing content on a new request', async () => {
	await env.db.prepare("UPDATE email SET subject='Verification code', text='Your verification code is 836291'").run();
	ai.run.mockImplementation(async (model, params) => {
		if (model !== MT_MODEL) throw new Error('3007: timeout');
		return { translated_text: params.text === 'Verification code' ? '验证码' : '错误的数字 548387' };
	});
	expect(await request({}, { fast: true })).toMatchObject({ partial: true, lines: ['Your verification code is 836291'] });
	expect(await env.db.prepare('SELECT count(*) AS n FROM translation_cache').first('n')).toBe(0);
	ai.run.mockImplementation(async () => ({ translated_text: '验证码' }));
	expect((await request({}, { fast: true })).cached).toBe(false);
	expect((await request({}, { fast: true })).cached).toBe(true);
});

it('does not retry account quota errors on a second model', async () => {
	ai.run.mockRejectedValue(new Error('3036: no credits'));
	await expect(request({}, { fast: true }, 'test')).rejects.toMatchObject({ message: expect.stringContaining('3036') });
	expect(ai.run).toHaveBeenCalledTimes(1);
});

it('reports both timings when neither provider answers the settings test, without exposing input', async () => {
	vi.useFakeTimers();
	try {
		ai.run.mockImplementation(() => new Promise(() => {}));
		const pending = request({}, { fast: true }, 'test').catch(err => err);
		await vi.waitFor(() => expect(ai.run).toHaveBeenCalledOnce());
		await vi.advanceTimersByTimeAsync(14000);
		const error = await pending;
		expect(error.code).toBe(504);
		expect(error.message).toContain(MT_MODEL + ' · 5500 ms');
		expect(error.message).toContain(config.model + ' · 8500 ms');
		expect(error.message).not.toContain('confirm');
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

it('rejects echoed test input and preserves the provider code if the fallback fails', async () => {
	ai.run.mockImplementationOnce(async (_, { text }) => ({ translated_text: text }))
		.mockRejectedValueOnce(new Error('3007: private wording'));
	const error = await request({}, { fast: true }, 'test').catch(err => err);
	expect(error.code).toBe(504);
	expect(error.message).toContain(MT_MODEL);
	expect(error.message).toContain('Cloudflare 3007');
	expect(error.message).not.toContain('private wording');
});

it('probes browser support without downloading and keeps all identifiers on the device', async () => {
	const translator = { translate: vi.fn(async () => '您的验证码是'), destroy: vi.fn() };
	const create = vi.fn(async () => translator);
	vi.stubGlobal('Translator', { availability: async () => 'downloadable', create });
	try {
		const { signal } = new AbortController();
		const mail = {
			text: 'Your verification code is ABCDEF\nYour verification code is 839014\nhttps://example.org/confirm?id=81',
			code: 'ABCDEF'
		};
		const plan = await browserPlan(mail, 'zh-CN', 30000, signal);
		expect(plan.availability).toBe('downloadable');
		expect(create).not.toHaveBeenCalled();
		const result = await translateInBrowser(plan, signal);
		expect(result.engine).toBe('browser');
		expect(result.lines).toEqual(['您的验证码是 ABCDEF', '您的验证码是 839014', 'https://example.org/confirm?id=81']);
		expect(translator.translate).toHaveBeenCalledExactlyOnceWith('Your verification code is', { signal });
		expect(translator.destroy).toHaveBeenCalledOnce();
	} finally {
		vi.unstubAllGlobals();
	}
});

it('does not treat a browser returning unchanged text as a translation', async () => {
	const translator = { translate: async text => text, destroy: vi.fn() };
	vi.stubGlobal('Translator', { availability: async () => 'available', create: async () => translator });
	try {
		const { signal } = new AbortController();
		const mail = { text: 'Please confirm your email address.' };
		expect(await browserPlan(mail, 'zh-CN', 3, signal)).toBeNull();
		const plan = await browserPlan(mail, 'zh-CN', 30000, signal);
		await expect(translateInBrowser(plan, signal)).rejects.toThrow();
		expect(translator.destroy).toHaveBeenCalledOnce();
	} finally {
		vi.unstubAllGlobals();
	}
});

it('switches immediately when one direct call rejects while a sibling is stalled', async () => {
	vi.useFakeTimers();
	try {
		ai.run.mockImplementation(async (model, params) => {
			if (model !== MT_MODEL) return reply(['验证码', '请确认你的邮箱地址。']);
			if (params.text === 'Verification code') throw new Error('5007: missing model');
			return new Promise(() => {});
		});
		const input = prepareTranslation({ subject: 'Verification code', lines: ['Please confirm your email address.'] });
		const pending = translateWithFallback(ai, translationConfig(), 'zh-CN', input, false);
		await vi.advanceTimersByTimeAsync(1);
		expect(ai.run).toHaveBeenCalledTimes(3);
		expect((await pending).subject).toBe('验证码');
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

async function streamRequest() {
	await settingService.set(c, { translation: { ...config, fast: true } });
	c.req = { header: () => undefined };
	c.env.jwt_secret = 'unit-test-only';
	const credentials = { email: c.env.admin, password: 'test-password' };
	await loginService.register(c, credentials);
	const token = await loginService.login(c, credentials);
	return (emailId = 1) => worker.fetch(new Request('https://test.org/api/email/translate', {
		method: 'POST', headers: { Authorization: token }, body: JSON.stringify({ stream: true, emailId })
	}), c.env, {});
}

it('shows a verified row while another is still pending, then serves the complete result from cache', async () => {
	const open = await streamRequest();
	await env.db.prepare("UPDATE email SET subject='', content=?").bind(
		'<div style="display: none !important"><span>Hidden preview</span></div>' +
		'<p>Your verification code is 836291.</p><p>Please confirm your email address.</p><p>Your verification code is 836291.</p>'
	).run();
	let finish;
	ai.run.mockImplementation(async (model, params) => {
		if (params.text === 'Your verification code is') return { translated_text: '验证码是' };
		return new Promise(resolve => { finish = () => resolve({ translated_text: '请确认邮箱。' }); });
	});
	const response = await open();
	expect(response.headers.get('cache-control')).toContain('no-store');
	expect(response.headers.get('content-type')).toContain('application/x-ndjson');
	const seen = [];
	const final = readTranslationStream(response.body, preview => seen.push(preview));
	await vi.waitFor(() => expect(seen).toHaveLength(1));
	expect(seen[0].lines).toEqual(['验证码是 836291.', 'Please confirm your email address.', '验证码是 836291.']);
	expect(ai.run).toHaveBeenCalledTimes(2);
	expect(JSON.stringify(ai.run.mock.calls)).not.toMatch(/Hidden|836291/);
	expect(await env.db.prepare('SELECT count(*) AS n FROM translation_cache').first('n')).toBe(0);
	finish();
	const result = await final;
	expect(result.data.input).toEqual(seen[0].input);
	expect(result.data.lines[1]).toBe('请确认邮箱。');
	expect(seen[0].lines[1]).toBe('Please confirm your email address.');
	const cached = await readTranslationStream((await open()).body, () => { throw new Error('unexpected preview'); });
	expect(cached.data.cached).toBe(true);
	expect(ai.run).toHaveBeenCalledTimes(2);
	expect(await env.db.prepare('SELECT used FROM translation_usage').first('used')).toBe(1);
	const missing = await readTranslationStream((await open(999)).body, vi.fn());
	expect(missing.code).toBe(404);
});

it('cancels queued translations without starting a fallback or caching a partial response', async () => {
	const abort = new AbortController();
	const onProgress = vi.fn(() => abort.abort());
	await env.db.prepare("UPDATE email SET subject='Your verification code', text=?")
		.bind(['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth'].join('\n')).run();
	ai.run.mockImplementation(async (model, params) => params.text === 'Your verification code'
		? { translated_text: '验证码' } : new Promise(() => {}));
	await expect(translateMail(c, { ...config, fast: true }, { emailId: 1 }, 'personal', {
		signal: abort.signal, onProgress
	})).rejects.toMatchObject({ name: 'AbortError' });
	expect(onProgress).toHaveBeenCalledOnce();
	expect(ai.run).toHaveBeenCalledTimes(4);
	expect(await env.db.prepare('SELECT count(*) AS n FROM translation_cache').first('n')).toBe(0);
});

it('decodes split UTF-8, plain JSON and provider errors, and rejects interrupted streams', async () => {
	const preview = { input: { subject: 'Test', lines: ['Title'] }, changes: [[[1], '标题']], source: 'en' };
	const head = JSON.stringify({ preview }) + '\n';
	const error = { code: 504, message: '等待超时' };
	const bytes = new TextEncoder().encode(head + JSON.stringify(error));
	const stream = new ReadableStream({
		start(controller) {
			for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
			controller.close();
		}
	});
	const show = vi.fn();
	expect(await readTranslationStream(stream, show)).toEqual(error);
	expect(show.mock.calls[0][0].lines).toEqual(['标题']);
	expect(await readTranslationStream(new Response('{"code":200,"data":{"cached":true}}').body, show))
		.toEqual({ code: 200, data: { cached: true } });
	await expect(readTranslationStream(new Response(head).body, show)).rejects.toThrow('Incomplete');
});

it('does not leak unverified parts of a split row into progress previews', async () => {
	const input = { subject: '', lines: ['Your account '.repeat(230) + '836291'] };
	const update = vi.fn();
	const prepared = prepareTranslation(input, '836291', update);
	const parts = prepared.batches.flat();
	expect(parts.length).toBeGreaterThan(1);
	parts[0].row.parts[0] = '你的账户';
	prepared.report([parts[0]], 'en');
	expect(update).not.toHaveBeenCalled();
	prepared.report(parts.slice(1), 'en');
	expect(update).toHaveBeenCalledOnce();
	expect(update.mock.calls[0][0].changes[0][1]).toContain('836291');
});

it('cleans up an unindexed KV result if saving its metadata fails', async () => {
	const kv = { put: vi.fn(async () => {}), delete: vi.fn(async () => {}) };
	const db = { prepare: () => ({ bind: () => ({}) }), batch: async () => { throw new Error('storage offline'); } };
	await expect(saveTranslation({ db, kv }, 1, 'zh-CN', 'fingerprint', {}, 1)).rejects.toThrow('storage offline');
	expect(kv.delete).toHaveBeenCalledExactlyOnceWith(kv.put.mock.calls[0][0]);
});

it('keeps the same mail body in previews and the final result after an MT fallback', async () => {
	await env.db.prepare("UPDATE email SET subject = 'Your account', text='Please confirm your email address.'").run();
	ai.run.mockImplementation(async (model, params) => {
		if (model === MT_MODEL) return { translated_text: params.text === 'Your account' ? '你的账户' : '' };
		return reply(['请确认邮箱。']);
	});
	const updates = [];
	const result = await translateMail(c, { ...config, fast: true }, { emailId: 1 }, 'personal',
		{ onProgress: update => updates.push(update) });
	expect(updates[0].input).toEqual(result.input);
	expect(updates[0].changes).toEqual([[[0], '你的账户']]);
	expect(updates[1].input).toBeUndefined();
	expect(updates[1].changes).toEqual([[[1], '请确认邮箱。']]);
	expect(result.subject).toBe('你的账户');
	expect(result.lines).toEqual(['请确认邮箱。']);
	expect(JSON.parse(ai.run.mock.calls[2][1].messages[1].content)).toEqual(['Please confirm your email address.']);
});

it('stops the remaining chat queue when the reader leaves', async () => {
	const prepared = longMail();
	const controller = new AbortController();
	prepared.signal = controller.signal;
	ai.run.mockImplementation(() => new Promise(() => {}));
	const pending = translatePrepared(ai, config, 'zh-CN', prepared, false);
	controller.abort();
	await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
	expect(ai.run).toHaveBeenCalledTimes(3);
});
