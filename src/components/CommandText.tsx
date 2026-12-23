// A sentence that names a command to run: its words stay in the sentence's
// voice, the command is data, so it is mono and selectable (the app's body is
// `user-select: none`) to be copied, as `ClaudeLoginNote` sets it.

/** `text` with its first `command` set in mono and selectable; the text as
 *  is when it has no command or doesn't contain it. */
export function CommandText({ text, command }: { text: string; command?: string }) {
  const at = command ? text.indexOf(command) : -1;
  if (!command || at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <span className="octo-selectable font-mono text-octo-ivory">{command}</span>
      {text.slice(at + command.length)}
    </>
  );
}
