import app from '../hono/hono';
import result from '../model/result';
import settingService from '../service/setting-service';
import { translateMail } from '../service/translation-service';
import { cleanTranslations } from '../service/translation-cache';

// Streaming is opt-in so older clients and the settings test keep their JSON API.
// The same service performs authorization, quota checks and final cache writes.
function streamTranslation(c, config, params, scope) {
	const encoder = new TextEncoder();
	const abort = new AbortController();
	const { signal } = abort;
	const stream = new ReadableStream({
		async start(controller) {
			const send = value => {
				if (!signal.aborted) controller.enqueue(encoder.encode(JSON.stringify(value) + '\n'));
			};
			let sentInput = false;
			try {
				const data = await translateMail(c, config, params, scope, {
					signal,
					onProgress(preview) {
						send({ preview });
						sentInput = true;
					}
				});
				// The first preview already carried the original; do not send it twice.
				send(result.ok(sentInput ? { ...data, input: undefined } : data));
			} catch (err) {
				if (signal.aborted) return;
				send(err.name === 'BizError' ? result.fail(err.message, err.code) : result.fail('Internal server error'));
			} finally {
				if (!signal.aborted) controller.close();
			}
		},
		cancel() { abort.abort(); }
	});
	c.header('Content-Type', 'application/x-ndjson; charset=utf-8');
	c.header('Cache-Control', 'private, no-store, no-transform');
	return c.body(stream);
}

function handler(scope) {
	return async c => {
		const { translation } = await settingService.query(c);
		const params = scope === 'test' ? {} : await c.req.json();
		if (params?.stream === true && scope !== 'test') return streamTranslation(c, translation, params, scope);
		const data = await translateMail(c, translation, params, scope);
		c.header('Cache-Control', 'private, no-store');
		return c.json(result.ok(data));
	};
}

app.post('/email/translate', handler('personal'));
app.post('/allEmail/translate', handler('all'));
app.post('/setting/testTranslation', handler('test'));
app.delete('/setting/translationCache', async c => {
	await c.env.db.prepare('UPDATE translation_cache SET expires = 0 WHERE expires > 0').run();
	await cleanTranslations(c.env);
	return c.json(result.ok());
});
