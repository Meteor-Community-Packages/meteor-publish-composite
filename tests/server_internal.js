/* global describe, it, beforeEach */
import assert from 'assert'

import { Comments, Posts } from './common'
import { eventually } from './fakes'
import Publication from '../lib/publication'
import Subscription from '../lib/subscription'

// #42: documents of an `internal` publication drive its children but are never
// sent to the client.

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const POST_ID = 'internalPost'

describe('publishComposite — internal publications', function () {
  beforeEach(async () => {
    await Posts.removeAsync({ _id: POST_ID })
    await Comments.removeAsync({ postId: POST_ID })
    await Posts.insertAsync({ _id: POST_ID, title: 'a', secret: 's' })
    await Comments.insertAsync({ _id: 'internalComment', postId: POST_ID })
  })

  it('publishes the children but not the documents themselves', async () => {
    const messages = []
    const subscription = new Subscription({
      added: (collectionName, id, fields) => messages.push(['added', collectionName, id, { ...fields }]),
      changed: (collectionName, id, fields) => messages.push(['changed', collectionName, id, { ...fields }]),
      removed: (collectionName, id) => messages.push(['removed', collectionName, id])
    })
    const publication = new Publication(subscription, {
      find: () => Posts.find({ _id: POST_ID }),
      internal: true,
      children: [
        { find: post => Comments.find({ postId: post._id }) },
        // The usual way to publish only some fields of an internal document
        { find: post => Posts.find({ _id: post._id }, { fields: { title: 1 } }) }
      ]
    })

    await publication.publish()
    await publication.awaitPromises()
    assert.deepStrictEqual(messages.slice().sort(), [
      ['added', 'comments', 'internalComment', { _id: 'internalComment', postId: POST_ID }],
      ['added', 'posts', POST_ID, { _id: POST_ID, title: 'a' }]
    ])

    messages.length = 0
    await Posts.updateAsync({ _id: POST_ID }, { $set: { secret: 't' } })
    await sleep(200)
    assert.deepStrictEqual(messages, [])

    await Posts.updateAsync({ _id: POST_ID }, { $set: { title: 'b' } })
    // Depending on which observer reports first, the projected child sends the
    // title alone or its whole document again; the secret never goes out
    await eventually(() => assert.ok(messages.length > 0))
    for (const [type, collectionName, id, fields] of messages) {
      assert.deepStrictEqual([type, collectionName, id, fields.title, 'secret' in fields], ['changed', 'posts', POST_ID, 'b', false])
    }

    messages.length = 0
    await Posts.removeAsync({ _id: POST_ID })
    await eventually(() => assert.deepStrictEqual(messages.slice().sort(), [
      ['removed', 'comments', 'internalComment'],
      ['removed', 'posts', POST_ID]
    ]))

    publication.unpublish()
  })
})
