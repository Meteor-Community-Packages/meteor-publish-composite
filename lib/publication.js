import { Meteor } from 'meteor/meteor'
import { Match, check } from 'meteor/check'

import { debugLog } from './logging'
import PublishedDocumentList from './published_document_list'
import { valueOfId } from './utils'

class Publication {
  constructor (subscription, options, args) {
    check(options, {
      find: Function,
      children: Match.Optional(Match.OneOf([Object], Function)),
      collectionName: Match.Optional(String),
      internal: Match.Optional(Boolean)
    })

    this.subscription = subscription
    // Documents of an internal publication only drive its children (#42)
    this.output = options.internal ? null : subscription
    this.options = options
    this.args = args || []
    this.childrenOptions = options.children || []
    this.publishedDocs = new PublishedDocumentList()
    this.collectionName = options.collectionName
    // Per document: the work still running or queued for it. Later events for
    // that document wait for it. An entry is dropped once its work has settled.
    this.pendingDocWork = new Map()
    // First failure of that work, so that awaitPromises() can still report it
    this.docWorkFailure = undefined
    // Counts publish() cycles. Only the observer of the latest one is current.
    this.publishCycle = 0
    // Serialises publish/republish cycles for this publication (see _republish)
    this.republishChain = Promise.resolve()
    this.republishQueued = false
    // Serialises observer events whose documents an async transform turned into
    // promises. Not set while the cursor reports plain documents.
    this.transformedDocs = undefined
    this.stopped = false
  }

  async publish () {
    // A new cycle retires the previous one. Its observer has been stopped, but
    // events it reported may still be queued behind other work; they describe
    // a result set that this cycle's observer is about to report afresh.
    this.publishCycle += 1
    const cycle = this.publishCycle
    const isCurrent = () => !this.stopped && this.publishCycle === cycle

    const cursor = await this._getCursor()
    if (!isCurrent()) { return }
    this.cursor = cursor
    if (!cursor) { return }

    const collectionName = this._getCollectionName()
    // Every event goes through the queue of its document. 'changed' and
    // 'removed' must wait until the document is published: a change reported
    // before the children have been published would otherwise be dropped, and
    // a removal would be sent before the 'added'. 'added' must wait as well: a
    // document that leaves and re-enters the result set while its children are
    // being published would otherwise be re-added before its removal runs.
    const queue = (docId, fn) => {
      this._afterDocWork(docId, () => isCurrent() ? fn() : undefined)
    }

    // Use Meteor.bindEnvironment to make sure the callbacks are run with the same
    // environmentVariables as when publishing the "parent".
    // It's only needed when publish is being recursively run.
    const observeHandle = await cursor.observe({
      added: this._awaitTransform(Meteor.bindEnvironment((doc) => {
        queue(doc._id, () => this._handleAddedAsync(doc, collectionName))
      })),
      changed: this._awaitTransform(Meteor.bindEnvironment((newDoc, oldDoc) => {
        queue(newDoc._id, () => {
          debugLog('Publication.observeHandle.changed', `${collectionName}:${newDoc._id}`)
          const childrenUpdated = this._republishChildrenOf(newDoc)
          this.output?.changed(this, collectionName, newDoc._id,
            [...new Set([...Object.keys(newDoc), ...Object.keys(oldDoc)])]
              .filter(key => newDoc[key] !== oldDoc[key])
              .reduce((changes, key) => ({ ...changes, [key]: newDoc[key] }), {}))
          return childrenUpdated
        })
      })),
      removed: this._awaitTransform(Meteor.bindEnvironment((doc) => {
        queue(doc._id, () => {
          debugLog('Publication.observeHandle.removed', `${collectionName}:${doc._id}`)
          this._removeDoc(collectionName, doc._id)
        })
      }))
    })

    // unpublish() or another publish() ran while cursor.observe() was in
    // flight: the handle must not outlive its cycle, or its observer keeps the
    // subscription alive forever.
    if (!isCurrent()) {
      observeHandle.stop()
      return
    }
    // A handle that is still here belongs to an earlier cycle
    this._stopObservingCursor()
    this.observeHandle = observeHandle
  }

  // An async `transform` on the cursor makes observe() pass promises instead of
  // documents. Resolve them in the order the observer reported the events, then
  // hand the documents to `handler`, which drops the events of an observer that
  // has been stopped or replaced meanwhile. The publication's readiness waits
  // for these documents and fails if one of them cannot be resolved.
  _awaitTransform (handler) {
    return (...docs) => {
      if (!docs.some(doc => typeof doc?.then === 'function')) {
        return handler(...docs)
      }
      const resolving = Promise.all(docs)
      // Handled below once earlier documents are done; until then Node would report it
      resolving.catch(() => {})
      const run = Promise.resolve(this.transformedDocs)
        .then(() => resolving)
        .then(resolvedDocs => handler(...resolvedDocs))
      this.transformedDocs = run.catch((error) => {
        Meteor._debug('Exception in publishComposite transform', error)
        if (!this.docWorkFailure) {
          this.docWorkFailure = { error }
        }
      })
    }
  }

