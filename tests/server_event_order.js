/* global describe, it */
import { Meteor } from 'meteor/meteor'
import assert from 'assert'

import Publication from '../lib/publication'
import Subscription from '../lib/subscription'

// Regression tests for observer events that arrive while a document's 'added'
// is still publishing its children.
//
// The 'added' callback publishes the children before sending the document, and
// the observer does not wait for it. An observer that reports a change in that
// window (Meteor 3.5+'s change-stream driver reports every write as its own
// event) used to have the change dropped, because the subscription had not
// seen the document yet, so the client kept the stale insert. A 'removed' in
// the same window went out before the 'added' and left a ghost document.
//
// The cursors are fakes driven by each test, and a gated child find() holds the
// window open, so the ordering does not depend on the Mongo reactivity driver.

const tick = () => new Promise(resolve => setImmediate(resolve))

const createGate = () => {
  let open
  const promise = new Promise(resolve => { open = resolve })
  return { promise, open }
}

const fakeCursor = (collectionName, onObserve = () => {}) => ({
  _getCollectionName: () => collectionName,
  async observe (callbacks) {
    onObserve(callbacks)
    return { stop () {} }
  }
})

const recordingSubscription = () => {
  const messages = []
  const meteorSub = {
    added: (collectionName, id, fields) => messages.push(['added', collectionName, id, { ...fields }]),
    changed: (collectionName, id, fields) => messages.push(['changed', collectionName, id, { ...fields }]),
    removed: (collectionName, id) => messages.push(['removed', collectionName, id])
  }
  return { messages, subscription: new Subscription(meteorSub) }
}

const publishWithGatedChild = async () => {
  const gate = createGate()
  let callbacks
  const { messages, subscription } = recordingSubscription()
  const publication = new Publication(subscription, {
    find: () => fakeCursor('messages', (observeCallbacks) => { callbacks = observeCallbacks }),
    children: [{
      async find () {
        await gate.promise
        return fakeCursor('authors')
      }
    }]
  })
  await publication.publish()
  return { callbacks, gate, messages, publication }
}

describe('publishComposite — events while a document is being added', function () {
  it('sends a change that arrives before the document is published', async () => {
    const { callbacks, gate, messages, publication } = await publishWithGatedChild()

    callbacks.added({ _id: 'm1', text: '' })
    callbacks.changed({ _id: 'm1', text: 'hello' }, { _id: 'm1', text: '' })
    callbacks.changed({ _id: 'm1', text: 'hello world' }, { _id: 'm1', text: 'hello' })
    gate.open()
    await publication.awaitPromises()
    await tick()

    assert.deepStrictEqual(messages, [
      ['added', 'messages', 'm1', { _id: 'm1', text: '' }],
      ['changed', 'messages', 'm1', { text: 'hello' }],
      ['changed', 'messages', 'm1', { text: 'hello world' }]
    ])
  })

  it('removes a document only after it was added', async () => {
    const { callbacks, gate, messages, publication } = await publishWithGatedChild()

    callbacks.added({ _id: 'm2', text: 'bye' })
    callbacks.removed({ _id: 'm2', text: 'bye' })
    gate.open()
    await publication.awaitPromises()
    await tick()

    assert.deepStrictEqual(messages, [
      ['added', 'messages', 'm2', { _id: 'm2', text: 'bye' }],
      ['removed', 'messages', 'm2']
    ])
  })

  it('re-adds a document that was removed while it was being added', async () => {
    const { callbacks, gate, messages, publication } = await publishWithGatedChild()

    callbacks.added({ _id: 'm4', text: 'one' })
    callbacks.removed({ _id: 'm4', text: 'one' })
    callbacks.added({ _id: 'm4', text: 'two' })
    gate.open()
    await publication.awaitPromises()
    await tick()

    assert.deepStrictEqual(messages, [
      ['added', 'messages', 'm4', { _id: 'm4', text: 'one' }],
      ['removed', 'messages', 'm4'],
      ['added', 'messages', 'm4', { _id: 'm4', text: 'two' }]
    ])
  })

  it('keeps added, changed, removed and added in the order they were reported', async () => {
    const { callbacks, gate, messages, publication } = await publishWithGatedChild()

    callbacks.added({ _id: 'm5', text: 'one' })
    callbacks.changed({ _id: 'm5', text: 'two' }, { _id: 'm5', text: 'one' })
    callbacks.removed({ _id: 'm5', text: 'two' })
    callbacks.added({ _id: 'm5', text: 'three' })
    gate.open()
    await publication.awaitPromises()
    await tick()

    assert.deepStrictEqual(messages, [
      ['added', 'messages', 'm5', { _id: 'm5', text: 'one' }],
      ['changed', 'messages', 'm5', { text: 'two' }],
      ['removed', 'messages', 'm5'],
      ['added', 'messages', 'm5', { _id: 'm5', text: 'three' }]
    ])
  })

  it('sends a change that follows a removal and a re-add', async () => {
    const { callbacks, gate, messages, publication } = await publishWithGatedChild()

    callbacks.added({ _id: 'm6', text: 'one' })
    callbacks.removed({ _id: 'm6', text: 'one' })
    callbacks.added({ _id: 'm6', text: 'two' })
    callbacks.changed({ _id: 'm6', text: 'three' }, { _id: 'm6', text: 'two' })
    gate.open()
    await publication.awaitPromises()
    await tick()

    assert.deepStrictEqual(messages, [
      ['added', 'messages', 'm6', { _id: 'm6', text: 'one' }],
      ['removed', 'messages', 'm6'],
      ['added', 'messages', 'm6', { _id: 'm6', text: 'two' }],
      ['changed', 'messages', 'm6', { text: 'three' }]
    ])
  })

  it('does not hold back other documents while one is being added', async () => {
    const { callbacks, gate, messages, publication } = await publishWithGatedChild()

    callbacks.added({ _id: 'm7', text: 'blocked' })
    await tick()
    publication.childrenOptions = []
    callbacks.added({ _id: 'm8', text: 'free' })
    await tick()

    assert.deepStrictEqual(messages, [
      ['added', 'messages', 'm8', { _id: 'm8', text: 'free' }]
    ])

    gate.open()
    await publication.awaitPromises()
    await tick()
    assert.deepStrictEqual(messages.map(([type, , id]) => [type, id]), [['added', 'm8'], ['added', 'm7']])
  })

  it('still sends changes right away once the document is published', async () => {
    const { callbacks, gate, messages, publication } = await publishWithGatedChild()

    callbacks.added({ _id: 'm3', text: 'a' })
    gate.open()
    await publication.awaitPromises()
    await tick()
    callbacks.changed({ _id: 'm3', text: 'b' }, { _id: 'm3', text: 'a' })

    assert.deepStrictEqual(messages, [
      ['added', 'messages', 'm3', { _id: 'm3', text: 'a' }],
      ['changed', 'messages', 'm3', { text: 'b' }]
    ])
  })
})

describe('publishComposite — errors after the subscription is ready', function () {
  it('logs an error publishing the children of a later document', async () => {
    const { callbacks, gate, publication } = await publishWithGatedChild()
    gate.open()
    await publication.awaitPromises()

    const logged = []
    const originalDebug = Meteor._debug
    Meteor._debug = (...args) => logged.push(args)
    try {
      publication.childrenOptions = () => { throw new Error('children failed') }
      callbacks.added({ _id: 'm4', text: 'x' })
      await tick()
      await tick()
    } finally {
      Meteor._debug = originalDebug
    }

    assert.strictEqual(logged.length, 1)
    assert.strictEqual(logged[0][1].message, 'children failed')
  })
})
