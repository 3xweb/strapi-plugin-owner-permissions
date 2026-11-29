'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const plugin = require('../strapi-server.js');

const USER = 'plugin::users-permissions.user';
const PLAN = 'api::plan.plan';
const LOG = 'api::log.log';

function fixture() {
  const collection = (attributes) => ({
    kind: 'collectionType',
    info: { displayName: 'Item' },
    attributes,
  });
  const relation = (target, cardinality, edges) => ({
    type: 'relation',
    relation: cardinality,
    target,
    ...edges,
  });
  const profiles = {
    [PLAN]: { ownerPath: 'owner', populate: { logs: true } },
    [LOG]: { ownerPath: 'plan.owner', populate: { plan: true } },
  };
  const contentTypes = {
    [PLAN]: collection({
      owner: relation(USER, 'oneToOne'),
      logs: relation(LOG, 'oneToMany', { mappedBy: 'plan' }),
    }),
    [LOG]: collection({
      plan: relation(PLAN, 'manyToOne', { inversedBy: 'logs' }),
    }),
    [USER]: collection({}),
  };
  const mappings = [];
  const parentLookups = [];
  let middleware;
  let context;
  const strapi = {
    config: { get: () => profiles },
    contentTypes,
    components: {},
    plugins: {},
    db: {
      query: () => ({
        findMany: () => mappings,
        findOne: ({ where }) => {
          parentLookups.push(where);
          return where.documentId === 'own-plan' ? { id: 7 } : null;
        },
      }),
    },
    documents: { use: (handler) => { middleware = handler; } },
    requestContext: { get: () => context },
  };
  return {
    async dispatch(uid, action, params = {}, query = {}) {
      context = {
        query,
        request: {},
        state: {
          route: { info: { type: 'content-api' } },
          auth: {
            strategy: { name: 'users-permissions' },
            credentials: { id: 1, documentId: 'alice', role: { id: 2 } },
          },
        },
        throw(status, message) {
          throw Object.assign(new Error(message), { status });
        },
      };
      return middleware({ uid, action, params }, () => params);
    },
    activate(logActions = ['find', 'create', 'update']) {
      mappings.push({
        roleId: 2,
        mappings: {
          [PLAN]: { ownerField: 'owner', actions: ['find', 'create', 'update'] },
          [LOG]: { ownerField: 'plan.owner', actions: logActions },
        },
      });
    },
    bootstrap: () => plugin.bootstrap({ strapi }),
    addInbound() {
      contentTypes['api::other.other'] = collection({ logs: relation(LOG, 'oneToMany') });
    },
    parentLookups,
  };
}

test('explicit profiles fail closed unless the role allows that action', async () => {
  const app = fixture();
  await app.bootstrap();
  await assert.rejects(app.dispatch(PLAN, 'findMany'), { status: 403 });
  app.activate();
  await assert.rejects(app.dispatch(PLAN, 'delete', { documentId: 'own-plan' }), { status: 403 });
});

test('applies derived ownership to list and count, including client OR filters', async () => {
  const app = fixture();
  app.activate();
  await app.bootstrap();
  const filters = { $or: [{ documentId: { $eq: 'a' } }, { documentId: { $eq: 'b' } }] };
  const populate = { plan: true };
  const owner = { plan: { owner: { id: { $eq: 1 } } } };
  const list = await app.dispatch(LOG, 'findMany', { filters, populate });
  assert.deepEqual(list.filters, { $and: [filters, owner] });
  assert.deepEqual(list.populate, populate);
  assert.deepEqual((await app.dispatch(LOG, 'count')).filters, owner);
});

test('rejects relation filters, wildcard populate, and nested populate filters', async () => {
  const app = fixture();
  app.activate();
  await app.bootstrap();
  await assert.rejects(app.dispatch(PLAN, 'findMany', { populate: '*' }), { status: 400 });
  await assert.rejects(app.dispatch(PLAN, 'findMany', {
    populate: { logs: { filters: { documentId: { $eq: 'a' } } } },
  }), { status: 400 });
  await assert.rejects(app.dispatch(PLAN, 'findMany', {}, {
    filters: { $or: [{ owner: { id: 2 } }] },
  }), { status: 400 });
});

test('requires a target read grant when populating a protected relation', async () => {
  const app = fixture();
  app.activate(['create']);
  await app.bootstrap();
  await assert.rejects(app.dispatch(PLAN, 'findMany', { populate: { logs: true } }), { status: 403 });
});

test('assigns the caller on create, validates derived parents, and prevents reparenting', async () => {
  const app = fixture();
  app.activate();
  await app.bootstrap();
  const plan = await app.dispatch(PLAN, 'create', { data: {} });
  assert.deepEqual(plan.data, { owner: 1 });
  const log = await app.dispatch(LOG, 'create', { data: { plan: 'own-plan' } });
  assert.deepEqual(log.data, { plan: 7 });
  assert.deepEqual(app.parentLookups[0], { documentId: 'own-plan', owner: { id: { $eq: 1 } } });
  await assert.rejects(app.dispatch(LOG, 'create', { data: { plan: 'other-plan' } }), { status: 404 });
  await assert.rejects(app.dispatch(LOG, 'create', { data: { plan: { connect: ['own-plan'] } } }), { status: 400 });
  await assert.rejects(app.dispatch(PLAN, 'update', {
    documentId: 'own-plan', data: { logs: { connect: ['log'] } },
  }), { status: 400 });
  await assert.rejects(app.dispatch(LOG, 'update', {
    documentId: 'own-plan', data: { plan: 'other-plan' },
  }), { status: 400 });
});

test('rejects uncontrolled incoming relationships at startup', async () => {
  const app = fixture();
  app.addInbound();
  await assert.rejects(app.bootstrap(), /uncontrolled inbound relation/);
});
