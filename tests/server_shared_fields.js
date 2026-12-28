/* global describe, it */
import assert from 'assert'

import Publication from '../lib/publication'
import Subscription from '../lib/subscription'
import { FakeCollection, createClient, createObserverRegistry, flush } from './fakes'

// #217: what a client holds of a document is what the publications that
// currently publish it report for it. A field is cleared once none of them
// reports it any more, and a publication that stops publishing a document
// takes its values with it.

const pick = (...keys) => doc => Object.fromEntries(keys.filter(key => key in doc).map(key => [key, doc[key]]))
const messagesFor = (client, name) => client.messages.filter(([, collectionName]) => collectionName === name).map(([type]) => type)

// receipts -> shops. A receipt with `full` publishes the whole shop, the
// others only its name. `shopsOf` lets a receipt read its shop from another
// collection object, which stands for an observer that is behind or ahead.
const createScenario = () => {
  const registry = createObserverRegistry()
  const receipts = new FakeCollection('receipts', registry)
  const shops = new FakeCollection('shops', registry)
  const shopsOf = new Map()
  const client = createClient()
  const publication = new Publication(new Subscription(client.meteorSub), {
    find: () => receipts.find(),
    children: [{
      find: receipt => (shopsOf.get(receipt._id) || shops).find(shop => shop._id === receipt.shopId, {
        project: receipt.full ? undefined : pick('_id', 'name')
      })
    }]
  })
  const publish = async () => {
    await publication.publish()
    await publication.awaitPromises()
    await flush()
  }
  shops.insert({ _id: 'shop0', name: 'Corner shop', address: '1 High Street', phone: '555' })

  return { client, publication, publish, receipts, registry, shops, shopsOf }
}

