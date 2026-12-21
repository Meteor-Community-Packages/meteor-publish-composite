// Definitions by: Robbie Van Gorkom <https://github.com/vangorra>
//                 Matthew Zartman <https://github.com/mattmm3d>
//                 Jan Dvorak <https://github.com/storytellercz>
// Definitions: https://github.com/DefinitelyTyped/DefinitelyTyped
// Minimum TypeScript Version: 4.1

import { Meteor } from 'meteor/meteor'
import { Mongo } from 'meteor/mongo'

type MaybePromise<T> = T | Promise<T>
type CursorResult = Mongo.Cursor<any> | void | null | false

export type PublishCompositeOptions = {
  find: (this: Meteor.Subscription, ...parentDocuments: any[]) => MaybePromise<CursorResult>
  children?: PublishCompositeOptions[] | ((...parentDocuments: any[]) => MaybePromise<PublishCompositeOptions[]>)
  collectionName?: string
  /** Use the documents only to find their children; do not send them to the client */
  internal?: boolean
}

/**
 * `publishComposite(...)` provides a flexible way to publish a set of related documents from various collections using a reactive join. This makes it easy to publish a whole tree of documents at once. The published collections are reactive and will update when additions/changes/deletions are made.
 */
export function publishComposite (
  name: string,
  options:
  | PublishCompositeOptions
  | PublishCompositeOptions[]
  | ((this: Meteor.Subscription, ...args: any[]) => MaybePromise<PublishCompositeOptions | PublishCompositeOptions[] | void | null | false>)
): void

export function enableDebugLogging (): void
