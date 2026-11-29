'use strict';

const USER = 'plugin::users-permissions.user';
const ROLE = 'plugin::users-permissions.role';
const MAPPING = 'plugin::owner-permissions.role-mapping';
const ROLE_READ = 'plugin::users-permissions.roles.read';
const ROLE_UPDATE = 'plugin::users-permissions.roles.update';
const REQUEST_RULES = Symbol('owner-permissions.rules');
const ACTIONS = new Map([
  ['findMany', 'find'],
  ['findFirst', 'find'],
  ['count', 'find'],
  ['findOne', 'findOne'],
  ['create', 'create'],
  ['update', 'update'],
  ['delete', 'delete'],
]);
const CORE_ACTIONS = [...new Set(ACTIONS.values())];
function isOwnerField(attribute) {
  return attribute?.type === 'relation' && attribute.relation === 'manyToOne' &&
    attribute.target === USER && !attribute.inversedBy && !attribute.mappedBy &&
    attribute.private === true;
}

function profileFor(strapi, uid) {
  const profiles = strapi.config.get('plugin::owner-permissions.collections', {});
  return Object.hasOwn(profiles, uid) ? profiles[uid] : undefined;
}

function requireProfile(condition, uid, message) {
  if (!condition) throw new Error(`[owner-permissions] ${uid}: ${message}`);
}

function supportsProfile(uid, schema) {
  return uid.startsWith('api::') && schema?.kind === 'collectionType' &&
    !schema.options?.draftAndPublish && !schema.pluginOptions?.i18n?.localized;
}

function ownerFieldsFor(strapi, uid, profile) {
  const path = profile.ownerPath.split('.');
  const [field, owner] = path;
  const relation = strapi.contentTypes[uid]?.attributes[field];
  const isToOne = relation?.type === 'relation' &&
    ['manyToOne', 'oneToOne'].includes(relation.relation);
  requireProfile(isToOne, uid, 'ownerPath must traverse a to-one relation');
  if (path.length === 1) {
    requireProfile(relation.target === USER && !relation.mappedBy, uid,
      'direct ownerPath must be a writable relation to Users & Permissions');
  } else {
    requireProfile(path.length === 2 && !relation.mappedBy &&
      profileFor(strapi, relation.target)?.ownerPath === owner &&
      strapi.contentTypes[relation.target]?.attributes[owner]?.target === USER,
    uid, 'derived ownerPath must reference an opted-in parent with a direct owner');
  }
  return path;
}

