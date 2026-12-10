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
      collectionName: Match.Optional(String)
    })

    this.subscription = subscription
    this.options = options
    this.args = args || []
    this.childrenOptions = options.children || []
    this.publishedDocs = new PublishedDocumentList()
    this.collectionName = options.collectionName
    this.promises = []
    this.childrenPublication = []
    // Per document: work that later events for that document must wait for.
    this.pendingDocWork = new Map()
    // Serialises publish/republish cycles for this publication (see _republish)
    this.republishChain = Promise.resolve()
    this.republishQueued = false
    // Serialises observer events whose documents an async transform turned into promises
    this.transformedDocs = Promise.resolve()
    // Changes when the cursor stops being observed, to drop its pending transforms
    this.observerGeneration = 0
    this.stopped = false
  }

  async publish () {
    this.cursor = await this._getCursor()
    if (!this.cursor || this.stopped) { return }

    const collectionName = this._getCollectionName()

    // Use Meteor.bindEnvironment to make sure the callbacks are run with the same
    // environmentVariables as when publishing the "parent".
    // It's only needed when publish is being recursively run.
    const observeHandle = await this.cursor.observe({
      added: this._awaitTransform(true, Meteor.bindEnvironment(async (doc) => {
        const addedPromise = new Promise((resolve, reject) => {
          // call the async function to handle the 'added' logic
          this._handleAddedAsync(doc, collectionName)
            .then(resolve) // resolve the promise at the end of the 'added' callback
            .catch(reject)
        })

        // store the promise
        this.promises.push(addedPromise)
        // 'changed' and 'removed' for this document wait until it is published:
        // an observer that reports a change before the children have been
        // published would otherwise have it dropped, leaving the client stale.
        this._trackDocWork(doc._id, addedPromise)
      })),
      changed: this._awaitTransform(false, Meteor.bindEnvironment((newDoc, oldDoc) => {
        this._afterDocWork(newDoc._id, () => {
          debugLog('Publication.observeHandle.changed', `${collectionName}:${newDoc._id}`)
          this._republishChildrenOf(newDoc)
          this.subscription.changed(collectionName, newDoc._id,
            [...new Set([...Object.keys(newDoc), ...Object.keys(oldDoc)])]
              .filter(key => newDoc[key] !== oldDoc[key])
              .reduce((changes, key) => ({ ...changes, [key]: newDoc[key] }), {}))
        })
      })),
      removed: this._awaitTransform(false, Meteor.bindEnvironment((doc) => {
        this._afterDocWork(doc._id, () => {
          debugLog('Publication.observeHandle.removed', `${collectionName}:${doc._id}`)
          this._removeDoc(collectionName, doc._id)
        })
      }))
    })

    // unpublish() ran while cursor.observe() was in flight: the handle must not
    // outlive the publication, or its observer keeps the subscription alive forever.
    if (this.stopped) {
      observeHandle.stop()
      return
    }
    this.observeHandle = observeHandle
  }

  // An async `transform` on the cursor makes observe() pass promises instead of
  // documents. Resolve them in the order the observer reported the events, then
  // hand the documents to `handler`. `isAdd` makes the publication's readiness
  // wait for the document.
  _awaitTransform (isAdd, handler) {
    return (...docs) => {
      if (!docs.some(doc => typeof doc?.then === 'function')) {
        return handler(...docs)
      }
      const generation = this.observerGeneration
      const resolving = Promise.all(docs)
      // Handled below once earlier documents are done; until then Node would report it
      resolving.catch(() => {})
      const run = this.transformedDocs
        .then(() => resolving)
        .then(resolvedDocs => this.stopped || generation !== this.observerGeneration ? undefined : handler(...resolvedDocs))
      this.transformedDocs = run.catch((error) => {
        Meteor._debug('Exception in publishComposite transform', error)
      })
      if (isAdd) { this.promises.push(run) }
    }
  }

  // Runs `fn` now, or after the work already queued for this document so that
  // events reach the subscription in the order the observer reported them.
  _afterDocWork (docId, fn) {
    const pending = this.pendingDocWork.get(valueOfId(docId, true))
    if (!pending) {
      fn()
      return
    }
    const run = Meteor.bindEnvironment(fn)
    this._trackDocWork(docId, pending.then(run, run))
  }

  _trackDocWork (docId, promise) {
    const key = valueOfId(docId, true)
    const settled = promise.then(() => {}, (error) => {
      debugLog('Publication._trackDocWork', `${this._getCollectionName()}:${key} ${error}`)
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
    // observe() delivers its initial adds before it resolves, so they can
    // arrive after unpublish(); publishing children then would start observers
    // nobody stops.
    if (this.stopped) { return }

    const alreadyPublished = this.publishedDocs.has(doc._id)

    if (alreadyPublished) {
      debugLog('Publication.observeHandle.added', `${collectionName}:${doc._id} already published`)
      this.publishedDocs.unflagForRemoval(doc._id)
      this._republishChildrenOf(doc)
      this.subscription.changed(collectionName, doc._id, doc)
    } else {
      this.publishedDocs.add(collectionName, doc._id)
      await this._publishChildrenOf(doc)
      this.subscription.added(collectionName, doc)
    }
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
    // Promises of the previous cycle have settled; drop them so a long-lived
    // publication does not accumulate one per republish.
    this.promises = []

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

  async _publishChildrenOf (doc) {
    const children = typeof this.childrenOptions === 'function'
      ? await this.childrenOptions(doc, ...this.args)
      : this.childrenOptions
    if (this.stopped) { return }
    await Promise.all(children.map(async (options) => {
      const pub = new Publication(this.subscription, options, [doc].concat(this.args))
      this.childrenPublication.push(pub)
      this.publishedDocs.addChildPub(doc._id, pub)
      await pub.publish()
    }))
  }

  _republishChildrenOf (doc) {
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

  _unpublishAllDocuments () {
    this.publishedDocs.eachDocument((doc) => {
      this._removeDoc(doc.collectionName, doc.docId)
    }, this)
  }

  _stopObservingCursor () {
    debugLog('Publication._stopObservingCursor', 'stop observing cursor')
    this.observerGeneration += 1

    if (this.observeHandle) {
      this.observeHandle.stop()
      delete this.observeHandle
    }
  }

  _removeFlaggedDocs () {
    this.publishedDocs.eachDocument((doc) => {
      if (doc.isFlaggedForRemoval()) {
        this._removeDoc(doc.collectionName, doc.docId)
      }
    }, this)
  }

  _removeDoc (collectionName, docId) {
    this.subscription.removed(collectionName, docId)
    this._unpublishChildrenOf(docId)
    this.publishedDocs.remove(docId)
  }

  _unpublishChildrenOf (docId) {
    debugLog('Publication._unpublishChildrenOf', `unpublishing children of ${this._getCollectionName()}:${docId}`)

    this.publishedDocs.eachChildPub(docId, (publication) => {
      publication.unpublish()
    })
  }

  async awaitPromises () {
    // A document an async transform resolves later pushes its 'added' work only then
    let count
    do {
      count = this.promises.length
      await Promise.all(this.promises)
    } while (count !== this.promises.length)
    await Promise.all(this.childrenPublication.map(p => p.awaitPromises()))
  }
}

export default Publication
