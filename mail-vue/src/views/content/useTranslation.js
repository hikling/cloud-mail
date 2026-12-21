import { computed, nextTick, onUnmounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { translateMail, MAIL_TIMEOUT_MS, FAST_MAIL_TIMEOUT_MS } from '@/request/translation.js'
import { browserPlan, translateInBrowser } from '@/utils/browser-translation.js'
import { useSettingStore } from '@/store/setting.js'
import { useEmailStore } from '@/store/email.js'

export function useTranslation(email, mailBody) {
    const settings = useSettingStore()
    const store = useEmailStore()
    const { t } = useI18n()
    const config = computed(() => settings.settings.translation)
    const enabled = computed(() => Boolean(settings.settings.hasAi && config.value?.enabled))
    const target = ref('')
    const mode = ref('original')
    const data = shallowRef(null)
    const busy = ref(false)
    const error = ref('')
    const active = computed(() => mode.value !== 'original' && !data.value?.skipped ? data.value : null)
    const downloadPlan = shallowRef(null)
    const progress = ref(null)
    let controller
    let deadline

    function cancel() {
        clearTimeout(deadline)
        controller?.abort()
        controller = null
        busy.value = false
    }

    async function tryBrowser(language, parent) {
        const probe = new AbortController()
        const stop = () => probe.abort()
        parent.addEventListener('abort', stop, { once: true })
        let timer
        try {
            const local = async () => {
                if (!globalThis.Translator?.availability) return null
                // Reuse the reader's in-flight fetch. List previews can omit most of a message.
                const detail = await store.loadDetail(email.value.emailId, store.contentData.delType === 'physics')
                if (!detail || probe.signal.aborted) return null
                // Wait for the full, sanitized HTML to be mounted before taking the snapshot.
                if (detail.content) await nextTick()
                if (probe.signal.aborted) return null
                const lines = detail.content ? mailBody.value?.originalLines() : undefined
                const plan = await browserPlan(detail, language, config.value.maxChars, probe.signal, lines)
                if (!plan || probe.signal.aborted) return null
                if (plan.availability === 'downloadable') {
                    downloadPlan.value = plan
                    return null
                }
                return translateInBrowser(plan, probe.signal)
            }
            const expired = new Promise(resolve => { timer = setTimeout(() => resolve(null), 2500) })
            return await Promise.race([local(), expired])
        } catch {
            return null
        } finally {
            clearTimeout(timer)
            stop()
            parent.removeEventListener('abort', stop)
        }
    }

    async function translate(refresh = false, language = target.value, install = false) {
        if (!enabled.value || !email.value.emailId) return
        cancel()
        controller = new AbortController()
        const { signal } = controller
        const plan = install ? downloadPlan.value : null
        downloadPlan.value = null
        progress.value = plan ? 0 : null
        target.value = language
        error.value = ''
        data.value = null
        mode.value = 'original'
        busy.value = true
        const timeout = config.value.fast ? FAST_MAIL_TIMEOUT_MS : MAIL_TIMEOUT_MS
        // Recover even if the transport never settles its promise.
        deadline = setTimeout(() => {
            if (signal.aborted) return
            cancel()
            error.value = t('tr.timeout')
        }, plan ? 120000 : timeout)
        try {
            let result
            if (plan) {
                result = await translateInBrowser(plan, signal, percent => { progress.value = percent })
            } else {
                if (config.value.fast && !refresh) result = await tryBrowser(language, signal)
                if (signal.aborted) return
                if (!result) result = await translateMail(store.contentData.delType === 'physics',
                    Number(email.value.emailId), language, refresh, signal, timeout)
            }
            if (signal.aborted) return
            downloadPlan.value = null
            data.value = result
            if (!result.skipped) mode.value = config.value.mode
        } catch (err) {
            if (signal.aborted) return
            const timedOut = ['ECONNABORTED', 'ETIMEDOUT', 504].includes(err?.code) || err?.response?.status === 504
            if (plan) error.value = t('tr.localFailed')
            else if (typeof err?.code === 'number' && err.message) error.value = err.message
            else error.value = t(timedOut ? 'tr.timeout' : 'tr.failed')
        } finally {
            if (!signal.aborted) {
                clearTimeout(deadline)
                controller = null
                busy.value = false
            }
        }
    }

    function toggle() {
        if (busy.value) cancel()
        else if (active.value) mode.value = 'original'
        else if (data.value && !data.value.skipped) mode.value = config.value.mode
        else translate(Boolean(data.value?.skipped))
    }

    watch([() => email.value.emailId, () => store.contentData.delType, enabled, config], () => {
        cancel()
        downloadPlan.value = null
        data.value = null
        error.value = ''
        mode.value = 'original'
        target.value = config.value?.target || 'zh-CN'
        if (enabled.value && config.value.auto && email.value.emailId) translate()
    }, { immediate: true })
    onUnmounted(cancel)
    function installTranslation() {
        if (downloadPlan.value) translate(false, target.value, true)
    }

    return { downloadPlan, progress, installTranslation, cancel, enabled, target, mode, data, active, busy, error, translate, toggle }
}