function sharedOwnerEdge(strapi, uid, field, attribute) {
  const source = profileFor(strapi, uid);
  const target = profileFor(strapi, attribute.target);
  if (!source || !target) return false;
  if (source.ownerPath === `${field}.${target.ownerPath}`) return true;
  const inverse = attribute.mappedBy;
  return Boolean(inverse && target.ownerPath === `${inverse}.${source.ownerPath}` &&
    strapi.contentTypes[attribute.target]?.attributes[inverse]?.target === uid &&
    strapi.contentTypes[attribute.target]?.attributes[inverse]?.inversedBy === field);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateProfiles(strapi) {
  const profiles = strapi.config.get('plugin::owner-permissions.collections', {});
  requireProfile(isRecord(profiles), 'collections', 'must be an object keyed by UID');
  requireProfile(!strapi.plugins.graphql || !Object.keys(profiles).length,
    'collections', 'GraphQL is unsupported');
  const schemas = { ...strapi.contentTypes, ...strapi.components };
  for (const [uid, profile] of Object.entries(profiles)) {
    requireProfile(supportsProfile(uid, schemas[uid]) && isRecord(profile) &&
      typeof profile.ownerPath === 'string' && isRecord(profile.populate ?? {}),
    uid, 'invalid collection profile');
    ownerFieldsFor(strapi, uid, profile);
  }

  function validatePopulate(uid, tree) {
    for (const [field, children] of Object.entries(tree)) {
      const attribute = schemas[uid]?.attributes[field];
      requireProfile(attribute && !attribute.private &&
        ['relation', 'component', 'media'].includes(attribute.type) &&
        (children === true || isRecord(children)), uid, `invalid populate field: ${field}`);
      if (attribute.type === 'relation') {
        requireProfile(attribute.target !== USER && (!profiles[attribute.target] ||
          sharedOwnerEdge(strapi, uid, field, attribute)), uid, `unsafe populate relation: ${field}`);
      }
      if (children !== true) {
        requireProfile(attribute.type !== 'media', uid, `nested media populate is unsupported: ${field}`);
        validatePopulate(attribute.component ?? attribute.target, children);
      }
    }
  }

  for (const [uid, profile] of Object.entries(profiles)) {
    validatePopulate(uid, profile.populate ?? {});
  }
  for (const [uid, schema] of Object.entries(schemas)) {
    for (const [field, attribute] of Object.entries(schema.attributes)) {
      if (attribute.type !== 'relation' || !profiles[attribute.target]) continue;
      if (field === 'localizations' && attribute.target === uid) continue;
      const targetOwner = profiles[attribute.target].ownerPath;
      const privateUserInverse = uid === USER && attribute.private === true &&
        attribute.mappedBy === targetOwner &&
        schemas[attribute.target].attributes[targetOwner]?.inversedBy === field;
      requireProfile(sharedOwnerEdge(strapi, uid, field, attribute) ||
        privateUserInverse, uid,
      `uncontrolled inbound relation to ${attribute.target}: ${field}`);
    }
  }
}

function discoverEligible(strapi) {
  if (strapi.plugins.graphql) return [];

  // Populated data can be loaded without invoking the target model's middleware.
  const blockedTargets = new Set();
  const schemas = { ...strapi.contentTypes, ...strapi.components };
  for (const [uid, schema] of Object.entries(schemas)) {
    for (const [field, attribute] of Object.entries(schema.attributes)) {
      if (field === 'localizations' && uid === attribute.target) continue;
      if (attribute.type === 'relation' && attribute.target) blockedTargets.add(attribute.target);
    }
  }

  const models = [];
  for (const [uid, schema] of Object.entries(strapi.contentTypes)) {
    if (!supportsProfile(uid, schema)) continue;
    const profile = profileFor(strapi, uid);
    if (profile) {
      models.push({ uid, label: schema.info.displayName, ownerFields: [profile.ownerPath] });
      continue;
    }
    if (blockedTargets.has(uid)) continue;

    const fields = Object.entries(schema.attributes).filter(
      ([field]) => !['createdBy', 'updatedBy', 'localizations'].includes(field),
    );
    const relations = fields.filter(
      ([, attribute]) => ['relation', 'media', 'component', 'dynamiczone'].includes(attribute.type),
    );
    if (!relations.length || relations.some(([, attribute]) => !isOwnerField(attribute))) continue;

    models.push({ uid, label: schema.info.displayName, ownerFields: relations.map(([field]) => field) });
  }
  return models;
}

function normalizeMapping(mapping) {
  return typeof mapping === 'string'
    ? { ownerField: mapping, actions: CORE_ACTIONS }
    : mapping;
}

function serializeMappings(mappings) {
  return Object.fromEntries(
    Object.entries(mappings).map(([uid, mapping]) => [uid, normalizeMapping(mapping)]),
  );
}

function firstInvalidMapping(mappings, eligible) {
  return Object.entries(mappings).find(
    ([uid, mapping]) => {
      const rule = normalizeMapping(mapping);
      return !rule || !Array.isArray(rule.actions) || rule.actions.length === 0 ||
        new Set(rule.actions).size !== rule.actions.length ||
        rule.actions.some((action) => !CORE_ACTIONS.includes(action)) ||
        !eligible.some((model) => model.uid === uid && model.ownerFields.includes(rule.ownerField));
    },
  );
}

function roleRoutes() {
  return [
    { method: 'GET', handler: 'roles.find', action: ROLE_READ },
    { method: 'PUT', handler: 'roles.update', action: ROLE_UPDATE },
  ].map(({ method, handler, action }) => ({
    method,
    path: '/roles/:id',
    handler,
    config: {
      policies: [{ name: 'admin::hasPermissions', config: { actions: [action] } }],
    },
  }));
}

function roleController({ strapi }) {
  const query = (uid) => strapi.db.query(uid);
  const getRole = async (ctx) => {
    const id = Number(ctx.params.id);
    if (!/^\d+$/.test(ctx.params.id) || !Number.isSafeInteger(id) || id < 1) {
      ctx.throw(400, 'Invalid role ID');
    }
    const role = await query(ROLE).findOne({ where: { id }, select: ['id', 'type'] });
    if (!role) ctx.throw(404, 'Role not found');
    return role;
  };
  const getSettings = async (role) => query(MAPPING).findOne({ where: { roleId: role.id } });
  const canConfigure = (ctx, role) =>
    role.type !== 'public' && Boolean(ctx.state.userAbility?.can(ROLE_UPDATE));

  return {
    async find(ctx) {
      const role = await getRole(ctx);
      const settings = await getSettings(role);
      ctx.body = {
        data: {
          eligible: discoverEligible(strapi),
          mappings: serializeMappings(settings?.mappings ?? {}),
          canConfigure: canConfigure(ctx, role),
        },
      };
    },
    async update(ctx) {
      const role = await getRole(ctx);
      if (!canConfigure(ctx, role)) ctx.throw(403, 'This role cannot use ownership rules');
      const input = ctx.request.body?.mappings;
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        ctx.throw(400, 'mappings must be an object keyed by content type UID');
      }

      const eligible = discoverEligible(strapi);
      const mappings = serializeMappings(input);
      const invalid = firstInvalidMapping(mappings, eligible);
      if (invalid) ctx.throw(400, `Unsupported ownership mapping: ${invalid[0]}`);

      const settings = await getSettings(role);
      if (settings) {
        await query(MAPPING).update({ where: { id: settings.id }, data: { mappings } });
      } else {
        await query(MAPPING).create({ data: { roleId: role.id, mappings } });
      }
      ctx.body = { data: { eligible, mappings, canConfigure: true } };
    },
  };
}

