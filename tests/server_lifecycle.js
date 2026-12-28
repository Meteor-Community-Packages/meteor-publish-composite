/* global describe, it */
import assert from 'assert'
import { Meteor } from 'meteor/meteor'
import { publishComposite } from 'meteor/reywood:publish-composite'

import Publication from '../lib/publication'
import Subscription from '../lib/subscription'
import { FakeCollection, createClient, createGate, createObserverRegistry, flush, tick, withoutLogging } from './fakes'

// Regression tests for the life cycle of child observers and the documents
// they publish, driven by fake cursors and explicit gates.
//
// The 'added' callback used to start right away while 'changed' and 'removed'
// waited for the work already queued for their document. A document that left
// the result set and came back while its children were still being published
// (a sorted and limited query does this) was therefore re-added before its
// removal ran: the late removal then took the document away for good, and the
// re-add republished children whose first publish() was still in flight, so
// one of the two observers was never stopped.

const WINDOW = 10

// receipts -> shops
//          -> files -> owners
//
// `fileGates` holds back the files find() of one receipt, `ownerGates` the
// owners find() of one file, and `ownerObserveGates` the owners observe().
const createScenario = ({ sync = false } = {}) => {
  const registry = createObserverRegistry()
  const receipts = new FakeCollection('receipts', registry)
  const shops = new FakeCollection('shops', registry)
  const files = new FakeCollection('files', registry)
  const owners = new FakeCollection('owners', registry)
  const client = createClient()
  const fileGates = new Map()
  const ownerGates = new Map()
  const ownerObserveGates = new Map()
  const finds = { files: [], owners: [] }

  const options = {
    find: () => receipts.find(undefined, { sync }),
    children: [
      { find: receipt => shops.find(shop => shop._id === receipt.shopId, { sync }) },
      {
        async find (receipt) {
          finds.files.push(receipt)
          const gate = fileGates.get(receipt._id)
          if (gate) await gate.promise
          return files.find(file => file.itemId === receipt._id && !file.hidden, { sync })
        },
        children: [{
          async find (file) {
            finds.owners.push(file)
            const gate = ownerGates.get(file._id)
            if (gate) await gate.promise
            return owners.find(owner => owner._id === file.ownerId, {
              sync,
              observeGate: ownerObserveGates.get(file._id)
            })
          }
        }]
      }
    ]
  }

  const insertReceipt = (id, fields = {}) => {
    files.insert({ _id: `file-${id}`, itemId: id, ownerId: 'owner0' })
    receipts.insert({ _id: id, shopId: 'shop0', ...fields })
  }
  const seed = (count = WINDOW) => {
    shops.insert({ _id: 'shop0' })
    shops.insert({ _id: 'shop1' })
    owners.insert({ _id: 'owner0' })
    owners.insert({ _id: 'owner1' })
    for (let i = 0; i < count; i += 1) insertReceipt(`receipt${i}`)
  }

  const publish = async () => {
    const publication = new Publication(new Subscription(client.meteorSub), options)
    await publication.publish()
    await publication.awaitPromises()
    await flush()
    return publication
  }

  // root observer, two child observers per receipt, one owner observer per file
  const observersFor = (receiptCount, fileCount = receiptCount) => 1 + receiptCount * 2 + fileCount

  return {
    client, fileGates, files, finds, insertReceipt, observersFor, options, ownerGates, ownerObserveGates, owners, publish, receipts, registry, seed, shops
  }
}

const cursorKinds = [
  { name: 'asynchronous cursors', sync: false },
  { name: 'synchronous cursors', sync: true }
]

