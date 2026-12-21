// A preview contains only verified rows. Index zero denotes the subject.
// The final frame is also a normal API envelope for non-streaming servers.
export async function readTranslationStream(stream, onPreview, signal) {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let pending = '', final, input, subject, lines
    function frame(raw) {
        if (!raw.trim()) return
        const message = JSON.parse(raw)
        if (final) throw new Error('Unexpected trailing translation data')
        if (!message.preview) {
            if (typeof message.code !== 'number') throw new Error('Invalid translation response')
            final = message
            return
        }
        const update = message.preview
        if (!input) {
            input = update.input
            subject = input.subject
            lines = input.lines.slice()
        }
        for (const [indices, text] of update.changes) {
            if (typeof text !== 'string') throw new Error('Missing translated text')
            for (const index of indices) {
                if (!Number.isInteger(index) || index < 0 || index > lines.length) throw new Error('Invalid mail row')
                if (index === 0) subject = text
                else lines[index - 1] = text
            }
        }
        onPreview({ input, subject, lines: lines.slice(), source: update.source, partial: true })
    }
    try {
        while (true) {
            const { value, done } = await reader.read()
            signal?.throwIfAborted()
            pending += decoder.decode(value, { stream: !done })
            const frames = pending.split('\n')
            pending = frames.pop()
            for (const raw of frames) frame(raw)
            if (done) break
        }
        if (pending) frame(pending)
        if (!final) throw new Error('Incomplete translation response')
        if (input && final.code === 200) final.data.input = input
        return final
    } catch (err) {
        await reader.cancel().catch(() => {})
        throw err
    } finally {
        reader.releaseLock()
    }
}
