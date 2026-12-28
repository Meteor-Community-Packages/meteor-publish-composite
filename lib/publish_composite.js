import { Meteor } from 'meteor/meteor'

import Publication from './publication'
import Subscription from './subscription'
import { debugLog, enableDebugLogging } from './logging'

function publishComposite (name, options) {
  return Meteor.publish(name, async function publish (...args) {
    const subscription = new Subscription(this)
    const instanceOptions = await prepareOptions.call(this, options, args)
    const publications = []
    let stopped = false

    // Registered before anything is published, so that a subscription which
    // stops or fails while a publication is still starting stops them all.
    this.onStop(() => {
      stopped = true
      for (const pub of publications) {
        pub.unpublish()
      }
    })

    for (const opt of instanceOptions) {
      if (stopped) { break }
      const pub = new Publication(subscription, opt)
      publications.push(pub)
      await pub.publish()
    }

    await Promise.all(publications.map(p => p.awaitPromises()))
    debugLog('Meteor.publish', 'ready')
    this.ready()
  })
}

// For backwards compatibility
Meteor.publishComposite = publishComposite

async function prepareOptions (options, args) {
  let preparedOptions = options

  if (typeof preparedOptions === 'function') {
    preparedOptions = await preparedOptions.apply(this, args)
  }

  if (!preparedOptions) {
    return []
  }

  if (!Array.isArray(preparedOptions)) {
    preparedOptions = [preparedOptions]
  }

  return preparedOptions
}

export {
  enableDebugLogging,
  publishComposite
}
