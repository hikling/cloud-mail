import { detectAll } from 'tinyld/light';
import { languages } from './translation-config';
import { TranslationError, providerError } from './translation-response';

export const MT_MODEL = '@cf/meta/m2m100-1.2b';
const FAST_WINDOW_MS = 5500;
const MAX_SEGMENTS = 24;
const CONCURRENCY = 4;

function sourceLanguage(sample) {
	// The translation binding defaults to English, so never omit source_lang.
	const text = sample.slice(0, 1600).replace(/⟦\d+⟧/g, ' ');
	if (/\p{Script=Hiragana}|\p{Script=Katakana}/u.test(text)) return 'ja';
	if (/\p{Script=Hangul}/u.test(text)) return 'ko';
	if (/\p{Script=Han}/u.test(text)) {
		if (/[a-z]{3,}\s+[a-z]{3,}\s+[a-z]{3,}/i.test(text)) return null;
		return 'zh';
	}
	if (/\b(verification code|one[- ]time password|sign in to|new login|reset (?:your )?password|your account|your email address)\b/i.test(text)) return 'en';
	if (/^\s*hello(?: world)?[!.,\s]*$/i.test(text)) return 'en';
	const [first, second] = detectAll(text);
	if (!first || first.accuracy < 0.1 || first.accuracy < (second?.accuracy || 0) * 2) return null;
	return Object.hasOwn(languages, first.lang) ? first.lang : null;
}

// Preserve punctuation, blank lines, numbers and identifiers outside the model.
// Only commit a part after every fragment in it is safe to reassemble.
function chunks(text) {
	if (!/\p{L}/u.test(text)) return [text];
	const limit = /[\u3000-\u9fff]/.test(text) ? 160 : 420;
	const result = [];
	while (text.length > limit) {
		const window = text.slice(0, limit);
		const stop = Math.max(...['. ', '! ', '? ', '。', '！', '？'].map(end => window.lastIndexOf(end))) + 1;
		let cut = stop > limit / 2 ? stop : window.lastIndexOf(' ') + 1;
		if (cut < limit / 2) cut = limit;
		if (/[\uD800-\uDBFF]/.test(text[cut - 1])) cut--;
		result.push(text.slice(0, cut));
		text = text.slice(cut);
	}
	return [...result, text];
}

function planParts(items, budget) {
	const jobs = new Map();
	for (const item of items) {
		const pieces = item.part.split(/(⟦\d+⟧)/g).flatMap(chunks);
		const inputs = new Set(pieces.filter(s => /\p{L}/u.test(s)).map(s => s.trim()));
		const additions = [...inputs].filter(text => !jobs.has(text));
		if (!inputs.size || jobs.size + additions.length > budget) continue;
		const plan = { item, pieces, pending: inputs.size };
		for (const text of additions) jobs.set(text, { value: null, plans: [] });
		for (const text of inputs) jobs.get(text).plans.push(plan);
	}
	return jobs;
}

function translatedText(result, original) {
	if (result?.error || result?.errors?.length) throw providerError(result.error || result.errors[0]);
	const text = (result?.result ?? result)?.translated_text;
	if (typeof text !== 'string' || !text.trim() || text.length > original.length * 8 + 300 ||
		/[\p{N}⟦⟧]/u.test(text) || !/\p{L}/u.test(text)) return null;
	return text.trim();
}

// A bounded direct translation pass, independent of chat inference/JSON mode.
// Unfinished parts remain untouched for the chat model or original-text display.
export async function fastTranslate(ai, prepared, target, knownSource) {
	if (target === 'zh-TW') return null; // M2M100 doesn't distinguish Chinese scripts.
	const items = prepared.batches.flat();
	const source = knownSource || sourceLanguage(items.map(i => i.part).join(' '));
	const to = target === 'zh-CN' ? 'zh' : target;
	if (!source || source === to) return null;
	// Leave enough room for D1, KV and all potential chat fallback calls.
	const jobs = planParts(items, Math.min(MAX_SEGMENTS, 34 - prepared.batches.length));
	if (!jobs.size) return null;

	const completed = new Set();
	const entries = jobs.keys();
	let closed = false, error, timer, stop;
	function accept(text, value) {
		if (!value) return;
		const job = jobs.get(text);
		job.value = value;
		const ready = [];
		for (const plan of job.plans) {
			if (--plan.pending) continue;
			const { item, pieces } = plan;
			item.row.parts[item.index] = pieces.map(piece => {
				const key = piece.trim();
				return jobs.has(key) ? piece.replace(key, () => jobs.get(key).value) : piece;
			}).join('');
			completed.add(item);
			ready.push(item);
		}
		if (ready.length) prepared.report?.(ready, source);
	}
	async function consume() {
		while (!closed) {
			const { done, value: text } = entries.next();
			if (done) return;
			try {
				const result = await ai.run(MT_MODEL, { text, source_lang: source, target_lang: to });
				if (closed) return;
				accept(text, translatedText(result, text));
			} catch (e) {
				if (closed) return;
				closed = true;
				throw e instanceof TranslationError ? e : providerError(e);
			}
		}
	}
	try {
		const expired = new Promise(resolve => {
			stop = () => { closed = true; resolve(); };
			prepared.signal?.addEventListener('abort', stop, { once: true });
			timer = setTimeout(() => {
				error ??= new TranslationError('trTimeout');
				resolve();
			}, FAST_WINDOW_MS);
		});
		await Promise.race([Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.size) }, consume)), expired]);
	} catch (err) {
		// A failed binding must not wait for the other in-flight calls to expire.
		error = err;
	} finally {
		closed = true;
		prepared.signal?.removeEventListener('abort', stop);
		clearTimeout(timer);
	}
	// A brand or a signature can legitimately stay unchanged. An entire
	// response that just echoes the input should not count as a translation.
	if (![...completed].some(item => item.row.parts[item.index] !== item.part)) completed.clear();
	if (!completed.size) error ??= new TranslationError('trIncomplete');
	return { source, completed, error };
}
