import { describe, expect, test, vi } from 'vitest';
import { SessionUsers, describeUser, endsWithStarter, trackUsers } from './session-users';

const user = { pid: 1, by: { kind: 'session' }, since: '2026-12-22T10:00:00.000Z' } as const;

describe('SessionUsers', () => {
  test('is unused once the last user has left, not before', () => {
    const unused = vi.fn();
    const users = new SessionUsers({ endsSession: true, unused });
    const starter = users.attach(user, { starter: true })!;
    const other = users.attach(user)!;
    starter.leave();
    expect(unused).not.toHaveBeenCalled();
    expect(users.list().map(({ id }) => id)).toEqual([2]);
    other.leave();
    other.leave();
    expect(unused).toHaveBeenCalledTimes(1);
  });

  test('a user that leaves before the starter has attached ends nothing', () => {
    const unused = vi.fn();
    const users = new SessionUsers({ endsSession: true, unused });
    users.attach(user)!.leave();
    expect(unused).not.toHaveBeenCalled();
    users.attach(user, { starter: true })!.leave();
    expect(unused).toHaveBeenCalledTimes(1);
  });

  test('a starter that died before attaching leaves the session to its other users', () => {
    const unused = vi.fn();
    const users = new SessionUsers({ endsSession: true, unused });
    const other = users.attach(user)!;
    users.starterGone();
    expect(unused).not.toHaveBeenCalled();
    other.leave();
    expect(unused).toHaveBeenCalledTimes(1);
  });

  test('a session that runs whoever uses it is never unused', () => {
    const unused = vi.fn();
    const users = new SessionUsers({ unused });
    users.attach(user, { starter: true })!.leave();
    expect(unused).not.toHaveBeenCalled();
  });

  test('takes nobody once closed', () => {
    const users = new SessionUsers();
    users.close();
    expect(users.attach(user)).toBeNull();
    expect(users.closed).toBe(true);
  });
});

describe('a starter that exits is a user leaving and a channel closing, in either order', () => {
  const session = () => {
    const unused = vi.fn(() => users.close());
    const users: SessionUsers = trackUsers(new SessionUsers({ endsSession: true, unused }));
    return { unused, users, starter: users.attach(user, { starter: true })! };
  };

  test('it ends a session once, detached or not', () => {
    for (const detached of [false, true]) {
      const { unused, starter } = session();
      starter.leave();
      expect(endsWithStarter(detached)).toBe(false);
      expect(unused).toHaveBeenCalledTimes(1);
    }
    const tied = session();
    expect(endsWithStarter(false)).toBe(true);
    tied.starter.leave();
    expect(tied.unused).not.toHaveBeenCalled();
    const detached = session();
    expect(endsWithStarter(true)).toBe(false);
    detached.starter.leave();
    expect(detached.unused).toHaveBeenCalledTimes(1);
  });

  test('a detached session goes on for its other users, a tied one does not', () => {
    const { unused, users, starter } = session();
    users.attach(user);
    starter.leave();
    expect(endsWithStarter(true)).toBe(false);
    expect(unused).not.toHaveBeenCalled();
    expect(endsWithStarter(false)).toBe(true);
  });
});

test('describeUser names a test runner from its package on, and where it runs', () => {
  const argv = ['node_modules/.pnpm/vitest@5.1.0/node_modules/vitest/vitest.mjs', 'run'];
  expect(describeUser({ by: { kind: 'sdk', argv, cwd: 'apps/web', agent: true } })).toBe('sdk: node vitest/vitest.mjs run (an agent) in apps/web'); // oxfmt-ignore
  expect(describeUser({ by: { kind: 'cli', argv: ['exec', '--needs', 'api'], cwd: '.', agent: false } })).toBe('cli: exec --needs api (a person)'); // oxfmt-ignore
});
