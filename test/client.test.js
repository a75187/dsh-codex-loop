import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import test from 'node:test'

function createBasicReact() {
  return {
    createElement(type, props) {
      return typeof type === 'function' ? type(props) : { type, props }
    },
  }
}

function createHookReact() {
  const hooks = []
  const externalRecords = []
  const callbackRecords = []
  let hookIndex = 0
  let effects = []

  const React = {
    createElement(type, props, ...children) {
      const nextProps = props ? Object.assign({}, props) : {}
      if (children.length === 1) nextProps.children = children[0]
      else if (children.length > 1) nextProps.children = children
      return typeof type === 'function' ? type(nextProps) : { type, props: nextProps }
    },
    useCallback(callback, dependencies) {
      const index = hookIndex++
      const previous = hooks[index]
      const unchanged = previous && dependencies.length === previous.dependencies.length && dependencies.every((value, offset) => Object.is(value, previous.dependencies[offset]))
      if (unchanged) return previous.callback
      hooks[index] = { callback, dependencies }
      return callback
    },
    useEffect(callback) {
      hookIndex++
      effects.push(callback)
    },
    useRef(initialValue) {
      const index = hookIndex++
      if (!hooks[index]) hooks[index] = { current: initialValue }
      return hooks[index]
    },
    useState(initialValue) {
      const index = hookIndex++
      if (!hooks[index]) hooks[index] = { value: typeof initialValue === 'function' ? initialValue() : initialValue }
      const setValue = value => {
        hooks[index].value = typeof value === 'function' ? value(hooks[index].value) : value
      }
      return [hooks[index].value, setValue]
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const index = hookIndex++
      const snapshot = getSnapshot()
      let record = externalRecords[index]
      if (!record) {
        record = { changed: false, snapshots: [] }
        externalRecords[index] = record
        record.unsubscribe = subscribe(() => { record.changed = true })
      }
      record.snapshots.push(snapshot)
      callbackRecords.push({ subscribe, getSnapshot })
      return snapshot
    },
  }

  return {
    React,
    beginRender() {
      hookIndex = 0
      effects = []
    },
    finishRender() {
      for (const effect of effects) effect()
    },
    externalRecords,
    callbackRecords,
  }
}

async function loadClient(React = createBasicReact()) {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let client
  const context = {
    window: {
      __ModuleLoader__: {
        load({ factory }) {
          client = factory(() => React)
        },
      },
    },
  }
  vm.runInNewContext(source, context)
  return client
}

function readySnapshot(model = 'old-model', maxRounds = 3, revision = 1) {
  return {
    status: 'ready',
    writable: true,
    revision,
    value: {
      execution: { model },
      review: { maxRounds },
    },
  }
}

class HarnessForm {
  constructor(snapshot, mutateImpl) {
    this.store = { snapshot }
    this.mutateImpl = mutateImpl
    this.mutateCalls = []
    this.listeners = new Set()
  }

  getSnapshot() {
    return this.store.snapshot
  }

