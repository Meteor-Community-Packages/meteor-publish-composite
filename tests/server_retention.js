/* global describe, it, WeakRef */
import assert from 'assert'

import Publication from '../lib/publication'
import Subscription from '../lib/subscription'
import { FakeCollection, createClient, createObserverRegistry, flush, reachableFrom, tick, withoutLogging } from './fakes'

// Regression tests for memory that grew with the number of documents that ever
// passed through a publication instead of the number currently published.
//
// A publication kept every child publication it ever created, stopped or not,
// and each of those kept the parent document it was created for. It also kept
// the promise of every 'added' it ever handled, and the subscription kept a
// reference count entry for every document it ever sent.
//
// The tests replace documents in a bounded result set many times and then
// measure what the root publication still holds on to. They walk the object
// graph instead of asking the garbage collector, so the result is the same on
// every run.

const REPLACEMENTS = 1000
const WINDOW = 10

// receipts -> shops
//          -> files -> owners
//
// `onDeliver` sees every copy of a receipt or a file that the publication is
// handed. By default they are collected in `delivered`.
const publishReceipts = async ({ onDeliver } = {}) => {
  const registry = createObserverRegistry()
  const receipts = new FakeCollection('receipts', registry)
  const shops = new FakeCollection('shops', registry)
  const files = new FakeCollection('files', registry)
  const owners = new FakeCollection('owners', registry)
  const client = createClient()
  const subscription = new Subscription(client.meteorSub)
  const delivered = { receipts: [], files: [] }
  receipts.onDeliver = onDeliver || (doc => delivered.receipts.push(doc))
  files.onDeliver = onDeliver || (doc => delivered.files.push(doc))

  for (let i = 0; i < 3; i += 1) shops.insert({ _id: `shop${i}` })
  for (let i = 0; i < 2; i += 1) owners.insert({ _id: `owner${i}` })

  const insertReceipt = (i) => {
    files.insert({ _id: `file${i}`, itemId: `receipt${i}`, ownerId: `owner${i % 2}` })
    receipts.insert({ _id: `receipt${i}`, shopId: `shop${i % 3}`, createdAt: i })
  }
  for (let i = 0; i < WINDOW; i += 1) insertReceipt(i)

  const publication = new Publication(subscription, {
    find: () => receipts.find(),
    children: [
      { find: receipt => shops.find(shop => shop._id === receipt.shopId) },
      {
        find: receipt => files.find(file => file.itemId === receipt._id),
        children: [{ find: file => owners.find(owner => owner._id === file.ownerId) }]
      }
    ]
  })
  await publication.publish()
  await publication.awaitPromises()
  await flush()

  const retained = () => {
    const objects = reachableFrom(publication, { skip: [client.meteorSub] })
    const publications = [...objects].filter(object => object instanceof Publication)
    return {
      // copies of receipts and files the publication can still reach
      receipts: delivered.receipts.filter(doc => objects.has(doc)),
      files: delivered.files.filter(doc => objects.has(doc)),
      publications: publications.length,
      stoppedPublications: publications.filter(pub => pub.stopped).length,
      promises: [...objects].filter(object => object instanceof Promise).length,
      refCounts: Object.keys(subscription.refCounter.heap).length,
      docHashes: Object.keys(subscription.docHash).length
    }
  }

  return { client, files, insertReceipt, publication, receipts, registry, retained }
}

// One observer and one publication for the receipts, two per receipt for its
// children, one per file for its owner.
const LIVE_PUBLICATIONS = 1 + WINDOW * 2 + WINDOW
// 10 receipts, 10 files, 3 shops and 2 owners
const LIVE_DOCUMENTS = WINDOW * 2 + 3 + 2

// Keeps ten receipts published while replacing the oldest one, a thousand times.
const replaceReceipts = async (scenario) => {
  for (let i = WINDOW; i < WINDOW + REPLACEMENTS; i += 1) {
    scenario.receipts.remove(`receipt${i - WINDOW}`)
    scenario.files.remove(`file${i - WINDOW}`)
    scenario.insertReceipt(i)
    await tick()
  }
  await flush()
}

const assertSteadyState = (scenario) => {
  assert.strictEqual(scenario.registry.live.size, LIVE_PUBLICATIONS, 'live observers')
  assert.strictEqual(scenario.client.ids('receipts').length, WINDOW, 'published receipts')
  assert.strictEqual(scenario.client.count(), LIVE_DOCUMENTS, 'published documents')
  assert.deepStrictEqual(scenario.client.violations, [])
}

