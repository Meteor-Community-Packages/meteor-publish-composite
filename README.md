# meteor-publish-composite

`publishComposite(...)` provides a flexible way to publish a set of related documents from various collections using a reactive join. This makes it easy to publish a whole tree of documents at once. The published collections are reactive and will update when additions/changes/deletions are made.

## Project

[![Project Status: Active – The project has reached a stable, usable state and is being actively developed.](https://www.repostatus.org/badges/latest/active.svg)](https://www.repostatus.org/#active)
![GitHub](https://img.shields.io/github/license/Meteor-Community-Packages/meteor-publish-composite)
[![JavaScript Style Guide](https://img.shields.io/badge/code_style-standard-brightgreen.svg)](https://standardjs.com)
![GitHub tag (latest SemVer)](https://img.shields.io/github/v/tag/Meteor-Community-Packages/meteor-publish-composite?label=latest&sort=semver)
[![](https://img.shields.io/badge/semver-2.0.0-success)](http://semver.org/spec/v2.0.0.html) <!-- ALL-CONTRIBUTORS-BADGE:START - Do not remove or modify this section -->
[![All Contributors](https://img.shields.io/badge/all_contributors-9-orange.svg?style=flat-square)](#contributors-)
<!-- ALL-CONTRIBUTORS-BADGE:END -->

This project differs from many other parent/child relationship mappers in its flexibility. The relationship between a parent and its children can be based on almost anything. For example, let's say you have a site that displays news articles. On each article page, you would like to display a list at the end containing a couple of related articles. You could use `publishComposite` to publish the primary article, scan the body for keywords which are then used to search for other articles, and publish these related articles as children. Of course, the keyword extraction and searching are up to you to implement.

*Found a problem with this package? [See below for instructions on reporting](#reporting-issuesbugs).*

## Installation

Version 2 requires Meteor 3.6 or later. For TypeScript, [configure native declarations](https://docs.meteor.com/cli/using-core-types) and run `meteor types` in your app after installing or updating the package.

```sh
$ meteor add reywood:publish-composite
```


## Usage

This package exports a function on the server. Import it from the package; since version 2 it is no longer available as `Meteor.publishComposite` or as a global.

```javascript
import { publishComposite } from 'meteor/reywood:publish-composite';
```

#### publishComposite(name, options)

Arguments

* **`name`** -- *string*

    The name of the publication

* **`options`** -- *object literal or callback function (supports async)*

    An object literal specifying the configuration of the composite publication **or** a function that returns said object literal. If a function is used, it will receive the arguments passed to `Meteor.subscribe('myPub', arg1, arg2, ...)` (much like the `func` argument of [`Meteor.publish`](http://docs.meteor.com/#meteor_publish)). Basically, if your publication will take **no** arguments, pass an object literal for this argument. If your publication **will** take arguments, use a function that returns an object literal.

    The object literal must have a `find` property, and can optionally have `children` and `collectionName` properties.

    * **`find`** -- *function (required)*

        A function that returns a MongoDB cursor (e.g., `return Meteor.users.find({ active: true });`)

        At the top level it is called without arguments. In `children` it is called with the parent documents, starting with the nearest parent and working up to the top level: `find(parent, grandparent, ...)`. When one of those documents changes, it is called again with the same arguments, the changed document being the new version.

        The arguments of `Meteor.subscribe` are not passed to `find`. To use them, pass a function as `options`, as in [Example 2](#example-2-a-publication-that-does-take-arguments).

    * **`children`** -- *array (optional)* or *function (supports async)*

        - An array containing any number of object literals with this same structure
        - A function that returns such an array, which helps to build it dynamically
        based on conditions (like the values of document fields). It is called with
        the same arguments as the `find` functions of the children it returns: the
        document they belong to, followed by that document's parents, nearest first.
        It is called again when that document changes.

    * **`collectionName`** -- *string (optional)*

        A string specifying an alternate collection name to publish documents to (see [this blog post][blog-collection-name] for more details)

    * **`internal`** -- *boolean (optional)*

        When `true`, the documents this `find` returns are not sent to the client. They are still passed to `children`, so they can be used to find other documents. See [Example 4](#example-4-internal-documents).

    Example:

    ```javascript
    {
        find() {
            // Must return a cursor containing top level documents
        },
        children: [
            {
                find(topLevelDocument) {
                    // Called for each top level document. Top level document is passed
                    // in as an argument.
                    // Must return a cursor of second tier documents.
                },
                children: [
                    {
                        collectionName: 'alt', // Docs from this find will be published to the 'alt' collection
                        find(secondTierDocument, topLevelDocument) {
                            // Called for each second tier document. These find functions
                            // will receive all parent documents starting with the nearest
                            // parent and working all the way up to the top level as
                            // arguments.
                            // Must return a cursor of third tier documents.
                        },
                        children: [
                           // Repeat as many levels deep as you like
                        ]
                    }
                ]
            },
            {
                find(topLevelDocument) {
                    // Also called for each top level document.
                    // Must return another cursor of second tier documents.
                }
                // The children property is optional at every level.
            }
        ]
    }
    ```

    Example with children as function:

    ```javascript
    {
      find() {
          return Notifications.find();
      },
      async children(parentNotification) {
        // children is a function (can be asynchronous) that returns an array of objects.
        // It takes parent documents as arguments and dynamically builds children array.

        // async children function allows the use of await to dynamically build children array
        const userAllowsNotifications = await CustomUserLibrary.allowsNotifications(); 

        if (!userAllowsNotifications) {
          return [];
        }
    
        if (parentNotification.type === 'about_post') {
          return [{
            find(notification) {
              return Posts.find(parentNotification.objectId);
            }
          }];
        }
        return [
          {
            find(notification) {
              return Comments.find(parentNotification.objectId);
            }
          }
        ]
      }
    }
    ```

#### Documents published more than once

The same document can be returned by several `find` functions, for example by the children of two different parents, and each may return different `fields` of it. The client receives the union of those fields. A field is removed from the client once no `find` returns it any more, and the document is removed once no `find` returns it at all.

## Examples

### Example 1: A publication that takes **no** arguments.

First, we'll create our publication on the server.

```javascript
// Server
import { publishComposite } from 'meteor/reywood:publish-composite';

publishComposite('topTenPosts', {
    find() {
        // Find top ten highest scoring posts
        return Posts.find({}, { sort: { score: -1 }, limit: 10 });
    },
    children: [
        {
            find(post) {
                // Find post author. Even though we only want to return
                // one record here, we use "find" instead of "findOne"
                // since this function should return a cursor.
                return Meteor.users.find(
                    { _id: post.authorId },
                    { fields: { profile: 1 } });
            }
        },
        {
            find(post) {
                // Find top two comments on post
                return Comments.find(
                    { postId: post._id },
                    { sort: { score: -1 }, limit: 2 });
            },
            children: [
                {
                    find(comment, post) {
                        // Find user that authored comment.
                        return Meteor.users.find(
                            { _id: comment.authorId },
                            { fields: { profile: 1 } });
                    }
                }
            ]
        }
    ]
});
```

Next, we subscribe to our publication on the client.

```javascript
// Client
Meteor.subscribe('topTenPosts');
```

Now we can use the published data in one of our templates.

```handlebars
<template name="topTenPosts">
    <h1>Top Ten Posts</h1>
    <ul>
        {{#each posts}}
            <li>{{title}} -- {{postAuthor.profile.name}}</li>
        {{/each}}
    </ul>
</template>
```

```javascript
Template.topTenPosts.helpers({
    posts() {
        return Posts.find({}, { sort: { score: -1 }, limit: 10 });
    },

    postAuthor() {
        // We use this helper inside the {{#each posts}} loop, so the context
        // will be a post object. Thus, we can use this.authorId.
        return Meteor.users.findOne(this.authorId);
    }
})
```

### Example 2: A publication that **does** take arguments

Note a function is passed for the `options` argument to `publishComposite`.

```javascript
// Server
import { publishComposite } from 'meteor/reywood:publish-composite';

publishComposite('postsByUser', function(userId, limit) {
    return {
        find() {
            // Find posts made by user. Note arguments for callback function
            // being used in query.
            return Posts.find({ authorId: userId }, { limit: limit });
        },
        children: [
            // This section will be similar to that of the previous example.
        ]
    }
});
```

```javascript
// Client
var userId = 1, limit = 10;
Meteor.subscribe('postsByUser', userId, limit);
```

### Example 3: A publication from async function

Note a function is passed for the `options` argument to `publishComposite`.

```javascript
// Server
import { publishComposite } from 'meteor/reywood:publish-composite';

publishComposite('postsByUser', async function(userId) {
    const user = await Users.findOneAsync(userId)
    const limit = user.limit

    return {
        find() {
            // Find posts made by user. Note arguments for callback function
            // being used in query.
            return Posts.find({ authorId: userId }, { limit: limit });
        },
        children: [
            // This section will be similar to that of the previous example.
            // Note from above, children can be a function (optionally async) in order to dynamically build the children array
        ]
    }
});
```

### Example 4: Internal documents

Documents of an `internal` level are used to find their children but never published. Use this to look up documents through data the client must not see, or to publish only some fields of a document while its children query by the others.

```javascript
// Server
import { publishComposite } from 'meteor/reywood:publish-composite';

publishComposite('teamOfPost', function(postId) {
    return {
        find() {
            return Posts.find({ _id: postId });
        },
        children: [
            {
                // The author's user document holds private fields, so it is
                // only used to find the team and is not published itself
                internal: true,
                find(post) {
                    return Meteor.users.find({ _id: post.authorId }, { fields: { teamId: 1 } });
                },
                children: [
                    {
                        find(user, post) {
                            return Teams.find({ _id: user.teamId });
                        }
                    },
                    {
                        // Publish only the public fields of the same user
                        find(user, post) {
                            return Meteor.users.find({ _id: user._id }, { fields: { username: 1 } });
                        }
                    }
                ]
            }
        ]
    }
});
```

## Transforming documents

A `transform` on the cursor that `find` returns is applied to its documents before they are published. This differs from a cursor returned by `Meteor.publish`, which ignores `transform`. Use it to add, remove or combine fields:

```javascript
publishComposite('postsWithReactions', {
    find() {
        return Posts.find({}, {
            // Publishes `reactions` instead of `likes` and `shares`
            transform({ likes, shares, ...post }) {
                return { ...post, reactions: likes + shares };
            }
        });
    }
});
```

* The transformed document is also what the `find` functions of the children receive. To use a field for finding children without publishing it, see the [`internal` option](#example-4-internal-documents) instead.
* The transform must keep the `_id` of the document.
* On Meteor 3 the transform may be an async function.
* A `transform` set on the collection applies as well. Pass `transform: null` to `find` to publish the documents as they are stored.

## Known issues

**Avoid publishing very large sets of documents**

This package is great for publishing small sets of related documents. If you use it for large sets of documents with many child publications, you'll probably experience performance problems. Using this package to publish documents for a page with infinite scrolling is probably a bad idea. It's hard to offer exact numbers (i.e. don't publish more than X parent documents with Y child publications) so some experimentation may be necessary on your part to see what works for your application.

**Arrow functions**

You will not be able to access `this.userId` inside your `find` functions if you use [arrow functions](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Functions/Arrow_functions).

## Testing

Run these commands from the package directory. The tests import Chai from the package's dev dependencies.

To run the client tests interactively, open the URL Meteor prints in your browser.

```shell
npm ci
meteor test-packages ./ --driver-package meteortesting:mocha
```

To run both suites headlessly as in [GitHub Actions](.github/workflows/test.yml), use a temporary Meteor test app.
The command prints server and client results in the terminal and exits with a nonzero status if either suite fails.

```shell
npm ci
test_app=$(mktemp -d)
(cd "$test_app" && npm init -y && npm i puppeteer@24.43.1 @babel/runtime@8.1.8)
TEST_BROWSER_DRIVER=puppeteer meteor --release 3.6.4 test-packages ./ --once \
  --driver-package meteortesting:mocha --test-app-path "$test_app"
```

After the run, you can delete the temporary directory stored in `$test_app`.
The mutation tests wait up to two seconds for the expected changes to reach Minimongo.
If a change never arrives, the console shows the last failed assertion.

One memory test asks the garbage collector whether removed documents were freed. It is skipped unless the server runs with `--expose-gc`; set `SERVER_NODE_OPTIONS=--expose-gc` to include it.

## Reporting issues/bugs

If you are experiencing an issue with this package, please create a GitHub repo with the simplest possible Meteor app that demonstrates the problem. This will go a long way toward helping me to diagnose the problem.

## More info

For more info on how to use `publishComposite`, check out these blog posts:

* [Publishing Reactive Joins in Meteor][blog-reactive-joins]
* [Publishing to an Alternative Client-side Collection in Meteor][blog-collection-name]

Note that these articles use the old pre-import notation, `Meteor.publishComposite`, which was removed in version 2. Import `publishComposite` from the package instead.


[blog-reactive-joins]: http://braindump.io/meteor/2014/09/12/publishing-reactive-joins-in-meteor.html
[blog-collection-name]: http://braindump.io/meteor/2014/09/20/publishing-to-an-alternative-clientside-collection-in-meteor.html

## Alternatives

While we are happy that you find this package of value, there are limitations, especially on high traffic applications.
There are also other solutions that can solve the problems that publish-composite solves, so here is a list of possible alternatives:

### MongoDB Aggregations

MongoDB itself has a functionality called Aggregations which allows you to combine data from multiple collections into
one document. It also has other useful features that you can utilize. The downside is that unless you use [reactive-aggregate](https://atmospherejs.com/tunguska/reactive-aggregate)
package the aggregations are not reactive and things it is not the easiest to learn or master.

* [Learn more](https://www.mongodb.com/docs/manual/meta/aggregation-quick-reference/)

### GraphQL

GraphQL allows you to specify exactly which data you need and even embed child documents. Apollo GraphQL also has an [official package]((https://atmospherejs.com/meteor/apollo))
and there is the `apollo` starter skeleton in Meteor itself to get you started quickly.

* [Official Meteor Apollo package](https://atmospherejs.com/meteor/apollo)

## Contributors ✨

Thanks goes to these wonderful people ([emoji key](https://allcontributors.org/docs/en/emoji-key)):

<!-- ALL-CONTRIBUTORS-LIST:START - Do not remove or modify this section -->
<!-- prettier-ignore-start -->
<!-- markdownlint-disable -->
<table>
  <tbody>
    <tr>
      <td align="center" valign="top" width="14.28%"><a href="http://braindump.io"><img src="https://avatars3.githubusercontent.com/u/1796302?v=4&size=100" width="100px" height="100px" alt="Sean Dwyer"/><br /><sub><b>Sean Dwyer</b></sub></a><br /><a href="https://github.com/Meteor-Community-Packages/meteor-publish-composite/commits?author=reywood" title="Code">💻</a> <a href="https://github.com/Meteor-Community-Packages/meteor-publish-composite/commits?author=reywood" title="Documentation">📖</a> <a href="#ideas-reywood" title="Ideas, Planning, & Feedback">🤔</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/sebakerckhof"><img src="https://avatars0.githubusercontent.com/u/88471?v=4&size=100" width="100px" height="100px" alt="Seba Kerckhof"/><br /><sub><b>Seba Kerckhof</b></sub></a><br /><a href="https://github.com/Meteor-Community-Packages/meteor-publish-composite/commits?author=sebakerckhof" title="Code">💻</a> <a href="https://github.com/Meteor-Community-Packages/meteor-publish-composite/pulls?q=is%3Apr+reviewed-by%3Asebakerckhof" title="Reviewed Pull Requests">👀</a> <a href="https://github.com/Meteor-Community-Packages/meteor-publish-composite/commits?author=sebakerckhof" title="Tests">⚠️</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/rclai"><img src="https://avatars0.githubusercontent.com/u/1316261?v=4&size=100" width="100px" height="100px" alt="Richard Lai"/><br /><sub><b>Richard Lai</b></sub></a><br /><a href="https://github.com/Meteor-Community-Packages/meteor-publish-composite/issues?q=author%3Arclai" title="Bug reports">🐛</a> <a href="https://github.com/Meteor-Community-Packages/meteor-publish-composite/commits?author=rclai" title="Code">💻</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/zimme"><img src="https://avatars3.githubusercontent.com/u/1215414?v=4&size=100" width="100px" height="100px" alt="Simon Fridlund"/><br /><sub><b>Simon Fridlund</b></sub></a><br /><a href="https://github.com/Meteor-Community-Packages/meteor-publish-composite/commits?author=zimme" title="Code">💻</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/patrickml"><img src="https://avatars3.githubusercontent.com/u/7581369?v=4&size=100" width="100px" height="100px" alt="Patrick Lewis"/><br /><sub><b>Patrick Lewis</b></sub></a><br /><a href="https://github.com/Meteor-Community-Packages/meteor-publish-composite/commits?author=patrickml" title="Code">💻</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/nabiltntn"><img src="https://avatars1.githubusercontent.com/u/223719?v=4&size=100" width="100px" height="100px" alt="nabiltntn"/><br /><sub><b>nabiltntn</b></sub></a><br /><a href="https://github.com/Meteor-Community-Packages/meteor-publish-composite/commits?author=nabiltntn" title="Code">💻</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/czeslaaw"><img src="https://avatars2.githubusercontent.com/u/1939060?v=4&size=100" width="100px" height="100px" alt="Krzysztof Czech"/><br /><sub><b>Krzysztof Czech</b></sub></a><br /><a href="https://github.com/Meteor-Community-Packages/meteor-publish-composite/commits?author=czeslaaw" title="Code">💻</a></td>
    </tr>
    <tr>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/StorytellerCZ"><img src="https://avatars2.githubusercontent.com/u/1715235?v=4&size=100" width="100px" height="100px" alt="Jan Dvorak"/><br /><sub><b>Jan Dvorak</b></sub></a><br /><a href="https://github.com/Meteor-Community-Packages/meteor-publish-composite/commits?author=StorytellerCZ" title="Code">💻</a> <a href="https://github.com/Meteor-Community-Packages/meteor-publish-composite/commits?author=StorytellerCZ" title="Documentation">📖</a> <a href="#infra-StorytellerCZ" title="Infrastructure (Hosting, Build-Tools, etc)">🚇</a> <a href="#maintenance-StorytellerCZ" title="Maintenance">🚧</a> <a href="#tool-StorytellerCZ" title="Tools">🔧</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://duodeka.nl/"><img src="https://avatars2.githubusercontent.com/u/12446296?v=4&size=100" width="100px" height="100px" alt="Koen [XII]"/><br /><sub><b>Koen [XII]</b></sub></a><br /><a href="https://github.com/Meteor-Community-Packages/meteor-publish-composite/commits?author=KoenLav" title="Code">💻</a></td>
    </tr>
  </tbody>
</table>

<!-- markdownlint-restore -->
<!-- prettier-ignore-end -->

<!-- ALL-CONTRIBUTORS-LIST:END -->

This project follows the [all-contributors](https://github.com/all-contributors/all-contributors) specification. Contributions of any kind welcome!