cursorKinds.forEach(({ name, sync }) => {
  describe(`publishComposite — documents removed and re-added during child setup (${name})`, function () {
    it('publishes a document that leaves and re-enters the result set while its children are being published', async () => {
      const scenario = createScenario({ sync })
      const { client, files, receipts, registry } = scenario
      scenario.seed()
      const publication = await scenario.publish()
      assert.strictEqual(registry.live.size, scenario.observersFor(WINDOW))

      // A enters the ten document window and its files find() blocks
      scenario.fileGates.set('A', createGate())
      receipts.remove('receipt0')
      scenario.insertReceipt('A', { total: 1 })
      await flush()
      // A leaves, B takes its place and leaves again
      receipts.remove('A')
      scenario.insertReceipt('B')
      await flush()
      receipts.remove('B')
      // A comes back before its first child setup has finished
      receipts.insert({ _id: 'A', shopId: 'shop0', total: 2 })
      await flush()
      scenario.fileGates.get('A').open()
      await flush()

      const expected = ['A', ...Array.from({ length: WINDOW - 1 }, (_, i) => `receipt${i + 1}`)].sort()
      assert.deepStrictEqual(client.ids('receipts'), expected)
      assert.strictEqual(client.get('receipts', 'A').total, 2)
      assert.ok(client.get('files', 'file-A'), 'the file of the re-added receipt is published')
      assert.ok(!client.get('files', 'file-B'), 'the file of the removed receipt is not published')
      assert.strictEqual(registry.live.size, scenario.observersFor(WINDOW))

      // live updates still reach the client afterwards
      receipts.update('A', { total: 3 })
      files.update('file-A', { name: 'scan.pdf' })
      files.insert({ _id: 'file-A2', itemId: 'A', ownerId: 'owner1' })
      await flush()
      assert.strictEqual(client.get('receipts', 'A').total, 3)
      assert.strictEqual(client.get('files', 'file-A').name, 'scan.pdf')
      assert.ok(client.get('files', 'file-A2'))
      assert.ok(client.get('owners', 'owner1'))
      assert.strictEqual(registry.live.size, scenario.observersFor(WINDOW, WINDOW + 1))

      publication.unpublish()
      await flush()
      assert.strictEqual(registry.live.size, 0, `${registry.live.size} observer(s) left running`)
      assert.strictEqual(client.count(), 0)
      assert.deepStrictEqual(client.violations, [])
    })

    it('does not publish a document that was removed while its children were being published', async () => {
      const scenario = createScenario({ sync })
      const { client, receipts, registry } = scenario
      scenario.seed()
      const publication = await scenario.publish()

      scenario.fileGates.set('A', createGate())
      scenario.insertReceipt('A')
      await flush()
      receipts.remove('A')
      await flush()
      scenario.fileGates.get('A').open()
      await flush()

      assert.ok(!client.get('receipts', 'A'))
      assert.ok(!client.get('files', 'file-A'))
      assert.strictEqual(client.ids('receipts').length, WINDOW)
      assert.strictEqual(registry.live.size, scenario.observersFor(WINDOW))

      publication.unpublish()
      await flush()
      assert.strictEqual(registry.live.size, 0)
      assert.deepStrictEqual(client.violations, [])
    })

    it('applies every change that arrives while the children are being published', async () => {
      const scenario = createScenario({ sync })
      const { client, receipts, registry } = scenario
      scenario.seed(1)
      const publication = await scenario.publish()

      scenario.fileGates.set('A', createGate())
      scenario.insertReceipt('A', { shopId: 'shop0', total: 1 })
      await flush()
      receipts.update('A', { total: 2 })
      receipts.update('A', { total: 3 })
      receipts.update('A', { total: 4, shopId: 'shop1' })
      await flush()
      scenario.fileGates.get('A').open()
      await flush()

      assert.strictEqual(client.get('receipts', 'A').total, 4)
      assert.ok(client.get('shops', 'shop1'), 'the child of the latest version is published')
      assert.ok(client.get('files', 'file-A'))
      assert.strictEqual(scenario.finds.files[scenario.finds.files.length - 1].total, 4)
      assert.strictEqual(registry.live.size, scenario.observersFor(2))

      publication.unpublish()
      await flush()
      assert.strictEqual(registry.live.size, 0)
      assert.deepStrictEqual(client.violations, [])
    })

    it('keeps one observer per child through overlapping republishes', async () => {
      const scenario = createScenario({ sync })
      const { client, receipts, registry } = scenario
      scenario.seed(2)
      const publication = await scenario.publish()

      scenario.fileGates.set('receipt0', createGate())
      for (let i = 1; i <= 5; i += 1) {
        receipts.update('receipt0', { total: i })
        await flush()
      }
      scenario.fileGates.get('receipt0').open()
      await flush()

      assert.strictEqual(client.get('receipts', 'receipt0').total, 5)
      assert.strictEqual(scenario.finds.files[scenario.finds.files.length - 1].total, 5)
      assert.strictEqual(registry.live.size, scenario.observersFor(2))

      publication.unpublish()
      await flush()
      assert.strictEqual(registry.live.size, 0)
      assert.deepStrictEqual(client.violations, [])
    })

    it('does not let unrelated documents wait for a blocked one', async () => {
      const scenario = createScenario({ sync })
      const { client, receipts } = scenario
      scenario.seed(1)
      const publication = await scenario.publish()

      scenario.fileGates.set('A', createGate())
      scenario.insertReceipt('A')
      scenario.insertReceipt('B')
      receipts.update('receipt0', { total: 7 })
      await flush()

      assert.ok(!client.get('receipts', 'A'))
      assert.ok(client.get('receipts', 'B'))
      assert.ok(client.get('files', 'file-B'))
      assert.strictEqual(client.get('receipts', 'receipt0').total, 7)

      scenario.fileGates.get('A').open()
      await flush()
      assert.ok(client.get('receipts', 'A'))

      publication.unpublish()
      await flush()
      assert.strictEqual(scenario.registry.live.size, 0)
    })
  })

  describe(`publishComposite — stopping during child setup (${name})`, function () {
    it('creates no observer and sends nothing when stopped during a child find()', async () => {
      const scenario = createScenario({ sync })
      const { client, registry } = scenario
      scenario.seed(3)
      scenario.fileGates.set('receipt0', createGate())

      const publication = new Publication(new Subscription(client.meteorSub), scenario.options)
      const publishing = publication.publish()
      await flush()
      publication.unpublish()
      const started = registry.started
      const sent = client.messages.length

      scenario.fileGates.get('receipt0').open()
      await publishing
      await flush()

      assert.strictEqual(registry.started, started, 'an observer was created after the publication stopped')
      assert.strictEqual(registry.live.size, 0)
      assert.deepStrictEqual(client.messages.slice(sent), [], 'messages sent after the publication stopped')
      assert.strictEqual(client.count(), 0)
      assert.deepStrictEqual(client.violations, [])
    })

    it('stops an observer that is returned after the publication stopped', async () => {
      const scenario = createScenario({ sync: false })
      const { client, registry } = scenario
      scenario.seed(3)
      scenario.ownerObserveGates.set('file-receipt0', createGate())

      const publication = new Publication(new Subscription(client.meteorSub), scenario.options)
      const publishing = publication.publish()
      await flush()
      publication.unpublish()
      const sent = client.messages.length

      scenario.ownerObserveGates.get('file-receipt0').open()
      await publishing
      await flush()

      assert.strictEqual(registry.live.size, 0, `${registry.live.size} observer(s) left running`)
      assert.deepStrictEqual(client.messages.slice(sent), [], 'messages sent after the publication stopped')
      assert.strictEqual(client.count(), 0)
    })

    it('stops a grandchild observer that is returned after its ancestor was removed', async () => {
      const scenario = createScenario({ sync: false })
      const { client, receipts, registry } = scenario
      scenario.seed()
      const publication = await scenario.publish()

      scenario.ownerObserveGates.set('file-A', createGate())
      scenario.insertReceipt('A')
      await flush()
      assert.ok(client.get('receipts', 'A'), 'the receipt does not wait for its grandchildren')
      receipts.remove('A')
      await flush()
      scenario.ownerObserveGates.get('file-A').open()
      await flush()

      assert.strictEqual(registry.live.size, scenario.observersFor(WINDOW))
      assert.ok(!client.get('receipts', 'A'))
      assert.ok(!client.get('files', 'file-A'), 'the file of the removed receipt was published anyway')
      assert.deepStrictEqual(client.violations, [])

      publication.unpublish()
      await flush()
      assert.strictEqual(registry.live.size, 0)
      assert.strictEqual(client.count(), 0)
    })

    it('creates no grandchild observer when its ancestor was removed during the find()', async () => {
      const scenario = createScenario({ sync })
      const { client, receipts, registry } = scenario
      scenario.seed()
      const publication = await scenario.publish()

      scenario.ownerGates.set('file-A', createGate())
      scenario.insertReceipt('A')
      await flush()
      receipts.remove('A')
      await flush()
      const started = registry.started
      scenario.ownerGates.get('file-A').open()
      await flush()

      assert.strictEqual(registry.started, started, 'an observer was created for a removed document')
      assert.strictEqual(registry.live.size, scenario.observersFor(WINDOW))
      assert.ok(!client.get('files', 'file-A'), 'the file of the removed receipt was published anyway')

      publication.unpublish()
      await flush()
      assert.strictEqual(registry.live.size, 0)
    })

    it('runs no queued republish after the publication stopped', async () => {
      const scenario = createScenario({ sync })
      const { client, receipts, registry } = scenario
      scenario.seed(2)
      const publication = await scenario.publish()

      scenario.fileGates.set('receipt0', createGate())
      receipts.update('receipt0', { total: 1 })
      await flush()
      receipts.update('receipt0', { total: 2 })
      await flush()
      publication.unpublish()
      const started = registry.started

      scenario.fileGates.get('receipt0').open()
      await flush()

      assert.strictEqual(registry.started, started, 'an observer was created after the publication stopped')
      assert.strictEqual(registry.live.size, 0)
      assert.strictEqual(client.count(), 0)
      assert.deepStrictEqual(client.violations, [])
    })

    it('can be stopped more than once', async () => {
      const scenario = createScenario({ sync })
      scenario.seed(3)
      const publication = await scenario.publish()

      publication.unpublish()
      publication.unpublish()
      await flush()
      publication.unpublish()

      assert.strictEqual(scenario.registry.live.size, 0)
      assert.strictEqual(scenario.client.count(), 0)
      assert.deepStrictEqual(scenario.client.violations, [])
    })
  })
})

