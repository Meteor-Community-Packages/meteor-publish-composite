// Test doubles for driving Publication without Mongo or DDP: reactive fake
// collections whose observers are counted, a recording stand-in for Meteor's
// publish handler context, promise gates, and an object graph walker.

// Everything these tests wait for is a promise reaction, so a few macrotask
// turns run all work that is not held back by a gate.
const tick = () => new Promise(resolve => setImmediate(resolve))

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await tick()
}

const createGate = () => {
  let open
  const promise = new Promise(resolve => { open = resolve })
  return { promise, open }
}

// Counts the observers the fake collections hand out.
const createObserverRegistry = () => ({ live: new Set(), started: 0 })

// A collection whose cursors behave like Meteor's: observe() reports the
// matching documents as added before it returns, then reports live changes
// until its handle is stopped. Like Meteor, it hands every callback its own
// copy of a document; `onDeliver` sees each copy.
class FakeCollection {
  constructor (name, registry) {
    this.name = name
    this.registry = registry
    this.docs = new Map()
    this.observers = new Set()
    this.onDeliver = undefined
  }

  _copy (doc) {
    const copy = { ...doc }
    if (this.onDeliver) this.onDeliver(copy)
    return copy
  }

  // `sync` makes observe() return its handle directly, as Meteor 2 does;
  // otherwise it returns a promise, as Meteor 3 does. `observeGate` holds that
  // promise back. `project` picks what the cursor reports of a document, as a
  // `fields` option does.
  find (matches = () => true, { sync = false, observeGate, project = doc => doc } = {}) {
    const start = (callbacks) => {
      const observer = { matches, callbacks, project }
      const handle = {
        stop: () => {
          this.observers.delete(observer)
          this.registry.live.delete(handle)
        }
      }
      this.observers.add(observer)
      this.registry.live.add(handle)
      this.registry.started += 1
      for (const doc of [...this.docs.values()]) {
        if (matches(doc)) callbacks.added(this._copy(project(doc)))
      }
      return handle
    }

    return {
      _getCollectionName: () => this.name,
      observe: (callbacks) => {
        if (sync) return start(callbacks)
        return (async () => {
          if (observeGate) await observeGate.promise
          return start(callbacks)
        })()
      }
    }
  }

  insert (doc) {
    this.docs.set(doc._id, doc)
    this._notify(undefined, doc)
  }

  update (id, fields) {
    const oldDoc = this.docs.get(id)
    const newDoc = { ...oldDoc, ...fields }
    this.docs.set(id, newDoc)
    this._notify(oldDoc, newDoc)
  }

  remove (id) {
    const oldDoc = this.docs.get(id)
    this.docs.delete(id)
    this._notify(oldDoc, undefined)
  }

  _notify (oldDoc, newDoc) {
    for (const observer of [...this.observers]) {
      if (!this.observers.has(observer)) continue
      const matched = !!oldDoc && observer.matches(oldDoc)
      const matches = !!newDoc && observer.matches(newDoc)
      const report = doc => this._copy(observer.project(doc))
      if (matched && matches) observer.callbacks.changed(report(newDoc), report(oldDoc))
      else if (matches) observer.callbacks.added(report(newDoc))
      else if (matched) observer.callbacks.removed(report(oldDoc))
    }
  }
}

// Stands in for the `this` of a publish handler and keeps the documents a
// client would hold. Meteor throws when a publication changes or removes a
// document it never added; those are collected in `violations`, as is a
// document that is added while the client already holds it.
const createClient = () => {
  const collections = new Map()
  const messages = []
  const violations = []
  const stopCallbacks = []
  const state = { ready: false, stopped: false, error: undefined }
  const docsOf = (name) => {
    if (!collections.has(name)) collections.set(name, new Map())
    return collections.get(name)
  }
  const stop = () => {
    if (state.stopped) return
    state.stopped = true
    for (const callback of stopCallbacks.splice(0)) callback()
  }

  const meteorSub = {
    added (collectionName, id, fields) {
      if (state.stopped) return
      messages.push(['added', collectionName, id])
      if (docsOf(collectionName).has(id)) {
        violations.push(`added known ${collectionName}:${id}`)
      }
      docsOf(collectionName).set(id, { ...fields })
    },
    changed (collectionName, id, fields) {
      if (state.stopped) return
      messages.push(['changed', collectionName, id])
      const doc = docsOf(collectionName).get(id)
      if (!doc) {
        violations.push(`changed unknown ${collectionName}:${id}`)
        return
      }
      // A field changed to undefined is cleared, as a DDP client does
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) delete doc[key]
        else doc[key] = value
      }
    },
    removed (collectionName, id) {
      if (state.stopped) return
      messages.push(['removed', collectionName, id])
      if (!docsOf(collectionName).delete(id)) {
        violations.push(`removed unknown ${collectionName}:${id}`)
      }
    },
    onStop (callback) {
      if (state.stopped) callback()
      else stopCallbacks.push(callback)
    },
    ready () {
      if (state.stopped) return
      messages.push(['ready'])
      state.ready = true
    },
    stop,
    error (error) {
      state.error = error
      stop()
    }
  }

  return {
    meteorSub,
    messages,
    violations,
    state,
    ids: name => [...docsOf(name).keys()].sort(),
    get: (name, id) => docsOf(name).get(id),
    count: () => [...collections.values()].reduce((total, docs) => total + docs.size, 0)
  }
}

// Every object reachable from `root` through properties, array items and
// Map/Set entries. Promises are counted but not entered. This is what the
// garbage collector cannot free while `root` is alive, minus what only
// closures hold on to.
const reachableFrom = (root, { skip = [] } = {}) => {
  const skipped = new Set(skip)
  const found = new Set()
  const queue = [root]
  while (queue.length) {
    const value = queue.pop()
    if (value === null || typeof value !== 'object') continue
    if (found.has(value) || skipped.has(value)) continue
    found.add(value)
    if (value instanceof Promise) continue
    if (value instanceof Map) {
      for (const [key, item] of value) queue.push(key, item)
    } else if (value instanceof Set) {
      for (const item of value) queue.push(item)
    } else {
      for (const key of Object.keys(value)) queue.push(value[key])
    }
  }
  return found
}

// tests/server.js turns debug logging on for the whole run. A test that
// handles thousands of events would print some hundred thousand lines.
// Runs `check` again until it stops throwing. For tests that wait for a change
// in a real database to be published: how long that takes depends on the
// machine, so a fixed pause is either too short or needlessly long.
const eventually = async (check, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      return check()
    } catch (error) {
      if (Date.now() > deadline) throw error
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
}

const withoutLogging = fn => async function (...args) {
  /* eslint-disable no-console */
  const log = console.log
  console.log = () => {}
  try {
    return await fn.apply(this, args)
  } finally {
    console.log = log
  }
  /* eslint-enable no-console */
}

export {
  FakeCollection,
  createClient,
  createGate,
  createObserverRegistry,
  eventually,
  flush,
  reachableFrom,
  tick,
  withoutLogging
}