function ownerFilter(path, userId) {
  return path.split('.').reduceRight((filter, field) => ({ [field]: filter }), {
    id: { $eq: userId },
  });
}

function addOwnerFilter(params, filter) {
  params.filters = params.filters ? { $and: [params.filters, filter] } : filter;
}

function validateProfileQuery(ctx, strapi, uid, profile, roleMappings, query = {}) {
  const schemas = { ...strapi.contentTypes, ...strapi.components };
  function assertScalar(model, field) {
    if (['id', 'documentId', 'createdAt', 'updatedAt', 'publishedAt', 'locale'].includes(field)) {
      return;
    }
    const attribute = schemas[model]?.attributes[field];
    if (!attribute || attribute.private ||
        ['relation', 'component', 'media', 'dynamiczone', 'password', 'json'].includes(attribute.type)) {
      ctx.throw(400, `Unsupported query field: ${field}`);
    }
  }

  function validateFilters(filters) {
    if (!isRecord(filters)) ctx.throw(400, 'Invalid ownership filters');
    for (const [field, value] of Object.entries(filters)) {
      if (['$and', '$or'].includes(field)) {
        if (!Array.isArray(value)) ctx.throw(400, 'Invalid logical filter');
        value.forEach(validateFilters);
      } else if (field === '$not') {
        validateFilters(value);
      } else {
        assertScalar(uid, field);
      }
    }
  }

  function validateSort(sort) {
    if (typeof sort === 'string') {
      sort.split(',').forEach((clause) => assertScalar(uid, clause.split(':')[0]));
    } else if (Array.isArray(sort)) {
      sort.forEach(validateSort);
    } else if (isRecord(sort)) {
      for (const [field, direction] of Object.entries(sort)) {
        assertScalar(uid, field);
        if (typeof direction !== 'string') ctx.throw(400, 'Invalid sort');
      }
    } else {
      ctx.throw(400, 'Invalid sort');
    }
  }

  function ensurePopulateField(model, allowed, field) {
    if (typeof field !== 'string' || !Object.hasOwn(allowed, field)) {
      ctx.throw(400, 'Use explicitly permitted populate fields');
    }
    const attribute = schemas[model]?.attributes[field];
    if (attribute.type === 'relation' && profileFor(strapi, attribute.target) &&
      !normalizeMapping(roleMappings[attribute.target])?.actions.includes('find')) {
      ctx.throw(403, 'Access to the requested relation is disabled');
    }
    return attribute;
  }

  function validatePopulate(model, allowed, requested) {
    if (typeof requested === 'string') {
      requested = requested.split(',');
    }
    if (Array.isArray(requested)) {
      requested.forEach((field) => ensurePopulateField(model, allowed, field));
      return;
    }
    if (!isRecord(requested)) ctx.throw(400, 'Use explicitly permitted populate fields');
    for (const [field, options] of Object.entries(requested)) {
      if (options === false || options === 'false') continue;
      const attribute = ensurePopulateField(model, allowed, field);
      if (options === true || options === 'true') continue;
      if (!isRecord(options) || Object.keys(options).some((key) => key !== 'populate' && key !== 'fields')) {
        ctx.throw(400, 'Unsupported populate options');
      }
      const target = attribute.type === 'media' ? 'plugin::upload.file' :
        attribute.component ?? attribute.target;
      if (options.fields !== undefined) {
        const fields = typeof options.fields === 'string' ? options.fields.split(',') : options.fields;
        if (!Array.isArray(fields)) ctx.throw(400, 'Invalid selected fields');
        fields.forEach((entry) => assertScalar(target, entry));
      }
      if (options.populate !== undefined) {
        validatePopulate(target, allowed[field] === true ? {} : allowed[field], options.populate);
      }
    }
  }

  if (query.filters !== undefined) validateFilters(query.filters);
  if (query.sort !== undefined) validateSort(query.sort);
  if (query.populate !== undefined) validatePopulate(uid, profile.populate ?? {}, query.populate);
}