describe('publishComposite — observer ownership', function () {
  it('keeps one observer when two publish cycles overlap', async () => {
    const registry = createObserverRegistry()
    const posts = new FakeCollection('posts', registry)
    posts.insert({ _id: 'p1' })
    const client = createClient()
    const gate = createGate()
    const publication = new Publication(new Subscription(client.meteorSub), {
      async find () {
        await gate.promise
        return posts.find()
      }
    })

    const cycles = [publication.publish(), publication.publish()]
    gate.open()
    await Promise.all(cycles)
    await flush()

    assert.strictEqual(registry.live.size, 1, `${registry.live.size} observers running`)
    assert.deepStrictEqual(client.ids('posts'), ['p1'])

    publication.unpublish()
    await flush()
    assert.strictEqual(registry.live.size, 0, `${registry.live.size} observer(s) left running`)
    assert.deepStrictEqual(client.violations, [])
  })

  // files -> owners, published as the children of one receipt, so that the
  // files publication can be republished with a different cursor
  const publishFilesOf = async () => {
    const registry = createObserverRegistry()
    const receipts = new FakeCollection('receipts', registry)
    const files = new FakeCollection('files', registry)
    const owners = new FakeCollection('owners', registry)
    const client = createClient()
    const ownerGates = new Map()
    owners.insert({ _id: 'owner0' })
    files.insert({ _id: 'f1', ownerId: 'owner0' })
    receipts.insert({ _id: 'r1', fileIds: ['f1', 'f2'] })

    const publication = new Publication(new Subscription(client.meteorSub), {
      find: () => receipts.find(),
      children: [{
        find: receipt => files.find(file => receipt.fileIds.includes(file._id)),
        children: [{
          async find (file) {
            const gate = ownerGates.get(file._id)
            if (gate) await gate.promise
            return owners.find(owner => owner._id === file.ownerId)
          }
        }]
      }]
    })
    await publication.publish()
    await publication.awaitPromises()
    await flush()
    return { client, files, ownerGates, publication, receipts, registry }
  }

  it('ignores the events a replaced observer left queued', async () => {
    const { client, files, ownerGates, publication, receipts, registry } = await publishFilesOf()

    // f2 is added, removed and added again while its owner find() blocks...
    ownerGates.set('f2', createGate())
    files.insert({ _id: 'f2', ownerId: 'owner0' })
    await flush()
    files.remove('f2')
    files.insert({ _id: 'f2', ownerId: 'owner0', name: 'stale' })
    await flush()
    // ...and then the receipt stops referring to it, which replaces the cursor
    receipts.update('r1', { fileIds: ['f1'] })
    await flush()
    ownerGates.get('f2').open()
    await flush()

    assert.deepStrictEqual(client.ids('files'), ['f1'])
    // receipts, files of r1, owner of f1
    assert.strictEqual(registry.live.size, 3)

    publication.unpublish()
    await flush()
    assert.strictEqual(registry.live.size, 0)
    assert.strictEqual(client.count(), 0)
    assert.deepStrictEqual(client.violations, [])
  })

  it('keeps a document that the replacing observer reports again', async () => {
    const { client, files, ownerGates, publication, receipts, registry } = await publishFilesOf()

    ownerGates.set('f2', createGate())
    files.insert({ _id: 'f2', ownerId: 'owner0', name: 'first' })
    await flush()
    files.remove('f2')
    files.insert({ _id: 'f2', ownerId: 'owner0', name: 'latest' })
    await flush()
    receipts.update('r1', { total: 1 })
    await flush()
    ownerGates.get('f2').open()
    await flush()

    assert.deepStrictEqual(client.ids('files'), ['f1', 'f2'])
    assert.strictEqual(client.get('files', 'f2').name, 'latest')
    assert.strictEqual(client.messages.filter(([type, , id]) => type === 'added' && id === 'f2').length, 1)
    // receipts, files of r1, owners of f1 and f2
    assert.strictEqual(registry.live.size, 4)

    publication.unpublish()
    await flush()
    assert.strictEqual(registry.live.size, 0)
    assert.deepStrictEqual(client.violations, [])
  })
})

