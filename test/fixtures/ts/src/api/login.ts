import { createSession, SessionStore } from '@/auth';

export class LoginController {
  constructor(private store: SessionStore) {}
  login(user: string) {
    return createSession(user, this.store);
  }
  logout(user: string) {
    this.store.save(user);
  }
}
