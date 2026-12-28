import { PARSER_VERSION, type Lang } from './types.ts';

export const repoKey = (repo: string) => ({ PK: 'REPO', SK: repo });
export const refKey = (repo: string, ref: string) => ({ PK: `R#${repo}`, SK: `REF#${ref}` });
export const factsPK = (lang: Lang, hash: string) => `B#${PARSER_VERSION}#${lang}#${hash}`;
export const sourcePK = (hash: string) => `B#${hash}`;
export const view = (repo: string, ref: string) => `V#${repo}#${ref}`;
export const namePK = (v: string, lowerName: string) => `${v}#N#${lowerName.slice(0, 2)}`;
export const wordPK = (v: string, word: string) => `${v}#T#${word}`;
export const outPK = (v: string, src: string) => `${v}#O#${src}`;
export const inPK = (v: string, dst: string) => `${v}#I#${dst}`;

/** `getUserByID_v2` -> get, user, by, id, v2 */
export function words(name: string): string[] {
  const parts = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
  return [...new Set(parts)];
}