describe('publishComposite — shared documents', function () {
  // receipts -> shops -> owners; `gates` holds back the owners find() of the
  // shop published for one receipt
  const createSharedScenario = () => {
    const registry = createObserverRegistry()
    const receipts = new FakeCollection('receipts', registry)
    const shops = new FakeCollection('shops', registry)
    const owners = new FakeCollection('owners', registry)
    const client = createClient()
    const subscription = new Subscription(client.meteorSub)
    const gates = new Map()
    owners.insert({ _id: 'owner0' })
    shops.insert({ _id: 'shop0', ownerId: 'owner0' })

    const publication = new Publication(subscription, {
      find: () => receipts.find(),
      children: [{
        find: receipt => shops.find(shop => shop._id === receipt.shopId),
        children: [{
          async find (shop, receipt) {
            const gate = gates.get(receipt._id)
            if (gate) await gate.promise
            return owners.find(owner => owner._id === shop.ownerId)
          }
        }]
      }]
    })
    return { client, gates, publication, receipts, registry, subscription }
  }

  it('keeps a shared child until its last parent is removed', async () => {
    const { client, publication, receipts, registry, subscription } = createSharedScenario()
    receipts.insert({ _id: 'r1', shopId: 'shop0' })
    receipts.insert({ _id: 'r2', shopId: 'shop0' })
    await publication.publish()
    await publication.awaitPromises()
    await flush()
    assert.deepStrictEqual(client.ids('shops'), ['shop0'])
    assert.strictEqual(client.messages.filter(([type, name]) => type === 'added' && name === 'shops').length, 1)

    receipts.remove('r1')
    await flush()
    assert.deepStrictEqual(client.ids('shops'), ['shop0'])
    assert.deepStrictEqual(client.ids('owners'), ['owner0'])

    receipts.remove('r2')
    await flush()
    assert.deepStrictEqual(client.ids('shops'), [])
    assert.deepStrictEqual(client.ids('owners'), [])
    // only the receipts observer is left
    assert.strictEqual(registry.live.size, 1)
    assert.deepStrictEqual(Object.keys(subscription.refCounter.heap), [])
    assert.deepStrictEqual(client.violations, [])
  })

  it('does not release another parent\'s reference when a document is removed before it was published', async () => {
    const { client, gates, publication, receipts, subscription } = createSharedScenario()
    receipts.insert({ _id: 'r1', shopId: 'shop0' })
    await publication.publish()
    await publication.awaitPromises()
    await flush()

    // r2 refers to the same shop, but its copy is still waiting for its children
    gates.set('r2', createGate())
    receipts.insert({ _id: 'r2', shopId: 'shop0' })
    await flush()
    receipts.remove('r2')
    await flush()
    assert.deepStrictEqual(client.ids('shops'), ['shop0'], 'the shop r1 still refers to was removed')

    gates.get('r2').open()
    await flush()
    assert.deepStrictEqual(client.ids('shops'), ['shop0'])
    assert.strictEqual(client.messages.filter(([type, name]) => type === 'removed' && name === 'shops').length, 0)

    receipts.remove('r1')
    await flush()
    assert.deepStrictEqual(client.ids('shops'), [])
    assert.deepStrictEqual(Object.keys(subscription.refCounter.heap), [])
    assert.deepStrictEqual(client.violations, [])
  })
})

