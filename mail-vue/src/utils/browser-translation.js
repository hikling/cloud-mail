import { mailTextNodes } from './mail-translation.js'

function collectText(email) {
    const subject = email.subject || ''
    if (email.content) {
        // A template is inert: inspecting text must not load images or follow links.
        const template = document.createElement('template')
        template.innerHTML = email.content
        const lines = mailTextNodes(template.content).map(node => node.data.trim())
        if (lines.length) return { html: true, subject, lines }
    }
    return { html: false, subject, lines: (email.text || '').replace(/\r\n?/g, '\n').split('\n') }
}

const browserLanguage = code => ({ 'zh-CN': 'zh', 'zh-TW': 'zh-Hant' })[code] || code
const identifiers = /(?:https?:\/\/|www\.)[^\s<>]+|[\w.+-]{1,128}@[\w.-]+\.[a-z]{2,}|\b(?=[\w-]*\d)[\w-]+\b|[$€£¥￥]?\d+(?:[.,:/-]\d+)*%?/gi

// Do not download a detector on page load. Common English notifications
// can still use a language pack when detection is not installed.
async function detectLanguage(sample, signal) {
    if (await globalThis.LanguageDetector?.availability?.() === 'available') {
        const detector = await LanguageDetector.create({ signal })
        try {
            const [best] = await detector.detect(sample, { signal })
            if (best?.confidence >= 0.7 && best.detectedLanguage !== 'und') return browserLanguage(best.detectedLanguage)
        } finally {
            detector.destroy()
        }
    }
    if (/^[\x00-\x7f]+$/.test(sample) && /\b(verification code|sign in to|your account|your password|your email address)\b/i.test(sample)) return 'en'
    return null
}

export async function browserPlan(email, target, maxChars, signal) {
    if (!globalThis.Translator?.availability || (!email.content && !email.text)) return null
    const input = collectText(email)
    const text = [input.subject, ...input.lines].join('\n')
    if (text.length > maxChars) return null
    const code = /^[a-zA-Z0-9-]{3,16}$/.test(email.code || '') ? '|' + email.code : ''
    const protectedText = new RegExp('(' + identifiers.source + code + ')', 'gi')
    const sourceLanguage = await detectLanguage(text.slice(0, 1500).replace(protectedText, ' '), signal)
    const targetLanguage = browserLanguage(target)
    if (!sourceLanguage || sourceLanguage === targetLanguage || signal.aborted) return null
    const options = { sourceLanguage, targetLanguage }
    const availability = await Translator.availability(options)
    if (!['available', 'downloadable'].includes(availability)) return null
    return { options, input, protectedText, availability }
}

export async function translateInBrowser(plan, signal, onProgress) {
    const { options, input, protectedText } = plan
    const translator = await Translator.create({
        ...options, signal,
        monitor(monitor) {
            monitor.addEventListener('downloadprogress', e => {
                if (!signal.aborted) onProgress?.(Math.round(e.loaded * 100))
            })
        }
    })
    try {
        const translated = new Map()
        const result = []
        for (const line of [input.subject, ...input.lines]) {
            let output = ''
            const parts = line.split(protectedText)
            for (let i = 0; i < parts.length; i++) {
                signal.throwIfAborted()
                const part = parts[i]
                if (i % 2 || !/\p{L}/u.test(part)) {
                    output += part
                    continue
                }
                const key = part.trim()
                if (!translated.has(key)) {
                    const value = (await translator.translate(key, { signal })).trim()
                    if (!value || /\d/.test(value)) throw new Error('Incomplete local translation')
                    translated.set(key, value)
                }
                output += part.replace(key, () => translated.get(key))
            }
            result.push(output)
        }
        const [subject, ...lines] = result
        if (subject === input.subject && lines.every((line, i) => line === input.lines[i])) {
            throw new Error('Local translation returned the original')
        }
        return { subject, lines, input, engine: 'browser', source: options.sourceLanguage }
    } finally {
        translator.destroy()
    }
}
