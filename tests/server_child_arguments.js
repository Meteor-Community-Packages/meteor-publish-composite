/* global describe, it */
import assert from 'assert'

import Publication from '../lib/publication'
import Subscription from '../lib/subscription'
import { FakeCollection, createClient, createObserverRegistry, flush } from './fakes'

// #216: a child find() and a children function receive the parent documents,
// nearest parent first, both when they are first published and whenever a
// change further up publishes them again.

// teams -> members -> tasks -> notes
const createScenario = ({ taskChildren } = {}) => {
  const registry = createObserverRegistry()
  const teams = new FakeCollection('teams', registry)
  const members = new FakeCollection('members', registry)
  const tasks = new FakeCollection('tasks', registry)
  const notes = new FakeCollection('notes', registry)
  const calls = []
  // 'tasks.find m1#1 t1#2': called with member m1 (version 1) and team t1 (version 2)
  const record = (name, docs) => calls.push([name, ...docs.map(doc => `${doc._id}#${doc.v}`)].join(' '))

  const noteLevel = [{
    find (...docs) {
      record('notes.find', docs)
      return notes.find(note => note.taskId === docs[0]._id)
    }
  }]
  const options = {
    find (...docs) {
      record('teams.find', docs)
      return teams.find()
    },
    children: [{
      find (...docs) {
        record('members.find', docs)
        return members.find(member => member.teamId === docs[0]._id)
      },
      children: [{
        find (...docs) {
          record('tasks.find', docs)
          return tasks.find(task => task.memberId === docs[0]._id)
        },
        children: taskChildren
          ? (...docs) => {
              record('tasks.children', docs)
              return noteLevel
            }
          : noteLevel
      }]
    }]
  }

  teams.insert({ _id: 't1', v: 1 })
  members.insert({ _id: 'm1', teamId: 't1', v: 1 })
  tasks.insert({ _id: 'k1', memberId: 'm1', v: 1 })
  notes.insert({ _id: 'n1', taskId: 'k1', v: 1 })

  const publish = async () => {
    const publication = new Publication(new Subscription(createClient().meteorSub), options)
    await publication.publish()
    await publication.awaitPromises()
    await flush()
    return publication
  }
  // The calls made since the last time this was asked
  const newCalls = () => calls.splice(0)

  return { members, newCalls, publish, tasks, teams }
}

describe('publishComposite — arguments of find() and children()', function () {
  it('passes the parent documents, nearest first, when first published', async () => {
    const scenario = createScenario()
    const publication = await scenario.publish()

    assert.deepStrictEqual(scenario.newCalls(), [
      'teams.find',
      'members.find t1#1',
      'tasks.find m1#1 t1#1',
      'notes.find k1#1 m1#1 t1#1'
    ])
    publication.unpublish()
  })

  it('passes the same arguments, with the new document, after the top level document changes', async () => {
    const scenario = createScenario()
    const publication = await scenario.publish()
    scenario.newCalls()

    scenario.teams.update('t1', { v: 2 })
    await flush()

    assert.deepStrictEqual(scenario.newCalls(), [
      'members.find t1#2',
      'tasks.find m1#1 t1#2',
      'notes.find k1#1 m1#1 t1#2'
    ])
    publication.unpublish()
  })

  it('passes the same arguments, with the new document, after a document in the middle changes', async () => {
    const scenario = createScenario()
    const publication = await scenario.publish()
    scenario.newCalls()

    scenario.members.update('m1', { v: 2 })
    await flush()
    assert.deepStrictEqual(scenario.newCalls(), [
      'tasks.find m1#2 t1#1',
      'notes.find k1#1 m1#2 t1#1'
    ])

    // A change further up after that still reaches every level below it
    scenario.teams.update('t1', { v: 2 })
    await flush()
    assert.deepStrictEqual(scenario.newCalls(), [
      'members.find t1#2',
      'tasks.find m1#2 t1#2',
      'notes.find k1#1 m1#2 t1#2'
    ])

    scenario.tasks.update('k1', { v: 2 })
    await flush()
    assert.deepStrictEqual(scenario.newCalls(), [
      'notes.find k1#2 m1#2 t1#2'
    ])
    publication.unpublish()
  })

  it('passes a children function the same arguments as the find() of its children', async () => {
    const scenario = createScenario({ taskChildren: true })
    const publication = await scenario.publish()
    assert.deepStrictEqual(scenario.newCalls(), [
      'teams.find',
      'members.find t1#1',
      'tasks.find m1#1 t1#1',
      'tasks.children k1#1 m1#1 t1#1',
      'notes.find k1#1 m1#1 t1#1'
    ])

    scenario.teams.update('t1', { v: 2 })
    await flush()
    assert.deepStrictEqual(scenario.newCalls(), [
      'members.find t1#2',
      'tasks.find m1#1 t1#2',
      'tasks.children k1#1 m1#1 t1#2',
      'notes.find k1#1 m1#1 t1#2'
    ])
    publication.unpublish()
  })
})
