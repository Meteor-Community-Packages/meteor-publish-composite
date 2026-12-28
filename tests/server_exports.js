/* global describe, it */
import assert from 'assert'
import { Meteor } from 'meteor/meteor'
import * as api from 'meteor/reywood:publish-composite'

describe('publishComposite — package exports', function () {
  it('exports publishComposite and enableDebugLogging from the module', () => {
    assert.strictEqual(typeof api.publishComposite, 'function')
    assert.strictEqual(typeof api.enableDebugLogging, 'function')
  })

  it('does not add publishComposite to Meteor', () => {
    assert.strictEqual(Meteor.publishComposite, undefined)
  })

  it('does not define server globals', () => {
    // Neither name is imported in this file, so they only resolve as globals
    assert.strictEqual(typeof publishComposite, 'undefined')
    assert.strictEqual(typeof enableDebugLogging, 'undefined')
  })
})
