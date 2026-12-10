/* global describe, it, beforeEach */
import assert from 'assert'

import { Authors, Comments, Posts } from './common'
import Publication from '../lib/publication'
import Subscription from '../lib/subscription'

// Regression test for #146: when `children` is a function, it must run again
// when the parent document changes, so children can depend on its fields.

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const POST_ID = 'childrenFnPost'

describe('publishComposite — children function', function () {
  beforeEach(async () => {
    await Posts.removeAsync({ _id: POST_ID })
    await Authors.removeAsync({ _id: 'childrenFnAuthor' })
    await Comments.removeAsync({ _id: 'childrenFnComment' })
    await Posts.insertAsync({ _id: POST_ID, type: 'author' })
    await Authors.insertAsync({ _id: 'childrenFnAuthor', postId: POST_ID })
    await Comments.insertAsync({ _id: 'childrenFnComment', postId: POST_ID })
  })

  it('runs again when the parent document changes', async () => {
    const messages = []
    const subscription = new Subscription({
      added: (collectionName, id) => messages.push(['added', collectionName, id]),
      changed: (collectionName, id) => messages.push(['changed', collectionName, id]),
      removed: (collectionName, id) => messages.push(['removed', collectionName, id])
    })
    const publication = new Publication(subscription, {
      find: () => Posts.find({ _id: POST_ID }),
      children: post => post.type === 'author'
        ? [{ find: parent => Authors.find({ postId: parent._id }) }]
        : [{ find: parent => Comments.find({ postId: parent._id }) }]
    })

    await publication.publish()
    await publication.awaitPromises()
    assert.deepStrictEqual(messages, [
      ['added', 'authors', 'childrenFnAuthor'],
      ['added', 'posts', POST_ID]
    ])

    // Children that stay the same are not removed and added again
    messages.length = 0
    await Posts.updateAsync({ _id: POST_ID }, { $set: { title: 'x' } })
    await sleep(200)
    assert.deepStrictEqual(messages, [['changed', 'posts', POST_ID]])

    messages.length = 0
    await Posts.updateAsync({ _id: POST_ID }, { $set: { type: 'comment' } })
    await sleep(200)
    assert.deepStrictEqual(messages.slice().sort(), [
      ['added', 'comments', 'childrenFnComment'],
      ['changed', 'posts', POST_ID],
      ['removed', 'authors', 'childrenFnAuthor']
    ])

    publication.unpublish()
  })

  it('keeps only the children of the latest document after rapid changes', async () => {
    // Fake cursors: a real observer coalesces rapid updates into one event
    const live = new Set()
    const cursor = (name, onObserve = () => {}) => ({
      _getCollectionName: () => name,
      async observe (callbacks) {
        onObserve(callbacks)
        const handle = { name, stop () { live.delete(handle) } }
        live.add(handle)
        return handle
      }
    })
    let callbacks
    const publication = new Publication(new Subscription({ added () {}, changed () {}, removed () {} }), {
      find: () => cursor('posts', (observeCallbacks) => { callbacks = observeCallbacks }),
      async children (post) {
        const type = post.type
        await sleep(10)
        return [{ find: () => cursor(type) }]
      }
    })
    await publication.publish()
    callbacks.added({ _id: 'p1', type: 'a' })
    await publication.awaitPromises()

    callbacks.changed({ _id: 'p1', type: 'b' }, { _id: 'p1', type: 'a' })
    callbacks.changed({ _id: 'p1', type: 'c' }, { _id: 'p1', type: 'b' })
    await sleep(100)

    assert.deepStrictEqual([...live].map(handle => handle.name).sort(), ['c', 'posts'])
  })
})
