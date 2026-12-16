/** In-memory fakes for State and Database Storage used by unit tests. */
export function memoryHistory({ failOn = {} } = {}) {
  const docs = new Map();
  const calls = { find: [], createIndex: [] };
  const fail = (op) => {
    if (failOn[op]) throw failOn[op];
  };
  const matches = (doc, filter) => {
    if (filter.customer_key !== undefined && doc.customer_key !== filter.customer_key) return false;
    if (filter.$or) {
      return filter.$or.some((clause) =>
        (clause.event_time?.$lt !== undefined && doc.event_time < clause.event_time.$lt) ||
        (typeof clause.event_time === 'string' && doc.event_time === clause.event_time && doc._id < clause._id.$lt));
    }
    return true;
  };
  return {
    docs,
    calls,
    async insertOne(doc) {
      fail('insertOne');
      if (docs.has(doc._id)) throw Object.assign(new Error('E11000 duplicate key error'), { code: 11000 });
      docs.set(doc._id, structuredClone(doc));
      return { acknowledged: true };
    },
    async findOne(filter) {
      fail('findOne');
      return docs.get(filter._id) ?? null;
    },
    async updateOne(filter, update) {
      fail('updateOne');
      const doc = docs.get(filter._id);
      if (doc) Object.assign(doc, update.$set);
      return { acknowledged: true };
    },
    find(filter) {
      calls.find.push(structuredClone(filter));
      let sorted = [];
      let max = Infinity;
      const cursor = {
        sort() { return cursor; },
        limit(n) { max = n; return cursor; },
        async toArray() {
          fail('find');
          sorted = [...docs.values()].filter((d) => matches(d, filter))
            .sort((a, b) => (a.event_time === b.event_time ? (a._id < b._id ? 1 : -1) : a.event_time < b.event_time ? 1 : -1));
          return sorted.slice(0, max).map((d) => structuredClone(d));
        },
      };
      return cursor;
    },
    async createIndex(key, options) {
      calls.createIndex.push({ key, options });
      fail('createIndex');
      return options.name;
    },
  };
}

export function memoryState({ failPut } = {}) {
  const records = new Map();
  return {
    records,
    async put(key, record) {
      if (failPut) throw failPut;
      records.set(key, structuredClone(record));
    },
    async get(key) {
      return records.get(key) ?? null;
    },
  };
}
