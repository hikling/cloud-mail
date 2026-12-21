import { Hono } from 'hono';
const app = new Hono();

import result from '../model/result';
import { cors } from 'hono/cors';

app.use('*', cors());

// Private API data stays out of browser and intermediary response caches.
// Static assets have a separate route and retain their existing cache policy.
app.use('*', async (c, next) => {
	c.header('Cache-Control', 'private, no-store');
	c.header('X-Content-Type-Options', 'nosniff');
	await next();
});

app.onError((err, c) => {
	if (err.name === 'BizError') {
		return c.json(result.fail(err.message, err.code));
	}
	console.error('Unexpected API failure', { method: c.req.method, type: err.name });

	if (err.message === `Cannot read properties of undefined (reading 'get')` ||
		err.message === `Cannot read properties of undefined (reading 'put')`) {
		return c.json(result.fail('KV数据库未绑定<br/>KV database not bound', 502));
	}

	if (err.message === `Cannot read properties of undefined (reading 'prepare')`) {
		return c.json(result.fail('D1数据库未绑定<br/>D1 database not bound', 502));
	}

	if (err.message?.includes('D1_ERROR: no such column')) {
		return c.json(result.fail('请按照文档更新数据库<br/>Please update the database as documented', 502));
	}

	return c.json(result.fail('Internal server error', err.code || 500));
});

export default app;
