/* global describe, it, beforeEach */
import assert from 'assert'

import { Comments, Posts } from './common'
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
    await sleep(200)
    assert.deepStrictEqual(messages, [['changed', 'posts', POST_ID, { title: 'b', upper: 'B' }]])

    messages.length = 0
    await Posts.removeAsync({ _id: POST_ID })
    await sleep(200)
    assert.deepStrictEqual(messages, [
      ['removed', 'posts', POST_ID],
      ['removed', 'comments', 'asyncTransformComment']
    ])

    publication.unpublish()
  })
})
