window.__ModuleLoader__.load({
  id: 'dsh-codex-loop',
  factory: (require) => {
    const React = require('react')
    const exports = {}

    const COLORS = {
      border: 'var(--border-color, var(--ds-border-color, rgba(127, 127, 127, 0.28)))',
      muted: 'var(--text-color-secondary, var(--ds-text-secondary, #747474))',
      text: 'var(--text-color, var(--ds-text-primary, inherit))',
      surface: 'var(--background-color-secondary, var(--ds-bg-secondary, rgba(127, 127, 127, 0.08)))',
      danger: 'var(--color-error, #d14343)',
      success: 'var(--color-success, #2e8b57)',
      accent: 'var(--color-primary, #4f7cff)',
    }

    function firstDefined(objects, path) {
      for (const object of objects) {
        let value = object
        for (const key of path) value = value && value[key]
        if (value !== undefined && value !== null) return value
      }
      return undefined
    }

    function effectiveValues(snapshot) {
      const sources = [snapshot && snapshot.value, snapshot && snapshot.user, snapshot && snapshot.base]
      const model = firstDefined(sources, ['execution', 'model'])
      const maxRounds = firstDefined(sources, ['review', 'maxRounds'])
      return {
        model: typeof model === 'string' ? model : '',
        maxRounds: Number.isSafeInteger(maxRounds) && maxRounds > 0 ? maxRounds : 3,
      }
    }

    function normalizeModel(value) {
      return String(value == null ? '' : value).trim()
    }

    function validateMaxRounds(value) {
      const text = String(value == null ? '' : value)
      if (!/^\d+$/.test(text)) return { value: null, error: '最大返工轮次必须是正整数。' }
      const number = Number(text)
      if (!Number.isSafeInteger(number) || number < 1) {
        return { value: null, error: '最大返工轮次必须是可安全表示的正整数。' }
      }
      return { value: number, error: '' }
    }

    function buildOps(effective, modelDraft, roundsDraft) {
      const model = normalizeModel(modelDraft)
      const rounds = validateMaxRounds(roundsDraft)
      if (rounds.error) return { model, rounds: null, ops: [], error: rounds.error }
      const ops = []
      if (rounds.value !== effective.maxRounds) ops.push({ op: 'set', path: ['review', 'maxRounds'], value: rounds.value })
      if (model !== effective.model) ops.push({ op: 'set', path: ['execution', 'model'], value: model })
      return { model, rounds: rounds.value, ops, error: '' }
    }

    function text(message, style, id) {
      return React.createElement('div', { id, style: Object.assign({ color: COLORS.muted, fontSize: 13, lineHeight: 1.5 }, style || {}) }, message)
    }

    function FieldError({ children, id }) {
      if (!children) return null
      return React.createElement('div', { id, role: 'alert', style: { color: COLORS.danger, fontSize: 12, marginTop: 5 } }, children)
    }

    function UnavailableCard({ message }) {
      return React.createElement('section', {
        style: { border: `1px solid ${COLORS.border}`, borderRadius: 10, padding: 16, color: COLORS.text },
      }, [
        React.createElement('h3', { key: 'title', style: { margin: '0 0 6px', fontSize: 16 } }, 'Codex Loop \u8bbe\u7f6e'),
        text(message || '\u5f53\u524d\u5bbf\u4e3b\u6ca1\u6709\u63d0\u4f9b\u63d2\u4ef6\u914d\u7f6e\u8868\u5355\uff0c\u6682\u65f6\u65e0\u6cd5\u8bfb\u53d6\u6216\u4fdd\u5b58\u8bbe\u7f6e\u3002'),
      ])
    }

    function SettingsPage({ form }) {
      const subscribe = React.useCallback(listener => form.subscribe(listener), [form])
      const getSnapshot = React.useCallback(() => form.getSnapshot(), [form])
      const snapshot = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      const effective = effectiveValues(snapshot)
      const [modelDraft, setModelDraft] = React.useState(effective.model)
      const [roundsDraft, setRoundsDraft] = React.useState(String(effective.maxRounds))
      const [modelError, setModelError] = React.useState('')
      const [roundsError, setRoundsError] = React.useState('')
      const [notice, setNotice] = React.useState(null)
      const [saving, setSaving] = React.useState(false)
      const savingRef = React.useRef(false)
      const initialized = React.useRef(false)
      const dirty = React.useRef(false)

      React.useEffect(() => {
        if (snapshot.status !== 'ready') return
        if (!initialized.current || !dirty.current) {
          setModelDraft(effective.model)
          setRoundsDraft(String(effective.maxRounds))
          initialized.current = true
          dirty.current = false
        }
      }, [snapshot.status, snapshot.revision, effective.model, effective.maxRounds])

      const visibleModelDraft = initialized.current ? modelDraft : effective.model
      const visibleRoundsDraft = initialized.current ? roundsDraft : String(effective.maxRounds)
      const canEdit = snapshot.status === 'ready' && snapshot.writable === true && !saving
      const setModel = value => {
        initialized.current = true
        dirty.current = true
        setModelDraft(value)
        setModelError('')
        setNotice(null)
      }
      const setRounds = value => {
        initialized.current = true
        dirty.current = true
        setRoundsDraft(value)
        setRoundsError('')
        setNotice(null)
      }

      const resyncFromHost = () => {
        const latest = form.getSnapshot()
        const values = effectiveValues(latest)
        setModelDraft(values.model)
        setRoundsDraft(String(values.maxRounds))
        initialized.current = true
        dirty.current = false
      }

      const save = async () => {
        if (saving || savingRef.current || snapshot.status !== 'ready' || snapshot.writable !== true) return
        const result = buildOps(effective, visibleModelDraft, visibleRoundsDraft)
        setModelError('')
        setRoundsError(result.error || '')
        if (result.error) return
        if (result.ops.length === 0) {
          dirty.current = false
          setModelDraft(result.model)
          setRoundsDraft(String(result.rounds))
          setNotice({ kind: 'success', message: '\u8bbe\u7f6e\u5df2\u4fdd\u5b58\u5e76\u5373\u65f6\u751f\u6548\u3002' })
          return
        }
        savingRef.current = true
        setSaving(true)
        setNotice(null)
        try {
          const accepted = await form.mutate(result.ops, snapshot.revision)
          if (accepted !== true) {
            resyncFromHost()
            setNotice({ kind: 'error', message: '\u4fdd\u5b58\u5931\u8d25\uff1a\u5bbf\u4e3b\u62d2\u7edd\u4e86\u672c\u6b21\u914d\u7f6e\u66f4\u65b0\uff0c\u5df2\u6062\u590d\u5f53\u524d\u6709\u6548\u503c\u3002' })
            return
          }
          dirty.current = false
          setModelDraft(result.model)
          setRoundsDraft(String(result.rounds))
          setNotice({ kind: 'success', message: '\u8bbe\u7f6e\u5df2\u4fdd\u5b58\u5e76\u5373\u65f6\u751f\u6548\u3002' })
        } catch (error) {
          setNotice({ kind: 'error', message: `\u4fdd\u5b58\u5931\u8d25\uff1a${error && error.message ? error.message : String(error)}` })
        } finally {
          savingRef.current = false
          setSaving(false)
        }
      }

      if (snapshot.status === 'loading') {
        return React.createElement(UnavailableCard, { message: '\u6b63\u5728\u8bfb\u53d6 Codex Loop \u914d\u7f6e\u2026' })
      }
      if (snapshot.status === 'unavailable') {
        return React.createElement(UnavailableCard, { message: '\u5f53\u524d\u914d\u7f6e\u4e0d\u53ef\u7528\uff0c\u65e0\u6cd5\u8bfb\u53d6\u6216\u4fdd\u5b58 execution.model \u4e0e review.maxRounds\u3002' })
      }

      const readOnly = snapshot.writable !== true
      return React.createElement('section', {
        style: { border: `1px solid ${COLORS.border}`, borderRadius: 10, padding: 16, color: COLORS.text, background: COLORS.surface },
      }, [
        React.createElement('div', { key: 'heading', style: { marginBottom: 14 } }, [
        React.createElement('h3', { key: 'title', style: { margin: '0 0 6px', fontSize: 16 } }, 'Codex Loop \u8bbe\u7f6e'),
          text('\u5728\u63d2\u4ef6\u8be6\u60c5\u9875\u76f4\u63a5\u914d\u7f6e Codex \u6267\u884c\u6a21\u578b\u548c\u590d\u6838\u8fd4\u5de5\u4e0a\u9650\uff1b\u4fdd\u5b58\u540e\u7acb\u5373\u4f5c\u7528\u4e8e\u540e\u7eed\u4efb\u52a1\u3002'),
        ]),
        readOnly ? React.createElement('div', { key: 'readonly', role: 'status', style: { marginBottom: 12, padding: '8px 10px', borderRadius: 6, background: COLORS.surface, color: COLORS.muted, fontSize: 13 } }, '\u5f53\u524d\u914d\u7f6e\u4e3a\u53ea\u8bfb\uff0c\u65e0\u6cd5\u4fdd\u5b58\u4fee\u6539\u3002') : null,
        React.createElement('div', { key: 'model', style: { marginBottom: 14 } }, [
          React.createElement('label', { key: 'label', htmlFor: 'dsh-codex-loop-execution-model', style: { display: 'block', fontWeight: 600, marginBottom: 5 } }, 'Codex \u6267\u884c\u6a21\u578b'),
          React.createElement('input', {
            key: 'input', id: 'dsh-codex-loop-execution-model', type: 'text', value: visibleModelDraft,
            placeholder: '\u7559\u7a7a\uff1a\u6cbf\u7528 CODEX_HOME/config.toml', disabled: !canEdit,
            onChange: event => setModel(event.target.value),
            style: { boxSizing: 'border-box', width: '100%', minHeight: 34, padding: '7px 9px', border: `1px solid ${COLORS.border}`, borderRadius: 6, background: 'var(--input-background, transparent)', color: COLORS.text },
          }),
          text('\u7559\u7a7a\u4f1a\u6cbf\u7528\u73b0\u6709 CODEX_HOME/config.toml\uff1b\u8fd9\u91cc\u4ec5\u63a7\u5236 Codex \u6267\u884c\u4ee3\u7801\u6240\u7528\u7684\u6a21\u578b\uff0c\u4e0d\u5f71\u54cd\u590d\u6838\u6216\u534f\u5546\u6a21\u578b\u3002'),
          React.createElement(FieldError, { key: 'error', id: 'dsh-codex-loop-model-error' }, modelError),
        ]),
        React.createElement('div', { key: 'rounds', style: { marginBottom: 14 } }, [
          React.createElement('label', { key: 'label', htmlFor: 'dsh-codex-loop-review-max-rounds', style: { display: 'block', fontWeight: 600, marginBottom: 5 } }, '\u6700\u5927\u8fd4\u5de5\u8f6e\u6b21'),
          React.createElement('input', {
            key: 'input', id: 'dsh-codex-loop-review-max-rounds', type: 'number', min: 1, step: 1, inputMode: 'numeric',
            value: visibleRoundsDraft, disabled: !canEdit,
            onChange: event => setRounds(event.target.value),
            'aria-describedby': 'dsh-codex-loop-rounds-help dsh-codex-loop-rounds-error',
            style: { boxSizing: 'border-box', width: 160, minHeight: 34, padding: '7px 9px', border: `1px solid ${COLORS.border}`, borderRadius: 6, background: 'var(--input-background, transparent)', color: COLORS.text },
          }),
          text('\u9ed8\u8ba4 3\uff1b\u9996\u6b21\u5b9e\u65bd round=0 \u4e0d\u8ba1\u5165\u3002\u8fbe\u5230\u4e0a\u9650\u7684\u6700\u540e\u4e00\u8f6e\u540e\u53ea\u62a5\u544a\u7ed3\u8bba\u548c\u672a\u4fee\u590d\u95ee\u9898\u3001\u4e0d\u518d\u81ea\u52a8\u534f\u5546\u6216\u59d4\u6d3e Codex\u3002', null, 'dsh-codex-loop-rounds-help'),
          React.createElement(FieldError, { key: 'error', id: 'dsh-codex-loop-rounds-error' }, roundsError),
        ]),
        React.createElement('div', { key: 'actions', style: { display: 'flex', alignItems: 'center', gap: 10 } }, [
          React.createElement('button', { key: 'save', type: 'button', disabled: !canEdit, onClick: save, style: { border: 0, borderRadius: 6, padding: '8px 14px', background: canEdit ? COLORS.accent : COLORS.surface, color: canEdit ? '#fff' : COLORS.muted, cursor: canEdit ? 'pointer' : 'not-allowed' } }, saving ? '\u4fdd\u5b58\u4e2d\u2026' : '\u4fdd\u5b58\u8bbe\u7f6e'),
          notice ? React.createElement('span', { key: 'notice', role: 'status', style: { color: notice.kind === 'success' ? COLORS.success : COLORS.danger, fontSize: 13 } }, notice.message) : null,
        ]),
      ])
    }

    function BundleConfigCard(props) {
      const view = props && props.view
      if (view === 'summary') return 'Codex \u6267\u884c\u6a21\u578b\u4e0e\u590d\u6838\u8fd4\u5de5\u8f6e\u6b21'
      if (view !== 'page') return null
      if (!props.form) return React.createElement(UnavailableCard, { message: '\u5f53\u524d\u5bbf\u4e3b\u6ca1\u6709\u63d0\u4f9b\u914d\u7f6e\u8868\u5355\uff0c\u65e0\u6cd5\u7f16\u8f91\u63d2\u4ef6\u8bbe\u7f6e\u3002' })
      return React.createElement(SettingsPage, { form: props.form })
    }

    exports.inject = ['slots', 'configForms']
    exports.apply = ctx => {
      const form = ctx.configForms.get('dsh-codex-loop')
      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: 'dsh-codex-loop',
      }, props => React.createElement(BundleConfigCard, Object.assign({}, props, { form }))))
    }

    exports.__test = { effectiveValues, normalizeModel, validateMaxRounds, buildOps }
    return exports
  },
})
