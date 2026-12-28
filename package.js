/* globals Package Npm */
Package.describe({
  name: 'reywood:publish-composite',
  summary: 'Publish a set of related documents from multiple collections with a reactive join.',
  version: '2.0.0',
  git: 'https://github.com/Meteor-Community-Packages/meteor-publish-composite'
})

Package.onUse((api) => {
  api.versionsFrom('3.6')
  api.use([
    'check',
    'ecmascript',
    'modules',
    'logging',
    'ddp'
  ], ['server'])
  api.types('definitions.d.ts')
  api.mainModule('lib/publish_composite.js', 'server')
  api.addFiles([
    'lib/logging.js',
    'lib/publication.js',
    'lib/subscription.js'
  ], 'server')
})

// meteor test-packages reywood:publish-composite --driver-package meteortesting:mocha
Package.onTest((api) => {
  api.use([
    'ecmascript',
    'modules',
    'mongo'
  ], ['client', 'server'])
  api.use([
    'meteortesting:mocha@3.4.0'
  ], ['client', 'server'])
  api.use([
    'reywood:publish-composite',
    'underscore',
    'ddp-client'
  ], 'server')

  api.use('tracker', 'client')
  api.addFiles('tests/common.js', ['client', 'server'])
  api.addFiles('tests/client.js', 'client')
  api.addFiles('tests/fakes.js', 'server')
  api.addFiles('tests/server.js', 'server')
  api.addFiles('tests/server_exports.js', 'server')
  api.addFiles('tests/server_event_order.js', 'server')
  api.addFiles('tests/server_lifecycle.js', 'server')
  api.addFiles('tests/server_child_arguments.js', 'server')
  api.addFiles('tests/server_observers.js', 'server')
  api.addFiles('tests/server_retention.js', 'server')
  api.addFiles('tests/server_shared_fields.js', 'server')
  api.addFiles('tests/server_field_projection.js', 'server')
  api.addFiles('tests/server_internal.js', 'server')
  api.addFiles('tests/server_children_function.js', 'server')
  api.addFiles('tests/server_async_transform.js', 'server')
  api.addFiles('tests/server_transform.js', 'server')
})