  // Runs `fn` now, or after the work already queued for this document, so that
  // the events of one document are handled in the order they were reported.
  // Other documents are not held back. `fn` may return a promise; the work
  // queued behind it waits for that promise.
  _afterDocWork (docId, fn) {
    const key = valueOfId(docId, true)
    const pending = this.pendingDocWork.get(key)
    let work
    if (pending) {
      // The bound function cannot hand back what `fn` returns: Meteor 2 drops
      // the return value outside a Fiber and Meteor 3 swallows a rejection.
      let result
      const run = Meteor.bindEnvironment(() => { result = fn() })
      work = pending.then(() => {
        run()
        return result
      })
    } else {
      work = fn()
    }
    if (work && typeof work.then === 'function') {
      this._trackDocWork(key, work)
    }
  }

  _trackDocWork (key, promise) {
    // Nothing else sees these errors once the subscription is ready
    const settled = promise.then(() => {}, (error) => {
      Meteor._debug(`Exception in publishComposite for ${this._getCollectionName()}:${key}`, error)
      if (!this.docWorkFailure) {
        this.docWorkFailure = { error }
      }
    })
    this.pendingDocWork.set(key, settled)
    settled.then(() => {
      if (this.pendingDocWork.get(key) === settled) {
        this.pendingDocWork.delete(key)
      }
    })
  }

  unpublish () {
    debugLog('Publication.unpublish', this._getCollectionName())
    this.stopped = true
    this._stopObservingCursor()
    this._unpublishAllDocuments()
  }

  async _handleAddedAsync (doc, collectionName) {
    const alreadyPublished = this.publishedDocs.get(doc._id)

    if (alreadyPublished) {
      debugLog('Publication.observeHandle.added', `${collectionName}:${doc._id} already published`)
      this.publishedDocs.unflagForRemoval(doc._id)
      await this._republishChildrenOf(doc)
      // unpublish() took the document away while its children were rebuilt
      if (!this._isPublishing(alreadyPublished)) { return }
      // The new observer reports the whole document; fields it lacks are gone
      this.output?.replaced(this, collectionName, doc)
    } else {
      const published = this.publishedDocs.add(collectionName, doc._id)
      await this._publishChildrenOf(doc, published)
      // unpublish() took the document away while its children were being
      // published. Sending it now would leave it on the client for good.
      if (!this._isPublishing(published)) { return }
      this.output?.added(this, collectionName, doc)
      published.markAsSent()
    }
  }

  // False once the publication stopped or the document was removed from it
  _isPublishing (published) {
    return !this.stopped && this.publishedDocs.get(published.docId) === published
  }

  // Republishes are triggered from the parent's observe callbacks without being
  // awaited, so two parent changes can arrive while a previous cursor.observe()
  // is still pending. Running them concurrently stops nothing (observeHandle is
  // not assigned yet) and starts a second observer; whichever resolves last wins
  // the observeHandle slot and the other handle is never stopped — an orphaned
  // observer that retains the subscription and its session. Chaining the cycles
  // guarantees at most one publish() in flight per publication. A cycle reads
  // this.args when it starts, so one queued cycle covers any number of requests
  // made before it starts.
  _republish () {
    if (!this.republishQueued) {
      this.republishQueued = true
      this.republishChain = this.republishChain
        .then(() => {
          this.republishQueued = false
          return this._republishNow()
        })
        .catch((error) => {
          Meteor._debug('Exception while republishing publishComposite child', error)
        })
    }
    return this.republishChain
  }

  async _republishNow () {
    if (this.stopped) { return }

    this._stopObservingCursor()

    this.publishedDocs.flagAllForRemoval()
    this.docWorkFailure = undefined

    debugLog('Publication._republish', 'run .publish again')
    await this.publish()
    // The new cursor's documents are kept only once their transforms have run
    await this.transformedDocs

    debugLog('Publication._republish', 'unpublish docs from old cursor')
    this._removeFlaggedDocs()
  }

  async _getCursor () {
    return await this.options.find.apply(this.subscription.meteorSub, this.args)
  }

  _getCollectionName () {
    return this.collectionName || (this.cursor && this.cursor._getCollectionName())
  }

