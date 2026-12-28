/* global MongoInternals, describe, it, before, after, beforeEach, afterEach */
import { Meteor } from 'meteor/meteor'
import { Mongo } from 'meteor/mongo'
import { DDP } from 'meteor/ddp-client'
import assert from 'assert'
import { publishComposite } from 'meteor/reywood:publish-composite'
import { Posts, Comments } from './common'
import { createGate } from './fakes'
import Publication from '../lib/publication'
import Subscription from '../lib/subscription'

// Regression tests for orphaned child observers.
//
// Republishes are triggered from the parent's observe callbacks without being
// awaited. On Meteor 3 cursor.observe() is async, so two parent changes that
// arrive while a child's previous observe() is still pending used to run two
// publish() cycles concurrently: the second found no observeHandle to stop,
// started another observer, and whichever resolved last won the slot — the
// other handle was never stopped. The same happened when the subscription
// stopped during an in-flight republish. An orphaned observer keeps its
// callbacks (and through them the subscription and the DDP session) reachable
// for the life of the process.
//
// A deliberately slow child find() widens the window so the overlap is
// deterministic. Handles are counted at MongoConnection#_observeChanges, the
// layer every server cursor.observe()/observeChanges() goes through.

const CHILD_FIND_DELAY_MS = 60
const PARENT_UPDATE_GAP_MS = 15
const RAPID_UPDATES = 6
const SETTLE_MS = 400
const READY_TIMEOUT_MS = 8000
const POST_ID = 'orphanTestPost'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const waitUntil = async (predicate, label) => {
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${typeof label === 'function' ? label() : label}`)
    }
    await sleep(10)
  }
}

// Counts observe handles at MongoConnection#_observeChanges, which returns the
// handle directly on Meteor 2 and a promise for it on Meteor 3.
const live = new Set()
const observers = { started: 0 }
let mongo
let originalObserveChanges

const trackObservers = () => {
  mongo = MongoInternals.defaultRemoteCollectionDriver().mongo
  originalObserveChanges = mongo._observeChanges
  const track = (handle) => {
    live.add(handle)
    const stop = handle.stop
    handle.stop = function (...stopArgs) {
      live.delete(handle)
      return stop.apply(this, stopArgs)
    }
    return handle
  }
  mongo._observeChanges = function (...args) {
    observers.started += 1
    const handle = originalObserveChanges.apply(this, args)
    return handle && typeof handle.then === 'function' ? handle.then(track) : track(handle)
  }
}

const untrackObservers = () => {
  mongo._observeChanges = originalObserveChanges
}

publishComposite('orphanTest.postWithComments', function (postId) {
  return {
    find () { return Posts.find({ _id: postId }) },
    children: [{
      async find (post) {
        await sleep(CHILD_FIND_DELAY_MS)
        return Comments.find({ postId: post._id })
      }
    }]
  }
})

describe('publishComposite — child observers are never orphaned', function () {
  this.timeout(30000)

  let connection

  before(() => {
    trackObservers()
    connection = DDP.connect(Meteor.absoluteUrl())
  })

  after(() => {
    connection.disconnect()
    untrackObservers()
  })

  beforeEach(async () => {
    await Posts.removeAsync({ _id: POST_ID })
    await Comments.removeAsync({ postId: POST_ID })
    await Posts.insertAsync({ _id: POST_ID, title: 'orphan test', author: 'nobody', score: 0 })
    await Comments.insertAsync({ postId: POST_ID, text: 'first', author: 'nobody' })
    live.clear()
  })

  afterEach(async () => {
    await Posts.removeAsync({ _id: POST_ID })
    await Comments.removeAsync({ postId: POST_ID })
  })

  it('stops every observer after rapid parent changes and an unsubscribe', async () => {
    const handle = connection.subscribe('orphanTest.postWithComments', POST_ID)
    await waitUntil(() => handle.ready(), 'subscription ready')
    await sleep(SETTLE_MS)

    for (let i = 1; i <= RAPID_UPDATES; i += 1) {
      await Posts.updateAsync(POST_ID, { $set: { score: i } })
      await sleep(PARENT_UPDATE_GAP_MS)
    }
    await sleep(CHILD_FIND_DELAY_MS * (RAPID_UPDATES + 2) + SETTLE_MS)

    handle.stop()
    await sleep(CHILD_FIND_DELAY_MS * 2 + SETTLE_MS)

    assert.strictEqual(live.size, 0, `${live.size} observer(s) left running`)
  })

  it('stops the observer when the subscription stops during an in-flight republish', async () => {
    const handle = connection.subscribe('orphanTest.postWithComments', POST_ID)
    await waitUntil(() => handle.ready(), 'subscription ready')
    await sleep(SETTLE_MS)

    await Posts.updateAsync(POST_ID, { $set: { score: 42 } })
    await sleep(PARENT_UPDATE_GAP_MS)
    handle.stop()
    await sleep(CHILD_FIND_DELAY_MS * 3 + SETTLE_MS)

    assert.strictEqual(live.size, 0, `${live.size} observer(s) left running`)
  })
})

// A sorted and limited parent cursor, where a document leaves the result set
// when a newer one arrives and comes back when that one is removed. Writes go
// through a method on the subscribing connection: its callback runs after the
// write fence, so by then the publication's observers have reported the write.
const WINDOW = 10
const Receipts = new Mongo.Collection('observerTestReceipts')
const Shops = new Mongo.Collection('observerTestShops')
const Files = new Mongo.Collection('observerTestFiles')
const windowCollections = { receipts: Receipts, shops: Shops, files: Files }
// Receipts whose files find() waits for a gate, and those whose find() started
const blockedReceipts = new Map()
const startedFileFinds = new Set()
// The publish handler context of the latest subscription
const windowSubscriptions = { latest: undefined }

publishComposite('orphanTest.latestReceipts', function () {
  windowSubscriptions.latest = this
  return {
    find () {
      return Receipts.find({}, { sort: { createdAt: -1, _id: -1 }, limit: WINDOW })
    },
    children: [
      {
        find (receipt) { return Shops.find({ _id: receipt.shopId }) }
      },
      {
        async find (receipt) {
          startedFileFinds.add(receipt._id)
          const gate = blockedReceipts.get(receipt._id)
          if (gate) await gate.promise
          return Files.find({ itemId: receipt._id, target: 'receipts' })
        }
      }
    ]
  }
})

Meteor.methods({
  async 'orphanTest.write' (name, operation, ...args) {
    return windowCollections[name][`${operation}Async`](...args)
  },
  'orphanTest.sync' () {}
})

describe('publishComposite — a sorted and limited parent cursor', function () {
  this.timeout(30000)

  // one for the receipts, two for the children of each receipt in the window
  const STEADY_OBSERVERS = 1 + WINDOW * 2
  let connection
  let published
  let handles

  const call = (name, ...args) => new Promise((resolve, reject) => {
    connection.apply(name, args, (error, result) => error ? reject(error) : resolve(result))
  })
  const write = (...args) => call('orphanTest.write', ...args)
  const insertReceipt = async (id, fields) => {
    await write('files', 'insert', { _id: `file-${id}`, itemId: id, target: 'receipts' })
    await write('receipts', 'insert', { _id: id, ...fields })
  }
  const idsOf = name => published[name].find().fetch().map(doc => doc._id).sort()
  const state = () => `receipts ${JSON.stringify(idsOf('receipts'))}, ${live.size} observers`
  const subscribe = async () => {
    const handle = connection.subscribe('orphanTest.latestReceipts')
    handles.push(handle)
    await waitUntil(() => handle.ready(), 'subscription ready')
    assert.strictEqual(live.size, STEADY_OBSERVERS, 'observers once ready')
    return handle
  }

  before(() => {
    trackObservers()
    connection = DDP.connect(Meteor.absoluteUrl())
    published = {}
    for (const [name, collection] of Object.entries(windowCollections)) {
      published[name] = new Mongo.Collection(collection._name, { connection, defineMutationMethods: false })
    }
  })

  after(() => {
    connection.disconnect()
    untrackObservers()
  })

  beforeEach(async () => {
    await waitUntil(() => idsOf('receipts').length === 0, 'the previous subscription to be gone')
    blockedReceipts.clear()
    startedFileFinds.clear()
    handles = []
    for (const collection of Object.values(windowCollections)) await collection.removeAsync({})
    await Shops.insertAsync({ _id: 'shop0' })
    await Shops.insertAsync({ _id: 'shop1' })
    for (let i = 0; i < WINDOW; i += 1) {
      await Files.insertAsync({ _id: `file-receipt${i}`, itemId: `receipt${i}`, target: 'receipts' })
      await Receipts.insertAsync({ _id: `receipt${i}`, shopId: `shop${i % 2}`, createdAt: i })
    }
    live.clear()
  })

  afterEach(async () => {
    // a failed test must not leave its subscription to the next one
    for (const gate of blockedReceipts.values()) gate.open()
    for (const handle of handles) handle.stop()
    for (const collection of Object.values(windowCollections)) await collection.removeAsync({})
  })

  it('publishes a receipt that leaves and re-enters the window while its children are being published', async () => {
    const handle = await subscribe()
    const gate = createGate()
    blockedReceipts.set('A', gate)

    // A pushes receipt0 out of the window and blocks in its files find()
    await insertReceipt('A', { shopId: 'shop0', createdAt: 100, total: 1 })
    await waitUntil(() => startedFileFinds.has('A'), 'the files find() of A')
    // A leaves, B takes its place and leaves again, A comes back
    await write('receipts', 'remove', 'A')
    await insertReceipt('B', { shopId: 'shop1', createdAt: 101 })
    await write('receipts', 'remove', 'B')
    await write('receipts', 'insert', { _id: 'A', shopId: 'shop0', createdAt: 100, total: 2 })
    gate.open()

    const expected = ['A', ...Array.from({ length: WINDOW - 1 }, (_, i) => `receipt${i + 1}`)].sort()
    await waitUntil(
      () => JSON.stringify(idsOf('receipts')) === JSON.stringify(expected) && live.size === STEADY_OBSERVERS,
      () => `receipts ${JSON.stringify(expected)} and ${STEADY_OBSERVERS} observers, got ${state()}`
    )
    assert.strictEqual(published.receipts.findOne('A').total, 2)
    assert.ok(published.files.findOne('file-A'), 'the file of the re-added receipt is published')
    assert.ok(!published.files.findOne('file-B'), 'the file of the removed receipt is not published')
    assert.ok(!published.files.findOne('file-receipt0'), 'the file of the receipt outside the window is not published')

    // live updates still reach the client
    await write('files', 'update', 'file-A', { $set: { name: 'scan.pdf' } })
    await write('receipts', 'update', 'A', { $set: { total: 3 } })
    await waitUntil(
      () => (published.files.findOne('file-A') || {}).name === 'scan.pdf' && published.receipts.findOne('A').total === 3,
      'live updates of the re-added receipt'
    )

    handle.stop()
    await waitUntil(() => live.size === 0, () => `every observer to stop, ${live.size} left running`)
  })

  it('keeps the same observers while receipts move through the window', async () => {
    const handle = await subscribe()
    const replacements = 40

    for (let i = 0; i < replacements; i += 1) {
      await insertReceipt(`new${i}`, { shopId: `shop${i % 2}`, createdAt: 100 + i })
    }

    const expected = Array.from({ length: WINDOW }, (_, i) => `new${replacements - 1 - i}`).sort()
    await waitUntil(
      () => JSON.stringify(idsOf('receipts')) === JSON.stringify(expected) && live.size === STEADY_OBSERVERS,
      () => `receipts ${JSON.stringify(expected)} and ${STEADY_OBSERVERS} observers, got ${state()}`
    )
    assert.deepStrictEqual(idsOf('files'), expected.map(id => `file-${id}`).sort())

    handle.stop()
    await waitUntil(() => live.size === 0, () => `every observer to stop, ${live.size} left running`)
  })

  it('starts no observer for a child whose find() returns after the subscription stopped', async () => {
    const gate = createGate()
    blockedReceipts.set('receipt5', gate)
    handles.push(connection.subscribe('orphanTest.latestReceipts'))
    await waitUntil(() => startedFileFinds.has('receipt5'), 'the files find() of receipt5')

    // Meteor 3 handles no further message of a connection while its publish
    // handler is running, and keeps the session of a dropped connection for a
    // grace period. The server stops the subscription itself instead.
    windowSubscriptions.latest.stop()
    await waitUntil(() => live.size === 0, () => `every observer to stop, ${live.size} left running`)
    const started = observers.started

    gate.open()
    // anything the publication still does happens long before this round trip ends
    await call('orphanTest.sync')

    assert.strictEqual(observers.started, started, 'an observer was started after the subscription stopped')
    assert.strictEqual(live.size, 0, `${live.size} observer(s) left running`)
  })
})

// Deterministic variants driven by fake cursors: no Mongo, no timing.
describe('publishComposite — republish and unpublish with fake cursors', function () {
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const nullSubscription = () => new Subscription({ added () {}, changed () {}, removed () {} })

  it('starts no grandchild observer when unpublished while observe() delivers initial adds', async () => {
    const live = new Set()
    let openGate
    const gate = new Promise(resolve => { openGate = resolve })
    const cursor = (name, beforeResolve) => ({
      _getCollectionName: () => name,
      async observe (callbacks) {
        if (beforeResolve) await beforeResolve(callbacks)
        const handle = { stop () { live.delete(handle) } }
        live.add(handle)
        return handle
      }
    })
    const publication = new Publication(nullSubscription(), {
      find: () => cursor('comments', async (callbacks) => {
        await gate
        callbacks.added({ _id: 'c1' })
      }),
      children: [{ find: () => cursor('authors') }]
    })

    const publishing = publication.publish()
    await tick()
    publication.unpublish()
    openGate()
    await publishing
    await publication.awaitPromises()

    assert.strictEqual(live.size, 0, `${live.size} observer(s) left running`)
  })

  it('runs one republish for a burst of requests', async () => {
    let finds = 0
    const publication = new Publication(nullSubscription(), {
      find: async () => {
        finds += 1
        await tick()
        return { _getCollectionName: () => 'comments', async observe () { return { stop () {} } } }
      }
    })
    await publication.publish()
    finds = 0

    for (let i = 0; i < 5; i += 1) publication._republish()
    await publication.republishChain
    // the requests arrive before the queued cycle starts, so they share it
    assert.strictEqual(finds, 1, `${finds} republish cycles ran`)
  })

  it('stops the observer it replaces', async () => {
    const live = new Set()
    const publication = new Publication(nullSubscription(), {
      find: () => ({
        _getCollectionName: () => 'comments',
        async observe () {
          const handle = { stop () { live.delete(handle) } }
          live.add(handle)
          return handle
        }
      })
    })

    await publication.publish()
    await publication.publish()
    assert.strictEqual(live.size, 1, `${live.size} observers running`)

    publication.unpublish()
    assert.strictEqual(live.size, 0, `${live.size} observer(s) left running`)
  })
})
