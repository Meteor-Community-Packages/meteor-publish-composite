/* global describe, it, beforeEach */
import assert from 'assert'
import { Meteor } from 'meteor/meteor'

import { Comments, Posts } from './common'
import { eventually } from './fakes'
import Publication from '../lib/publication'
import Subscription from '../lib/subscription'

// Regression test for #186: a cursor with an async `transform` makes observe()
// hand promises to the callbacks instead of documents.

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const POST_ID = 'asyncTransformPost'

describe('publishComposite — async transform', function () {
  beforeEach(async () => {
    await Posts.removeAsync({ _id: POST_ID })
    await Comments.removeAsync({ postId: POST_ID })
    await Posts.insertAsync({ _id: POST_ID, title: 'a' })
    await Comments.insertAsync({ _id: 'asyncTransformComment', postId: POST_ID })
  })

  it('publishes, changes and removes transformed documents and their children', async () => {
    const messages = []
    const subscription = new Subscription({
      added: (collectionName, id, fields) => messages.push(['added', collectionName, id, { ...fields }]),
      changed: (collectionName, id, fields) => messages.push(['changed', collectionName, id, { ...fields }]),
      removed: (collectionName, id) => messages.push(['removed', collectionName, id])
    })
    const publication = new Publication(subscription, {
      find: () => Posts.find({ _id: POST_ID }, {
        transform: async (doc) => {
          await sleep(5)
          return { ...doc, upper: doc.title.toUpperCase() }
        }
      }),
      children: [{
        find: post => Comments.find({ postId: post._id })
      }]
    })

    await publication.publish()
    await publication.awaitPromises()
    assert.deepStrictEqual(messages, [
      ['added', 'comments', 'asyncTransformComment', { _id: 'asyncTransformComment', postId: POST_ID }],
      ['added', 'posts', POST_ID, { _id: POST_ID, title: 'a', upper: 'A' }]
    ])

    messages.length = 0
    await Posts.updateAsync({ _id: POST_ID }, { $set: { title: 'b' } })
    await eventually(() => assert.deepStrictEqual(messages, [['changed', 'posts', POST_ID, { title: 'b', upper: 'B' }]]))

    messages.length = 0
    await Posts.removeAsync({ _id: POST_ID })
    await eventually(() => assert.deepStrictEqual(messages, [
      ['removed', 'posts', POST_ID],
      ['removed', 'comments', 'asyncTransformComment']
    ]))

    publication.unpublish()
  })

  describe('with fake cursors', function () {
    let callbacks, messages, publication
    const resolveLater = (doc, ms = 20) => new Promise(resolve => setTimeout(() => resolve(doc), ms))
    const cursor = (docs = []) => ({
      _getCollectionName: () => 'posts',
      async observe (observeCallbacks) {
        callbacks = observeCallbacks
        for (const doc of docs) { observeCallbacks.added(doc) }
        return { stop () {} }
      }
    })
    const start = async (firstDocs) => {
      let docs = firstDocs
      publication = new Publication(new Subscription({
        added: (...args) => messages.push(['added', ...args]),
        changed: (...args) => messages.push(['changed', ...args]),
        removed: (...args) => messages.push(['removed', ...args])
      }), { find: () => cursor(docs) })
      await publication.publish()
      return (newDocs) => { docs = newDocs; return publication._republish() }
    }

    beforeEach(() => { messages = [] })

    it('drops transforms still pending when the cursor is replaced', async () => {
      const republish = await start([])
      callbacks.added(resolveLater({ _id: 'x' }))
      await republish([])
      await sleep(50)

      assert.deepStrictEqual(messages, [])
      assert.ok(!publication.publishedDocs.has('x'))
    })

    it('keeps documents the replacement cursor transforms slowly', async () => {
      const republish = await start([{ _id: 'x' }])
      await republish([resolveLater({ _id: 'x' })])
      await sleep(50)

      assert.deepStrictEqual(messages.map(([type]) => type), ['added'])
    })

    it('handles a failed transform that settles before an earlier one', async () => {
      const unhandled = []
      const onUnhandled = error => unhandled.push(error)
      const debug = Meteor._debug
      Meteor._debug = () => {}
      process.on('unhandledRejection', onUnhandled)
      try {
        await start([])
        callbacks.added(resolveLater({ _id: 'x' }))
        callbacks.added(Promise.reject(new Error('transform failed')))
        await sleep(50)
      } finally {
        process.off('unhandledRejection', onUnhandled)
        Meteor._debug = debug
      }

      assert.deepStrictEqual(unhandled, [])
    })
  })
})
