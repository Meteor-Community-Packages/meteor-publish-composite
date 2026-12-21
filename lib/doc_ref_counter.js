import { valueOfId } from './utils'

class DocumentRefCounter {
  constructor (observer) {
    this.heap = {}
    this.observer = observer
  }

  increment (collectionName, docId) {
    const key = `${collectionName}:${valueOfId(docId)}`
    if (!this.heap[key]) {
      this.heap[key] = 0
    }
    this.heap[key] += 1
  }

  decrement (collectionName, docId) {
    const key = `${collectionName}:${valueOfId(docId)}`
    if (this.heap[key]) {
      this.heap[key] -= 1
      const refCount = this.heap[key]
      if (refCount === 0) { delete this.heap[key] }

      this.observer.onChange(collectionName, docId, refCount)
    }
  }
}

export default DocumentRefCounter