describe('publishComposite — failing child publications', function () {
  it('keeps handling a document after one of its events failed', async () => {
    const scenario = createScenario()
    const { client, receipts, registry } = scenario
    scenario.seed(1)
    let failing = true
    const findFiles = scenario.options.children[1].find
    scenario.options.children[1].find = (receipt) => {
      if (failing && receipt._id === 'A') throw new Error('files find() failed')
      return findFiles(receipt)
    }
    const unhandled = []
    const onUnhandled = error => unhandled.push(error)
    process.on('unhandledRejection', onUnhandled)

    try {
      const publication = await scenario.publish()
      scenario.insertReceipt('A', { total: 1 })
      await flush()
      assert.ok(!client.get('receipts', 'A'), 'a document whose children failed is not published')

      failing = false
      receipts.remove('A')
      receipts.insert({ _id: 'A', shopId: 'shop0', total: 2 })
      await flush()
      assert.strictEqual(client.get('receipts', 'A').total, 2)
      assert.ok(client.get('files', 'file-A'))
      assert.strictEqual(registry.live.size, scenario.observersFor(2))

      publication.unpublish()
      await flush()
      assert.strictEqual(registry.live.size, 0)
      assert.deepStrictEqual(client.violations, [])
      assert.deepStrictEqual(unhandled, [])
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
    }
  })

  it('reports a failure of the initial child publications to whoever waits for them', async () => {
    const scenario = createScenario()
    scenario.seed(2)
    scenario.options.children[1].children[0].find = () => { throw new Error('owners find() failed') }

    const publication = new Publication(new Subscription(scenario.client.meteorSub), scenario.options)
    await publication.publish()
    await assert.rejects(() => publication.awaitPromises(), /owners find\(\) failed/)

    publication.unpublish()
    await flush()
    assert.strictEqual(scenario.registry.live.size, 0)
  })
})

