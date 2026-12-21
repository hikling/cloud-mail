import http from '@/axios/index.js'
import { readTranslationStream } from '@/utils/translation-stream.js'

export const MAIL_TIMEOUT_MS = 50000
// Allow for the browser probe (2.5s), MT (5.5s), chat fallback (up to 12s) and transport.
export const FAST_MAIL_TIMEOUT_MS = 23000

export function translateMail(all, emailId, target, refresh, signal, timeout = MAIL_TIMEOUT_MS, onPreview) {
    const url = all ? '/allEmail/translate' : '/email/translate'
    const options = { signal, timeout, noMsg: true }
    const params = { emailId, target, refresh }
    if (onPreview && globalThis.ReadableStream && globalThis.Response?.prototype && 'body' in Response.prototype) {
        params.stream = true
        options.adapter = 'fetch'
        options.responseType = 'stream'
        options.readStream = stream => readTranslationStream(stream, onPreview, signal)
    }
    return http.post(url, params, options)
}

export function testTranslation(fast) {
    return http.post('/setting/testTranslation', {}, { noMsg: true, timeout: fast ? 18000 : 25000 })
}

export function clearTranslationCache() {
    return http.delete('/setting/translationCache')
}
