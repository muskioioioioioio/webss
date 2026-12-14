// Only used if the normal extension storage write fails. A single recovery
// slot is enough; a successful newer save retires the slot.
function recoveryStore(op, snapshot) {
  return new Promise((resolve,reject) => {
    const req = indexedDB.open("webss-recovery",1);
    req.onerror = () => reject(req.error);
    req.onupgradeneeded = () => req.result.createObjectStore("session");
    req.onsuccess = () => {
      const db = req.result;
      try {
        const tx = db.transaction("session",op === "get" ? "readonly" : "readwrite");
        const store = tx.objectStore("session");
        const task = op === "put" ? store.put(snapshot,"latest") : store[op]("latest");
        tx.oncomplete = () => resolve(task.result);
        tx.onabort = () => reject(tx.error);
      } catch (e) { reject(e); }
      finally { db.close(); }
    };
  });
}

export function sessionQueue(write, backup = recoveryStore) {
  let tail = Promise.resolve();
  let recovery = false;
  function enqueue(fn) {
    const task = tail.then(fn,fn);
    tail = task.catch(() => {});
    return task;
  }
  return {
    async load(saved) {
      if (backup === recoveryStore && (!globalThis.indexedDB ||
          (indexedDB.databases && !(await indexedDB.databases()).some(db => db.name === "webss-recovery")))) return saved;
      const extra = await backup("get");
      recovery = !!extra;
      return (extra?.savedAt || 0) > (saved?.savedAt || 0) ? extra : saved;
    },
    save(data) {
      const snapshot = structuredClone({...data,savedAt:Date.now()});
      return enqueue(async () => {
        let saved = false;
        try { saved = await write(snapshot); } catch { /* fall through to recovery */ }
        if (saved) {
          if (recovery) {
            await backup("delete");
            recovery = false;
          }
          return "saved";
        }
        await backup("put",snapshot);
        recovery = true;
        return "recovery";
      });
    },
    clear(remove) {
      return enqueue(async () => {
        if (recovery) await backup("delete");
        recovery = false;
        await remove();
      });
    }
  };
}
