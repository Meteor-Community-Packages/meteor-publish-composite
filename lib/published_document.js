class PublishedDocument {
  constructor (collectionName, docId) {
    this.collectionName = collectionName
    this.docId = docId
    this.childPublications = []
    this._isFlaggedForRemoval = false
    this._wasSent = false
  }

  // Sent to the subscription with 'added', which holds a reference for it
  markAsSent () {
    this._wasSent = true
  }

  wasSent () {
    return this._wasSent
  }

  addChildPub (childPublication) {
    this.childPublications.push(childPublication)
  }

  eachChildPub (callback) {
    for (const child of this.childPublications) {
      callback(child)
    }
  }

  isFlaggedForRemoval () {
    return this._isFlaggedForRemoval
  }

  unflagForRemoval () {
    this._isFlaggedForRemoval = false
  }

  flagForRemoval () {
    this._isFlaggedForRemoval = true
  }
}

export default PublishedDocument