  subscribe(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  mutate(ops, revision) {
    this.mutateCalls.push({ ops, revision })
    return this.mutateImpl(ops, revision)
  }

  publish(snapshot) {
    this.store.snapshot = snapshot
    for (const listener of this.listeners) listener()
  }
}

function registerPage(client, form) {
  let registration
  client.apply({
    configForms: { get(name) { assert.equal(name, 'dsh-codex-loop'); return form } },
    slots: {
      inject(name, callback) {
        assert.equal(name, 'plugins.bundle.config')
        registration = callback()
      },
      register(meta, card) {
        return { meta, card }
      },
    },
  })
  return registration.card
}

function createPageRenderer(client, form, harness) {
  const card = registerPage(client, form)
  let tree
  return {
    render() {
      harness.beginRender()
      tree = card({ view: 'page', form })
      harness.finishRender()
      return tree
    },
    get tree() {
      return tree
    },
  }
}

function findElement(node, predicate) {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  const children = node.props && node.props.children
  if (Array.isArray(children)) {
    for (const child of children) {
      const found = findElement(child, predicate)
      if (found) return found
    }
  } else {
    const found = findElement(children, predicate)
    if (found) return found
  }
  return null
}

function findById(tree, id) {
  return findElement(tree, node => node.props && node.props.id === id)
}

function findSaveButton(tree) {
  return findElement(tree, node => node.type === 'button')
}

function findNotice(tree) {
  return findElement(tree, node => node.props && node.props.role === 'status' && node.type === 'span')
}

function deferred() {
  let resolve
  const promise = new Promise(value => { resolve = value })
  return { promise, resolve }
}

test('client registers one bundle config card and validates atomic form operations', async () => {
  const client = await loadClient()
  assert.equal(client.inject.length, 2)
  assert.equal(client.inject[0], 'slots')
  assert.equal(client.inject[1], 'configForms')
  const { validateMaxRounds, normalizeModel, effectiveValues, buildOps } = client.__test
  assert.equal(validateMaxRounds('3').value, 3)
  for (const value of ['', '0', '-1', '1.5', '1e3', 'NaN', 'Infinity']) {
    assert.notEqual(validateMaxRounds(value).error, '')
  }
  assert.equal(normalizeModel('  gpt-test  '), 'gpt-test')
  assert.equal(normalizeModel('   '), '')
  const effective = effectiveValues({ value: { execution: { model: 'running-model' }, review: { maxRounds: 4 } } })
  assert.equal(effective.model, 'running-model')
  assert.equal(effective.maxRounds, 4)
  assert.deepEqual(JSON.parse(JSON.stringify(buildOps({ model: 'old', maxRounds: 3 }, ' new ', '5').ops)), [
    { op: 'set', path: ['review', 'maxRounds'], value: 5 },
    { op: 'set', path: ['execution', 'model'], value: 'new' },
  ])

  const form = {}
  const card = registerPage(client, form)
  const summary = card({ view: 'summary' })
  assert.equal(typeof summary, 'string')
  assert.match(summary, /Codex/)
})

test('SettingsPage passes safe stable external-store callbacks and receives snapshot updates', async () => {
  const harness = createHookReact()
  const client = await loadClient(harness.React)
  const form = new HarnessForm(readySnapshot(), () => Promise.resolve(true))
  const renderer = createPageRenderer(client, form, harness)

  const first = renderer.render()
  assert.equal(findById(first, 'dsh-codex-loop-execution-model').props.value, 'old-model')
  renderer.render()
  assert.equal(harness.callbackRecords[0].subscribe, harness.callbackRecords[1].subscribe)
  assert.equal(harness.callbackRecords[0].getSnapshot, harness.callbackRecords[1].getSnapshot)

  form.publish(readySnapshot('host-model', 5, 2))
  assert.equal(harness.externalRecords.find(Boolean).changed, true)
  renderer.render()
  const updated = renderer.render()
  assert.equal(findById(updated, 'dsh-codex-loop-execution-model').props.value, 'host-model')
  assert.equal(findById(updated, 'dsh-codex-loop-review-max-rounds').props.value, '5')
})

test('SettingsPage binds subscribe even when getSnapshot is already bound', async () => {
  const harness = createHookReact()
  const client = await loadClient(harness.React)
  const form = new HarnessForm(readySnapshot(), () => Promise.resolve(true))
  form.getSnapshot = form.getSnapshot.bind(form)
  const renderer = createPageRenderer(client, form, harness)

  assert.doesNotThrow(() => renderer.render())
  assert.equal(harness.externalRecords.find(Boolean).changed, false)
})

test('save waits for mutate, locks the form, and handles accepted and rejected results', async () => {
  for (const accepted of [true, false]) {
    const harness = createHookReact()
    const client = await loadClient(harness.React)
    const pendingMutation = deferred()
    const form = new HarnessForm(readySnapshot(), () => pendingMutation.promise)
    const renderer = createPageRenderer(client, form, harness)
    const initial = renderer.render()
    findById(initial, 'dsh-codex-loop-execution-model').props.onChange({ target: { value: 'new-model' } })
    findById(initial, 'dsh-codex-loop-review-max-rounds').props.onChange({ target: { value: '5' } })
    const dirty = renderer.render()
    const pendingSave = findSaveButton(dirty).props.onClick()

    assert.equal(form.mutateCalls.length, 1)
    const pendingView = renderer.render()
    assert.equal(findSaveButton(pendingView).props.disabled, true)
    assert.equal(findSaveButton(pendingView).props.children, '\u4fdd\u5b58\u4e2d\u2026')
    assert.equal(findById(pendingView, 'dsh-codex-loop-execution-model').props.disabled, true)
    findSaveButton(pendingView).props.onClick()
    assert.equal(form.mutateCalls.length, 1)

    if (accepted === false) form.publish(readySnapshot('host-model', 7, 2))
    pendingMutation.resolve(accepted)
    await pendingSave
    const finalView = renderer.render()
    const notice = findNotice(finalView)
    assert.ok(notice)
    if (accepted) {
      assert.match(notice.props.children, /\u4fdd\u5b58.*\u5373\u65f6\u751f\u6548/)
      assert.equal(findById(finalView, 'dsh-codex-loop-execution-model').props.value, 'new-model')
      assert.equal(findById(finalView, 'dsh-codex-loop-review-max-rounds').props.value, '5')
    } else {
      assert.match(notice.props.children, /\u4fdd\u5b58\u5931\u8d25/)
      assert.equal(findById(finalView, 'dsh-codex-loop-execution-model').props.value, 'host-model')
      assert.equal(findById(finalView, 'dsh-codex-loop-review-max-rounds').props.value, '7')
    }
    assert.equal(findSaveButton(finalView).props.disabled, false)
  }
})

test('save catches synchronous throws and rejected mutate promises, then unlocks', async () => {
  for (const mutateImpl of [
    () => { throw new Error('sync failure') },
    () => Promise.reject(new Error('async failure')),
  ]) {
    const harness = createHookReact()
    const client = await loadClient(harness.React)
    const form = new HarnessForm(readySnapshot(), mutateImpl)
    const renderer = createPageRenderer(client, form, harness)
    const initial = renderer.render()
    findById(initial, 'dsh-codex-loop-execution-model').props.onChange({ target: { value: 'new-model' } })
    const dirty = renderer.render()
    const pendingSave = findSaveButton(dirty).props.onClick()

    await pendingSave
    const finalView = renderer.render()
    assert.match(findNotice(finalView).props.children, /\u4fdd\u5b58\u5931\u8d25.*failure/)
    assert.equal(findSaveButton(finalView).props.disabled, false)
    assert.equal(findById(finalView, 'dsh-codex-loop-execution-model').props.disabled, false)
  }
})
