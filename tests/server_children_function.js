/* global describe, it, beforeEach */
import assert from 'assert'

import { Authors, Comments, Posts } from './common'
import { eventually } from './fakes'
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
    await eventually(() => assert.ok(messages.length > 0))
    // The change is sent before the children are rebuilt; wait for that too
    await publication.awaitPromises()
    assert.deepStrictEqual(messages, [['changed', 'posts', POST_ID]])

    messages.length = 0
    await Posts.updateAsync({ _id: POST_ID }, { $set: { type: 'comment' } })
    await eventually(() => assert.deepStrictEqual(messages.slice().sort(), [
      ['added', 'comments', 'childrenFnComment'],
      ['changed', 'posts', POST_ID],
      ['removed', 'authors', 'childrenFnAuthor']
    ]))

    publication.unpublish()
  })

  describe('with fake cursors', function () {
    // A real observer coalesces rapid updates into one event
    let live, callbacks, messages
    const cursor = (name, docs = []) => ({
      _getCollectionName: () => name,
      async observe (observeCallbacks) {
        if (name === 'posts') { callbacks = observeCallbacks }
        for (const doc of docs) { observeCallbacks.added(doc) }
        const handle = { name, stop () { live.delete(handle) } }
        live.add(handle)
        return handle
      }
    })
    const liveNames = () => [...live].map(handle => handle.name).sort()
    const typeChildren = async (post) => {
      const type = post.type
      await sleep(10)
      return [{ find: () => cursor(type) }]
    }
    const start = async (children) => {
      const publication = new Publication(new Subscription({
        added: (...args) => messages.push(['added', ...args]),
        changed: (...args) => messages.push(['changed', ...args]),
        removed: (...args) => messages.push(['removed', ...args])
      }), { find: () => cursor('posts'), children })
      await publication.publish()
      callbacks.added({ _id: 'p1', type: 'a' })
      await publication.awaitPromises()
      messages.length = 0
      return publication
    }

    beforeEach(() => {
      live = new Set()
      messages = []
    })

    it('keeps only the children of the latest document after rapid changes', async () => {
      await start(typeChildren)
      callbacks.changed({ _id: 'p1', type: 'b' }, { _id: 'p1', type: 'a' })
      callbacks.changed({ _id: 'p1', type: 'c' }, { _id: 'p1', type: 'b' })
      await sleep(100)

      assert.deepStrictEqual(liveNames(), ['c', 'posts'])
    })

    it('publishes a document removed and added again during a rebuild', async () => {
      const publication = await start(typeChildren)
      callbacks.changed({ _id: 'p1', type: 'b' }, { _id: 'p1', type: 'a' })
      callbacks.removed({ _id: 'p1', type: 'b' })
      callbacks.added({ _id: 'p1', type: 'c' })
      await sleep(100)

      assert.ok(publication.publishedDocs.has('p1'))
      assert.deepStrictEqual(liveNames(), ['c', 'posts'])
    })

    it('stops the old children when unpublished during a rebuild', async () => {
      const publication = await start(typeChildren)
      callbacks.changed({ _id: 'p1', type: 'b' }, { _id: 'p1', type: 'a' })
      publication.unpublish()
      assert.deepStrictEqual(liveNames(), [])
      await sleep(100)
      assert.deepStrictEqual(liveNames(), [])
    })

    it('keeps a document both old and new children publish while its grandchildren load', async () => {
      await start(() => [{
        find: () => cursor('authors', [{ _id: 'u1' }]),
        children: [{
          async find () {
            await sleep(10)
            return cursor('avatars')
          }
        }]
      }])
      callbacks.changed({ _id: 'p1', type: 'b' }, { _id: 'p1', type: 'a' })
      await sleep(100)

      assert.deepStrictEqual(messages.filter(([type]) => type !== 'changed'), [])
    })
  })
})
