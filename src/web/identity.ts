// Who am I on this board? A random client id per tab, a friendly name and a colour.

const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
export const randomId = (n: number) => {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return [...bytes].map((b) => ALPHA[b % ALPHA.length]).join('');
};

const ADJ = ['Quick', 'Quiet', 'Brave', 'Sunny', 'Lucky', 'Clever', 'Gentle', 'Bold', 'Sleepy', 'Witty'];
const ANIMAL = ['Otter', 'Heron', 'Fox', 'Lynx', 'Moose', 'Finch', 'Badger', 'Owl', 'Beaver', 'Hare'];
export const CURSOR_COLORS = ['#e5484d', '#3e63dd', '#30a46c', '#d6409f', '#f76b15', '#8e4ec6', '#0090ff', '#12a594'];

export function me(): { name: string; color: string } {
  try {
    const saved = localStorage.getItem('scrawl:me');
    if (saved) return JSON.parse(saved);
  } catch {
    /* ignore */
  }
  const pick = <T>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)];
  const who = { name: `${pick(ADJ)} ${pick(ANIMAL)}`, color: pick(CURSOR_COLORS) };
  try {
    localStorage.setItem('scrawl:me', JSON.stringify(who));
  } catch {
    /* ignore */
  }
  return who;
}

/**
 * A client id for this tab on this board. It lives in sessionStorage so a
 * reload keeps it (and its unsent offline edits). A duplicated tab copies
 * sessionStorage, and two tabs sharing an id would both write "op number 7",
 * so we take a Web Lock on the id and mint a fresh one if another tab holds it.
 */
export async function clientIdFor(board: string): Promise<string> {
  const key = `scrawl:client:${board}`;
  let id = sessionStorage.getItem(key) ?? randomId(10);
  if (navigator.locks) {
    const tryLock = (candidate: string) =>
      new Promise<boolean>((resolve) => {
        navigator.locks.request(`scrawl:${board}:${candidate}`, { ifAvailable: true }, (lock) => {
          resolve(!!lock);
          return lock ? new Promise(() => {}) : undefined; // hold it for the life of the tab
        });
      });
    while (!(await tryLock(id))) id = randomId(10);
  }
  sessionStorage.setItem(key, id);
  return id;
}