// The publish handler itself, called the way Meteor calls it but with a fake
// subscription. `current` is the scenario of the running test.
let current
publishComposite('lifecycleTest.receipts', () => current.options)
publishComposite('lifecycleTest.two', () => [current.options, current.second])

const runHandler = (name, client) => {
  const handler = Meteor.server.publish_handlers[name]
  // Meteor reports a rejected handler through this.error(), which stops the subscription
  return Promise.resolve(handler.call(client.meteorSub)).catch(error => client.meteorSub.error(error))
}

describe('publishComposite — publish handler', function () {
  it('signals ready only after nested asynchronous children have published', async () => {
    current = createScenario()
    const { client } = current
    current.seed(3)
    current.ownerGates.set('file-receipt1', createGate())

    const running = runHandler('lifecycleTest.receipts', client)
    await flush()
    assert.strictEqual(client.state.ready, false, 'ready was signalled while a grandchild was still being published')

    current.ownerGates.get('file-receipt1').open()
    await running
    assert.strictEqual(client.state.ready, true)
    assert.deepStrictEqual(client.messages[client.messages.length - 1], ['ready'])
    assert.deepStrictEqual(client.ids('files'), ['file-receipt0', 'file-receipt1', 'file-receipt2'])
    assert.deepStrictEqual(client.ids('owners'), ['owner0'])

    client.meteorSub.stop()
    await flush()
    assert.strictEqual(current.registry.live.size, 0)
  })

  it('fails the subscription when an initial child publication fails', async () => {
    current = createScenario()
    const { client } = current
    current.seed(2)
    current.options.children[1].children[0].find = () => { throw new Error('owners find() failed') }

    await runHandler('lifecycleTest.receipts', client)
    await flush()

    assert.strictEqual(client.state.ready, false)
    assert.ok(/owners find\(\) failed/.test(String(client.state.error)))
    assert.strictEqual(current.registry.live.size, 0)
  })

  it('creates no observer when the subscription stops during the root find()', async () => {
    current = createScenario()
    const { client, receipts } = current
    current.seed(2)
    const gate = createGate()
    current.options.find = async () => {
      await gate.promise
      return receipts.find()
    }

    const running = runHandler('lifecycleTest.receipts', client)
    await flush()
    client.meteorSub.stop()
    gate.open()
    await running
    await flush()

    assert.strictEqual(current.registry.started, 0, 'an observer was created after the subscription stopped')
    assert.strictEqual(current.registry.live.size, 0)
    assert.strictEqual(client.state.ready, false)
  })

  it('stops the publications already running when a later one fails to start', async () => {
    current = createScenario()
    const { client } = current
    current.seed(2)
    current.second = { find () { throw new Error('second find() failed') } }

    await runHandler('lifecycleTest.two', client)
    await flush()

    assert.ok(/second find\(\) failed/.test(String(client.state.error)))
    assert.strictEqual(current.registry.live.size, 0, `${current.registry.live.size} observer(s) left running`)
  })

  it('starts no further publication once the subscription has stopped', async () => {
    current = createScenario()
    const { client, receipts, shops } = current
    current.seed(2)
    const gate = createGate()
    let secondFinds = 0
    current.options.find = async () => {
      await gate.promise
      return receipts.find()
    }
    current.second = {
      find () {
        secondFinds += 1
        return shops.find()
      }
    }

    const running = runHandler('lifecycleTest.two', client)
    await flush()
    client.meteorSub.stop()
    gate.open()
    await running
    await flush()

    assert.strictEqual(secondFinds, 0, 'a publication was started after the subscription stopped')
    assert.strictEqual(current.registry.live.size, 0)
  })
})

