import { detectIssueKey } from "./detectIssueKey";

/** A remote-tracking branch's own name: `origin/feat/x` is `feat/x`. */
const ownName = (remote: string) => remote.slice(remote.indexOf("/") + 1);

const literal = (key: string) => key.replace(/[.\\]/g, "\\$&");

/** Whether `name` carries `key` whole, in any case and anywhere in it:
 *  `feat/eng-42-login` and `ENG-41-ENG-42-both` carry `ENG-42`; `ENG-420`,
 *  `XENG-42` and `ENG-42.1`, another Epiku story, don't. */
function carries(name: string, key: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9])${literal(key)}(?!\\d|\\.\\d)`, "i").test(name);
}

/** The branches Test a ticket makes, `test/<KEY>`, `-2`, `-3`: they carry the
 *  key, but hold the code of an earlier test, never the ticket's work. */
const isTest = (name: string, key: string) => new RegExp(`^test/${literal(key)}(-\\d+)?$`, "i").test(name);

/** The branch a ticket's work lives on. One named for the ticket comes before
 *  one that names it after another key; then a local one before a
 *  remote-tracking one. Null when there is none. Pure. */
export function ticketBranch(local: string[], remote: string[], key: string): string | null {
  const found = [...local.map((ref) => ({ ref, name: ref })), ...remote.map((ref) => ({ ref, name: ownName(ref) }))].filter(
    ({ name }) => carries(name, key) && !isTest(name, key),
  );
  const first = found.find(({ name }) => detectIssueKey(name) === key || detectIssueKey(name.toUpperCase()) === key.toUpperCase());
  return (first ?? found[0])?.ref ?? null;
}

/** The remote-tracking branches that are `branch`'s own on a remote; none for
 *  a branch that is remote-tracking itself. Pure. */
export function remoteCopies(branch: string, local: string[], remote: string[]): string[] {
  return local.includes(branch) ? remote.filter((r) => ownName(r) === branch) : [];
}

/** The name a pull request's head has for `branch`. Pure. */
export function headName(branch: string, local: string[]): string {
  return local.includes(branch) ? branch : ownName(branch);
}
