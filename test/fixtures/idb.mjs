/* 内存版 idb 驱动：与 workspace/idb.js 的 makeIdbDriver 同一接口（put/get/remove/all/count），
 * 单测不想起真 IndexedDB 时用它 */
export function memoryDriver() {
  const m = new Map();
  return {
    async put(store, value) { m.set(value.id, value); return true; },
    async get(store, id) { return m.get(id) || null; },
    async remove(store, id) { return m.delete(id); },
    async all(store) { return [...m.values()]; },
    async count(store) { return m.size; },
  };
}