describe('publishComposite — memory follows the live publication tree', function () {
  this.timeout(20000)

  it('releases the child publications and the document of a removed parent', withoutLogging(async () => {
    const scenario = await publishReceipts()
    await replaceReceipts(scenario)

    assertSteadyState(scenario)
    const retained = scenario.retained()
    assert.strictEqual(retained.stoppedPublications, 0, 'stopped publications still referenced')
    assert.strictEqual(retained.publications, LIVE_PUBLICATIONS, 'publications still referenced')
    const removed = retained.receipts.filter(doc => !scenario.receipts.docs.has(doc._id))
    assert.strictEqual(removed.length, 0, 'removed documents still referenced')
  }))

  it('does not keep the promises of documents it has finished adding', withoutLogging(async () => {
    const scenario = await publishReceipts()
    await replaceReceipts(scenario)

    assertSteadyState(scenario)
    const retained = scenario.retained()
    // each live publication holds the tail of its republish chain, nothing else
    assert.ok(retained.promises <= LIVE_PUBLICATIONS, `${retained.promises} promises still referenced`)
  }))

  it('forgets reference counts and hashes of documents that are no longer published', withoutLogging(async () => {
    const scenario = await publishReceipts()
    await replaceReceipts(scenario)

    assertSteadyState(scenario)
    const retained = scenario.retained()
    assert.strictEqual(retained.refCounts, LIVE_DOCUMENTS, 'reference count entries')
    assert.strictEqual(retained.docHashes, LIVE_DOCUMENTS, 'document hashes')

    scenario.publication.unpublish()
    await flush()
    const afterStop = scenario.retained()
    assert.strictEqual(scenario.registry.live.size, 0, 'live observers after stop')
    assert.strictEqual(scenario.client.count(), 0, 'published documents after stop')
    assert.strictEqual(afterStop.refCounts, 0, 'reference count entries after stop')
    assert.strictEqual(afterStop.docHashes, 0, 'document hashes after stop')
  }))

  it('releases grandchild publications when child documents are replaced', withoutLogging(async () => {
    const scenario = await publishReceipts()
    for (let i = 0; i < REPLACEMENTS; i += 1) {
      const receipt = i % WINDOW
      scenario.files.remove(i < WINDOW ? `file${receipt}` : `file${receipt}-${i - WINDOW}`)
      scenario.files.insert({ _id: `file${receipt}-${i}`, itemId: `receipt${receipt}`, ownerId: `owner${i % 2}` })
      await tick()
    }
    await flush()

    assertSteadyState(scenario)
    const retained = scenario.retained()
    assert.strictEqual(retained.stoppedPublications, 0, 'stopped publications still referenced')
    assert.strictEqual(retained.publications, LIVE_PUBLICATIONS, 'publications still referenced')
    const removed = retained.files.filter(doc => !scenario.files.docs.has(doc._id))
    assert.strictEqual(removed.length, 0, 'removed documents still referenced')
    assert.ok(retained.promises <= LIVE_PUBLICATIONS, `${retained.promises} promises still referenced`)
    assert.strictEqual(retained.refCounts, LIVE_DOCUMENTS, 'reference count entries')
  }))

  it('stays bounded when the same document is removed and re-added', withoutLogging(async () => {
    const scenario = await publishReceipts()
    for (let i = 1; i <= REPLACEMENTS; i += 1) {
      scenario.receipts.remove('receipt0')
      // every other round re-adds it before the removal has been dealt with
      if (i % 2) await tick()
      scenario.receipts.insert({ _id: 'receipt0', shopId: `shop${i % 3}`, round: i })
      await tick()
    }
    await flush()

    assertSteadyState(scenario)
    assert.strictEqual(scenario.client.get('receipts', 'receipt0').round, REPLACEMENTS)
    const retained = scenario.retained()
    assert.strictEqual(retained.stoppedPublications, 0, 'stopped publications still referenced')
    assert.strictEqual(retained.publications, LIVE_PUBLICATIONS, 'publications still referenced')
    const earlier = retained.receipts.filter(doc => doc._id === 'receipt0' && doc.round !== REPLACEMENTS)
    assert.strictEqual(earlier.length, 0, 'earlier versions of the document still referenced')
    assert.ok(retained.promises <= LIVE_PUBLICATIONS, `${retained.promises} promises still referenced`)
    assert.strictEqual(retained.refCounts, LIVE_DOCUMENTS, 'reference count entries')
  }))

  it('stays bounded when a parent changes repeatedly', withoutLogging(async () => {
    const scenario = await publishReceipts()
    for (let i = 0; i < REPLACEMENTS; i += 1) {
      scenario.receipts.update(`receipt${i % WINDOW}`, { shopId: `shop${i % 3}`, total: i })
      await tick()
    }
    await flush()

    assertSteadyState(scenario)
    const retained = scenario.retained()
    assert.strictEqual(retained.publications, LIVE_PUBLICATIONS, 'publications still referenced')
    // The subscription keeps the copy it sent first, updated in place, and
    // the child publications keep the latest one.
    assert.ok(retained.receipts.length <= WINDOW * 2, `${retained.receipts.length} versions of the receipts still referenced`)
    assert.ok(retained.promises <= LIVE_PUBLICATIONS, `${retained.promises} promises still referenced`)
    assert.strictEqual(retained.refCounts, LIVE_DOCUMENTS, 'reference count entries')
  }))

  // Supplementary evidence from the garbage collector itself. It only runs
  // when the server was started with --expose-gc, so that the suite does not
  // depend on collection timing by default.
  it('lets the garbage collector reclaim removed documents (needs --expose-gc)', withoutLogging(async function () {
    if (typeof global.gc !== 'function' || typeof WeakRef === 'undefined') {
      this.skip()
      return
    }
    const handedOut = []
    const scenario = await publishReceipts({
      onDeliver: doc => handedOut.push({ id: doc._id, ref: new WeakRef(doc) })
    })
    await replaceReceipts(scenario)

    for (let i = 0; i < 3; i += 1) {
      global.gc()
      await tick()
    }

    assertSteadyState(scenario)
    const removed = handedOut.filter(({ id }) => !scenario.receipts.docs.has(id) && !scenario.files.docs.has(id))
    const alive = removed.filter(({ ref }) => ref.deref() !== undefined).length
    assert.ok(removed.length >= REPLACEMENTS * 2)
    // The engine may still hold the last few through its own caches. What
    // matters is that the number does not follow the number of replacements.
    assert.ok(alive <= WINDOW, `${alive} of ${removed.length} copies of removed documents are still alive`)
  }))
})
