/* global describe, it, beforeEach */
import assert from 'assert'

import { Comments, Posts } from './common'
import Publication from '../lib/publication'
import Subscription from '../lib/subscription'

// #183, #28: a `transform` on the cursor returned by find() is applied to the
// documents before they are published and before they reach the children.

const POST_ID = 'transformPost'

const waitFor = async (condition, label) => {
  const deadline = Date.now() + 2000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describe('publishComposite — transform', function () {
  beforeEach(async () => {
    await Posts.removeAsync({ _id: POST_ID })
    await Comments.removeAsync({ postId: POST_ID })
    await Posts.insertAsync({ _id: POST_ID, title: 'a', likes: 2, shares: 3 })
    await Comments.insertAsync({ _id: 'transformComment', postId: POST_ID })
  })

  it('publishes documents as the transform returns them', async () => {
    const messages = []
    const seenByChild = []
    const subscription = new Subscription({
      added: (collectionName, id, fields) => messages.push(['added', collectionName, id, { ...fields }]),
      changed: (collectionName, id, fields) => messages.push(['changed', collectionName, id, { ...fields }]),
      removed: (collectionName, id) => messages.push(['removed', collectionName, id])
    })
    const publication = new Publication(subscription, {
      // Adds a field, and removes the two it is computed from
      find: () => Posts.find({ _id: POST_ID }, {
        transform: ({ likes, shares, ...post }) => ({ ...post, reactions: likes + shares })
      }),
      children: [{
        find (post) {
          seenByChild.push({ ...post })
          return Comments.find({ postId: post._id })
        }
      }]
    })

    await publication.publish()
    await publication.awaitPromises()
    assert.deepStrictEqual(messages, [
      ['added', 'comments', 'transformComment', { _id: 'transformComment', postId: POST_ID }],
      ['added', 'posts', POST_ID, { _id: POST_ID, title: 'a', reactions: 5 }]
    ])
    assert.deepStrictEqual(seenByChild, [{ _id: POST_ID, title: 'a', reactions: 5 }])

    messages.length = 0
    await Posts.updateAsync({ _id: POST_ID }, { $set: { likes: 10 } })
    await waitFor(() => messages.length > 0, 'the change of the computed field')
    assert.deepStrictEqual(messages, [['changed', 'posts', POST_ID, { reactions: 13 }]])

    publication.unpublish()
  })

  it('publishes the stored documents when the transform is switched off', async () => {
    const messages = []
    const subscription = new Subscription({
      added: (collectionName, id, fields) => messages.push(['added', collectionName, id, { ...fields }]),
      changed: () => {},
      removed: () => {}
    })
    const publication = new Publication(subscription, {
      find: () => Posts.find({ _id: POST_ID }, { transform: null })
    })

    await publication.publish()
    await publication.awaitPromises()
    assert.deepStrictEqual(messages, [
      ['added', 'posts', POST_ID, { _id: POST_ID, title: 'a', likes: 2, shares: 3 }]
    ])

    publication.unpublish()
  })
})