async function guardProfileWrite(ctx, strapi, uid, action, params, user, profile) {
  const [field, parentOwner] = profile.ownerPath.split('.');
  const input = ctx.request.body?.data;
  const attributes = strapi.contentTypes[uid].attributes;
  for (const [name, attribute] of Object.entries(attributes)) {
    if (attribute.type !== 'relation' || (!profileFor(strapi, attribute.target) &&
      attribute.target !== USER)) continue;
    if (name === field && parentOwner && action === 'create') continue;
    if ((input && Object.hasOwn(input, name)) || (params.data && Object.hasOwn(params.data, name))) {
      ctx.throw(400, 'Protected relationships cannot be written directly');
    }
  }
  if (action !== 'create') return;

  if (!parentOwner) {
    params.data = { ...params.data, [field]: user.id };
    return;
  }

  const documentId = params.data?.[field];
  if (typeof documentId !== 'string' || !documentId.trim()) {
    ctx.throw(400, 'The parent documentId is required');
  }
  const parent = await strapi.db.query(attributes[field].target).findOne({
    select: ['id'],
    where: { documentId, ...ownerFilter(parentOwner, user.id) },
  });
  if (!parent) ctx.throw(404, 'Document not found');
  params.data = { ...params.data, [field]: parent.id };
}

