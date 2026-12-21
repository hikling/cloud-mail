import http from '@/axios/index.js'

export const MAIL_TIMEOUT_MS = 50000
// Allow for the browser probe (2.5s), MT (5.5s), chat fallback (up to 12s) and transport.
export const FAST_MAIL_TIMEOUT_MS = 23000

export function translateMail(all, emailId, target, refresh, signal, timeout = MAIL_TIMEOUT_MS) {
    const url = all ? '/allEmail/translate' : '/email/translate'
    return http.post(url, { emailId, target, refresh }, { signal, timeout, noMsg: true })
}

export function testTranslation(fast) {
    return http.post('/setting/testTranslation', {}, { noMsg: true, timeout: fast ? 18000 : 25000 })
}

export function clearTranslationCache() {
    return http.delete('/setting/translationCache')
}