// Random writes, gates and pauses, replayed from a seed. Whatever the
// interleaving, the client must end up with exactly what the cursors select,
// and every observer must be accounted for.
describe('publishComposite — random interleavings', function () {
  this.timeout(60000)
  const SEEDS = 300

  // mulberry32
  const createRandom = (seed) => {
    let state = seed
    return () => {
      state = (state + 0x6D2B79F5) | 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }

  const receiptIds = ['r0', 'r1', 'r2', 'r3']
  const fileIds = ['f0', 'f1', 'f2', 'f3', 'f4', 'f5']
  const shopIds = ['s0', 's1', 's2']
  const ownerIds = ['o0', 'o1']

  // Returns what is wrong at the end of the run, if anything
  const run = async (seed) => {
    const random = createRandom(seed)
    const pick = list => list[Math.floor(random() * list.length)]
    const chance = probability => random() < probability
    const sync = chance(0.5)
    const registry = createObserverRegistry()
    const receipts = new FakeCollection('receipts', registry)
    const shops = new FakeCollection('shops', registry)
    const files = new FakeCollection('files', registry)
    const owners = new FakeCollection('owners', registry)
    const client = createClient()
    const gates = { files: new Map(), owners: new Map(), ownerObserve: new Map() }
    const closedGates = []
    const hold = (kind, id) => {
      const gate = createGate()
      gates[kind].set(id, gate)
      closedGates.push(() => {
        if (gates[kind].get(id) === gate) gates[kind].delete(id)
        gate.open()
      })
    }
    let version = 0
    const nextVersion = () => {
      version += 1
      return version
    }
    for (const id of shopIds) shops.insert({ _id: id, v: 0 })
    for (const id of ownerIds) owners.insert({ _id: id, v: 0 })

    const publication = new Publication(new Subscription(client.meteorSub), {
      find: () => receipts.find(undefined, { sync }),
      children: [
        { find: receipt => shops.find(shop => shop._id === receipt.shopId, { sync }) },
        {
          async find (receipt) {
            const gate = gates.files.get(receipt._id)
            if (gate) await gate.promise
            return files.find(file => file.itemId === receipt._id && !receipt.hidden.includes(file._id), { sync })
          },
          children: [{
            async find (file) {
              const gate = gates.owners.get(file._id)
              if (gate) await gate.promise
              return owners.find(owner => owner._id === file.ownerId, {
                sync,
                observeGate: sync ? undefined : gates.ownerObserve.get(file._id)
              })
            }
          }]
        }
      ]
    })

    const receiptFields = () => ({ shopId: pick(shopIds), hidden: chance(0.3) ? [pick(fileIds)] : [], v: nextVersion() })
    // a file always belongs to the same receipt
    const fileFields = id => ({ itemId: receiptIds[fileIds.indexOf(id) % receiptIds.length], ownerId: pick(ownerIds), v: nextVersion() })
    const writes = [
      () => {
        const id = pick(receiptIds)
        if (receipts.docs.has(id)) return
        if (chance(0.4)) hold('files', id)
        receipts.insert({ _id: id, ...receiptFields() })
      },
      () => {
        const id = pick(receiptIds)
        if (receipts.docs.has(id)) receipts.remove(id)
      },
      () => {
        const id = pick(receiptIds)
        if (!receipts.docs.has(id)) return
        if (chance(0.3)) hold('files', id)
        receipts.update(id, receiptFields())
      },
      () => {
        const id = pick(receiptIds)
        if (!receipts.docs.has(id)) return
        receipts.remove(id)
        if (chance(0.5)) hold('files', id)
        receipts.insert({ _id: id, ...receiptFields() })
      },
      () => {
        const id = pick(fileIds)
        if (files.docs.has(id)) return
        if (chance(0.4)) hold('owners', id)
        if (chance(0.2)) hold('ownerObserve', id)
        files.insert({ _id: id, ...fileFields(id) })
      },
      () => {
        const id = pick(fileIds)
        if (files.docs.has(id)) files.remove(id)
      },
      () => {
        const id = pick(fileIds)
        if (!files.docs.has(id)) return
        if (chance(0.3)) hold('owners', id)
        files.update(id, { ownerId: pick(ownerIds), v: nextVersion() })
      },
      () => {
        const id = pick(fileIds)
        if (!files.docs.has(id)) return
        files.remove(id)
        if (chance(0.5)) hold('owners', id)
        files.insert({ _id: id, ...fileFields(id) })
      }
    ]
    const steps = [
      ...writes,
      () => shops.update(pick(shopIds), { v: nextVersion() }),
      () => owners.update(pick(ownerIds), { v: nextVersion() }),
      () => {
        if (closedGates.length) closedGates.splice(Math.floor(random() * closedGates.length), 1)[0]()
      }
    ]

    for (let i = 0; i < 3; i += 1) pick(writes)()
    const publishing = publication.publish()
    for (let i = 10 + Math.floor(random() * 60); i > 0; i -= 1) {
      pick(steps)()
      const pause = random()
      if (pause < 0.3) await tick()
      else if (pause < 0.5) await flush()
    }
    for (const open of closedGates.splice(0)) open()
    await publishing
    await flush()
    await flush()

    const expected = { receipts: new Map(), shops: new Map(), files: new Map(), owners: new Map() }
    for (const receipt of receipts.docs.values()) {
      expected.receipts.set(receipt._id, receipt)
      expected.shops.set(receipt.shopId, shops.docs.get(receipt.shopId))
    }
    for (const file of files.docs.values()) {
      const receipt = receipts.docs.get(file.itemId)
      if (!receipt || receipt.hidden.includes(file._id)) continue
      expected.files.set(file._id, file)
      expected.owners.set(file.ownerId, owners.docs.get(file.ownerId))
    }

    const problems = []
    for (const [name, docs] of Object.entries(expected)) {
      const ids = [...docs.keys()].sort()
      if (JSON.stringify(client.ids(name)) !== JSON.stringify(ids)) {
        problems.push(`${name}: published ${client.ids(name)}, expected ${ids}`)
        continue
      }
      for (const [id, doc] of docs) {
        if (JSON.stringify(client.get(name, id)) !== JSON.stringify(doc)) {
          problems.push(`${name}:${id}: published ${JSON.stringify(client.get(name, id))}, expected ${JSON.stringify(doc)}`)
        }
      }
    }
    // the receipts, two children per receipt, the owner of each published file
    const observers = 1 + expected.receipts.size * 2 + expected.files.size
    if (registry.live.size !== observers) problems.push(`${registry.live.size} observers running, expected ${observers}`)
    if (publication.pendingDocWork.size) problems.push(`${publication.pendingDocWork.size} documents with pending work`)

    publication.unpublish()
    await flush()
    if (registry.live.size) problems.push(`${registry.live.size} observer(s) left running after the stop`)
    if (client.count()) problems.push(`${client.count()} document(s) left on the client after the stop`)
    problems.push(...client.violations)
    return problems
  }

  it('ends with the documents the cursors select and the observers they need', withoutLogging(async () => {
    const failures = []
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const problems = await run(seed)
      if (problems.length) failures.push(`seed ${seed}: ${problems.join('; ')}`)
    }
    assert.strictEqual(failures.length, 0, `${failures.length} of ${SEEDS} runs went wrong\n${failures.slice(0, 5).join('\n')}`)
  }))
})