describe('publishComposite — fields of published documents', function () {
  it('clears the fields a child no longer returns after its parent changed', async () => {
    const { client, publication, publish, receipts } = createScenario()
    receipts.insert({ _id: 'r1', shopId: 'shop0', full: true })
    await publish()
    assert.deepStrictEqual(client.get('shops', 'shop0'), { _id: 'shop0', name: 'Corner shop', address: '1 High Street', phone: '555' })

    // The child now publishes fewer fields of the same shop
    receipts.update('r1', { full: false })
    await flush()

    assert.deepStrictEqual(client.get('shops', 'shop0'), { _id: 'shop0', name: 'Corner shop' })
    assert.deepStrictEqual(client.violations, [])
    publication.unpublish()
  })

  it('sends the fields a child starts to return after its parent changed', async () => {
    const { client, publication, publish, receipts } = createScenario()
    receipts.insert({ _id: 'r1', shopId: 'shop0', full: false })
    await publish()
    assert.deepStrictEqual(client.get('shops', 'shop0'), { _id: 'shop0', name: 'Corner shop' })

    receipts.update('r1', { full: true })
    await flush()

    assert.deepStrictEqual(client.get('shops', 'shop0'), { _id: 'shop0', name: 'Corner shop', address: '1 High Street', phone: '555' })
    publication.unpublish()
  })

  it('keeps the fields another publication still publishes', async () => {
    const { client, publication, publish, receipts } = createScenario()
    receipts.insert({ _id: 'r1', shopId: 'shop0', full: true })
    receipts.insert({ _id: 'r2', shopId: 'shop0', full: true })
    await publish()
    client.messages.length = 0

    // r1 narrows its view of the shop; r2 still publishes all of it
    receipts.update('r1', { full: false })
    await flush()

    assert.deepStrictEqual(client.get('shops', 'shop0'), { _id: 'shop0', name: 'Corner shop', address: '1 High Street', phone: '555' })
    assert.deepStrictEqual(messagesFor(client, 'shops'), [])
    publication.unpublish()
  })

  it('clears the fields only a removed publication published', async () => {
    const { client, publication, publish, receipts } = createScenario()
    receipts.insert({ _id: 'r1', shopId: 'shop0', full: true })
    receipts.insert({ _id: 'r2', shopId: 'shop0', full: false })
    await publish()
    assert.deepStrictEqual(client.get('shops', 'shop0'), { _id: 'shop0', name: 'Corner shop', address: '1 High Street', phone: '555' })
    client.messages.length = 0

    receipts.remove('r1')
    await flush()
    assert.deepStrictEqual(client.get('shops', 'shop0'), { _id: 'shop0', name: 'Corner shop' })
    assert.deepStrictEqual(messagesFor(client, 'shops'), ['changed'])

    receipts.remove('r2')
    await flush()
    assert.deepStrictEqual(client.ids('shops'), [])
    assert.deepStrictEqual(client.violations, [])
    publication.unpublish()
  })

  it('adds a shared document once and sends the fields of a later publication as a change', async () => {
    const { client, publication, publish, receipts } = createScenario()
    receipts.insert({ _id: 'r1', shopId: 'shop0', full: false })
    await publish()
    receipts.insert({ _id: 'r2', shopId: 'shop0', full: true })
    await flush()

    assert.deepStrictEqual(messagesFor(client, 'shops'), ['added', 'changed'])
    assert.deepStrictEqual(client.get('shops', 'shop0'), { _id: 'shop0', name: 'Corner shop', address: '1 High Street', phone: '555' })
    publication.unpublish()
  })

  it('sends a change that two publications report only once', async () => {
    const { client, publication, publish, receipts, shops } = createScenario()
    receipts.insert({ _id: 'r1', shopId: 'shop0', full: true })
    receipts.insert({ _id: 'r2', shopId: 'shop0', full: true })
    await publish()
    client.messages.length = 0

    shops.update('shop0', { phone: '777' })
    await flush()

    assert.deepStrictEqual(messagesFor(client, 'shops'), ['changed'])
    assert.strictEqual(client.get('shops', 'shop0').phone, '777')
    publication.unpublish()
  })

  it('does not keep the values of a publication that stopped publishing the document', async () => {
    const { client, publication, publish, receipts, registry, shopsOf } = createScenario()
    // r2 reads the shop through an observer that already saw a rename
    const ahead = new FakeCollection('shops', registry)
    ahead.insert({ _id: 'shop0', name: 'Renamed shop', address: '1 High Street', phone: '555' })
    shopsOf.set('r2', ahead)
    receipts.insert({ _id: 'r1', shopId: 'shop0', full: true })
    await publish()
    receipts.insert({ _id: 'r2', shopId: 'shop0', full: true })
    await flush()

    // r2 leaves again. What stays is what r1, the remaining publisher, reports.
    receipts.remove('r2')
    await flush()

    assert.strictEqual(client.get('shops', 'shop0').name, 'Corner shop')
    assert.deepStrictEqual(client.violations, [])
    publication.unpublish()
  })

  it('falls back to the values of the remaining publication when the first one leaves', async () => {
    const { client, publication, publish, receipts, registry, shopsOf } = createScenario()
    const ahead = new FakeCollection('shops', registry)
    ahead.insert({ _id: 'shop0', name: 'Renamed shop', address: '1 High Street', phone: '555' })
    shopsOf.set('r2', ahead)
    receipts.insert({ _id: 'r1', shopId: 'shop0', full: true })
    await publish()
    receipts.insert({ _id: 'r2', shopId: 'shop0', full: true })
    await flush()

    receipts.remove('r1')
    await flush()

    assert.deepStrictEqual(client.get('shops', 'shop0'), { _id: 'shop0', name: 'Renamed shop', address: '1 High Street', phone: '555' })
    assert.deepStrictEqual(client.violations, [])
    publication.unpublish()
  })

  it('forgets a document once no publication publishes it', async () => {
    const { client, publication, publish, receipts, registry } = createScenario()
    receipts.insert({ _id: 'r1', shopId: 'shop0', full: true })
    receipts.insert({ _id: 'r2', shopId: 'shop0', full: false })
    await publish()
    assert.strictEqual(publication.subscription.documents.size, 3)

    receipts.remove('r1')
    receipts.remove('r2')
    await flush()
    assert.strictEqual(publication.subscription.documents.size, 0)
    assert.deepStrictEqual(messagesFor(client, 'shops'), ['added', 'changed', 'removed'])

    publication.unpublish()
    assert.strictEqual(registry.live.size, 0)
  })
})
