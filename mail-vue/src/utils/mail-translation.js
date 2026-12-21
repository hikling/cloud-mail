export const languages = {
    'zh-CN': '简体中文', 'zh-TW': '繁體中文', en: 'English', ja: '日本語', ko: '한국어',
    ru: 'Русский', fr: 'Français', de: 'Deutsch', es: 'Español'
}

export function translationText(data, mode) {
    return data.lines.map((text, i) => {
        const original = data.input.lines[i]
        return mode === 'both' && original !== text ? original + '\n' + text : text
    }).join('\n')
}

// Capture the reader's sanitized DOM once. Re-parsing HTML separately can
// introduce <title> and hidden preview text that are not part of the body.
const ignored = 'head,title,script,style,noscript,template,iframe,object,embed,svg,math,code,[hidden],[translate="no"]'

function visibleTextNodes(root) {
    const doc = root.ownerDocument
    const walker = doc.createTreeWalker(root, 4)
    const visibility = new Map([[root, true]])
    function visible(el) {
        if (!el) return true
        if (visibility.has(el)) return visibility.get(el)
        let show = !el.matches(ignored) && visible(el.parentElement)
        if (show) {
            const style = doc.defaultView?.getComputedStyle?.(el) || el.style
            show = style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse'
                && style.opacity !== '0' && !(style.maxHeight === '0px' && style.overflow === 'hidden')
        }
        visibility.set(el, show)
        return show
    }

    const nodes = []
    let node
    while ((node = walker.nextNode())) {
        if (node.data.trim() && visible(node.parentElement)) nodes.push(node)
    }
    return nodes
}

// A Worker may see additional text before browser sanitization. Never shift
// translations by position or render the raw, unfiltered list as a fallback.
function alignLines(originals, data) {
    const source = data.input.lines
    if (originals.length === source.length && originals.every((text, i) => text === source[i])) {
        return data.lines
    }
    const key = text => text.replace(/\s+/gu, ' ').trim()
    const lookup = new Map()
    source.forEach((text, i) => {
        const id = key(text)
        const value = data.lines[i]
        // Repeated labels can have different translations in different contexts.
        lookup.set(id, lookup.has(id) && lookup.get(id) !== value ? null : value)
    })
    return originals.map(text => lookup.get(key(text)))
}

export function createTranslationView(root) {
    // Join adjacent text fragments (e.g. decoded &nbsp;) just as the Worker does.
    root.normalize()
    const nodes = visibleTextNodes(root)
    const originals = nodes.map(node => node.data)
    const lines = originals.map(text => text.trim())
    const additions = []

    function render(data, mode) {
        for (const span of additions) span.remove()
        additions.length = 0
        const translations = data && mode !== 'original' ? alignLines(lines, data) : null
        let partial = false
        nodes.forEach((node, i) => {
            if (node.data !== originals[i]) node.data = originals[i]
            if (!translations || !/\p{L}/u.test(lines[i])) return
            const text = translations[i]
            if (typeof text !== 'string' || !text.trim()) {
                partial = true
                return
            }
            if (text === lines[i]) return
            // Never interpret model output as markup or touch links and attributes.
            if (mode === 'both') {
                const span = root.ownerDocument.createElement('span')
                span.style.cssText = 'display:block;font-weight:600;margin:3px 0 6px'
                span.textContent = text
                node.after(span)
                additions.push(span)
            } else {
                node.data = originals[i].replace(lines[i], () => text)
            }
        })
        return partial
    }
    return { lines, render }
}
