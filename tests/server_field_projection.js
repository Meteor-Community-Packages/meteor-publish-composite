/* global describe, it, before, after, beforeEach, afterEach */
import { Meteor } from 'meteor/meteor'
import { Mongo } from 'meteor/mongo'
import { DDP } from 'meteor/ddp-client'
import assert from 'assert'
import { publishComposite } from 'meteor/reywood:publish-composite'

// #217 with real cursors and a real DDP client: the fields a client holds of a
// document follow the projections of the publications that publish it.

const Orders = new Mongo.Collection('fieldTestOrders')
const Customers = new Mongo.Collection('fieldTestCustomers')

publishComposite('fieldTest.orders', {
  find: () => Orders.find({}),
  children: [{
    // How much of the customer is published depends on the order
    find: order => Customers.find({ _id: order.customerId }, {
      fields: order.showContact ? { name: 1, email: 1, phone: 1 } : { name: 1 }
    })
  }]
})

const TIMEOUT_MS = 8000
const CUSTOMER = { _id: 'c1', name: 'Ada', email: 'ada@example.com', phone: '555', secret: 'not published' }
const WITH_CONTACT = { _id: 'c1', name: 'Ada', email: 'ada@example.com', phone: '555' }
const NAME_ONLY = { _id: 'c1', name: 'Ada' }

describe('publishComposite — field projections over DDP', function () {
  this.timeout(30000)

  let connection
  let clientCustomers
  let clientOrders
  let handle

  const customer = () => clientCustomers.find({ _id: 'c1' }).fetch()[0]
  const waitForCustomer = async (expected) => {
    const deadline = Date.now() + TIMEOUT_MS
    for (;;) {
      try {
        assert.deepStrictEqual(customer(), expected)
        return
      } catch (error) {
        if (Date.now() > deadline) throw error
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    }
  }
  const subscribe = async () => {
    handle = connection.subscribe('fieldTest.orders')
    const deadline = Date.now() + TIMEOUT_MS
    while (!handle.ready()) {
      if (Date.now() > deadline) throw new Error('timed out waiting for the subscription')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }

  before(() => {
    connection = DDP.connect(Meteor.absoluteUrl())
    clientCustomers = new Mongo.Collection(Customers._name, { connection, defineMutationMethods: false })
    clientOrders = new Mongo.Collection(Orders._name, { connection, defineMutationMethods: false })
  })

  after(() => {
    connection.disconnect()
  })

  beforeEach(async () => {
    await Orders.removeAsync({})
    await Customers.removeAsync({})
    await Customers.insertAsync(CUSTOMER)
  })

  afterEach(async () => {
    if (handle) handle.stop()
    await Orders.removeAsync({})
    await Customers.removeAsync({})
  })

  it('clears fields from the client when the projection of a child narrows', async () => {
    await Orders.insertAsync({ _id: 'o1', customerId: 'c1', showContact: true })
    await subscribe()
    assert.deepStrictEqual(customer(), WITH_CONTACT)

    await Orders.updateAsync({ _id: 'o1' }, { $set: { showContact: false } })
    await waitForCustomer(NAME_ONLY)

    await Orders.updateAsync({ _id: 'o1' }, { $set: { showContact: true } })
    await waitForCustomer(WITH_CONTACT)
  })

  it('keeps the union of the fields while two children publish the same document', async () => {
    await Orders.insertAsync({ _id: 'o1', customerId: 'c1', showContact: true })
    await Orders.insertAsync({ _id: 'o2', customerId: 'c1', showContact: false })
    await subscribe()
    assert.deepStrictEqual(customer(), WITH_CONTACT)

    // The order that published the contact fields goes away
    await Orders.removeAsync({ _id: 'o1' })
    await waitForCustomer(NAME_ONLY)
    assert.deepStrictEqual(clientOrders.find().fetch().map(order => order._id), ['o2'])

    await Orders.removeAsync({ _id: 'o2' })
    await waitForCustomer(undefined)
  })
})
