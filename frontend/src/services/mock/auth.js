import { clone, delay } from './utils';
import { db, storageKeys, writeStored } from './db';

export const mockAuthApi = {
  async getCurrentUser() {
    await delay(120);
    return clone(db.user);
  },
  async login() {
    await delay();
    return clone(db.user);
  },
  async signup({ name, email }) {
    await delay();
    db.user = { ...db.user, name, email };
    return clone(db.user);
  },
  async continueAsGuest() {
    await delay();
    return clone(db.user);
  },
  async signInWithGoogle() {
    await delay();
    return clone(db.user);
  },
  async saveGuest({ name, email }) {
    await delay();
    db.user = { ...db.user, name: name || db.user.name, email, isGuest: false };
    return clone(db.user);
  },
  async saveGuestWithGoogle() {
    await delay();
    db.user = { ...db.user, isGuest: false, googleLinked: true, needsGoogle: false, freeMessagesLeft: null };
    return clone(db.user);
  },
  async linkGoogle() {
    await delay();
    db.user = { ...db.user, googleLinked: true, needsGoogle: false, freeMessagesLeft: null };
    return clone(db.user);
  },
  async logout() {
    await delay(100);
  },
  async updateProfile(changes) {
    await delay(150);
    db.user = { ...db.user, ...changes };
    writeStored(storageKeys.profile, { name: db.user.name });
    return clone(db.user);
  },
};