function installOwnership(strapi) {
  strapi.documents.use(async (context, next) => {
    const { uid, action, params } = context;
    const ctx = strapi.requestContext.get();
    if (!uid.startsWith('api::') || ctx?.state.route?.info?.type !== 'content-api') {
      return next();
    }
    ctx.state[REQUEST_RULES] ??= strapi.db.query(MAPPING).findMany({
      select: ['roleId', 'mappings'],
    });
    const rules = (await ctx.state[REQUEST_RULES]).filter(({ mappings }) => Object.hasOwn(mappings, uid));
    const profile = profileFor(strapi, uid);
    if (!profile && !rules.length) return next();

    const auth = ctx.state.auth;
    const user = auth?.strategy?.name === 'users-permissions' ? auth.credentials : null;
    const rule = rules.find(({ roleId }) => roleId === user?.role?.id);
    if (!user?.id || !user.documentId || !rule) {
      ctx.throw(403, 'An authorized user account is required for this content');
    }
    const { ownerField, actions } = normalizeMapping(rule.mappings[uid]);

    const coreAction = ACTIONS.get(action);
    if (!coreAction) {
      ctx.throw(403, 'This document action is disabled');
    }
    if (profile) {
      if (!actions.includes(coreAction)) ctx.throw(403, 'This document action is disabled');
      validateProfileQuery(ctx, strapi, uid, profile, rule.mappings, ctx.query);
      validateProfileQuery(ctx, strapi, uid, profile, rule.mappings, params);
    } else if (params.populate !== undefined || ctx.query.populate !== undefined) {
      ctx.throw(400, 'Populating protected content is unsupported');
    }

    if (actions.includes(coreAction)) {
      const filter = ownerFilter(ownerField, user.id);
      if (['find', 'findOne', 'delete'].includes(coreAction)) {
        addOwnerFilter(params, filter);
      }
      if (['findOne', 'update', 'delete'].includes(coreAction)) {
        if (typeof params.documentId !== 'string' || !params.documentId.trim()) {
          ctx.throw(400, 'A documentId is required');
        }
        // update() does not propagate filters to its primary lookup in Strapi 5.
        // The owner relation is immutable for client writes.
        const record = await strapi.db.query(uid).findOne({
          select: ['id'],
          where: { documentId: params.documentId, ...filter },
        });
        if (!record) ctx.throw(404, 'Document not found');
      }
    }

    if (profile && (coreAction === 'create' || coreAction === 'update')) {
      await guardProfileWrite(ctx, strapi, uid, coreAction, params, user, profile);
    } else if (coreAction === 'create' || coreAction === 'update') {
      const input = ctx.request.body?.data;
      const ownerFields = Object.entries(strapi.contentTypes[uid].attributes)
        .filter(([, attribute]) => isOwnerField(attribute))
        .map(([field]) => field);
      if (ownerFields.some((field) =>
        (input && Object.hasOwn(input, field)) || (params.data && Object.hasOwn(params.data, field))
      )) {
        ctx.throw(400, 'The owner relation is assigned by the server');
      }
      if (coreAction === 'create') {
        params.data = { ...params.data, [ownerField]: user.documentId };
      }
    }
    return next();
  });
}

module.exports = {
  config: {
    default: {},
    validator(config) {
      if (Object.hasOwn(config, 'mappings')) {
        throw new Error('Migrate file-based mappings to Roles settings before removing the old rule. See the README.');
      }
    },
  },
  contentTypes: {
    'role-mapping': {
      schema: {
        kind: 'collectionType',
        collectionName: 'owner_permissions_role_mappings',
        info: {
          singularName: 'role-mapping',
          pluralName: 'role-mappings',
          displayName: 'Ownership rules by role',
        },
        options: { draftAndPublish: false },
        pluginOptions: {
          'content-manager': { visible: false },
          'content-type-builder': { visible: false },
        },
        attributes: {
          roleId: { type: 'integer', required: true, unique: true, private: true },
          mappings: { type: 'json', required: true, private: true },
        },
      },
    },
  },
  controllers: { roles: roleController },
  routes: { admin: { type: 'admin', routes: roleRoutes() } },
  async bootstrap({ strapi }) {
    validateProfiles(strapi);
    const eligible = discoverEligible(strapi);
    for (const { mappings } of await strapi.db.query(MAPPING).findMany()) {
      const invalid = firstInvalidMapping(mappings, eligible);
      if (invalid) throw new Error(`[owner-permissions] persisted mapping no longer supported: ${invalid[0]}`);
    }
    installOwnership(strapi);
  },
};
