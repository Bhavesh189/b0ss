import { clone, delay } from './utils';
import { db, storageKeys, writeStored } from './db';

// The only place settings touch localStorage
export const mockSettingsApi = {
  async get() {
    await delay(80);
    return clone(db.settings);
  },
  async update(changes) {
    await delay(120);
    db.settings = { ...db.settings, ...changes };
    writeStored(storageKeys.settings, db.settings);
    return clone(db.settings);
  },
};
