/** Creates login sessions. */
export class SessionStore {
  save(id: string): void {}
}

export function createSession(user: string, store: SessionStore): string {
  store.save(user);
  return user;
}
