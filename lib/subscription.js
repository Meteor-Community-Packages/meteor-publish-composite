import { debugLog } from './logging'
import { valueOfId } from './utils'
import { isDeepStrictEqual } from 'node:util'

// Sends the documents of all publications of one composite subscription.
//
// Several publications may publish the same document, with different fields
// or, for a moment, with different values. For every document this keeps what
// each of them reports, in the order they started to publish it. The client
// holds the union of those fields; where two publications report the same
// field, the one that has published the document for longer decides. A field
// is cleared once no publication reports it, and the document is removed once
// no publication publishes it.
class Subscription {
  constructor (meteorSub) {
    this.meteorSub = meteorSub
    // Per document: Map of source (a publication) -> the fields it reports
    this.documents = new Map()
  }

  added (source, collectionName, doc) {
    const key = buildKey(collectionName, doc._id)
    const sources = this.documents.get(key)
    if (!sources) {
      debugLog('Subscription.added', `${collectionName}:${doc._id}`)
      this.documents.set(key, new Map([[source, { ...doc }]]))
      this.meteorSub.added(collectionName, doc._id, { ...doc })
      return
    }
    const fields = sources.get(source) || {}
    this._sendChangesOf(sources, collectionName, doc._id, keysOf(fields, doc), () => {
      sources.set(source, { ...doc })
    })
  }

  // `changes` holds the fields that differ; a field that is gone is undefined
  changed (source, collectionName, id, changes) {
    const sources = this.documents.get(buildKey(collectionName, id))
    const fields = sources && sources.get(source)
    if (!fields) { return }
    this._sendChangesOf(sources, collectionName, id, Object.keys(changes), () => {
      for (const [field, value] of Object.entries(changes)) {
        if (value === undefined) {
          delete fields[field]
        } else {
          fields[field] = value
        }
      }
    })
  }

  // The source reports the document afresh: fields missing from `doc` are gone
  replaced (source, collectionName, doc) {
    const sources = this.documents.get(buildKey(collectionName, doc._id))
    const fields = sources && sources.get(source)
    if (!fields) { return }
    this._sendChangesOf(sources, collectionName, doc._id, keysOf(fields, doc), () => {
      sources.set(source, { ...doc })
    })
  }

  removed (source, collectionName, id) {
    const key = buildKey(collectionName, id)
    const sources = this.documents.get(key)
    const fields = sources && sources.get(source)
    if (!fields) { return }
    if (sources.size === 1) {
      debugLog('Subscription.removed', `${collectionName}:${valueOfId(id, true)}`)
      this.documents.delete(key)
      this.meteorSub.removed(collectionName, id)
      return
    }
    this._sendChangesOf(sources, collectionName, id, Object.keys(fields), () => {
      sources.delete(source)
    })
  }

  // Applies `update` to the sources of a document and sends the client what
  // that changed in the fields `keys`
  _sendChangesOf (sources, collectionName, id, keys, update) {
    const before = keys.map(field => valueOfField(sources, field))
    update()
    const changes = {}
    let hasChanges = false
    keys.forEach((field, index) => {
      const value = valueOfField(sources, field)
      if (!isDeepStrictEqual(value, before[index])) {
        changes[field] = value
        hasChanges = true
      }
    })
    if (hasChanges) {
      debugLog('Subscription.changed', `${collectionName}:${valueOfId(id, true)}`)
      this.meteorSub.changed(collectionName, id, changes)
    }
  }
}

// What the client holds for a field: the value of the first source that has it
function valueOfField (sources, field) {
  for (const fields of sources.values()) {
    if (Object.prototype.hasOwnProperty.call(fields, field) && fields[field] !== undefined) {
      return fields[field]
    }
  }
  return undefined
}

function keysOf (...objects) {
  return [...new Set(objects.flatMap(object => Object.keys(object)))]
}

function buildKey (collectionName, id) {
  return `${collectionName}::${valueOfId(id, true)}`
}

export default Subscription