  async _publishChildrenOf (doc, published) {
    const children = typeof this.childrenOptions === 'function'
      ? await this.childrenOptions(doc, ...this.args)
      : this.childrenOptions
    // Children created now would never be unpublished
    if (!this._isPublishing(published)) { return }
    await Promise.all(children.map(async (options) => {
      const pub = new Publication(this.subscription, options, [doc].concat(this.args))
      // The published document is the only owner of its child publications,
      // so they can be collected as soon as the document is removed.
      this.publishedDocs.addChildPub(doc._id, pub)
      await pub.publish()
    }))
  }

  _republishChildrenOf (doc) {
    // A children function may pick different children for the new document
    if (typeof this.childrenOptions === 'function') {
      return this._rebuildChildrenOf(doc)
    }
    const parentArgs = this.args
    let newArgs
    this.publishedDocs.eachChildPub(doc._id, async (publication) => {
      // Check if parent's args are the same length as this publication
      // Intuitively this should not ever be the case! However it does happen sometimes.
      // When it does the first argument of the parent publication is the doc.
      // So we skip this to avoid creating a duplicate of the first argument.
      if (parentArgs.length === publication.args.length) {
        newArgs = parentArgs.slice(1)
      } else {
        newArgs = parentArgs
      }

      // First argument is the new document
      // Subsequent args are passed down from parent.
      // These may have been updated by a grandparent publication.
      publication.args = [doc, ...newArgs]

      await publication._republish()
    })
  }

  // Publishes the new children before unpublishing the old ones, so documents
  // both publish stay on the client instead of being removed and added again.
  // The old children stay listed meanwhile, so unpublishing the document stops them.
  async _rebuildChildrenOf (doc) {
    const publishedDoc = this.publishedDocs.get(doc._id)
    if (!publishedDoc) { return }
    const oldChildren = [...publishedDoc.childPublications]
    const isNew = pub => !oldChildren.includes(pub)
    try {
      await this._publishChildrenOf(doc, publishedDoc)
      await Promise.all(publishedDoc.childPublications.filter(isNew).map(pub => pub.awaitPromises()))
    } finally {
      publishedDoc.childPublications = publishedDoc.childPublications.filter(isNew)
      for (const pub of oldChildren) {
        pub.unpublish()
      }
    }
  }

  _unpublishAllDocuments () {
    this.publishedDocs.eachDocument((doc) => {
      this._removeDoc(doc.collectionName, doc.docId)
    }, this)
  }

  _stopObservingCursor () {
    debugLog('Publication._stopObservingCursor', 'stop observing cursor')

    if (this.observeHandle) {
      this.observeHandle.stop()
      delete this.observeHandle
    }
  }

  _removeFlaggedDocs () {
    const cycle = this.publishCycle
    this.publishedDocs.eachDocument((doc) => {
      if (!doc.isFlaggedForRemoval()) { return }
      // The new observer may have reported the document behind work that is
      // still queued for it, in which case it is unflagged only when that work
      // runs. A later cycle flags and sweeps again, so this sweep stands down.
      this._afterDocWork(doc.docId, () => {
        if (this.publishCycle === cycle && doc.isFlaggedForRemoval() && this.publishedDocs.get(doc.docId) === doc) {
          this._removeDoc(doc.collectionName, doc.docId)
        }
      })
    }, this)
  }

  _removeDoc (collectionName, docId) {
    const published = this.publishedDocs.get(docId)
    // Only take back what was sent. A document that is still waiting for its
    // children holds no reference in the subscription, and releasing one would
    // remove the document from under another publication that shares it.
    if (published && published.wasSent()) {
      this.output?.removed(this, collectionName, docId)
    }
    this._unpublishChildrenOf(docId)
    this.publishedDocs.remove(docId)
  }

  _unpublishChildrenOf (docId) {
    debugLog('Publication._unpublishChildrenOf', `unpublishing children of ${this._getCollectionName()}:${docId}`)

    this.publishedDocs.eachChildPub(docId, (publication) => {
      publication.unpublish()
    })
  }

  // Resolves once the documents reported so far have been published, along
  // with those of their child publications, and rejects if one of them failed.
  // The initial ready() waits for this.
  async awaitPromises () {
    // A document an async transform resolves later starts its work only then
    await this.transformedDocs
    await Promise.all([...this.pendingDocWork.values()])
    if (this.docWorkFailure) { throw this.docWorkFailure.error }

    const children = []
    this.publishedDocs.eachDocument((doc) => {
      doc.eachChildPub((publication) => { children.push(publication) })
    })
    await Promise.all(children.map(p => p.awaitPromises()))
  }
}

export default Publication
